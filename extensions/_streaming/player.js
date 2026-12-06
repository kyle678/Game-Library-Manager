// ===================================
// Game Streaming, client stream window: plays the host's video and sound,
// with a stats overlay and a menu, and sends this PC's keyboard, mouse and
// controllers to the host. Signaling goes through main.js (window.gsBridge).
// ===================================
(() => {
  const bridge = window.gsBridge;
  const $ = id => document.getElementById(id);
  const video = $('video');
  const audio = $('audio');
  const statusEl = $('status');
  const hintEl = $('hint');
  const statsEl = $('stats');
  const menuEl = $('menu');
  const menuBtn = $('menuBtn');

  let pc = null;
  let ended = false;
  let hostStats = null;
  let hostState = null;
  let last = null;
  let firstFrameShown = false;
  let hostName = 'the host';
  let streamTitle = '';
  let canStopGame = false;
  let hostFilled = false; // the game's window was made to fill the host's screen (Fill the screen)
  let hostFullKey = null; // the game's full screen shortcut on the host ('F11'), null: none set (the menu sends F11)
  // Picture settings for this stream (the menu can save them as the defaults).
  const picture = { quality: 'auto', fps: 60, priority: 'balanced' };
  const QUALITY_NAMES = { auto: 'Automatic', high: 'High (1080p)', medium: 'Medium (720p)', low: 'Low (540p)' };
  const QUALITY_ORDER = ['auto', 'high', 'medium', 'low'];
  const PRIORITY_NAMES = { latency: 'lowest delay', balanced: 'balanced', quality: 'sharpest picture' };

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
      bridge.send({ type: 'pc-state', state }); // main.js: a failed connection ends the stream (Stream again reconnects)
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
    syncCursor();
    peekMenuButton();
  });

  // Hide this PC's pointer over a game only while playing (the mouse is
  // locked then, and the picture shows the host's pointer). Once control is
  // given back (Ctrl+Alt+Shift+Z, the menu, Alt+Tab ...) this PC's own pointer
  // shows again at once, also over the picture: hiding it there would leave
  // only the host's pointer in the picture, standing still (and, for a game in
  // a small window, inside that window), which looks like a mouse that's stuck,
  // with no way to tell it's free (a full-screen window is all picture).
  //
  // Two ways at once: cursor: none on the page, and (because some PCs keep
  // showing the pointer anyway) main.js swaps Windows' pointers for blank ones
  // while the page asks for it (input.js CursorHider).
  let osCursorHidden = false;
  function syncCursor() {
    const hide = captured && !absolute && !desktop && !ended && !paused && !menuOpen && firstFrameShown && document.hasFocus();
    document.body.classList.toggle('hide-cursor', hide);
    const osHide = hide;
    if (osHide !== osCursorHidden) {
      osCursorHidden = osHide;
      bridge.send({ type: 'cursor', hide: osHide });
    }
  }
  window.addEventListener('focus', syncCursor);
  window.addEventListener('blur', syncCursor);

  bridge.on(async (msg) => {
    if (!msg || ended) return;
    try {
      switch (msg.type) {
        case 'init':
          document.title = `${msg.title} on ${msg.hostName}`;
          streamTitle = msg.title;
          hostName = msg.hostName;
          if (QUALITY_NAMES[msg.quality]) picture.quality = msg.quality;
          if ([30, 60, 120].includes(msg.fps)) picture.fps = msg.fps;
          if (PRIORITY_NAMES[msg.priority]) picture.priority = msg.priority;
          if (Number.isFinite(msg.volume)) audio.volume = Math.max(0, Math.min(1, msg.volume));
          audio.muted = msg.muted === true;
          statsEl.hidden = msg.showStats !== true;
          canStopGame = msg.canStopGame === true;
          if (msg.kind === 'desktop') {
            desktop = true;
            absolute = true; // a desktop: the host's pointer follows this one by default
          }
          renderMenu();
          break;
        case 'paused':
          // The host hides its screen while the game isn't in front.
          paused = msg.paused !== false;
          statusEl.classList.toggle('clickable', paused && !msg.starting);
          if (!paused) status('');
          else if (msg.starting) status(`Waiting for the game to start on ${hostName}…`);
          else if (msg.away) status(`The game is on another screen of ${hostName}, so the picture is hidden.
Click here to move it back.`);
          else status(`The game isn't in front on ${hostName}, so the picture is hidden.
Click here to bring it back.`);
          syncCursor();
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
          if (menuOpen) renderPictureNow();
          break;
        case 'fill':
          hostFilled = msg.on === true;
          if (msg.key !== undefined) hostFullKey = typeof msg.key === 'string' && msg.key.length <= 40 ? msg.key : null;
          renderMenu();
          break;
        case 'fullscreen':
          windowFull = msg.on === true;
          syncKeyboardLock();
          renderMenu();
          break;
        case 'notice':
          if (/controller|ViGEmBus/i.test(String(msg.text))) padNotice = String(msg.text);
          showHint(String(msg.text || ''));
          if (menuOpen) renderMenu();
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
          stopPadPolling();
          syncCursor();
          if (menuOpen) renderMenu();
          break;
        default:
          break;
      }
    } catch (err) {
      status(`Error: ${err.message}`, true);
    }
  });

  // ---------- stats overlay and feedback to the host ----------
  //
  // One getStats() a second serves both: the overlay (when shown) and what
  // this PC sees, sent to the host so it can lower the quality when the
  // picture buffers, freezes or loses frames here (adapt.js).

  function renderStats(report) {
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
      if (q) lines.push(`Quality    ${QUALITY_NAMES[q.mode] || q.mode}: ${q.height}p ${q.fps} fps up to ${q.kbps / 1000} Mbit/s${q.mode === 'auto' ? `  (${q.reason})` : ''}   Ctrl+Alt+Shift+O: menu`);
    }
    statsEl.textContent = lines.join('\n');
  }

  let fbLast = null;
  function sendFeedback(report) {
    const channel = channels.feedback;
    if (!channel || channel.readyState !== 'open') return;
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

  async function everySecond() {
    if (!pc) return;
    const report = await pc.getStats();
    sendFeedback(report);
    if (!statsEl.hidden) renderStats(report);
  }
  setInterval(() => everySecond().catch(() => {}), 1000);

  function toggleStats() {
    statsEl.hidden = !statsEl.hidden;
    if (!statsEl.hidden && pc) pc.getStats().then(renderStats).catch(() => {});
    bridge.send({ type: 'prefs', showStats: !statsEl.hidden });
    renderMenu();
  }

  // ---------- picture settings ----------

  function sendPicture() {
    bridge.send({ type: 'quality', mode: picture.quality, fps: picture.fps, priority: picture.priority });
  }

  function nextQuality() {
    picture.quality = QUALITY_ORDER[(QUALITY_ORDER.indexOf(picture.quality) + 1) % QUALITY_ORDER.length];
    sendPicture();
    showHint(`Quality: ${QUALITY_NAMES[picture.quality]} (for this stream; Ctrl+Alt+Shift+O for the menu)`);
    renderMenu();
  }

  // ---------- sound ----------

  let prefsTimer = null;
  function saveSound() {
    clearTimeout(prefsTimer);
    prefsTimer = setTimeout(() => bridge.send({ type: 'prefs', volume: audio.volume, muted: audio.muted }), 400);
  }

  function toggleMute() {
    audio.muted = !audio.muted;
    saveSound();
    renderMenu();
  }

  // ---------- keyboard and mouse ----------
  //
  // Click the picture to control the game: the mouse is locked to this window
  // and keys go to the host, Esc included (games pause with it). Ctrl+Alt+Shift+Z
  // (or opening the menu) gives them back. Mouse moves go on the 'input'
  // channel (may be lost), everything else on 'input-keys'.
  //
  // Esc: Chromium lets go of a locked mouse on Escape before this page sees the
  // key, unless the page is in full screen with navigator.keyboard.lock()
  // covering Escape. So the page is always in full screen inside its window
  // (main.js: the window isn't fullscreenable, so that fills the window and
  // nothing else; the window's own full screen is main.js's setFullScreen) and
  // keeps Escape locked. Esc then comes here as any key: to the host while
  // playing, closes the menu while it's open. Holding Esc for about two
  // seconds still makes Chromium leave full screen and let go of the mouse.
  //
  // Always a way out while playing: Ctrl+Alt+Shift+Z (in every state, the
  // menu open too), Ctrl+Alt+Shift+O (the menu), and the keys Windows uses to
  // switch away (Alt+Tab, the Windows key, Ctrl+Esc): in a full-screen window
  // the page catches those, and the host never gets them anyway (the helper
  // drops them), so here they let go of the mouse and keyboard, and pressing
  // them again then reaches Windows. Each Esc that goes to the game shows the
  // way out again, since Esc no longer frees the mouse.

  const channels = {};
  let captured = false;
  let absolute = false; // the host's pointer follows this one, instead of locking it
  let desktop = false;  // a whole desktop (Remote Desktop), not a game
  const held = new Set();        // KeyboardEvent.code of keys sent down
  const heldButtons = new Set(); // mouse buttons sent down
  let wheelY = 0;
  let wheelX = 0;
  let windowFull = false; // the window is full screen (F11), not just the page inside it
  // Ctrl+Alt+Shift: the modifier that completes it is held back until the
  // next key, so the window's shortcuts (Ctrl+Alt+Shift+Z ...) never reach the
  // game as Ctrl+Alt+Shift. The other two have been sent, and a shortcut lets
  // go of them on the host at once.
  const MODIFIERS = new Set(['ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'ShiftLeft', 'ShiftRight']);
  let heldBackMod = null;
  const BUTTONS = { 0: 0, 1: 2, 2: 1, 3: 3, 4: 4 }; // DOM order -> left, right, middle, back, forward

  const canControl = () => Boolean(channels['input-keys'] && channels['input-keys'].readyState === 'open');

  function sendOn(label, event) {
    const channel = channels[label];
    if (channel && channel.readyState === 'open') channel.send(JSON.stringify(event));
  }
  const sendKey = event => sendOn('input-keys', event);

  const RELEASE_HINT = 'Ctrl+Alt+Shift+Z (or Alt+Tab) releases the mouse';
  function controlHint() {
    if (!canControl()) return 'Ctrl+Alt+Shift+O: menu · Double-click or F11: full screen window · Close the window to stop';
    if (captured) return `${RELEASE_HINT} · Ctrl+Alt+Shift+O: menu`;
    return `Click the picture to ${desktop ? 'take control' : 'play'} · Ctrl+Alt+Shift+O: menu · Double-click or F11: full screen window`;
  }

  function attachChannel(channel) {
    channels[channel.label] = channel;
    channel.onopen = () => showHint(controlHint());
    channel.onclose = () => { if (captured) release(); };
  }

  /**
   * Keys Chromium leaves to this page: Escape always (see above), and while
   * playing in a full-screen window every key (Alt+Tab, the Windows key...).
   * A window that isn't full screen leaves those to Windows.
   */
  function syncKeyboardLock() {
    if (!navigator.keyboard) return;
    if (!document.fullscreenElement) {
      navigator.keyboard.unlock();
      if (!ended) bridge.send({ type: 'page-fullscreen' }); // main.js puts it back
      return;
    }
    navigator.keyboard.lock(captured && windowFull ? undefined : ['Escape']).catch(() => {});
  }

  function flushHeldBackMod() {
    if (!heldBackMod) return;
    held.add(heldBackMod);
    sendKey({ t: 'k', c: heldBackMod, d: 1 });
    heldBackMod = null;
  }

  /** A window shortcut was pressed while playing: the modifiers held for it come up on the host. */
  function dropModifiers() {
    heldBackMod = null;
    for (const code of [...held]) {
      if (!MODIFIERS.has(code)) continue;
      held.delete(code);
      sendKey({ t: 'k', c: code, d: 0 });
    }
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
    if (captured || ended || menuOpen || !canControl()) return;
    captured = true;
    if (!absolute) lockPointer();
    syncKeyboardLock();
    document.body.classList.add('captured');
    menuBtn.hidden = true;
    showHint(controlHint());
    syncCursor();
  }

  function releaseHeld() {
    if (held.size || heldButtons.size) sendKey({ t: 'r' });
    held.clear();
    heldButtons.clear();
    heldBackMod = null;
  }

  function release() {
    if (!captured) {
      // Not playing, but the mouse is still held (it shouldn't be): let it go all the same.
      if (document.pointerLockElement) document.exitPointerLock();
      return;
    }
    captured = false;
    sendKey({ t: 'r' });
    held.clear();
    heldButtons.clear();
    heldBackMod = null;
    if (document.pointerLockElement) document.exitPointerLock();
    syncKeyboardLock();
    document.body.classList.remove('captured');
    if (!ended && !menuOpen) showHint(controlHint());
    syncCursor();
  }

  // Free mouse only exists for a shared desktop. A game stream is games-only:
  // the host's pointer never follows this one around the screen.
  function setAbsolute(on) {
    if (!desktop) on = false;
    if (absolute === on) return;
    absolute = on;
    if (captured) {
      if (absolute && document.pointerLockElement) document.exitPointerLock();
      else if (!absolute) lockPointer();
      showHint(controlHint());
    }
    renderMenu();
  }
  const toggleAbsolute = () => setAbsolute(!absolute);

  document.addEventListener('pointerlockchange', () => {
    // Lost the lock (Alt+Tab, another window, Esc held down): stop sending.
    if (!document.pointerLockElement && captured && !absolute) release();
  });
  window.addEventListener('blur', () => { if (captured) release(); else releaseHeld(); });
  document.addEventListener('fullscreenchange', syncKeyboardLock);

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

  // A locked mouse: every movement as the mouse reports it (pointerrawupdate),
  // not gathered up until the next frame is drawn (mousemove), so a move
  // reaches the host up to a frame sooner.
  const RAW = 'onpointerrawupdate' in window;
  function relativeMove(e) {
    if (!captured || absolute || document.pointerLockElement !== video) return;
    if (e.movementX || e.movementY) sendOn('input', { t: 'm', x: e.movementX, y: e.movementY });
  }
  if (RAW) video.addEventListener('pointerrawupdate', relativeMove);

  video.addEventListener('mousemove', (e) => {
    if (!captured) return;
    if (absolute) sendOn('input', { t: 'a', ...pictureSpot(e) });
    else if (!RAW) relativeMove(e);
  });

  video.addEventListener('mousedown', (e) => {
    e.preventDefault();
    if (menuOpen) {
      closeMenu(); // this click only closes the menu
      return;
    }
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
  // Polled only while a controller is connected. While the menu is open, the
  // controller moves around the menu and the host gets a resting controller.

  const PAD_BUTTONS = [ // standard Gamepad button index -> XUSB button
    [0, 0x1000], [1, 0x2000], [2, 0x4000], [3, 0x8000], // A B X Y
    [4, 0x0100], [5, 0x0200], [8, 0x0020], [9, 0x0010], // LB RB Back Start
    [10, 0x0040], [11, 0x0080], [12, 0x0001], [13, 0x0002], [14, 0x0004], [15, 0x0008], [16, 0x0400], // sticks, d-pad, guide
  ];
  const XB = { up: 0x0001, down: 0x0002, left: 0x0004, right: 0x0008, start: 0x0010, back: 0x0020, a: 0x1000, b: 0x2000 };
  const MENU_HOLD_MS = 1000;
  const pads = new Map(); // gamepad index (0-3) -> { state, sentAt }
  let padSeq = 0;
  let padNoticeShown = false;
  let padNotice = '';     // the host's word on controllers (ViGEmBus missing)
  let padTimer = null;
  let comboSince = 0;     // Back + Start held since (opens the menu)
  let menuPadPrev = 0;    // menu navigation: buttons (and stick directions) held last poll
  let menuPadRepeatAt = 0;
  let padMuteHeld = false; // the menu just closed: buttons still held then stay out of the game until let go
  const padMuted = new Map(); // gamepad index -> buttons kept out of the game until released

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
  const sameState = (a, b) => a.b === b.b && a.lt === b.lt && a.rt === b.rt && a.lx === b.lx && a.ly === b.ly && a.rx === b.rx && a.ry === b.ry;

  function sendPad(i, state) {
    padSeq += 1;
    sendOn('input', { t: 'g', i, s: padSeq, ...state });
  }

  /** The d-pad, left stick, A and B move around the open menu. */
  function menuPad(state, now) {
    let dirs = state.b & (XB.up | XB.down | XB.left | XB.right | XB.a | XB.b);
    if (state.ly > 16000) dirs |= XB.up;
    if (state.ly < -16000) dirs |= XB.down;
    if (state.lx < -16000) dirs |= XB.left;
    if (state.lx > 16000) dirs |= XB.right;
    const pressed = dirs & ~menuPadPrev;
    // Holding a direction repeats it, after 400 ms, every 120 ms.
    const repeat = dirs && dirs === menuPadPrev && now >= menuPadRepeatAt ? dirs & (XB.up | XB.down | XB.left | XB.right) : 0;
    if (pressed) menuPadRepeatAt = now + 400;
    else if (repeat) menuPadRepeatAt = now + 120;
    menuPadPrev = dirs;
    const act = pressed | repeat;
    if (act & XB.up) menuMove(-1);
    if (act & XB.down) menuMove(1);
    if (act & XB.left) menuSide(-1);
    if (act & XB.right) menuSide(1);
    if (pressed & XB.a) menuActivate();
    if (pressed & XB.b) closeMenu();
  }

  function pollPads() {
    const list = navigator.getGamepads ? [...navigator.getGamepads()].filter(gp => gp && gp.connected) : [];
    if (!list.length && !pads.size) {
      stopPadPolling();
      return;
    }
    if (ended) return;
    const control = canControl();
    const now = performance.now();
    const focused = document.hasFocus();
    const seen = new Set();
    const wasOpen = menuOpen;
    let combo = false;
    for (const gp of list) {
      if (gp.index > 3 || gp.mapping !== 'standard') continue;
      seen.add(gp.index);
      let state = focused ? padState(gp) : NEUTRAL;
      if ((state.b & (XB.back | XB.start)) === (XB.back | XB.start)) combo = true;
      if (menuOpen) {
        if (gp.index === firstPadIndex(list)) menuPad(state, now);
        state = NEUTRAL;
      } else if (combo) {
        state = NEUTRAL; // Back + Start held: opening the menu, not pressing them in the game
      } else {
        if (padMuteHeld) padMuted.set(gp.index, state.b);
        const muted = (padMuted.get(gp.index) || 0) & state.b;
        if (muted) state = { ...state, b: state.b & ~muted };
        if (padMuted.has(gp.index)) {
          if (muted) padMuted.set(gp.index, muted);
          else padMuted.delete(gp.index);
        }
      }
      if (!control) continue;
      const lastSent = pads.get(gp.index);
      if (!lastSent && !focused) continue;
      if (!lastSent && !padNoticeShown) {
        padNoticeShown = true;
        showHint(`Controller found: it plays as an Xbox controller on the other PC · hold Back + Start for the menu`);
        if (menuOpen) renderMenu();
      }
      if (!lastSent || !sameState(lastSent.state, state) || now - lastSent.sentAt > 100) {
        sendPad(gp.index, state);
        pads.set(gp.index, { state, sentAt: now });
      }
    }
    if (combo && !menuOpen) {
      if (!comboSince) comboSince = now;
      else if (now - comboSince >= MENU_HOLD_MS) {
        comboSince = 0;
        menuPadPrev = XB.a | XB.b | XB.up | XB.down | XB.left | XB.right; // nothing counts as pressed until let go
        openMenu();
      }
    } else if (!combo) comboSince = 0;
    if (!wasOpen) padMuteHeld = false; // applied this poll (not the poll that closed the menu)
    for (const i of [...pads.keys()]) {
      if (seen.has(i)) continue;
      sendKey({ t: 'gx', i }); // unplugged here: unplug it there too
      pads.delete(i);
      if (menuOpen) renderMenu();
    }
  }

  const firstPadIndex = list => list.filter(gp => gp.mapping === 'standard' && gp.index <= 3).reduce((m, gp) => Math.min(m, gp.index), 4);

  function startPadPolling() {
    if (!padTimer && !ended) padTimer = setInterval(pollPads, 8);
  }
  function stopPadPolling() {
    clearInterval(padTimer);
    padTimer = null;
  }
  window.addEventListener('gamepadconnected', () => {
    startPadPolling();
    if (menuOpen) renderMenu();
  });
  window.addEventListener('gamepaddisconnected', () => {
    startPadPolling(); // one more poll unplugs it on the host
    if (menuOpen) renderMenu();
  });
  if (navigator.getGamepads && [...navigator.getGamepads()].some(Boolean)) startPadPolling();

  // A click on "the game isn't in front": the host brings the game back (input-helper.cs).
  statusEl.addEventListener('click', () => {
    if (!paused || !canControl()) return;
    sendKey({ t: 'b', b: 0, d: 1 });
    sendKey({ t: 'b', b: 0, d: 0 });
  });

  // ---------- full screen ----------

  // The window's full screen, which main.js does (the page is already full
  // screen inside the window, see "keyboard and mouse").
  const toggleFullscreen = () => bridge.send({ type: 'fullscreen', on: !windowFull });
  // The game's own full screen on the host: the host presses its shortcut (F11 when none is set)
  // into the game. F11 here stays this window's full screen.
  const hostFullscreen = () => { if (!desktop && !ended) bridge.send({ type: 'fill', mode: 'key' }); };

  video.addEventListener('dblclick', () => { if (!captured && !menuOpen) toggleFullscreen(); });

  // ---------- menu ----------
  //
  // Opening it lets go of the mouse and keyboard; closing it leaves them free
  // until the picture is clicked. Arrow keys (or the d-pad and left stick) move
  // between rows and change a row's choice, Enter (A) presses, Esc (B) closes.

  let menuOpen = false;
  let stopConfirmTimer = null;

  function openMenu() {
    if (menuOpen) return;
    release();
    menuOpen = true;
    menuEl.hidden = false;
    menuBtn.hidden = true;
    document.body.classList.add('menu-open');
    syncCursor();
    renderMenu();
    const first = navItems()[0];
    if (first) first.focus();
  }

  function closeMenu() {
    if (!menuOpen) return;
    menuOpen = false;
    padMuteHeld = true; // e.g. the B that closed it isn't pressed in the game
    menuEl.hidden = true;
    document.body.classList.remove('menu-open');
    cancelStopConfirm();
    if (document.activeElement && menuEl.contains(document.activeElement)) document.activeElement.blur();
    syncCursor();
    if (!ended) showHint(controlHint());
  }

  const toggleMenu = () => (menuOpen ? closeMenu() : openMenu());

  menuBtn.addEventListener('click', openMenu);

  // The ☰ button: shown while the pointer is near the top of the window (not
  // while playing), and for a few seconds when the picture first appears.
  let menuBtnTimer = null;
  function peekMenuButton() {
    if (captured || menuOpen || ended) return;
    menuBtn.hidden = false;
    menuBtn.classList.remove('fade');
    clearTimeout(menuBtnTimer);
    menuBtnTimer = setTimeout(() => menuBtn.classList.add('fade'), 2500);
  }
  window.addEventListener('mousemove', (e) => {
    if (captured || menuOpen) return;
    if (e.clientY < 64 || e.target === menuBtn) peekMenuButton();
  });

  const SEG_SETTINGS = {
    quality: { get: () => picture.quality, set: (v) => { picture.quality = v; sendPicture(); } },
    fps: { get: () => String(picture.fps), set: (v) => { picture.fps = Number(v); sendPicture(); } },
    priority: { get: () => picture.priority, set: (v) => { picture.priority = v; sendPicture(); } },
    mouse: { get: () => (absolute ? 'free' : 'locked'), set: v => setAbsolute(v === 'free') },
  };

  function segDisabled(seg) {
    return seg.closest('.menu-row').classList.contains('disabled');
  }

  function chooseSeg(seg, value) {
    const btn = seg.querySelector(`button[data-value="${value}"]`);
    if (!btn || btn.disabled || segDisabled(seg)) return;
    const setting = SEG_SETTINGS[seg.dataset.setting];
    if (setting.get() === value) return;
    setting.set(value);
    renderMenu();
  }

  /** Left/right on a row: the previous or next choice, or the volume down or up. */
  function menuSide(dir) {
    const el = document.activeElement;
    if (!el || !menuEl.contains(el)) return;
    if (el.classList.contains('seg')) {
      const options = [...el.querySelectorAll('button')].filter(b => !b.disabled);
      const i = options.findIndex(b => b.classList.contains('on'));
      const next = options[Math.max(0, Math.min(options.length - 1, i + dir))];
      if (next) chooseSeg(el, next.dataset.value);
    } else if (el.id === 'volume') {
      el.value = String(Math.max(0, Math.min(100, Number(el.value) + dir * 5)));
      onVolume();
    }
  }

  const navItems = () => [...menuEl.querySelectorAll('[data-nav]')].filter(el => !el.hidden && !el.closest('[hidden]') && el.offsetParent !== null);

  /** Up/down: the previous or next row. */
  function menuMove(dir) {
    const items = navItems();
    if (!items.length) return;
    const i = items.indexOf(document.activeElement);
    const next = items[i < 0 ? 0 : Math.max(0, Math.min(items.length - 1, i + dir))];
    next.focus();
    next.scrollIntoView({ block: 'nearest' });
  }

  function menuActivate() {
    const el = document.activeElement;
    if (el && menuEl.contains(el) && el.tagName === 'BUTTON') el.click();
  }

  menuEl.addEventListener('click', (e) => {
    const option = e.target.closest('.seg button');
    if (option) {
      const seg = option.closest('.seg');
      seg.focus();
      chooseSeg(seg, option.dataset.value);
      return;
    }
    const actor = e.target.closest('[data-act]');
    if (actor) menuAction(actor.dataset.act);
  });
  menuEl.addEventListener('mousedown', e => e.stopPropagation());
  menuEl.addEventListener('dblclick', e => e.stopPropagation());

  function menuAction(act) {
    switch (act) {
      case 'close': closeMenu(); break;
      case 'save':
        bridge.send({ type: 'save-defaults', quality: picture.quality, fps: picture.fps, priority: picture.priority });
        break;
      case 'mute': toggleMute(); break;
      case 'stats': toggleStats(); break;
      case 'fullscreen': toggleFullscreen(); break;
      case 'disconnect': bridge.send({ type: 'disconnect' }); break;
      case 'stop': stopGame(); break;
      case 'host-key': hostFullscreen(); break;
      case 'fill': bridge.send({ type: 'fill', mode: 'fill' }); break; // the host answers with 'fill' and a notice
      default: break;
    }
  }

  /** Stop the game: the first press asks, a second press within 5 s closes it on the host. */
  function stopGame() {
    const btn = $('stopGame');
    if (!btn.classList.contains('confirm')) {
      btn.classList.add('confirm');
      btn.textContent = `Press again to close ${streamTitle} on ${hostName}`;
      stopConfirmTimer = setTimeout(cancelStopConfirm, 5000);
      return;
    }
    cancelStopConfirm();
    bridge.send({ type: 'stop', closeGame: true });
    status(`Closing ${streamTitle} on ${hostName}…`);
    closeMenu();
  }

  function cancelStopConfirm() {
    clearTimeout(stopConfirmTimer);
    const btn = $('stopGame');
    btn.classList.remove('confirm');
    btn.textContent = 'Stop the game';
  }

  const volumeEl = $('volume');
  function onVolume() {
    audio.volume = Number(volumeEl.value) / 100;
    if (audio.muted && audio.volume > 0) audio.muted = false;
    saveSound();
    renderMenu();
  }
  volumeEl.addEventListener('input', onVolume);

  function setToggle(act, on) {
    const t = menuEl.querySelector(`.toggle[data-act="${act}"]`);
    t.setAttribute('aria-checked', on ? 'true' : 'false');
  }

  function renderPictureNow() {
    const el = $('pictureNow');
    const q = hostStats && hostStats.quality;
    el.textContent = q
      ? `Now ${q.height}p, ${q.fps} fps, up to ${q.kbps / 1000} Mbit/s${q.mode === 'auto' ? ` (${q.reason})` : ''}. For this stream until saved.`
      : 'For this stream until saved.';
  }

  function renderMenu() {
    if (!menuOpen) return;
    $('menuTitle').textContent = streamTitle ? `${streamTitle} on ${hostName}` : 'Stream';
    // 120 fps needs a host display that refreshes that fast (and a host that says so).
    const hz = hostStats && hostStats.displayHz;
    const fast = hz >= 100;
    const b120 = menuEl.querySelector('.seg[data-setting="fps"] button[data-value="120"]');
    b120.disabled = !fast && picture.fps !== 120;
    b120.title = fast ? `The host's display runs at ${hz} Hz` : hz ? `The host's display runs at ${hz} Hz` : 'Needs a host display of 100 Hz or more';
    $('priorityRow').classList.toggle('disabled', picture.quality !== 'auto');
    for (const seg of menuEl.querySelectorAll('.seg')) {
      const value = SEG_SETTINGS[seg.dataset.setting].get();
      for (const b of seg.querySelectorAll('button')) {
        const on = b.dataset.value === value;
        b.classList.toggle('on', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
        b.setAttribute('role', 'radio');
      }
    }
    renderPictureNow();
    volumeEl.value = String(Math.round(audio.volume * 100));
    $('volumeValue').textContent = audio.muted ? 'off' : String(Math.round(audio.volume * 100));
    setToggle('mute', audio.muted);
    setToggle('stats', !statsEl.hidden);
    setToggle('fullscreen', windowFull);
    menuEl.querySelector('[data-setting="mouse"]').closest('.menu-row').hidden = !desktop;
    $('mouseNote').textContent = !desktop
      ? `The mouse stays in this window and only reaches ${streamTitle || 'the game'}.`
      : absolute
        ? `Free: ${hostName}'s pointer follows this one. Better for menus and desktops.`
        : 'Locked: the mouse stays in this window.';
    renderPads();
    $('stopGame').hidden = !canStopGame || ended;
    // A game only: its full screen shortcut pressed on the host (F11 when none is set), and its
    // window there made borderless and as big as the screen, or back.
    const game = streamTitle || 'the game';
    $('hostKeyBtn').hidden = desktop || ended;
    $('hostKeyBtn').textContent = hostFullKey ? `Full screen on ${hostName} (${hostFullKey})` : 'Send F11 to the game';
    $('fillBtn').hidden = desktop || ended || (Boolean(hostFullKey) && !hostFilled);
    $('fillBtn').textContent = hostFilled ? 'Restore window' : 'Fill the screen';
    $('fillNote').hidden = desktop || ended;
    $('fillNote').textContent = [
      hostFullKey
        ? `Presses ${hostFullKey} for ${game} on ${hostName}, as pressing it there does (Ctrl+Alt+Shift+F).`
        : `Presses F11 for ${game} on ${hostName}, for games that use it for full screen (Ctrl+Alt+Shift+F).`,
      hostFilled
        ? `${game.charAt(0).toUpperCase()}${game.slice(1)} fills ${hostName}'s screen. Restore window puts it back (so does ending the stream).`
        : hostFullKey ? '' : `Fill the screen: for a game in a window on ${hostName} (such as an emulator), makes it fill the screen there.`,
      'Full screen window: this window only (F11).',
    ].filter(Boolean).join('\n');
    menuEl.querySelector('[data-act="disconnect"]').textContent = ended ? 'Close this window' : 'Disconnect';
    $('endNote').textContent = ended ? '' : canStopGame
      ? `Disconnect leaves ${streamTitle || 'the game'} running on ${hostName}; Stop the game closes it there.`
      : `Disconnect ends the stream; nothing is closed on ${hostName}.`;
    $('menuKeys').textContent = [
      'Ctrl+Alt+Shift+O  menu (or hold Back + Start)',
      'Ctrl+Alt+Shift+Z  let go of the mouse and keyboard',
      'Esc  goes to the game while playing',
      `Ctrl+Alt+Shift+Q  quality · S stats · M mute${desktop ? ' · X mouse mode' : ''}`,
      'F11 or double-click  full screen window',
      ...(desktop ? [] : [`Ctrl+Alt+Shift+F  full screen on ${hostName || 'the host'} (the game's ${hostFullKey || 'F11'})`]),
    ].join('\n');
  }

  function renderPads() {
    const el = $('pads');
    const list = navigator.getGamepads ? [...navigator.getGamepads()].filter(gp => gp && gp.connected) : [];
    const lines = list.map((gp) => {
      const name = String(gp.id || 'Controller').replace(/\s*\(.*$/, '').slice(0, 40) || 'Controller';
      if (gp.mapping !== 'standard') return `${name}: unknown layout, not sent`;
      if (gp.index > 3) return `${name}: only four controllers are sent`;
      return `${name}: an Xbox controller on ${hostName}`;
    });
    if (!lines.length) lines.push('No controller found. Press a button on one to connect it.');
    if (padNotice) lines.push(padNotice);
    el.textContent = lines.join('\n');
    el.classList.add('menu-note');
  }

  // ---------- keys ----------

  /** This window's own shortcuts: never sent to the host. */
  function shortcut(e) {
    if (e.code === 'F11') return toggleFullscreen;
    if (captured && leavesWindow(e)) return release;
    if (!(e.ctrlKey && e.altKey && e.shiftKey)) return null;
    switch (e.code) {
      case 'KeyO': return toggleMenu;
      case 'KeyF': return desktop ? null : hostFullscreen;
      case 'KeyZ': return release;
      case 'KeyX': return toggleAbsolute;
      case 'KeyS': return toggleStats;
      case 'KeyM': return toggleMute;
      case 'KeyQ': return nextQuality;
      default: return null;
    }
  }

  /** Alt+Tab, Alt+Esc, the Windows keys, Ctrl+Esc: Windows' ways to switch away (see "keyboard and mouse"). */
  function leavesWindow(e) {
    if (e.code === 'MetaLeft' || e.code === 'MetaRight' || e.code === 'OSLeft' || e.code === 'OSRight') return true;
    if (e.code === 'Tab' && e.altKey) return true;
    if (e.code === 'Escape' && (e.altKey || (e.ctrlKey && !(e.altKey && e.shiftKey)))) return true;
    return false;
  }

  /** Keys while the menu is open: they move around it, none go to the host. */
  function menuKey(e) {
    const inRange = document.activeElement === volumeEl;
    switch (e.key) {
      case 'Escape': closeMenu(); break;
      case 'ArrowUp': menuMove(-1); break;
      case 'ArrowDown': menuMove(1); break;
      case 'ArrowLeft': if (!inRange) menuSide(-1); else return; break;
      case 'ArrowRight': if (!inRange) menuSide(1); else return; break;
      case 'Enter':
      case ' ':
        if (e.repeat || !document.activeElement || document.activeElement.tagName !== 'BUTTON') return;
        menuActivate();
        break;
      default: return; // Tab works as usual
    }
    e.preventDefault();
  }

  window.addEventListener('keydown', (e) => {
    const action = shortcut(e);
    if (action) {
      e.preventDefault();
      if (!e.repeat) {
        if (captured) dropModifiers();
        action();
      }
      return;
    }
    if (menuOpen) {
      menuKey(e);
      return;
    }
    if (!captured) return;
    e.preventDefault();
    if (MODIFIERS.has(e.code) && e.ctrlKey && e.altKey && e.shiftKey) {
      if (!held.has(e.code) && !e.repeat) heldBackMod = e.code; // wait: a shortcut may follow
      if (heldBackMod === e.code) return;
    }
    flushHeldBackMod();
    held.add(e.code);
    sendKey({ t: 'k', c: e.code, d: 1 }); // repeats too, as a real keyboard does
    // Esc went to the game, not to this window: say how to get the mouse back.
    if (e.code === 'Escape' && !e.repeat) showHint(`Esc went to the game · ${RELEASE_HINT}`);
  });
  window.addEventListener('keyup', (e) => {
    if (e.code === heldBackMod) flushHeldBackMod(); // no shortcut came: the game gets it after all
    if (!captured && !held.has(e.code)) return;
    e.preventDefault();
    if (held.delete(e.code)) sendKey({ t: 'k', c: e.code, d: 0 });
  });

  bridge.send({ type: 'ready' });
})();
