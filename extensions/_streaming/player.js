// ===================================
// Game Streaming, client stream window: plays the host's video and sound,
// with a stats overlay, and sends this PC's keyboard and mouse to the host.
// Signaling goes through main.js (window.gsBridge).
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
  let qualityMode = 'auto';
  let hostName = 'the host';
  const QUALITY_NAMES = { auto: 'Automatic', high: 'High (1080p)', medium: 'Medium (720p)', low: 'Low (540p)' };
  const QUALITY_ORDER = ['auto', 'high', 'medium', 'low'];

  function status(text, isError = false) {
    statusEl.textContent = text;
    statusEl.classList.toggle('error', isError);
    statusEl.hidden = !text;
  }

  let hintTimer = null;
  function showHint(text) {
    if (text) hintEl.textContent = text;
    hintEl.hidden = false;
    clearTimeout(hintTimer);
    hintEl.classList.remove('fade');
    hintTimer = setTimeout(() => hintEl.classList.add('fade'), 5000);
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
    pc.ondatachannel = e => attachChannel(e.channel);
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

  let paused = false;
  video.addEventListener('playing', () => {
    firstFrameShown = true;
    if (!paused) status('');
    showHint(controlHint());
  });

  bridge.on(async (msg) => {
    if (!msg || ended) return;
    try {
      switch (msg.type) {
        case 'init':
          document.title = `${msg.title} on ${msg.hostName}`;
          if (QUALITY_NAMES[msg.quality]) qualityMode = msg.quality;
          hostName = msg.hostName;
          if (msg.kind === 'desktop') {
            desktop = true;
            absolute = true; // a desktop: the host's pointer follows this one by default
          }
          break;
        case 'paused':
          // The host hides its screen while the game isn't in front.
          paused = msg.paused !== false;
          statusEl.classList.toggle('clickable', paused && !msg.starting);
          if (!paused) status('');
          else if (msg.starting) status(`Waiting for the game to start on ${hostName}…`);
          else status(`The game isn't in front on ${hostName}, so the picture is hidden.
Click here to bring it back.`);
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
        case 'notice':
          showHint(String(msg.text || ''));
          break;
        case 'state':
          hostState = msg.state;
          break;
        case 'ended':
          release();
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
    if (audioIn) {
      const ac = audioIn.codecId && report.get(audioIn.codecId);
      const channels = ac && ac.channels ? (ac.channels > 1 ? 'stereo' : 'mono') : '';
      const audioBufferMs = audioIn.jitterBufferEmittedCount ? Math.round((audioIn.jitterBufferDelay / audioIn.jitterBufferEmittedCount) * 1000) : 0;
      const audioKbps = hostStats && hostStats.audioKbps ? `  ${hostStats.audioKbps} kbit/s` : '';
      lines.push(`Sound      ${ac ? ac.mimeType.replace('audio/', '') : 'on'} ${channels}${audioKbps}  buffer ${audioBufferMs} ms${audio.muted ? '  (muted here)' : ''}`);
    } else {
      lines.push('Sound      none');
    }
    if (hostStats) {
      lines.push(`Host sends ${hostStats.width}×${hostStats.height}  ${Math.round(hostStats.fps)} fps  ${(hostStats.kbps / 1000).toFixed(1)} Mbit/s${hostStats.estimateKbps ? `  (room for about ${(hostStats.estimateKbps / 1000).toFixed(1)})` : ''}`);
      lines.push(`Encoder    ${hostStats.encoder || '?'}${hostStats.hardware ? ' (graphics card)' : ''}   limited by ${hostStats.limitedBy}`);
      const q = hostStats.quality;
      if (q) lines.push(`Quality    ${QUALITY_NAMES[q.mode] || q.mode}: ${q.height}p ${q.fps} fps up to ${q.kbps / 1000} Mbit/s${q.mode === 'auto' ? `  (${q.reason})` : ''}   Ctrl+Alt+Shift+Q to change`);
    }
    statsEl.textContent = lines.join('\n');
  }

  setInterval(() => updateStats().catch(() => {}), 1000);

  // ---------- feedback to the host ----------
  // What this PC sees, once a second, so the host can lower the quality when
  // the picture buffers, freezes or loses frames here (adapt.js).
  let fbLast = null;
  async function sendFeedback() {
    const channel = channels.feedback;
    if (!pc || !channel || channel.readyState !== 'open') return;
    const report = await pc.getStats();
    let v = null;
    report.forEach((s) => { if (s.type === 'inbound-rtp' && s.kind === 'video') v = s; });
    if (!v) return;
    let jitterMs = 0;
    if (fbLast) {
      const emitted = (v.jitterBufferEmittedCount || 0) - (fbLast.jitterBufferEmittedCount || 0);
      if (emitted > 0) jitterMs = Math.round((((v.jitterBufferDelay || 0) - (fbLast.jitterBufferDelay || 0)) / emitted) * 1000);
    }
    fbLast = v;
    channel.send(JSON.stringify({ fps: v.framesPerSecond || 0, jitterMs, freezes: v.freezeCount || 0 }));
  }
  setInterval(() => sendFeedback().catch(() => {}), 1000);

  function nextQuality() {
    qualityMode = QUALITY_ORDER[(QUALITY_ORDER.indexOf(qualityMode) + 1) % QUALITY_ORDER.length];
    bridge.send({ type: 'quality', mode: qualityMode });
    showHint(`Quality: ${QUALITY_NAMES[qualityMode]} (for this stream; the default is in Settings)`);
  }

  // ---------- keyboard and mouse ----------
  //
  // Click the picture to control the game: the mouse is locked to this window
  // and keys go to the host. Ctrl+Alt+Shift+Z gives them back. Mouse moves go
  // on the 'input' channel (may be lost), everything else on 'input-keys'.

  const channels = {};
  let captured = false;
  let absolute = false; // the host's pointer follows this one, instead of locking it
  let desktop = false;  // a whole desktop (Remote Desktop), not a game
  const held = new Set();        // KeyboardEvent.code of keys sent down
  const heldButtons = new Set(); // mouse buttons sent down
  let wheelY = 0;
  let wheelX = 0;
  const BUTTONS = { 0: 0, 1: 2, 2: 1, 3: 3, 4: 4 }; // DOM order -> left, right, middle, back, forward

  const canControl = () => Boolean(channels['input-keys'] && channels['input-keys'].readyState === 'open');

  function sendOn(label, event) {
    const channel = channels[label];
    if (channel && channel.readyState === 'open') channel.send(JSON.stringify(event));
  }
  const sendKey = event => sendOn('input-keys', event);

  function controlHint() {
    if (!canControl()) return 'Double-click or F11: full screen · Ctrl+Alt+Shift+S: stats · Ctrl+Alt+Shift+Q: quality · Ctrl+Alt+Shift+M: mute · Close the window to stop';
    if (captured) return `Ctrl+Alt+Shift+Z: let go of the mouse and keyboard · Ctrl+Alt+Shift+X: ${absolute ? 'locked' : 'free'} mouse · F11: full screen`;
    return `Click the picture to ${desktop ? 'take control' : 'play'} · Double-click or F11: full screen · Ctrl+Alt+Shift+S: stats · Ctrl+Alt+Shift+M: mute`;
  }

  function attachChannel(channel) {
    channels[channel.label] = channel;
    channel.onopen = () => showHint(controlHint());
    channel.onclose = () => { if (captured) release(); };
  }

  function lockPointer() {
    try {
      const p = video.requestPointerLock({ unadjustedMovement: true }); // raw mouse, no acceleration twice
      if (p && p.catch) p.catch(() => { try { video.requestPointerLock(); } catch { /* not allowed now */ } });
    } catch {
      video.requestPointerLock();
    }
  }

  function capture() {
    if (captured || ended || !canControl()) return;
    captured = true;
    if (!absolute) lockPointer();
    if (document.fullscreenElement && navigator.keyboard) navigator.keyboard.lock().catch(() => {});
    document.body.classList.add('captured');
    showHint(controlHint());
  }

  function releaseHeld() {
    if (held.size || heldButtons.size) sendKey({ t: 'r' });
    held.clear();
    heldButtons.clear();
  }

  function release() {
    if (!captured) return;
    captured = false;
    sendKey({ t: 'r' });
    held.clear();
    heldButtons.clear();
    if (document.pointerLockElement) document.exitPointerLock();
    if (navigator.keyboard) navigator.keyboard.unlock();
    document.body.classList.remove('captured');
    if (!ended) showHint(controlHint());
  }

  function toggleAbsolute() {
    absolute = !absolute;
    if (!captured) return;
    if (absolute && document.pointerLockElement) document.exitPointerLock();
    else if (!absolute) lockPointer();
    showHint(controlHint());
  }

  document.addEventListener('pointerlockchange', () => {
    // Lost the lock (Esc held, Alt+Tab, another window): stop sending.
    if (!document.pointerLockElement && captured && !absolute) release();
  });
  window.addEventListener('blur', () => { if (captured) release(); else releaseHeld(); });
  document.addEventListener('fullscreenchange', () => {
    if (!navigator.keyboard) return;
    if (document.fullscreenElement && captured) navigator.keyboard.lock().catch(() => {});
    else navigator.keyboard.unlock();
  });

  /** Where the pointer is on the picture, 0-65535 each way (the video is letterboxed). */
  function pictureSpot(e) {
    const r = video.getBoundingClientRect();
    const vw = video.videoWidth || r.width;
    const vh = video.videoHeight || r.height;
    const scale = Math.min(r.width / vw, r.height / vh);
    const w = vw * scale;
    const h = vh * scale;
    const x = (e.clientX - r.left - (r.width - w) / 2) / w;
    const y = (e.clientY - r.top - (r.height - h) / 2) / h;
    const clamp = v => Math.max(0, Math.min(65535, Math.round(v * 65535)));
    return { x: clamp(x), y: clamp(y) };
  }

  video.addEventListener('mousemove', (e) => {
    if (!captured) return;
    if (absolute) sendOn('input', { t: 'a', ...pictureSpot(e) });
    else if (document.pointerLockElement === video && (e.movementX || e.movementY)) {
      sendOn('input', { t: 'm', x: e.movementX, y: e.movementY });
    }
  });

  video.addEventListener('mousedown', (e) => {
    e.preventDefault();
    if (!captured) {
      if (e.button === 0) capture(); // this click only takes control
      return;
    }
    if (absolute) sendOn('input-keys', { t: 'a', ...pictureSpot(e) });
    if (e.button in BUTTONS) {
      heldButtons.add(e.button);
      sendKey({ t: 'b', b: BUTTONS[e.button], d: 1 });
    }
  });
  window.addEventListener('mouseup', (e) => {
    if (!heldButtons.delete(e.button)) return; // e.g. the click that took control
    e.preventDefault();
    sendKey({ t: 'b', b: BUTTONS[e.button], d: 0 });
  });
  video.addEventListener('contextmenu', e => e.preventDefault());
  video.addEventListener('auxclick', e => e.preventDefault());

  video.addEventListener('wheel', (e) => {
    if (!captured) return;
    e.preventDefault();
    // 120 is one notch on Windows; Chromium reports a notch as 100 pixels (or 3 lines).
    const unit = e.deltaMode === 1 ? 40 : e.deltaMode === 2 ? 800 : 1.2;
    wheelY += -e.deltaY * unit;
    wheelX += e.deltaX * unit;
    const y = Math.trunc(wheelY);
    const x = Math.trunc(wheelX);
    wheelY -= y;
    wheelX -= x;
    if (x || y) sendKey({ t: 'w', y, x });
  }, { passive: false });

  // ---------- controllers ----------
  //
  // Each controller this PC sees (standard layout) becomes an Xbox 360
  // controller on the host. Its whole state goes on the 'input' channel when it
  // changes and every 100 ms anyway (a lost packet is soon made up for), with
  // a number so the host can drop states that arrive late. Only while this
  // window is in front, so a controller used in another program isn't sent.

  const PAD_BUTTONS = [ // standard Gamepad button index -> XUSB button
    [0, 0x1000], [1, 0x2000], [2, 0x4000], [3, 0x8000], // A B X Y
    [4, 0x0100], [5, 0x0200], [8, 0x0020], [9, 0x0010], // LB RB Back Start
    [10, 0x0040], [11, 0x0080], [12, 0x0001], [13, 0x0002], [14, 0x0004], [15, 0x0008], [16, 0x0400], // sticks, d-pad, guide
  ];
  const pads = new Map(); // gamepad index (0-3) -> { key, sentAt }
  let padSeq = 0;
  let padNoticeShown = false;

  const axis = v => Math.max(-32768, Math.min(32767, Math.round((v || 0) * 32767)));
  const trigger = b => Math.round(Math.max(0, Math.min(1, b ? b.value : 0)) * 255);

  function padState(gp) {
    let b = 0;
    for (const [i, bit] of PAD_BUTTONS) if (gp.buttons[i] && gp.buttons[i].pressed) b |= bit;
    return {
      b,
      lt: trigger(gp.buttons[6]),
      rt: trigger(gp.buttons[7]),
      lx: axis(gp.axes[0]),
      ly: axis(-gp.axes[1]), // up is negative on the web, positive on Xbox
      rx: axis(gp.axes[2]),
      ry: axis(-gp.axes[3]),
    };
  }

  const NEUTRAL = { b: 0, lt: 0, rt: 0, lx: 0, ly: 0, rx: 0, ry: 0 };

  function sendPad(i, state) {
    padSeq += 1;
    sendOn('input', { t: 'g', i, s: padSeq, ...state });
  }

  function pollPads() {
    if (!canControl() || ended) return;
    const now = performance.now();
    const focused = document.hasFocus();
    const seen = new Set();
    for (const gp of navigator.getGamepads()) {
      if (!gp || !gp.connected || gp.index > 3 || gp.mapping !== 'standard') continue;
      seen.add(gp.index);
      const state = focused ? padState(gp) : NEUTRAL;
      const key = JSON.stringify(state);
      const last = pads.get(gp.index);
      if (!last && !focused) continue;
      if (!last && !padNoticeShown) {
        padNoticeShown = true;
        showHint(`Controller found: it plays as an Xbox controller on the other PC · ${controlHint()}`);
      }
      if (!last || last.key !== key || now - last.sentAt > 100) {
        sendPad(gp.index, state);
        pads.set(gp.index, { key, sentAt: now });
      }
    }
    for (const i of [...pads.keys()]) {
      if (seen.has(i)) continue;
      sendKey({ t: 'gx', i }); // unplugged here: unplug it there too
      pads.delete(i);
    }
  }

  setInterval(pollPads, 8);

  // A click on "the game isn't in front": the host brings the game back (input-helper.cs).
  statusEl.addEventListener('click', () => {
    if (!paused || !canControl()) return;
    sendKey({ t: 'b', b: 0, d: 1 });
    sendKey({ t: 'b', b: 0, d: 0 });
  });

  // ---------- keys ----------

  function toggleFullscreen() {
    if (document.fullscreenElement) document.exitFullscreen();
    else document.documentElement.requestFullscreen().catch(() => {});
  }

  video.addEventListener('dblclick', () => { if (!captured) toggleFullscreen(); });

  /** This window's own shortcuts: never sent to the host. */
  function shortcut(e) {
    if (e.code === 'F11') return toggleFullscreen;
    if (!(e.ctrlKey && e.altKey && e.shiftKey)) return null;
    switch (e.code) {
      case 'KeyZ': return release;
      case 'KeyX': return toggleAbsolute;
      case 'KeyS': return () => { statsEl.hidden = !statsEl.hidden; updateStats().catch(() => {}); };
      case 'KeyM': return () => { audio.muted = !audio.muted; };
      case 'KeyQ': return nextQuality;
      default: return null;
    }
  }

  window.addEventListener('keydown', (e) => {
    const action = shortcut(e);
    if (action) {
      e.preventDefault();
      if (!e.repeat) action();
      return;
    }
    if (!captured) return;
    e.preventDefault();
    held.add(e.code);
    sendKey({ t: 'k', c: e.code, d: 1 }); // repeats too, as a real keyboard does
  });
  window.addEventListener('keyup', (e) => {
    if (!captured && !held.has(e.code)) return;
    e.preventDefault();
    if (held.delete(e.code)) sendKey({ t: 'k', c: e.code, d: 0 });
  });

  bridge.send({ type: 'ready' });
})();
