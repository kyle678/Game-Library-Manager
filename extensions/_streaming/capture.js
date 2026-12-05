// ===================================
// Game Streaming, host capture window (hidden). Captures the chosen screen and
// the sound (a game's own, or for a whole display the PC's), sends them to the
// client over WebRTC, and reports encoder stats. Signaling goes through main.js (window.gsBridge), which relays it
// over the paired, encrypted connection. The client's keyboard and mouse
// arrive on data channels and are passed to main.js. adapt.js picks the
// resolution, frame rate and bitrate as the connection changes.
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
  let quality = null;       // GsAdapt.QualityController
  let sourceHeight = 0;
  let feedback = null;      // the client's latest view of the stream
  let capturedFps = 0;
  let masker = null;        // a game: blacks out everything but the game's windows
  let gameSound = null;     // a game: its own programs' sound, from main.js

  const send = msg => bridge.send(msg);
  const fail = (err) => send({ type: 'error', message: String((err && err.message) || err) });

  /**
   * How often to grab the screen: the frame rate cap, but never faster than
   * the display refreshes (a 60 Hz display has no more than 60 new frames).
   */
  function captureFps(cap) {
    const want = Math.min(Number(cap) || 60, config.fps);
    return config.displayHz > 0 ? Math.min(want, Math.max(30, Math.round(config.displayHz))) : Math.min(want, 60);
  }

  async function capture(cfg) {
    const video = {
      mandatory: {
        chromeMediaSource: 'desktop',
        chromeMediaSourceId: cfg.sourceId,
        maxWidth: cfg.width,
        maxHeight: cfg.height,
        maxFrameRate: captureFps(cfg.fpsCap),
      },
    };
    // A game: its own sound comes from main.js (see makeGameSound), never the PC's.
    if (cfg.gameSound) return navigator.mediaDevices.getUserMedia({ audio: false, video });
    try {
      // A whole display: the PC's sound, Windows loopback of everything that plays.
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

  /** Encoding settings for a quality step: never above the configured maximums. */
  function encodingFor(step) {
    const height = Math.min(step.height, config.maxHeight);
    return {
      maxBitrate: Math.min(step.kbps * 1000, config.bitrate),
      maxFramerate: Math.min(step.fps, captureFps(step.fps)),
      scaleResolutionDownBy: Math.max(1, sourceHeight / height),
      // Ahead of other traffic on this PC's network (DSCP), where the network honours it.
      networkPriority: 'high',
      priority: 'high',
    };
  }

  /** The frame rate cap changed: grab the screen as often as the new cap needs. */
  async function applyCaptureRate() {
    const [track] = stream ? stream.getVideoTracks() : [];
    if (!track) return;
    const fps = captureFps(quality.fpsCap);
    if (fps === capturedFps) return;
    try {
      await track.applyConstraints({ frameRate: { max: fps } });
      capturedFps = fps;
    } catch (err) {
      send({ type: 'log', message: `capture rate ${fps}: ${err.message}` });
    }
  }

  /**
   * Game sound in stereo at up to 128 kbit/s: WebRTC's Opus defaults to mono
   * at a rate tuned for speech. Set on both the offer and the client's answer
   * (the sender follows the answer, the receiver the offer).
   */
  function withStereoSound(sdp) {
    const opus = /^a=rtpmap:(\d+) opus\/48000\/2/m.exec(sdp);
    if (!opus) return sdp;
    const fmtp = new RegExp(`^(a=fmtp:${opus[1]} .*)$`, 'm');
    return sdp.replace(fmtp, (line) => {
      const params = new Map(line.slice(line.indexOf(' ') + 1).split(';').map(p => p.split('=')));
      params.set('stereo', '1');
      params.set('sprop-stereo', '1');
      params.set('maxaveragebitrate', '128000');
      params.set('useinbandfec', '1');
      return `a=fmtp:${opus[1]} ${[...params].map(([k, v]) => `${k}=${v}`).join(';')}`;
    });
  }

  // One change at a time: a getParameters() made while another setParameters()
  // is still pending is refused (quick changes from the menu, or the loop and the
  // menu at once).
  let encodingQueue = Promise.resolve();
  function applyEncoding() {
    const run = async () => {
      if (!videoSender) return;
      const params = videoSender.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      Object.assign(params.encodings[0], encodingFor(quality.current()));
      params.degradationPreference = 'maintain-framerate';
      await videoSender.setParameters(params);
    };
    const next = encodingQueue.then(run, run);
    encodingQueue = next.catch(() => {});
    return next;
  }

  const applyQuietly = () => applyEncoding().catch(err => send({ type: 'log', message: `setParameters: ${err.message}` }));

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

  /** The client's own view of the stream, once a second (see player.js). */
  function openFeedbackChannel() {
    const channel = pc.createDataChannel('feedback', { ordered: false, maxRetransmits: 0 });
    channel.onmessage = (e) => {
      if (typeof e.data !== 'string' || e.data.length > 500) return;
      try {
        const f = JSON.parse(e.data);
        const num = v => (Number.isFinite(v) ? v : 0);
        feedback = { fps: num(f.fps), jitterMs: num(f.jitterMs), freezes: num(f.freezes), at: performance.now() };
      } catch { /* ignore */ }
    };
  }

  /**
   * While the game isn't in front, send black frames and silence: the person
   * watching must never see or hear the rest of this PC.
   */
  function setPaused(paused) {
    if (!stream) return;
    for (const track of stream.getTracks()) track.enabled = !paused;
  }

  // ---------- only the game ----------
  //
  // The whole display is captured, but a game stream must show nothing but
  // the game. main.js passes the parts of the display its windows cover (from
  // the input helper, every 100 ms): 'full' passes the picture through as it
  // is; otherwise each frame is redrawn with everything else black. Until the
  // first report, and when the game has no window, the picture is all black.
  function makeMasker(rawTrack, displayW, displayH, region) {
    if (typeof MediaStreamTrackProcessor !== 'function' || typeof MediaStreamTrackGenerator !== 'function') return null;
    const processor = new MediaStreamTrackProcessor({ track: rawTrack });
    const generator = new MediaStreamTrackGenerator({ kind: 'video' });
    let current = region || [];
    let canvas = null;
    let g = null;
    const transformer = new TransformStream({
      transform(frame, controller) {
        const r = current;
        if (r === 'full') {
          controller.enqueue(frame);
          return;
        }
        const w = frame.displayWidth;
        const h = frame.displayHeight;
        if (!canvas || canvas.width !== w || canvas.height !== h) {
          canvas = new OffscreenCanvas(w, h);
          g = canvas.getContext('2d', { alpha: false });
        }
        g.fillStyle = '#000';
        g.fillRect(0, 0, w, h);
        if (r.length) {
          const sx = w / displayW;
          const sy = h / displayH;
          g.save();
          g.beginPath();
          for (const [x0, y0, x1, y1] of r) g.rect(x0 * sx, y0 * sy, (x1 - x0) * sx, (y1 - y0) * sy);
          g.clip();
          g.drawImage(frame, 0, 0, w, h);
          g.restore();
        }
        const out = new VideoFrame(canvas, { timestamp: frame.timestamp });
        frame.close();
        controller.enqueue(out);
      },
    });
    processor.readable.pipeThrough(transformer).pipeTo(generator.writable)
      .catch(err => send({ type: 'log', message: `mask stopped: ${err.message}` }));
    return {
      track: generator,
      set(next) { current = next === 'full' ? 'full' : Array.isArray(next) ? next : []; },
    };
  }

  // ---------- a game's own sound ----------
  //
  // main.js records only the game's programs (input-helper.cs "audio": Windows'
  // process loopback) and passes raw 48 kHz 16-bit stereo here, silence
  // included; it becomes a track like any other.
  function makeGameSound() {
    if (typeof MediaStreamTrackGenerator !== 'function' || typeof AudioData !== 'function') return null;
    const track = new MediaStreamTrackGenerator({ kind: 'audio' });
    const writer = track.writable.getWriter();
    let timestamp = 0; // microseconds
    let failed = false;
    return {
      track,
      write(bytes) {
        if (failed || !bytes || !bytes.byteLength) return;
        const frames = Math.floor(bytes.byteLength / 4);
        const data = new AudioData({ format: 's16', sampleRate: 48000, numberOfChannels: 2, numberOfFrames: frames, timestamp, data: bytes });
        timestamp += (frames * 1e6) / 48000;
        writer.write(data).catch((err) => {
          failed = true;
          send({ type: 'log', message: `game sound stopped: ${err.message}` });
        });
      },
    };
  }

  async function start(cfg) {
    config = { ...cfg, fps: cfg.fps || 60 };
    stream = await capture(config);
    capturedFps = captureFps(cfg.fpsCap);
    const [videoTrack] = stream.getVideoTracks();
    if (!videoTrack) throw new Error('The screen could not be captured');
    if (cfg.gameSound) {
      gameSound = makeGameSound();
      if (gameSound) stream.addTrack(gameSound.track); // in the stream: hidden with the picture while paused
      else send({ type: 'log', message: 'This version can’t send the game’s own sound; streaming without sound' });
    }
    videoTrack.contentHint = 'motion';
    setPaused(cfg.paused);
    const settings = videoTrack.getSettings();
    sourceHeight = settings.height || cfg.height;
    let sendTrack = videoTrack;
    if (cfg.mask) {
      masker = makeMasker(videoTrack, cfg.width || settings.width, cfg.height || settings.height, cfg.region);
      if (!masker) throw new Error('This version can’t limit the picture to the game, so it isn’t streamed');
      masker.track.contentHint = 'motion';
      sendTrack = masker.track;
    }
    quality = new window.GsAdapt.QualityController(cfg.mode, { priority: cfg.priority, fps: cfg.fpsCap });

    pc = new RTCPeerConnection({ iceServers: [] }); // same network: direct connection only
    const transceiver = pc.addTransceiver(sendTrack, {
      direction: 'sendonly',
      streams: [new MediaStream([sendTrack])],
      sendEncodings: [encodingFor(quality.current())],
    });
    videoSender = transceiver.sender;
    preferCodecs(transceiver);
    // Sound goes in its own stream: in the same one, the client would hold the
    // picture back to keep it in sync with the sound, adding latency.
    for (const audioTrack of stream.getAudioTracks()) {
      const a = audioTrack.getSettings();
      send({ type: 'log', message: `sound: ${a.channelCount || '?'} channels, ${a.sampleRate || '?'} Hz, echo cancellation ${a.echoCancellation}, gain control ${a.autoGainControl}, noise suppression ${a.noiseSuppression}` });
      pc.addTransceiver(audioTrack, { direction: 'sendonly', streams: [new MediaStream([audioTrack])] });
    }
    if (cfg.input) openInputChannels();
    openFeedbackChannel();
    pc.onicecandidate = (e) => {
      if (e.candidate) send({ type: 'candidate', candidate: e.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      send({ type: 'state', state: pc.connectionState });
      if (pc.connectionState === 'connected') applyQuietly();
    };
    const offer = await pc.createOffer();
    try {
      await pc.setLocalDescription({ type: 'offer', sdp: withStereoSound(withPlayoutDelay(offer.sdp)) });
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
    const report = await pc.getStats();
    let out = null;
    let remote = null;
    let pair = null;
    let audioOut = null;
    let codec = null;
    report.forEach((s) => {
      if (s.type === 'outbound-rtp' && s.kind === 'video') out = s;
      if (s.type === 'outbound-rtp' && s.kind === 'audio') audioOut = s;
      if (s.type === 'remote-inbound-rtp' && s.kind === 'video') remote = s;
      if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s;
    });
    if (out && out.codecId) {
      const c = report.get(out.codecId);
      codec = c ? c.mimeType : null;
    }
    if (!out) return;
    const now = out.timestamp;
    const kbps = last ? Math.round(((out.bytesSent - last.bytesSent) * 8) / (now - last.timestamp)) : 0;
    const audioKbps = last && audioOut && last.audioBytes !== undefined
      ? Math.round(((audioOut.bytesSent - last.audioBytes) * 8) / (now - last.timestamp)) : 0;
    last = { bytesSent: out.bytesSent, audioBytes: audioOut ? audioOut.bytesSent : undefined, timestamp: now };

    const rtt = remote && typeof remote.roundTripTime === 'number' ? remote.roundTripTime * 1000
      : pair && typeof pair.currentRoundTripTime === 'number' ? pair.currentRoundTripTime * 1000 : undefined;
    const step = quality.tick({
      rttMs: rtt,
      lossFraction: remote && typeof remote.fractionLost === 'number' ? remote.fractionLost : 0,
      availableKbps: pair && pair.availableOutgoingBitrate ? pair.availableOutgoingBitrate / 1000 : undefined,
      limitedBy: out.qualityLimitationReason,
      sentKbps: kbps,
      client: feedback && { ...feedback, sentFps: out.framesPerSecond || 0 },
      now: performance.now(),
    });
    if (step.changed) {
      send({ type: 'log', message: `quality: ${step.height}p ${step.fps} fps ${step.kbps / 1000} Mbit/s (${step.reason})` });
      applyQuietly();
    }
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
      estimateKbps: pair && pair.availableOutgoingBitrate ? Math.round(pair.availableOutgoingBitrate / 1000) : null,
      audioKbps,
      quality: {
        mode: step.mode, height: Math.min(step.height, config.maxHeight), fps: Math.min(step.fps, capturedFps || config.fps),
        kbps: step.kbps, reason: step.reason, priority: step.priority, fpsCap: step.fpsCap,
      },
      displayHz: config.displayHz || null,
    });
  }

  function stop() {
    clearInterval(statsTimer);
    if (pc) pc.close();
    pc = null;
    if (stream) for (const t of stream.getTracks()) t.stop();
    stream = null;
    if (masker) masker.track.stop();
    masker = null;
    gameSound = null;
  }

  bridge.on(async (msg) => {
    try {
      if (msg.type === 'init') await start(msg);
      else if (msg.type === 'answer' && pc) {
        await pc.setRemoteDescription({ type: 'answer', sdp: withStereoSound(withBitrateHints(String(msg.sdp), Math.round(config.bitrate / 1000))) });
      } else if (msg.type === 'candidate' && pc && msg.candidate) {
        await pc.addIceCandidate(msg.candidate);
      } else if (msg.type === 'paused') {
        setPaused(msg.paused !== false);
      } else if (msg.type === 'sound') {
        if (gameSound) gameSound.write(msg.data);
      } else if (msg.type === 'mask') {
        if (masker) masker.set(msg.region);
      } else if (msg.type === 'quality' && quality) {
        // Older clients send only the mode: keep the cap and priority then.
        if (msg.priority !== undefined) quality.setPriority(String(msg.priority));
        if (msg.fps !== undefined) quality.setFpsCap(Number(msg.fps));
        if (msg.mode !== undefined && msg.mode !== quality.mode) quality.setMode(String(msg.mode));
        send({ type: 'log', message: `quality: ${quality.mode}, ${quality.fpsCap} fps cap, ${quality.priority}` });
        await applyCaptureRate();
        applyQuietly(); // a refused change is logged, never ends the stream
      } else if (msg.type === 'stop') stop();
    } catch (err) {
      fail(err);
    }
  });
  window.addEventListener('beforeunload', stop);
  send({ type: 'ready' });
})();
