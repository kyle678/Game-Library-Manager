// ===================================
// Phone Streaming: the stream on the phone. The PC's capture window
// (_streaming/capture.js) sends the offer, ICE candidates, stats and notices
// as events (long poll); this page answers with POST /api/stream/signal.
// Video plays muted in <video>, sound in its own <audio> (so waiting for one
// never holds the other back). A controller paired to the phone is read with
// the Gamepad API and sent as the same { t: 'g' } states Game Streaming's
// player sends; the PC turns it into an Xbox 360 controller (ViGEmBus).
// ===================================
window.PhonePlayer = (deps) => {
  const $ = id => document.getElementById(id);
  const video = $('video');
  const audio = $('audio');
  const statusEl = $('streamStatus');
  const statsEl = $('stats');
  const hintEl = $('hint');
  const soundBtn = $('soundBtn');
  const backBtn = $('streamBack');

  let pc = null;
  let sessionId = null;
  let game = null;
  let active = false;     // a stream is open in this view
  let ended = true;       // the stream is over (the view may still show why)
  let pending = [];       // events that arrived before the start request answered
  let paused = false;
  let firstFrame = false;
  let hostStats = null;
  let channels = {};
  let outbox = [];
  let outboxTimer = null;

  // ---------- status and hints ----------

  function status(text, { error = false, clickable = false } = {}) {
    statusEl.textContent = text;
    statusEl.hidden = !text;
    statusEl.classList.toggle('error', error);
    statusEl.classList.toggle('clickable', clickable);
  }

  let hintTimer = null;
  function hint(text, ms = 5000) {
    hintEl.textContent = text;
    hintEl.hidden = false;
    clearTimeout(hintTimer);
    hintTimer = setTimeout(() => { hintEl.hidden = true; }, ms);
  }

  // ---------- signaling ----------

  function sendSignal(msg) {
    outbox.push(msg);
    clearTimeout(outboxTimer);
    // Candidates come in bursts: one request for each burst.
    outboxTimer = setTimeout(flushSignals, msg.type === 'answer' ? 0 : 30);
  }

  function flushSignals() {
    if (!sessionId || !outbox.length) return;
    const msgs = outbox.splice(0, 50);
    deps.api('POST', '/api/stream/signal', { sessionId, msgs }).catch(() => {});
    if (outbox.length) flushSignals();
  }

  async function onOffer(msg) {
    if (pc) pc.close();
    pc = new RTCPeerConnection({ iceServers: [] });
    pc.ontrack = (e) => {
      // Lowest latency: play frames as soon as they arrive.
      if ('playoutDelayHint' in e.receiver) e.receiver.playoutDelayHint = 0;
      if ('jitterBufferTarget' in e.receiver) e.receiver.jitterBufferTarget = 0;
      const target = e.track.kind === 'audio' ? audio : video;
      target.srcObject = new MediaStream([e.track]);
      if (target === audio) playSound();
      else video.play().catch(() => {});
    };
    pc.ondatachannel = (e) => {
      const ch = e.channel;
      channels[ch.label] = ch;
      ch.onopen = () => startPadPolling();
      ch.onclose = () => { if (channels[ch.label] === ch) delete channels[ch.label]; };
    };
    pc.onicecandidate = (e) => {
      if (e.candidate) sendSignal({ type: 'candidate', candidate: e.candidate.toJSON() });
    };
    pc.onconnectionstatechange = () => {
      if (!pc) return;
      const state = pc.connectionState;
      if (state === 'connecting') status('Connecting…');
      else if (state === 'connected' && !firstFrame && !paused) status('Waiting for the picture…');
      else if (state === 'disconnected') status('Connection interrupted, waiting…');
      else if (state === 'failed') status('The connection failed. The PC\'s firewall may be blocking it.', { error: true });
    };
    await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
    await pc.setLocalDescription(await pc.createAnswer());
    sendSignal({ type: 'answer', sdp: pc.localDescription.sdp });
  }

  /** An event for the stream: 'signal' { sessionId, msg } or 'stream-ended' { sessionId, reason }. */
  async function onEvent(type, payload) {
    if (!active || !payload) return;
    if (!sessionId) {
      pending.push([type, payload]);
      return;
    }
    if (payload.sessionId !== sessionId) return;
    if (type === 'stream-ended') {
      end(String(payload.reason || 'The PC stopped the stream'));
      return;
    }
    const msg = payload.msg;
    if (!msg || typeof msg !== 'object' || ended) return;
    try {
      switch (msg.type) {
        case 'offer': await onOffer(msg); break;
        case 'candidate': if (pc && msg.candidate) await pc.addIceCandidate(msg.candidate); break;
        case 'stats': hostStats = msg; break;
        case 'notice': hint(String(msg.text || ''), 8000); break;
        case 'paused':
          paused = msg.paused !== false;
          if (!paused) status(firstFrame ? '' : 'Waiting for the picture…');
          else if (msg.starting) status(`Starting ${game.name} on the PC…`);
          else status('The game isn\'t in front on the PC, so the picture is hidden.\nTap here to bring it back.', { clickable: true });
          break;
        default: break;
      }
    } catch (err) {
      status(`Error: ${err.message}`, { error: true });
    }
  }

  // ---------- sound ----------

  // Browsers only start sound after a tap. The Play tap usually counts; if it
  // didn't (iPhone), a "Tap for sound" button asks for one more.
  function playSound() {
    audio.play().then(() => { soundBtn.hidden = true; }).catch(() => { if (audio.srcObject) soundBtn.hidden = false; });
  }
  soundBtn.addEventListener('click', playSound);

  // ---------- start and end ----------

  async function start(g) {
    if (active) return;
    game = g;
    active = true;
    ended = false;
    sessionId = null;
    pending = [];
    paused = false;
    firstFrame = false;
    hostStats = null;
    channels = {};
    outbox = [];
    backBtn.hidden = true;
    soundBtn.hidden = true;
    statsEl.hidden = localStorage.getItem('glm-phone-stats') !== '1';
    status(`Asking the PC to start ${g.name}…`);
    // Unlock playback while this tap counts as one (Safari needs it).
    video.play().catch(() => {});
    audio.play().catch(() => {});
    try {
      const cid = await deps.cid();
      const prefs = deps.prefs();
      const result = await deps.api('POST', '/api/stream/start', {
        cid, gameId: g.id, quality: prefs.quality, fps: prefs.fps, priority: prefs.priority,
      });
      if (!active) {
        deps.api('POST', '/api/stream/stop', { sessionId: result.sessionId }).catch(() => {});
        return;
      }
      sessionId = result.sessionId;
      status('Connecting…');
      for (const [type, payload] of pending.splice(0)) await onEvent(type, payload);
      flushSignals();
    } catch (err) {
      end(err.message);
    }
  }

  function cleanup() {
    stopPadPolling();
    if (pc) pc.close();
    pc = null;
    channels = {};
    video.srcObject = null;
    audio.srcObject = null;
    soundBtn.hidden = true;
  }

  function end(reason) {
    if (ended && !active) return;
    ended = true;
    cleanup();
    sessionId = null;
    status(reason, { error: true });
    statsEl.hidden = true;
    backBtn.hidden = false;
    closeMenu();
  }

  /** Leave the stream (the game keeps running unless closeGame). */
  function leave({ closeGame = false } = {}) {
    if (sessionId) deps.api('POST', '/api/stream/stop', { sessionId, closeGame }).catch(() => {});
    active = false;
    ended = true;
    sessionId = null;
    cleanup();
    closeMenu();
    status('');
    deps.onExit();
  }

  backBtn.addEventListener('click', () => leave());

  // A tap on "the game isn't in front": the PC brings the game back (input-helper.cs).
  statusEl.addEventListener('click', () => {
    if (paused && !ended) sendOn('input-keys', { t: 'front' });
  });

  video.addEventListener('playing', () => {
    firstFrame = true;
    if (!paused) status('');
    if (!padSeen) hint('Pair a controller with this phone and press a button on it to play · tap ☰ for the menu');
  });

  // ---------- stats and feedback to the PC ----------
  //
  // One getStats() a second: what this phone sees goes to the PC, which lowers
  // the quality when the picture buffers, freezes or loses frames (adapt.js).

  let fbLast = null;
  let statsLast = null;
  async function everySecond() {
    if (!pc || ended) return;
    const report = await pc.getStats();
    let v = null;
    let pair = null;
    report.forEach((s) => {
      if (s.type === 'inbound-rtp' && s.kind === 'video') v = s;
      if (s.type === 'candidate-pair' && s.nominated && s.state === 'succeeded') pair = s;
    });
    if (!v) return;
    let jitterMs = 0;
    if (fbLast) {
      const emitted = (v.jitterBufferEmittedCount || 0) - (fbLast.jitterBufferEmittedCount || 0);
      if (emitted > 0) jitterMs = Math.round((((v.jitterBufferDelay || 0) - (fbLast.jitterBufferDelay || 0)) / emitted) * 1000);
    }
    fbLast = v;
    const fb = channels.feedback;
    if (fb && fb.readyState === 'open') fb.send(JSON.stringify({ fps: v.framesPerSecond || 0, jitterMs, freezes: v.freezeCount || 0 }));
    if (!statsEl.hidden) {
      let kbps = 0;
      if (statsLast) kbps = Math.round(((v.bytesReceived - statsLast.bytesReceived) * 8) / (v.timestamp - statsLast.timestamp));
      statsLast = v;
      const codec = v.codecId && report.get(v.codecId);
      const lines = [
        `${v.frameWidth || 0}×${v.frameHeight || 0}  ${Math.round(v.framesPerSecond || 0)} fps  ${(kbps / 1000).toFixed(1)} Mbit/s  ${codec ? codec.mimeType.replace('video/', '') : ''}`,
        `buffer ${jitterMs} ms  lost ${v.packetsLost || 0}  dropped ${v.framesDropped || 0}  freezes ${v.freezeCount || 0}`,
      ];
      if (pair && typeof pair.currentRoundTripTime === 'number') lines.push(`round trip ${Math.round(pair.currentRoundTripTime * 1000)} ms`);
      if (hostStats && hostStats.quality) {
        const q = hostStats.quality;
        lines.push(`PC sends ${hostStats.width}×${hostStats.height} ${Math.round(hostStats.fps)} fps · ${q.mode}${q.mode === 'auto' && q.reason ? ` (${q.reason})` : ''}`);
      }
      statsEl.textContent = lines.join('\n');
    }
  }
  setInterval(() => everySecond().catch(() => {}), 1000);

  function toggleStats() {
    statsEl.hidden = !statsEl.hidden;
    localStorage.setItem('glm-phone-stats', statsEl.hidden ? '0' : '1');
  }

  // ---------- controller ----------
  //
  // Each controller (standard layout) becomes an Xbox 360 controller on the
  // PC. Its whole state goes on the 'input' channel when it changes and every
  // 100 ms anyway, numbered so the PC drops late ones. Share + Options (Back +
  // Start) held for a second opens the menu instead.

  const PAD_BUTTONS = [ // standard Gamepad button index -> XUSB button
    [0, 0x1000], [1, 0x2000], [2, 0x4000], [3, 0x8000], // A B X Y (Cross Circle Square Triangle)
    [4, 0x0100], [5, 0x0200], [8, 0x0020], [9, 0x0010], // LB RB Back Start (L1 R1 Share Options)
    [10, 0x0040], [11, 0x0080], [12, 0x0001], [13, 0x0002], [14, 0x0004], [15, 0x0008], [16, 0x0400], // sticks, d-pad, guide (PS)
  ];
  const BACK_START = 0x0020 | 0x0010;
  const MENU_HOLD_MS = 1000;
  const NEUTRAL = { b: 0, lt: 0, rt: 0, lx: 0, ly: 0, rx: 0, ry: 0 };
  const pads = new Map(); // index -> { state, sentAt }
  let padSeq = 0;
  let padTimer = null;
  let padSeen = false;
  let comboSince = 0;
  let heldAfterMenu = 0; // buttons held when the menu closed stay out of the game until let go
  let noteHeld = false;   // the menu just closed: note what's held on the next poll

  const axis = v => Math.max(-32768, Math.min(32767, Math.round((v || 0) * 32767)));
  const trigger = b => Math.round(Math.max(0, Math.min(1, b ? b.value : 0)) * 255);
  const same = (a, b) => a.b === b.b && a.lt === b.lt && a.rt === b.rt && a.lx === b.lx && a.ly === b.ly && a.rx === b.rx && a.ry === b.ry;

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

  function sendOn(label, event) {
    const ch = channels[label];
    if (ch && ch.readyState === 'open') ch.send(JSON.stringify(event));
  }

  function pollPads() {
    const list = navigator.getGamepads ? [...navigator.getGamepads()].filter(gp => gp && gp.connected && gp.index <= 3) : [];
    const now = performance.now();
    const visible = document.visibilityState === 'visible';
    const seen = new Set();
    let combo = false;
    for (const gp of list) {
      if (gp.mapping !== 'standard') {
        if (!padSeen) hint('This controller isn\'t recognized by the browser as a standard controller, so it can\'t be used.', 8000);
        continue;
      }
      seen.add(gp.index);
      let state = visible ? padState(gp) : NEUTRAL;
      if (noteHeld) heldAfterMenu |= state.b;
      if (!padSeen && state.b) {
        padSeen = true;
        hint('Controller ready: it plays as an Xbox controller on the PC · hold Share + Options for the menu');
      }
      if ((state.b & BACK_START) === BACK_START) combo = true;
      if (menuOpen || combo) state = NEUTRAL;
      else if (heldAfterMenu) {
        heldAfterMenu &= state.b;
        state = { ...state, b: state.b & ~heldAfterMenu };
      }
      const last = pads.get(gp.index);
      if (!last && state.b === 0 && !state.lt && !state.rt && Math.abs(state.lx) < 8000 && Math.abs(state.ly) < 8000) continue; // not used yet
      if (!last || !same(last.state, state) || now - last.sentAt > 100) {
        padSeq += 1;
        sendOn('input', { t: 'g', i: gp.index, s: padSeq, ...state });
        pads.set(gp.index, { state, sentAt: now });
      }
    }
    noteHeld = false;
    if (combo && !menuOpen) {
      if (!comboSince) comboSince = now;
      else if (now - comboSince >= MENU_HOLD_MS) {
        comboSince = 0;
        openMenu();
      }
    } else if (!combo) comboSince = 0;
    for (const i of [...pads.keys()]) {
      if (seen.has(i)) continue;
      sendOn('input-keys', { t: 'gx', i }); // gone here: unplug it on the PC too
      pads.delete(i);
    }
  }

  function startPadPolling() {
    if (!padTimer && !ended) padTimer = setInterval(pollPads, 8);
  }
  function stopPadPolling() {
    clearInterval(padTimer);
    padTimer = null;
    for (const i of pads.keys()) sendOn('input-keys', { t: 'gx', i });
    pads.clear();
  }
  window.addEventListener('gamepadconnected', () => { if (active) startPadPolling(); });

  // ---------- menu (basic; fuller in a later version) ----------

  let menuOpen = false;
  const menuEl = $('streamMenu');
  function openMenu() {
    menuOpen = true;
    menuEl.hidden = false;
    $('menuStop').disabled = ended;
    $('menuStats').textContent = statsEl.hidden ? 'Show stats' : 'Hide stats';
  }
  function closeMenu() {
    if (!menuOpen) return;
    menuOpen = false;
    menuEl.hidden = true;
    noteHeld = true;
  }
  $('streamMenuBtn').addEventListener('click', () => (menuOpen ? closeMenu() : openMenu()));
  $('menuClose').addEventListener('click', closeMenu);
  $('menuStats').addEventListener('click', () => { toggleStats(); closeMenu(); });
  $('menuDisconnect').addEventListener('click', () => leave());
  $('menuStop').addEventListener('click', () => {
    if (confirm(`Close ${game ? game.name : 'the game'} on the PC? Unsaved progress may be lost.`)) leave({ closeGame: true });
  });

  return {
    start,
    onEvent,
    isActive: () => active,
    /** The page lost its connection to the PC (the PC ends the stream too). */
    lost: (reason) => { if (active && !ended) end(reason); },
  };
};
