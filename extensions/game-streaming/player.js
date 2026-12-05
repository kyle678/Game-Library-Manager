// ===================================
// Game Streaming, client stream window: plays the host's video and sound,
// with a stats overlay. Signaling goes through main.js (window.gsBridge).
// ===================================
(() => {
  const bridge = window.gsBridge;
  const video = document.getElementById('video');
  const audio = document.getElementById('audio');
  const statusEl = document.getElementById('status');
  const hintEl = document.getElementById('hint');
  const statsEl = document.getElementById('stats');

  let pc = null;
  let ended = false;
  let hostStats = null;
  let hostState = null;
  let last = null;
  let firstFrameShown = false;

  function status(text, isError = false) {
    statusEl.textContent = text;
    statusEl.classList.toggle('error', isError);
    statusEl.hidden = !text;
  }

  function showHint() {
    hintEl.hidden = false;
    hintEl.classList.remove('fade');
    setTimeout(() => hintEl.classList.add('fade'), 5000);
  }

  async function onOffer(msg) {
    pc = new RTCPeerConnection({ iceServers: [] });
    pc.ontrack = (e) => {
      // Lowest latency: play frames as soon as they arrive.
      if ('playoutDelayHint' in e.receiver) e.receiver.playoutDelayHint = 0;
      if ('jitterBufferTarget' in e.receiver) e.receiver.jitterBufferTarget = 0;
      const target = e.track.kind === 'audio' ? audio : video;
      if (target.srcObject !== e.streams[0]) target.srcObject = e.streams[0] || new MediaStream([e.track]);
    };
    pc.onicecandidate = (e) => {
      if (e.candidate) bridge.send({ type: 'candidate', candidate: e.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      const state = pc.connectionState;
      if (state === 'connecting') status('Connecting…');
      else if (state === 'connected' && !firstFrameShown) status('Waiting for the picture…');
      else if (state === 'disconnected') status('Connection interrupted, waiting…');
      else if (state === 'failed') status('The connection failed.', true);
    };
    await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    bridge.send({ type: 'answer', sdp: pc.localDescription.sdp });
  }

  video.addEventListener('playing', () => {
    firstFrameShown = true;
    status('');
    showHint();
  });

  bridge.on(async (msg) => {
    if (!msg || ended) return;
    try {
      switch (msg.type) {
        case 'init':
          document.title = `${msg.title} on ${msg.hostName}`;
          break;
        case 'status':
          status(msg.text);
          break;
        case 'offer':
          await onOffer(msg);
          break;
        case 'candidate':
          if (pc && msg.candidate) await pc.addIceCandidate(msg.candidate);
          break;
        case 'stats':
          hostStats = msg;
          break;
        case 'state':
          hostState = msg.state;
          break;
        case 'ended':
          ended = true;
          if (pc) pc.close();
          pc = null;
          video.srcObject = null;
          audio.srcObject = null;
          status(`${msg.reason}\n\nClose this window to go back.`, true);
          statsEl.hidden = true;
          break;
        default:
          break;
      }
    } catch (err) {
      status(`Error: ${err.message}`, true);
    }
  });

  // ---------- stats overlay ----------

  async function updateStats() {
    if (statsEl.hidden || !pc) return;
    const report = await pc.getStats();
    let inbound = null;
    let audioIn = null;
    let pair = null;
    report.forEach((s) => {
      if (s.type === 'inbound-rtp' && s.kind === 'video') inbound = s;
      if (s.type === 'inbound-rtp' && s.kind === 'audio') audioIn = s;
      if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s;
    });
    const lines = [];
    if (inbound) {
      const now = inbound.timestamp;
      let kbps = 0;
      let jitterMs = 0;
      let targetMs = 0;
      let decodeMs = 0;
      let processingMs = 0;
      const perFrame = (key, countKey) => {
        const count = (inbound[countKey] || 0) - (last[countKey] || 0);
        return count > 0 ? Math.round((((inbound[key] || 0) - (last[key] || 0)) / count) * 1000) : 0;
      };
      if (last) {
        kbps = Math.round(((inbound.bytesReceived - last.bytesReceived) * 8) / (now - last.timestamp));
        jitterMs = perFrame('jitterBufferDelay', 'jitterBufferEmittedCount');
        targetMs = perFrame('jitterBufferTargetDelay', 'jitterBufferEmittedCount');
        decodeMs = perFrame('totalDecodeTime', 'framesDecoded');
        processingMs = perFrame('totalProcessingDelay', 'framesDecoded');
      }
      last = { ...inbound, timestamp: now };
      const codec = inbound.codecId && report.get(inbound.codecId);
      lines.push(`Video      ${inbound.frameWidth || 0}×${inbound.frameHeight || 0}  ${Math.round(inbound.framesPerSecond || 0)} fps  ${(kbps / 1000).toFixed(1)} Mbit/s`);
      lines.push(`Codec      ${codec ? codec.mimeType.replace('video/', '') : '?'}  decoder ${inbound.decoderImplementation || '?'}`);
      lines.push(`Buffer     ${jitterMs} ms (aiming for ${targetMs} ms)   decode ${decodeMs} ms   arrival to decoded ${processingMs} ms`);
      lines.push(`Losses     ${inbound.packetsLost || 0} packets lost   ${inbound.framesDropped || 0} frames dropped   ${inbound.freezeCount || 0} freezes`);
    }
    if (pair && typeof pair.currentRoundTripTime === 'number') {
      lines.push(`Round trip ${Math.round(pair.currentRoundTripTime * 1000)} ms`);
    }
    lines.push(`Sound      ${audioIn ? 'on' : 'none'}${audio.muted ? ' (muted here)' : ''}`);
    if (hostStats) {
      lines.push(`Host sends ${hostStats.width}×${hostStats.height}  ${Math.round(hostStats.fps)} fps  ${(hostStats.kbps / 1000).toFixed(1)} Mbit/s`);
      lines.push(`Encoder    ${hostStats.encoder || '?'}${hostStats.hardware ? ' (graphics card)' : ''}   limited by ${hostStats.limitedBy}`);
    }
    statsEl.textContent = lines.join('\n');
  }

  setInterval(() => updateStats().catch(() => {}), 1000);

  // ---------- keys ----------

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(() => {});
  }

  video.addEventListener('dblclick', toggleFullscreen);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'F11') {
      e.preventDefault();
      toggleFullscreen();
    } else if (e.ctrlKey && e.shiftKey && e.code === 'KeyS') {
      e.preventDefault();
      statsEl.hidden = !statsEl.hidden;
      updateStats().catch(() => {});
    } else if (e.ctrlKey && e.shiftKey && e.code === 'KeyM') {
      e.preventDefault();
      audio.muted = !audio.muted;
    }
  });

  bridge.send({ type: 'ready' });
})();
