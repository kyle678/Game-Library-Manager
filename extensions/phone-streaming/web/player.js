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
  let overlayKey = null;  // the PC's stats overlay shortcut (set there), or null: no menu item
  let pcFilled = false;   // the game's window was made to fill the PC's screen (Fill the screen)
  let pcFullKey = null;   // the game's full screen shortcut on the PC ('F11'): the menu presses it instead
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
      else if (state === 'failed') {
        // Over: the PC is told (it ends its side too), and Back then Play starts a new stream.
        if (sessionId) deps.api('POST', '/api/stream/stop', { sessionId }).catch(() => {});
        end(firstFrame
          ? 'The connection to the PC failed. Go back and play the game again to reconnect: it\'s still running there.'
          : 'The connection failed. The PC\'s firewall may be blocking it.');
      }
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
        case 'fill':
          pcFilled = msg.on === true;
          if (msg.key !== undefined) pcFullKey = typeof msg.key === 'string' && msg.key.length <= 40 ? msg.key : null;
          renderMenu();
          break;
        case 'paused':
          paused = msg.paused !== false;
          if (!paused) status(firstFrame ? '' : 'Waiting for the picture…');
          else if (msg.starting) status(`Starting ${game.name} on the PC…`);
          else if (msg.away) status('The game is on another screen of the PC, so the picture is hidden.\nTap here to move it back.', { clickable: true });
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
    pcFilled = false;
    pcFullKey = null;
    firstFrame = false;
    hostStats = null;
    channels = {};
    outbox = [];
    backBtn.hidden = true;
    soundBtn.hidden = true;
    statsEl.hidden = localStorage.getItem('glm-phone-stats') !== '1';
    enterFullscreen(); // must happen during the Play tap
    keepAwake();
    picture = { ...deps.prefs(g) };
    try {
      const sound = JSON.parse(localStorage.getItem('glm-phone-sound') || '{}') || {};
      if (Number.isFinite(sound.volume)) audio.volume = Math.max(0, Math.min(1, sound.volume));
      audio.muted = sound.muted === true;
    } catch { /* ignore */ }
    if (window.firstPad()) startPadPolling();
    status(`Asking the PC to start ${g.name}…`);
    // Unlock playback while this tap counts as one (Safari needs it).
    video.play().catch(() => {});
    audio.play().catch(() => {});
    try {
      // A launch can wait on the PC (a launcher updating, a message from Windows or the app).
      const slow = setTimeout(() => {
        if (active && !sessionId && !ended) status(`Still starting ${g.name}…
If the PC shows a message, it needs an answer there.`);
      }, 15000);
      const ask = async () => deps.api('POST', '/api/stream/start', {
        cid: await deps.cid(), gameId: g.id, quality: picture.quality, fps: picture.fps, priority: picture.priority,
      });
      let result;
      try {
        result = await ask();
      } catch (err) {
        // The page's connection to the PC ended meanwhile (the phone slept, the network changed):
        // open a new one and ask again.
        if (err.status !== 410 || !active) throw err;
        await deps.reconnect();
        result = await ask();
      }
      if (!active) {
        deps.api('POST', '/api/stream/stop', { sessionId: result.sessionId }).catch(() => {});
        return;
      }
      clearTimeout(slow);
      sessionId = result.sessionId;
      overlayKey = typeof result.overlayKey === 'string' && result.overlayKey ? result.overlayKey : null;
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
    letSleep();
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
    letSleep();
    exitFullscreen();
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
  // Each controller (standard layout) becomes a controller on the PC: a
  // DualShock 4 for a PS4 controller, an Xbox 360 controller for any other
  // (or either, as chosen in Phone Streaming's settings on the PC). Its whole
  // state goes on the 'input' channel, as an Xbox 360 controller's plus k:
  // 'ds4' and the touchpad click (tp) for a PS4 controller, when it changes
  // and every 100 ms anyway, numbered so the PC drops late ones. Share +
  // Options (Back + Start) held for a second opens the menu instead. The PS /
  // Guide button is never sent: on the PC it opens things outside the game.

  const PAD_BUTTONS = [ // standard Gamepad button index -> XUSB button
    [0, 0x1000], [1, 0x2000], [2, 0x4000], [3, 0x8000], // A B X Y (Cross Circle Square Triangle)
    [4, 0x0100], [5, 0x0200], [8, 0x0020], [9, 0x0010], // LB RB Back Start (L1 R1 Share Options)
    [10, 0x0040], [11, 0x0080], [12, 0x0001], [13, 0x0002], [14, 0x0004], [15, 0x0008], // sticks (L3 R3), d-pad
  ]; // 16, Guide / PS: never sent
  const TOUCHPAD = 17; // a PS4 controller's touchpad click, where the browser has it
  const NEUTRAL = { b: 0, lt: 0, rt: 0, lx: 0, ly: 0, rx: 0, ry: 0, tp: 0 };
  const BACK_START = 0x0020 | 0x0010;
  const MENU_HOLD_MS = 1000;
  const pads = new Map(); // index -> { state, sentAt }
  let padSeq = 0;
  let padTimer = null;
  let padSeen = false;
  let comboSince = 0;
  let heldAfterMenu = 0; // buttons held when the menu closed stay out of the game until let go
  let noteHeld = false;   // the menu just closed: note what's held on the next poll

  const axis = v => Math.max(-32768, Math.min(32767, Math.round((v || 0) * 32767)));
  const trigger = b => Math.round(Math.max(0, Math.min(1, b ? b.value : 0)) * 255);
  const same = (a, b) => a.b === b.b && a.lt === b.lt && a.rt === b.rt && a.lx === b.lx && a.ly === b.ly && a.rx === b.rx && a.ry === b.ry && a.tp === b.tp;

  /**
   * A PS4 controller (DualShock 4), from Gamepad.id. Chrome: "Wireless Controller
   * (STANDARD GAMEPAD Vendor: 054c Product: 09cc)"; Firefox: "054c-09cc-Wireless
   * Controller"; Android may give only the name, "Wireless Controller" (a DS4's own
   * name). Sony 054c with product 05c4 (v1), 09cc (v2) or 0ba0 (USB wireless adapter).
   */
  const DS4_PRODUCTS = new Set(['05c4', '09cc', '0ba0']);
  function isDs4(gp) {
    const id = String(gp.id || '').toLowerCase();
    const m = /vendor:\s*([0-9a-f]{4}).*product:\s*([0-9a-f]{4})/.exec(id) || /^([0-9a-f]{1,4})-([0-9a-f]{1,4})-/.exec(id);
    if (m) return m[1].padStart(4, '0') === '054c' && DS4_PRODUCTS.has(m[2].padStart(4, '0'));
    return /^(wireless controller|dualshock ?4)\b/.test(id.trim());
  }

  function padState(gp) {
    let b = 0;
    for (const [i, bit] of PAD_BUTTONS) if (gp.buttons[i] && gp.buttons[i].pressed) b |= bit;
    const ds4 = isDs4(gp);
    return {
      ...(ds4 ? { k: 'ds4' } : null),
      tp: ds4 && gp.buttons[TOUCHPAD] && gp.buttons[TOUCHPAD].pressed ? 1 : 0,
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

  // ---------- taps ----------
  //
  // A short tap on the picture is a click at that spot on the PC, for what a
  // controller can't press (a launcher's Play button). The PC clicks only if
  // the spot is on the game's own window; anywhere else does nothing.

  const TAP_MOVE_PX = 12;
  const TAP_MS = 500;
  let touch = null;

  /** Where on the PC's screen a point of the page is (0-65535 each way), or null if off the picture. */
  function pictureAt(clientX, clientY) {
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    if (!vw || !vh) return null;
    const r = video.getBoundingClientRect();
    const scale = Math.min(r.width / vw, r.height / vh); // object-fit: contain
    const w = vw * scale;
    const h = vh * scale;
    const fx = (clientX - (r.left + (r.width - w) / 2)) / w;
    const fy = (clientY - (r.top + (r.height - h) / 2)) / h;
    if (fx < 0 || fx > 1 || fy < 0 || fy > 1) return null;
    return { x: Math.round(fx * 65535), y: Math.round(fy * 65535) };
  }

  video.addEventListener('pointerdown', (e) => {
    touch = e.isPrimary ? { id: e.pointerId, x: e.clientX, y: e.clientY, at: performance.now() } : null;
  });
  video.addEventListener('pointercancel', () => { touch = null; });
  video.addEventListener('pointerup', (e) => {
    const t = touch;
    touch = null;
    if (!t || t.id !== e.pointerId || !active || ended || paused || menuOpen) return;
    if (Math.hypot(e.clientX - t.x, e.clientY - t.y) > TAP_MOVE_PX || performance.now() - t.at > TAP_MS) return;
    const at = pictureAt(e.clientX, e.clientY);
    if (at) sendOn('input-keys', { t: 'tap', x: at.x, y: at.y });
  });

  function pollPads() {
    const list = navigator.getGamepads ? [...navigator.getGamepads()].filter(gp => gp && gp.connected && gp.index <= 3) : [];
    const now = performance.now();
    const visible = document.visibilityState === 'visible';
    const seen = new Set();
    let combo = false;
    if (menuOpen) {
      const gp = window.firstPad();
      if (gp && visible) menuPad(nav.poll(gp, now));
    }
    for (const gp of list) {
      if (gp.mapping !== 'standard') {
        if (!padSeen) hint('This controller isn\'t recognized by the browser as a standard controller, so it can\'t be used.', 8000);
        continue;
      }
      seen.add(gp.index);
      const rest = isDs4(gp) ? { ...NEUTRAL, k: 'ds4' } : NEUTRAL; // still a DS4: the PC keeps it one
      let state = visible ? padState(gp) : rest;
      if (noteHeld) heldAfterMenu |= state.b;
      if (!padSeen && state.b) {
        padSeen = true;
        hint(`Controller ready: it plays as ${isDs4(gp) ? 'a DualShock 4' : 'an Xbox controller'} on the PC · hold Share + Options for the menu`);
      }
      if ((state.b & BACK_START) === BACK_START) combo = true;
      if (menuOpen || combo) state = rest;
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
        if (!padSeen) padSeen = true;
      }
    } else if (!combo) comboSince = 0;
    for (const i of [...pads.keys()]) {
      if (seen.has(i)) continue;
      sendOn('input-keys', { t: 'gx', i }); // gone here: unplug it on the PC too
      pads.delete(i);
    }
  }

  function startPadPolling() {
    if (!padTimer && active && !ended) padTimer = setInterval(pollPads, 8);
  }
  function stopPadPolling() {
    clearInterval(padTimer);
    padTimer = null;
    for (const i of pads.keys()) sendOn('input-keys', { t: 'gx', i });
    pads.clear();
  }
  window.addEventListener('gamepadconnected', () => { if (active) startPadPolling(); });

  // ---------- menu ----------
  //
  // ☰ or Share + Options held for a second. Rows are tapped, or chosen with
  // the d-pad / left stick (up and down), changed with left and right, pressed
  // with Cross and closed with Circle or Options. The controller is resting on
  // the PC meanwhile, and buttons still held when it closes stay out of the
  // game until they're let go.

  const QUALITY = [['auto', 'Automatic'], ['high', 'High (1080p)'], ['medium', 'Medium (720p)'], ['low', 'Low (540p)']];
  const FPS = [[30, '30 fps'], [60, '60 fps'], [120, '120 fps']];
  const PRIORITY = [['latency', 'Fast'], ['balanced', 'Balanced'], ['quality', 'Sharp']];
  const nav = window.PadNav();
  let menuOpen = false;
  let menuIndex = 0;
  let stopArmedUntil = 0;
  let picture = { quality: 'auto', fps: 60, priority: 'balanced' };
  const menuEl = $('streamMenu');
  const menuBody = $('streamMenuBody');
  // iPhones ignore audio.volume (only the phone's own buttons change it).
  const volumeWorks = (() => { const a = document.createElement('audio'); a.volume = 0.5; return a.volume === 0.5; })();

  const cycle = (list, value, dir) => list[(list.findIndex(([v]) => v === value) + dir + list.length) % list.length][0];
  const label = (list, value) => (list.find(([v]) => v === value) || list[0])[1];

  function sendPicture() {
    if (sessionId) {
      deps.api('POST', '/api/stream/quality', { sessionId, mode: picture.quality, fps: picture.fps, priority: picture.priority })
        .catch(err => hint(`Could not change the picture: ${err.message}`));
    }
  }

  function savePrefs(patch) {
    try {
      const p = JSON.parse(localStorage.getItem('glm-phone-sound') || '{}') || {};
      localStorage.setItem('glm-phone-sound', JSON.stringify({ ...p, ...patch }));
    } catch { /* private mode */ }
  }

  function rows() {
    const list = [
      { id: 'quality', text: 'Quality', value: label(QUALITY, picture.quality), change: (d) => { picture.quality = cycle(QUALITY, picture.quality, d); sendPicture(); } },
      { id: 'fps', text: 'Frame rate', value: label(FPS, picture.fps), change: (d) => { picture.fps = cycle(FPS, picture.fps, d); sendPicture(); } },
    ];
    if (picture.quality === 'auto') {
      list.push({ id: 'priority', text: 'Automatic aims for', value: label(PRIORITY, picture.priority), change: (d) => { picture.priority = cycle(PRIORITY, picture.priority, d); sendPicture(); } });
    }
    list.push({ id: 'save', text: 'Save as my defaults', action: () => { deps.savePicture(picture); hint('Saved: new streams start with these picture settings'); } });
    if (volumeWorks) {
      list.push({ id: 'volume', text: 'Volume', value: `${Math.round(audio.volume * 100)} %`, change: (d) => {
        audio.volume = Math.max(0, Math.min(1, Math.round(audio.volume * 10 + d) / 10));
        savePrefs({ volume: audio.volume });
      } });
    }
    list.push({ id: 'mute', text: 'Sound', value: audio.muted ? 'Off' : 'On', change: () => { audio.muted = !audio.muted; savePrefs({ muted: audio.muted }); } });
    list.push({ id: 'stats', text: 'Stats', value: statsEl.hidden ? 'Hidden' : 'Shown', change: toggleStats });
    if (overlayKey && sessionId && !ended) {
      list.push({ id: 'pc-overlay', text: `PC stats overlay (${overlayKey})`, note: 'Shows or hides it on the PC, as pressing the shortcut there does', action: pressOverlayKey });
    }
    if (sessionId && !ended) {
      // The game's full screen shortcut pressed on the PC (F11 when none is set there), and its window
      // there made to fill the screen or put back. The PC picks the keys and the window.
      if (pcFullKey) list.push({ id: 'pc-key', text: `Full screen on the PC (${pcFullKey})`, note: `Presses ${pcFullKey} for the game on the PC, as pressing it there does`, action: () => toggleFill('key') });
      else list.push({ id: 'pc-key', text: 'Send F11 to the game', note: 'Presses F11 for the game on the PC, for games that use it for full screen', action: () => toggleFill('key') });
      if (pcFilled) list.push({ id: 'pc-fill', text: 'Restore window', note: 'Puts the game’s window on the PC back as it was', action: () => toggleFill('fill') });
      else if (!pcFullKey) list.push({ id: 'pc-fill', text: 'Fill the screen', note: 'For a game in a window on the PC (such as an emulator)', action: () => toggleFill('fill') });
    }
    if (fullscreenSupported()) {
      list.push({ id: 'fullscreen', text: 'Full screen', value: isFullscreen() ? 'On' : 'Off', change: () => (isFullscreen() ? exitFullscreen() : enterFullscreen()) });
    }
    list.push({ id: 'disconnect', text: 'Disconnect', note: 'The game keeps running on the PC', action: () => leave() });
    if (!ended) {
      list.push({
        id: 'stop',
        text: Date.now() < stopArmedUntil ? 'Press again to stop the game' : 'Stop the game',
        note: 'Closes it on the PC: unsaved progress may be lost',
        danger: true,
        action: () => {
          if (Date.now() < stopArmedUntil) leave({ closeGame: true });
          else {
            stopArmedUntil = Date.now() + 4000;
            setTimeout(renderMenu, 4100);
          }
        },
      });
    }
    list.push({ id: 'close', text: 'Back to the game', primary: true, action: closeMenu });
    return list;
  }

  /** Asks the PC to press its stats overlay shortcut (the PC decides which keys). */
  function pressOverlayKey() {
    if (!sessionId) return;
    deps.api('POST', '/api/stream/overlay-key', { sessionId })
      .then(() => hint(`Pressed ${overlayKey} on the PC`, 2500))
      .catch(err => hint(`Could not press ${overlayKey}: ${err.message}`));
  }

  /**
   * mode 'key': full screen on the PC (the game's shortcut, or F11); 'fill': Fill the screen /
   * Restore window. The PC picks the keys and the game's window, and says how it went.
   */
  function toggleFill(mode) {
    if (!sessionId) return;
    deps.api('POST', '/api/stream/fill', { sessionId, mode })
      .then((r) => {
        pcFilled = Boolean(r && r.filled);
        if (r && r.key !== undefined) pcFullKey = typeof r.key === 'string' && r.key.length <= 40 ? r.key : null;
        if (r && r.text) hint(String(r.text), 5000);
        renderMenu();
      })
      .catch(err => hint(`Could not change the game's window: ${err.message}`));
  }

  function renderMenu() {
    if (!menuOpen) return;
    const list = rows();
    menuIndex = Math.max(0, Math.min(list.length - 1, menuIndex));
    menuBody.textContent = '';
    const title = document.createElement('div');
    title.className = 'menu-title';
    title.textContent = game ? game.name : '';
    menuBody.append(title);
    list.forEach((row, i) => {
      const el = document.createElement('div');
      el.className = `menu-row${i === menuIndex ? ' selected' : ''}${row.danger ? ' menu-danger' : ''}${row.primary ? ' menu-primary' : ''}`;
      el.dataset.i = String(i);
      const text = document.createElement('div');
      text.className = 'menu-text';
      text.textContent = row.text;
      if (row.note) {
        const note = document.createElement('small');
        note.textContent = row.note;
        text.append(note);
      }
      el.append(text);
      if (row.change) {
        const choice = document.createElement('div');
        choice.className = 'menu-choice';
        const prev = document.createElement('button');
        prev.textContent = '‹';
        prev.dataset.dir = '-1';
        const value = document.createElement('span');
        value.textContent = row.value;
        const next = document.createElement('button');
        next.textContent = '›';
        next.dataset.dir = '1';
        choice.append(prev, value, next);
        el.append(choice);
      }
      menuBody.append(el);
    });
    const hintEl2 = document.createElement('div');
    hintEl2.className = 'menu-help';
    hintEl2.textContent = 'Controller: ↑↓ choose · ←→ change · ✕ select · ○ back';
    menuBody.append(hintEl2);
    const sel = menuBody.querySelector('.menu-row.selected');
    if (sel && sel.scrollIntoView) sel.scrollIntoView({ block: 'nearest' });
  }

  function activate(i, dir = 1) {
    const row = rows()[i];
    if (!row) return;
    menuIndex = i;
    if (row.change) row.change(dir);
    else if (row.action) row.action();
    renderMenu();
  }

  menuBody.addEventListener('click', (e) => {
    const rowEl = e.target.closest('.menu-row');
    if (!rowEl) return;
    const btn = e.target.closest('button[data-dir]');
    activate(Number(rowEl.dataset.i), btn ? Number(btn.dataset.dir) : 1);
  });
  menuEl.addEventListener('click', (e) => { if (e.target === menuEl) closeMenu(); });

  /** Controller presses while the menu is open. */
  function menuPad(p) {
    const count = rows().length;
    if (p.up) menuIndex = (menuIndex - 1 + count) % count;
    if (p.down) menuIndex = (menuIndex + 1) % count;
    if (p.up || p.down) renderMenu();
    const row = rows()[menuIndex];
    if ((p.left || p.right) && row && row.change) activate(menuIndex, p.left ? -1 : 1);
    if (p.a) activate(menuIndex, 1);
    if (p.b || p.start) closeMenu();
  }

  function openMenu() {
    if (menuOpen) return;
    menuOpen = true;
    menuIndex = rows().length - 1; // "Back to the game"
    menuEl.hidden = false;
    nav.reset(window.firstPad()); // the buttons that opened it don't count
    renderMenu();
  }
  function closeMenu() {
    if (!menuOpen) return;
    menuOpen = false;
    menuEl.hidden = true;
    stopArmedUntil = 0;
    noteHeld = true;
  }
  $('streamMenuBtn').addEventListener('click', () => (menuOpen ? closeMenu() : openMenu()));

  // ---------- full screen, landscape, screen kept on ----------
  //
  // Android: the page goes full screen and turns to landscape when the stream
  // starts (it has to be asked during the Play tap). iPhone: Safari only
  // lets a page fill the screen from the home screen (Add to Home Screen),
  // so it shows "turn your phone sideways" instead. The screen is kept on
  // (Screen Wake Lock, iOS 16.4 and later) while a stream is open.

  const root = document.documentElement;
  const fullscreenSupported = () => Boolean(root.requestFullscreen || root.webkitRequestFullscreen);
  const isFullscreen = () => Boolean(document.fullscreenElement || document.webkitFullscreenElement);

  function enterFullscreen() {
    try {
      const req = root.requestFullscreen ? root.requestFullscreen({ navigationUI: 'hide' }) : root.webkitRequestFullscreen();
      Promise.resolve(req).then(() => {
        if (screen.orientation && screen.orientation.lock) screen.orientation.lock('landscape').catch(() => {});
      }).catch(() => {});
    } catch { /* not allowed here */ }
  }
  function exitFullscreen() {
    if (!isFullscreen()) return;
    if (screen.orientation && screen.orientation.unlock) { try { screen.orientation.unlock(); } catch { /* ignore */ } }
    (document.exitFullscreen ? document.exitFullscreen() : document.webkitExitFullscreen && document.webkitExitFullscreen());
  }
  document.addEventListener('fullscreenchange', () => renderMenu());

  let wakeLock = null;
  async function keepAwake() {
    if (!active || wakeLock || !('wakeLock' in navigator) || document.visibilityState !== 'visible') return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch { wakeLock = null; }
  }
  function letSleep() {
    if (wakeLock) wakeLock.release().catch(() => {});
    wakeLock = null;
  }
  // The lock is dropped when the page is hidden: take it again when it's back.
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') keepAwake(); });

  return {
    start,
    onEvent,
    isActive: () => active,
    /** Over, showing why (the controller can then go back to the library). */
    isEnded: () => active && ended,
    back: () => leave(),
    /** The page lost its connection to the PC (the PC ends the stream too). */
    lost: (reason) => { if (active && !ended) end(reason); },
  };
};
