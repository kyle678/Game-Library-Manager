// ===================================
// Game Streaming, host capture window (hidden). Captures the chosen screen and
// the PC's sound, sends them to the client over WebRTC, and reports encoder
// stats. Signaling goes through main.js (window.gsBridge), which relays it
// over the paired, encrypted connection. The client's keyboard and mouse
// arrive on data channels and are passed to main.js.
// ===================================
(() => {
  const bridge = window.gsBridge;
  let pc = null;
  let videoSender = null;
  let stream = null;
  let config = null;
  let statsTimer = null;
  let last = null;
  let statsFailed = false;

  const send = msg => bridge.send(msg);
  const fail = (err) => send({ type: 'error', message: String((err && err.message) || err) });

  async function capture(cfg) {
    const video = {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: cfg.sourceId,
        maxWidth: cfg.width,
        maxHeight: cfg.height,
        maxFrameRate: cfg.fps,
      },
    };
    try {
      // The PC's sound: Windows loopback of everything that plays.
      return await navigator.mediaDevices.getUserMedia({ audio: { mandatory: { chromeMediaSource: 'desktop' } }, video });
    } catch (err) {
      send({ type: 'log', message: `No sound capture (${err.name}); streaming video only` });
      return navigator.mediaDevices.getUserMedia({ audio: false, video });
    }
  }

  /** Prefer H.264 (encoded on the graphics card where Windows offers it), then VP8. */
  function preferCodecs(transceiver) {
    const caps = RTCRtpSender.getCapabilities('video');
    if (!caps || typeof transceiver.setCodecPreferences !== 'function') return;
    const rank = c => (c.mimeType === 'video/H264' ? 0 : c.mimeType === 'video/VP8' ? 1 : 2);
    transceiver.setCodecPreferences(caps.codecs.slice().sort((a, b) => rank(a) - rank(b)));
  }

  /**
   * Chromium starts its bandwidth estimate low and takes seconds to ramp up.
   * On a home network, start near the target instead (x-google-* fmtp hints).
   */
  function withBitrateHints(sdp, kbps) {
    const start = Math.round(kbps * 0.6);
    const min = Math.min(2000, Math.round(kbps / 4));
    const lines = sdp.split('\r\n');
    const videoPts = new Set();
    let inVideo = false;
    for (const line of lines) {
      if (line.startsWith('m=')) inVideo = line.startsWith('m=video');
      const rtpmap = inVideo && /^a=rtpmap:(\d+) (H264|VP8|VP9|AV1)\//.exec(line);
      if (rtpmap) videoPts.add(rtpmap[1]);
    }
    return lines.map((line) => {
      const fmtp = /^a=fmtp:(\d+) /.exec(line);
      if (fmtp && videoPts.has(fmtp[1]) && !line.includes('x-google-start-bitrate')) {
        return `${line};x-google-start-bitrate=${start};x-google-min-bitrate=${min};x-google-max-bitrate=${kbps}`;
      }
      return line;
    }).join('\r\n');
  }

  /**
   * Offer the playout-delay RTP header extension on the video, so the client
   * shows each frame as soon as it's decoded instead of buffering for smoothness.
   */
  const PLAYOUT_DELAY = 'http://www.webrtc.org/experiments/rtp-hdrext/playout-delay';
  function withPlayoutDelay(sdp) {
    if (sdp.includes(PLAYOUT_DELAY)) return sdp;
    const used = new Set([...sdp.matchAll(/^a=extmap:(\d+)/gm)].map(m => Number(m[1])));
    let id = 1;
    while (used.has(id) && id < 14) id++;
    if (used.has(id)) return sdp;
    const lines = sdp.split('\r\n');
    const out = [];
    let inVideo = false;
    let added = false;
    for (const line of lines) {
      if (line.startsWith('m=')) {
        inVideo = line.startsWith('m=video');
      }
      // Insert before the first rtpmap of the video section.
      if (inVideo && !added && line.startsWith('a=rtpmap:')) {
        out.push(`a=extmap:${id} ${PLAYOUT_DELAY}`);
        added = true;
      }
      out.push(line);
    }
    return out.join('\r\n');
  }

  async function applyEncoding() {
    if (!videoSender) return;
    const params = videoSender.getParameters();
    if (!params.encodings || !params.encodings.length) params.encodings = [{}];
    params.encodings[0].maxBitrate = config.bitrate;
    params.encodings[0].maxFramerate = config.fps;
    params.encodings[0].scaleResolutionDownBy = config.scale;
    params.degradationPreference = 'maintain-framerate';
    await videoSender.setParameters(params);
  }

  /**
   * The client's keyboard and mouse. Two channels: mouse moves may be lost
   * (the next one makes up for it) and must never wait behind a lost packet;
   * keys, buttons and the wheel arrive reliably and in order.
   * main.js checks every event before anything is typed or clicked.
   */
  function openInputChannels() {
    const channels = [
      pc.createDataChannel('input', { ordered: false, maxRetransmits: 0 }),
      pc.createDataChannel('input-keys', { ordered: true }),
    ];
    for (const channel of channels) {
      channel.onmessage = (e) => {
        if (typeof e.data !== 'string' || e.data.length > 200) return;
        let event;
        try { event = JSON.parse(e.data); } catch { return; }
        send({ type: 'input', e: event });
      };
      // The client went away: let go of anything it was holding.
      channel.onclose = () => send({ type: 'input', e: { t: 'r' } });
    }
  }

  async function start(cfg) {
    config = cfg;
    stream = await capture(cfg);
    const [videoTrack] = stream.getVideoTracks();
    if (!videoTrack) throw new Error('The screen could not be captured');
    videoTrack.contentHint = 'motion';
    const settings = videoTrack.getSettings();
    // Scale down to at most cfg.maxHeight lines (1080 by default).
    config.scale = Math.max(1, (settings.height || cfg.height) / cfg.maxHeight);

    pc = new RTCPeerConnection({ iceServers: [] }); // same network: direct connection only
    const transceiver = pc.addTransceiver(videoTrack, {
      direction: 'sendonly',
      streams: [new MediaStream([videoTrack])],
      sendEncodings: [{ maxBitrate: config.bitrate, maxFramerate: config.fps, scaleResolutionDownBy: config.scale }],
    });
    videoSender = transceiver.sender;
    preferCodecs(transceiver);
    // Sound goes in its own stream: in the same one, the client would hold the
    // picture back to keep it in sync with the sound, adding latency.
    for (const audioTrack of stream.getAudioTracks()) {
      pc.addTransceiver(audioTrack, { direction: 'sendonly', streams: [new MediaStream([audioTrack])] });
    }
    if (cfg.input) openInputChannels();
    pc.onicecandidate = (e) => {
      if (e.candidate) send({ type: 'candidate', candidate: e.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      send({ type: 'state', state: pc.connectionState });
      if (pc.connectionState === 'connected') applyEncoding().catch(err => send({ type: 'log', message: `setParameters: ${err.message}` }));
    };
    const offer = await pc.createOffer();
    try {
      await pc.setLocalDescription({ type: 'offer', sdp: withPlayoutDelay(offer.sdp) });
    } catch (err) {
      send({ type: 'log', message: `playout-delay not accepted (${err.message}); streaming without it` });
      await pc.setLocalDescription(offer);
    }
    send({ type: 'offer', sdp: pc.localDescription.sdp, width: settings.width, height: settings.height, audio: stream.getAudioTracks().length > 0 });
    statsTimer = setInterval(() => {
      reportStats().catch((err) => {
        if (!statsFailed) send({ type: 'log', message: `stats: ${err.message}` });
        statsFailed = true;
      });
    }, 1000);
  }

  async function reportStats() {
    if (!pc) return;
    const report = await videoSender.getStats();
    let out = null;
    let codec = null;
    report.forEach((s) => {
      if (s.type === 'outbound-rtp' && s.kind === 'video') out = s;
    });
    if (out && out.codecId) {
      const c = report.get(out.codecId);
      codec = c ? c.mimeType : null;
    }
    if (!out) return;
    const now = out.timestamp;
    const kbps = last ? Math.round(((out.bytesSent - last.bytesSent) * 8) / (now - last.timestamp)) : 0;
    last = { bytesSent: out.bytesSent, timestamp: now };
    send({
      type: 'stats',
      encoder: out.encoderImplementation || null,
      hardware: out.powerEfficientEncoder === true,
      codec,
      fps: out.framesPerSecond || 0,
      width: out.frameWidth || 0,
      height: out.frameHeight || 0,
      kbps,
      limitedBy: out.qualityLimitationReason || 'none',
    });
  }

  function stop() {
    clearInterval(statsTimer);
    if (pc) pc.close();
    pc = null;
    if (stream) for (const t of stream.getTracks()) t.stop();
    stream = null;
  }

  bridge.on(async (msg) => {
    try {
      if (msg.type === 'init') await start(msg);
      else if (msg.type === 'answer' && pc) {
        await pc.setRemoteDescription({ type: 'answer', sdp: withBitrateHints(String(msg.sdp), Math.round(config.bitrate / 1000)) });
      } else if (msg.type === 'candidate' && pc && msg.candidate) {
        await pc.addIceCandidate(msg.candidate);
      } else if (msg.type === 'stop') stop();
    } catch (err) {
      fail(err);
    }
  });
  window.addEventListener('beforeunload', stop);
  send({ type: 'ready' });
})();
