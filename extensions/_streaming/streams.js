/**
 * Streaming sessions, main process.
 *
 * Host side (HostSession): launches the game (Game Streaming) or picks a
 * display (Remote Desktop), opens a hidden capture window (capture.html) that
 * captures the screen and sound, and relays WebRTC signaling between it and
 * the client over the paired SecureChannel.
 *
 * Client side (StreamWindow): opens the stream window (player.html), asks the
 * host to start, and relays signaling between the window and the host.
 *
 * Over the SecureChannel:
 *   client -> host requests: 'stream-start' (what to stream, { quality }) -> { sessionId, title }
 *                            (Game Streaming: a game id; Remote Desktop: a display id)
 *                            'signal' (sessionId, msg), 'stream-stop' (sessionId)
 *                            'stream-quality' (sessionId, mode, { fps, priority }): mode auto | high | medium | low,
 *                              fps 30 | 60 | 120 (a cap), priority latency | balanced | quality (for auto)
 *                            'stream-stop' (sessionId, { closeGame }) closeGame: also close the game (Game Streaming)
 *                            'stream-fill' (sessionId, { mode }) -> { filled, text, key }: mode 'key' presses the
 *                              game's full screen shortcut on the host (F11 when none is set), mode 'fill' is
 *                              "Fill the screen" / "Restore window"; no mode (older clients): the shortcut when the
 *                              game has one, else fill (a game only; see HostSession.toggleFill)
 *                            'ping' -> true: the link still answers (link.js checks before reusing it)
 *   host -> client pushes:   'signal' { sessionId, msg }, 'stream-ended' { sessionId, reason }
 * Signal messages: offer / answer / candidate (WebRTC), and stats / state from the host;
 * fill { on, key } (a game: whether its window was made to fill the screen, and its full
 * screen shortcut or null), sent as the stream connects and after each toggleFill.
 *
 * Keyboard and mouse go the other way over WebRTC data channels (the host
 * opens them, the client's player.js writes to them); capture.js passes each
 * event to HostSession, which hands it to input.js's InputSink.
 *
 * Both windows use their own in-memory session (partition), so nothing here
 * changes the app's own session or permissions.
 */
const crypto = require('crypto');
const path = require('path');
const { BrowserWindow, desktopCapturer, screen } = require('electron');
const { InputSink, CursorHider, GameAudio, safeGameFolder, gameIdentity, unsafeGameProgram, rememberFollowed } = require('./input');
const { gameFullscreenKey, fullscreenKeyCodes } = require('./fullscreen-key');

const PRELOAD = path.join(__dirname, 'window-preload.js');
const CONNECT_TIMEOUT_MS = 30000;
const DISCONNECTED_GRACE_MS = 10000;
const GAME_START_TIMEOUT_MS = 3 * 60 * 1000; // launchers may update the game first
const GAME_GONE_MS = 8000;
const PROGRAMS_POLL_MS = 3000; // how often a custom command's real program path is looked for (gameIdentity)

// The most a stream sends; adapt.js picks a step at or below it (fps: 120 only
// with that cap chosen and a display that refreshes that fast).
const VIDEO = { maxHeight: 1080, fps: 120, bitrate: 20000000 };
const QUALITY_MODES = new Set(['auto', 'high', 'medium', 'low']);
const PRIORITIES = new Set(['latency', 'balanced', 'quality']);
const FPS_CAPS = new Set([30, 60, 120]);
// What the client is told after "Fill the screen", by the helper's answer (input-helper.cs Fill).
const FILL_TEXT = {
  on: t => `${t} now fills the host's screen. Use Restore window to put it back.`,
  off: t => `${t}'s window is back as it was`,
  already: t => `${t} already fills the host's screen (it's in full screen), so nothing was changed`,
  'not-front': t => `${t} isn't in front on the host, so its window wasn't changed`,
  none: t => `${t}'s main window isn't the one in front (a dialog may be open), so nothing was changed`,
  changed: t => `${t} changed its window itself, so it was left as it is`,
  busy: () => 'Still changing the window…',
  failed: t => `The host couldn't change ${t}'s window (it may run as administrator)`,
};
// ... and after "Toggle full screen" (the game's own shortcut, input-helper.cs FullscreenKey).
const FULLSCREEN_KEY_TEXT = {
  pressed: (t, k) => `Pressed ${k} for ${t} on the host`,
  'not-front': t => `${t} isn't in front on the host, so no key was pressed`,
  refused: (t, k) => `${k} can't be pressed for ${t} (it would leave or close the game)`,
  busy: () => 'Still changing the window…',
  failed: (t, k) => `The host couldn't press ${k} for ${t}`,
};
// "Send F11 to the game": what the key mode presses for a game with no full screen shortcut set.
// Fixed here, never named by a client; pressed only into the game in front (as the shortcut).
const DEFAULT_FULLSCREEN_KEY = 'F11';
const FILL_MODES = new Set(['key', 'fill']);
// Stream Settings' full screen on start: how long a game this stream started has been in front first.
const START_FULLSCREEN_DELAY_MS = 3000;
// Game streams running now, of every service (Game Streaming and Phone Streaming share this
// module): a new stream of a game replaces one of the same game whose connection is lost.
const liveSessions = new Set();
const PAD_EVENTS = new Set(['g', 'gx', 'r', 'front', 'tap']); // what a controller-only client may send (and taps)
const cleanMode = mode => (QUALITY_MODES.has(mode) ? mode : 'auto');
const cleanPriority = p => (PRIORITIES.has(p) ? p : 'balanced');
const cleanFps = f => (FPS_CAPS.has(Number(f)) ? Number(f) : 60);

function windowPrefs(partition) {
  return {
    preload: PRELOAD,
    partition,
    contextIsolation: true,
    nodeIntegration: false,
    sandbox: true,
    backgroundThrottling: false,
    autoplayPolicy: 'no-user-gesture-required',
    spellcheck: false,
  };
}

/** This PC's displays, main one first: [{ id, name, width, height, primary }] (physical pixels). */
function listDisplays() {
  const primary = screen.getPrimaryDisplay();
  const all = screen.getAllDisplays().sort((a, b) => (b.id === primary.id) - (a.id === primary.id) || a.bounds.x - b.bounds.x);
  return all.map((d, i) => ({
    id: String(d.id),
    name: `Display ${i + 1}${d.id === primary.id ? ' (main)' : ''}`,
    width: Math.round(d.size.width * d.scaleFactor),
    height: Math.round(d.size.height * d.scaleFactor),
    primary: d.id === primary.id,
  }));
}

/**
 * The screen to capture: a display by id, or the main one (a game: the
 * helper keeps the game's window on it, and shows nothing of a game on
 * another monitor; see input-helper.cs MoveToDisplay, GameRegion).
 */
async function screenSource(displayId = null) {
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
  const display = (displayId && screen.getAllDisplays().find(d => String(d.id) === String(displayId))) || screen.getPrimaryDisplay();
  if (displayId && String(display.id) !== String(displayId)) throw new Error('That display is no longer connected');
  const source = sources.find(s => s.display_id === String(display.id)) || (displayId ? null : sources[0]);
  if (!source) throw new Error('No screen to capture');
  return {
    sourceId: source.id,
    width: Math.round(display.size.width * display.scaleFactor),
    height: Math.round(display.size.height * display.scaleFactor),
    rect: screen.dipToScreenRect(null, display.bounds), // physical pixels, for the mouse
    displayHz: Math.round(display.displayFrequency || 0) || null,
  };
}

// -----------------------------------------------------------------
// Host
// -----------------------------------------------------------------

class HostSession {
  /**
   * @param {object} opts
   * @param {object} opts.ctx
   * @param {object} opts.channel  the client's SecureChannel
   * @param {{ kind: 'game', game: object } | { kind: 'desktop', displayId: string, name: string }} opts.target
   *        what to stream. A game: input only reaches it, and the picture is hidden while it isn't
   *        in front (Game Streaming). A desktop: one display, all of it (Remote Desktop).
   * @param {boolean} opts.allowInput let the client use this PC's keyboard and mouse
   * @param {string} [opts.quality] auto | high | medium | low
   * @param {number} [opts.fps] frame rate cap: 30 | 60 | 120
   * @param {string} [opts.priority] what auto aims for: latency | balanced | quality
   * @param {(session: HostSession, reason: string, local: boolean) => void} opts.onEnd
   *        local: stopped on this PC (not by the client or a lost connection)
   * @param {'all'|'pad'} [opts.inputKinds] 'pad': only controllers (and bringing the game back to
   *        the front, and taps on the picture: a click there, only on the game); keyboard and mouse
   *        events from the client are dropped here (Phone Streaming)
   * @param {boolean} [opts.hidePointer] a game: keep every Windows pointer blank for the whole
   *        stream, so none is ever in the picture (Phone Streaming: a phone has no use for one)
   * @param {() => string} [opts.padAs] what the client's controllers become here: 'match' (default),
   *        'xbox' or 'ds4' (see input.js padKind); asked again for every controller state
   * @param {boolean} [opts.fullscreenOnStart] a game this stream starts: once it's in front on the
   *        streamed display, press its own full screen shortcut here once (toggleFill('key'); the
   *        host's setting, never a key from the client). Not for a game that was already running.
   */
  constructor({ ctx, channel, target, allowInput, quality, fps, priority, onEnd, inputKinds = 'all', hidePointer = false, padAs, fullscreenOnStart = false }) {
    this.ctx = ctx;
    this.channel = channel;
    this.target = target;
    this.kind = target.kind === 'desktop' ? 'desktop' : 'game';
    this.game = this.kind === 'game' ? target.game : null;
    this.allowInput = allowInput;
    this.padOnly = inputKinds === 'pad';
    this.hidePointer = hidePointer;
    this.padAs = padAs;
    this.audio = null;          // a game: its own programs' sound (GameAudio)
    this.captureReady = false;
    this.quality = cleanMode(quality);
    this.fps = cleanFps(fps);
    this.priority = cleanPriority(priority);
    this.input = null;
    this.onEnd = onEnd;
    this.id = crypto.randomBytes(8).toString('hex');
    this.win = null;
    this.ended = false;
    this.state = 'starting';
    this.startedAt = Date.now();
    this.timers = [];
    this.lastStats = null;
    this.paused = this.kind === 'game'; // a game's picture is hidden until the game is in front
    this.front = false;        // a game: its window is in front on this PC
    this.away = false;         // ... but on another monitor than the streamed one (picture hidden)
    // A game: the parts of the display that show it ('full', or pixel boxes);
    // everything else is blacked out (capture.js). null until the helper reports.
    this.region = null;
    this.gameSeen = false;     // its programs have been seen running
    this.filled = false;       // a game: its window fills the display ("Fill the screen", see toggleFill)
    this.filling = false;
    this.fullscreenOnStart = fullscreenOnStart === true;
    this.launchedHere = false; // a game: this stream started it (it wasn't running)
    this.startFullscreenDone = false;
  }

  get title() {
    return this.game ? this.game.customName || this.game.name : this.target.name;
  }

  async start() {
    if (this.kind === 'desktop') return this._startDesktop();
    if (!safeGameFolder(this.game.path)) throw new Error(`${this.title} can't be streamed: its folder (${this.game.path}) is too broad to tell the game apart from other programs`);
    // A custom launch command (an emulator): its program is the game too, by
    // exact path. One that could be the desktop, a shell or a browser is refused.
    const command = this.game.launchCommand;
    if (command && command.custom) {
      const why = unsafeGameProgram(command.program);
      if (why) throw new Error(`${this.title} can't be streamed: its launch command starts ${command.program}, which can't be told apart from the rest of this PC (${why}). Use a program that only runs the game, such as the emulator itself.`);
    }
    // A stream of this game whose client is gone (another device, or the other
    // service) is replaced: its picture and input go to this one.
    for (const other of [...liveSessions]) {
      if (other !== this && other.game && other.game.id === this.game.id && other.state === 'disconnected') {
        other.end('Replaced by a new stream of the game', { local: true });
      }
    }
    if (this.ended) return;
    liveSessions.add(this);
    const running = this.ctx.games.playing().includes(this.game.id);
    if (!running) {
      // Nobody at this PC can answer an admin prompt: start the game as the
      // current user (a launcher that asks for admin out of habit runs anyway).
      const result = await this.ctx.games.launch(this.game.id, { noElevation: true });
      if (!result.success) throw new Error(`Could not start ${this.title}: ${result.error || 'unknown error'}`);
      this.launchedHere = true;
    }
    const { rect, ...source } = await screenSource();
    if (this.ended) return;
    // What is the game on this PC: its folder and, for a custom command, its
    // program's exact file(s), as the app knows them (gameIdentity).
    const identity = gameIdentity(this.ctx, this.ctx.games.get(this.game.id) || this.game);
    for (const r of identity.refused) this.ctx.log.info(`Stream of ${this.title}: ${r.program} is not treated as the game (${r.why})`);
    if (identity.custom && identity.programs.length === 0) throw new Error(`${this.title} can't be streamed: its launch command's program can't be told apart from the rest of this PC`);
    // The helper always runs: it tells when the game is in front and when it
    // has closed, and only passes input to the game.
    this.input = new InputSink(this.ctx.dataPath, rect, this.ctx.log, {
      gameDir: this.game.path,
      gamePrograms: identity.programs,
      hidePointer: this.hidePointer,
      padAs: this.padAs,
      onNotice: text => this._toClient({ type: 'notice', text }),
      onGame: e => this._onGame(e),
    });
    // The game's sound only: never the rest of this PC's. If Windows can't
    // record it, the stream goes on without sound.
    this.audio = new GameAudio(this.ctx.dataPath, this.game.path, this.ctx.log, {
      gamePrograms: identity.programs,
      onSound: (data) => { if (this.captureReady) this._toCapture({ type: 'sound', data }); },
      onProblem: why => this._toClient({ type: 'notice', text: `Some of ${this.title}'s sound can't be streamed from this PC (${why}). Sound from the rest of the PC is never sent instead.` }),
    });
    this.timers.push(setTimeout(() => {
      if (!this.gameSeen) this.end(`${this.title} didn't start`, { local: true });
    }, GAME_START_TIMEOUT_MS));
    // The app learns the path a custom command's program really runs from a
    // few seconds after it starts (Windows may run another file): pass it on.
    if (identity.custom) {
      const known = new Set(identity.programs.map(p => p.toLowerCase()));
      const startedWith = String(identity.program).toLowerCase();
      this.timers.push(setInterval(() => {
        if (this.ended) return;
        const now = gameIdentity(this.ctx, this.ctx.games.get(this.game.id) || this.game);
        // The Launch target or its program changed meanwhile: keep what the stream started with.
        if (!now.custom || String(now.program).toLowerCase() !== startedWith) return;
        for (const program of now.programs) {
          if (known.has(program.toLowerCase())) continue;
          known.add(program.toLowerCase());
          this.ctx.log.info(`Stream of ${this.title}: ${program} is the game too (where its launch command runs from)`);
          if (this.input) this.input.addGameProgram(program);
          if (this.audio) this.audio.addGameProgram(program);
        }
      }, PROGRAMS_POLL_MS));
    }
    // Pointers blank before the capture starts: it pictures the pointer as it first sees it.
    await this.input.pointerReady;
    await this._openCapture(source);
  }

  /** A whole display, with this PC's keyboard and mouse (pointer kept on that display). */
  async _startDesktop() {
    const { rect, ...source } = await screenSource(this.target.displayId);
    if (this.ended) return;
    if (this.allowInput) {
      this.input = new InputSink(this.ctx.dataPath, rect, this.ctx.log, {
        onNotice: text => this._toClient({ type: 'notice', text }),
        onGame: e => { if (e.failed) this._toClient({ type: 'notice', text: `Keyboard and mouse stopped working: ${e.failed}` }); },
      });
    }
    await this._openCapture(source);
  }

  async _openCapture(source) {
    if (this.ended) return;
    this.win = new BrowserWindow({ show: false, width: 320, height: 240, webPreferences: windowPrefs('gs-capture') });
    const { ipc } = this.win.webContents;
    ipc.on('gs', (event, msg) => this._fromCapture(msg, source));
    this.win.webContents.on('render-process-gone', () => this.end('The capture stopped unexpectedly'));
    this.win.on('closed', () => { this.win = null; this.end('Capture window closed'); });
    await this.win.loadFile(path.join(__dirname, 'capture.html'));
    this.timers.push(setTimeout(() => {
      if (this.state !== 'connected') this.end('The stream could not connect. A firewall may be blocking it.');
    }, CONNECT_TIMEOUT_MS));
  }

  _fromCapture(msg, source) {
    if (!msg || typeof msg !== 'object' || this.ended) return;
    switch (msg.type) {
      case 'ready':
        this._toCapture({
          type: 'init', ...source, ...VIDEO, mode: this.quality, fpsCap: this.fps, priority: this.priority,
          input: this.allowInput, paused: this.paused,
          mask: this.kind === 'game', region: this.region,
          gameSound: this.kind === 'game',
        });
        this.captureReady = true;
        if (this.kind === 'game') this._toClient({ type: 'paused', paused: this.paused, starting: !this.gameSeen });
        break;
      case 'input':
        if (this.input && this.allowInput && (!this.padOnly || PAD_EVENTS.has(msg.e && msg.e.t))) this.input.send(msg.e);
        break;
      case 'offer':
      case 'candidate':
        this.channel.push('signal', { sessionId: this.id, msg });
        break;
      case 'stats':
        this.lastStats = msg;
        this.channel.push('signal', { sessionId: this.id, msg });
        break;
      case 'state':
        this._onState(msg.state);
        this.channel.push('signal', { sessionId: this.id, msg });
        break;
      case 'error':
        this.end(`Capture failed: ${msg.message}`);
        break;
      case 'log':
        this.ctx.log.info('capture:', msg.message);
        break;
      default:
        break;
    }
  }

  _onState(state) {
    const was = this.state;
    this.state = state;
    clearTimeout(this.disconnectTimer);
    // The client's menu: Toggle full screen (<key>) or Fill the screen.
    if (state === 'connected' && was !== 'connected' && this.kind === 'game') {
      this._tellFill();
      this._maybeStartFullscreen();
    }
    if (state !== 'connected' && this.input) this.input.send({ t: 'r' }); // don't leave keys held
    if (state === 'failed' || state === 'closed') this.end('The connection was lost');
    else if (state === 'disconnected') {
      this.disconnectTimer = setTimeout(() => this.end('The connection was lost'), DISCONNECTED_GRACE_MS);
    }
  }

  /**
   * From the helper: the game came to the front or went behind something
   * (the picture and sound are hidden meanwhile, so nothing else on this PC
   * is shown), its programs started or all closed, or the helper failed.
   */
  _onGame(e) {
    if (this.ended) return;
    if (e.failed) {
      this.end(`The host couldn't follow the game window: ${e.failed}`);
    } else if (typeof e.followed === 'string') {
      // A program the game started (its launcher's game, from another folder): the game too.
      this.ctx.log.info(`Stream of ${this.title}: ${e.followed} is the game too (started by it)`);
      rememberFollowed(this.game.id, e.followed);
      if (this.audio) this.audio.addGameProgram(e.followed);
    } else if (typeof e.fill === 'string') {
      if (e.fill === 'on') this.filled = true;
      else if (e.fill === 'off' || e.fill === 'changed' || e.fill === 'already') this.filled = false;
    } else if (e.region) {
      this.region = e.region;
      this._toCapture({ type: 'mask', region: e.region });
    } else if (typeof e.adminPrompt === 'boolean') {
      if (!e.adminPrompt) return;
      // Windows' admin prompt is on its own secure screen: it can't be seen or
      // answered from the stream (and is never shown in it).
      // The stream can't go on past it: stop, and say why.
      this.end(`${this.title} (or something else on the host PC) asked for administrator approval. That can only be given at the host PC, where the prompt is waiting, so the stream stopped.`, { local: true });
    } else if (typeof e.front === 'boolean') {
      this.front = e.front;
      this._setPaused(true);
      this._maybeStartFullscreen();
    } else if (typeof e.away === 'boolean') {
      // In front, but on another monitor of this PC: the helper is moving it back
      // (a game in exclusive full screen may not move). Nothing of it is shown meanwhile.
      if (e.away === this.away) return;
      this.away = e.away;
      this._setPaused();
      if (e.away) this._toClient({ type: 'notice', text: `${this.title} is on another screen of this PC, so the picture is hidden. If it doesn't come back, move it to the main screen at the host PC.` });
    } else if (e.untrusted) {
      this._toClient({ type: 'notice', text: `The host can't tell where ${this.title} is on its screen (its display settings may have changed), so the picture stays hidden. Restart the stream.` });
    } else if (typeof e.procs === 'number') {
      clearTimeout(this.goneTimer);
      if (e.procs > 0 && !this.gameSeen) {
        this.gameSeen = true;
        if (this.paused) this._toClient({ type: 'paused', paused: true, starting: false }); // running, but behind something
      } else if (e.procs === 0 && this.gameSeen) {
        // Every program of the game has closed (a launcher may restart it: wait a little).
        this.goneTimer = setTimeout(() => this.end(`${this.title} was closed`, { local: true }), GAME_GONE_MS);
      }
    }
  }

  /**
   * A game: the picture shows only while it's in front, on the streamed display.
   * @param {boolean} [always] tell the client even if nothing changed (as each fg report did)
   */
  _setPaused(always = false) {
    const paused = !this.front || this.away;
    if (paused === this.paused && !always) return;
    this.paused = paused;
    this._toCapture({ type: 'paused', paused });
    this._toClient({ type: 'paused', paused, starting: !this.gameSeen, away: this.away && this.front });
  }

  _toClient(msg) {
    if (!this.channel.closed) this.channel.push('signal', { sessionId: this.id, msg });
  }

  _toCapture(msg) {
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send('gs', msg);
  }

  /** From the client: the mode, and (newer clients) the frame rate cap and what auto aims for. */
  setQuality(mode, opts) {
    this.quality = cleanMode(mode);
    if (opts && typeof opts === 'object') {
      if (opts.fps !== undefined) this.fps = cleanFps(opts.fps);
      if (opts.priority !== undefined) this.priority = cleanPriority(opts.priority);
    }
    this._toCapture({ type: 'quality', mode: this.quality, fps: this.fps, priority: this.priority });
  }

  /**
   * The client's "Full screen on host (<key>)" / "Send F11 to the game" (mode
   * 'key') and "Fill the screen" / "Restore window" (mode 'fill'), from Game
   * Streaming and Phone Streaming.
   * 'key': the game's full screen shortcut (the app's per-game setting,
   * game.launchCommand.fullscreenKey, read here and never taken from the
   * client), or F11 when none is set, pressed on this PC so the game changes its
   * own window, as pressing it at this PC would (input-helper.cs FullscreenKey,
   * which checks the keys again and presses them only into the game in front).
   * 'fill': a toggle: the game's own main window made borderless and the size of
   * the streamed display, or put back as it was (the helper also puts it back
   * when the stream ends).
   * No mode (older clients): the shortcut when the game has one (after putting
   * back a window filled before it was set), else fill.
   * The client names nothing but the mode: only the game's window in front is
   * ever changed, and only on a connected game stream with the game in front on
   * the streamed display (as Phone Streaming's overlay key). The picture is
   * black while the window changes. Throws when it can't be asked now.
   * @param {'key'|'fill'} [mode]
   * @returns {Promise<{ filled: boolean, text: string, key: string|null }>}
   */
  async toggleFill(mode) {
    if (this.kind !== 'game') throw new Error('Only a game stream can fill the screen');
    if (this.state !== 'connected' || !this.input) throw new Error('The stream is still connecting');
    // The game's own full screen shortcut, as the app has it now (never from the client).
    const configured = gameFullscreenKey(this.ctx, this.game.id);
    let how = FILL_MODES.has(mode) ? mode : null;
    if (!how) how = configured && !this.filled ? 'key' : 'fill';
    const key = how === 'key' ? configured || fullscreenKeyCodes(DEFAULT_FULLSCREEN_KEY) : null;
    if (!this.front || this.away) {
      throw new Error(key ? FULLSCREEN_KEY_TEXT['not-front'](this.title) : FILL_TEXT['not-front'](this.title));
    }
    const label = configured ? configured.label : null;
    if (this.filling) return { filled: this.filled, text: FILL_TEXT.busy(this.title), key: label };
    this.filling = true;
    let result;
    let text;
    let what = 'fill the screen';
    try {
      if (key) {
        what = `full screen shortcut ${key.label}`;
        result = await this.input.pressFullscreenKey(key.codes);
        text = (FULLSCREEN_KEY_TEXT[result] || FULLSCREEN_KEY_TEXT.failed)(this.title, key.label);
      } else {
        result = await this.input.fill(!this.filled);
        text = (FILL_TEXT[result] || FILL_TEXT.failed)(this.title);
      }
    } finally {
      this.filling = false;
    }
    this.ctx.log.info(`Stream of ${this.title}: ${what}: ${result}`);
    this._tellFill(configured);
    return { filled: this.filled, text, key: label };
  }

  /**
   * Stream Settings' "Press the game's full screen shortcut when it starts": once,
   * for a game this stream started, a moment after it is first in front on the
   * streamed display with the stream connected. The key is the game's own
   * shortcut set in the app (or F11), as the menu's Full screen on host.
   */
  _maybeStartFullscreen() {
    if (!this.fullscreenOnStart || this.startFullscreenDone || !this.launchedHere) return;
    if (this.ended || this.state !== 'connected' || !this.front || this.away || !this.input) return;
    this.startFullscreenDone = true;
    this.timers.push(setTimeout(() => {
      if (this.ended) return;
      if (!this.front || this.away) {
        this.startFullscreenDone = false; // try again when it's back in front
        return;
      }
      this.toggleFill('key')
        .then(r => this._toClient({ type: 'notice', text: r.text }))
        .catch(err => this._toClient({ type: 'notice', text: err.message }));
    }, START_FULLSCREEN_DELAY_MS));
  }

  /** Tell the client what its menu offers: the game's full screen shortcut (null: none set) and whether it's filled. */
  _tellFill(key = gameFullscreenKey(this.ctx, this.game.id)) {
    this._toClient({ type: 'fill', on: this.filled, key: key ? key.label : null });
  }

  /** A signal from the client: only an answer or ICE candidates. */
  signal(msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'answer' && typeof msg.sdp === 'string' && msg.sdp.length < 100000) {
      this._toCapture({ type: 'answer', sdp: msg.sdp });
    } else if (msg.type === 'candidate' && msg.candidate && typeof msg.candidate === 'object') {
      const c = msg.candidate;
      this._toCapture({
        type: 'candidate',
        candidate: {
          candidate: String(c.candidate || '').slice(0, 1000),
          sdpMid: c.sdpMid == null ? null : String(c.sdpMid).slice(0, 32),
          sdpMLineIndex: Number.isInteger(c.sdpMLineIndex) ? c.sdpMLineIndex : null,
        },
      });
    }
  }

  /**
   * @param {string} reason shown to both sides
   * @param {{ local?: boolean }} [opts] local: stopped on this PC
   */
  end(reason = 'Stopped', { local = false } = {}) {
    if (this.ended) return;
    this.ended = true;
    liveSessions.delete(this);
    for (const t of this.timers) clearTimeout(t);
    clearTimeout(this.disconnectTimer);
    clearTimeout(this.goneTimer);
    if (this.input) this.input.close();
    this.input = null;
    if (this.audio) this.audio.close();
    this.audio = null;
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
    if (!this.channel.closed) this.channel.push('stream-ended', { sessionId: this.id, reason });
    this.ctx.log.info(`Stream of ${this.title} to ${this.channel.peer.name} ended: ${reason}`);
    this.onEnd(this, reason, local);
  }
}

// -----------------------------------------------------------------
// Client
// -----------------------------------------------------------------

class StreamWindow {
  /**
   * @param {object} opts
   * @param {object} opts.ctx
   * @param {string} opts.hostId
   * @param {string} opts.hostName
   * @param {() => Promise<object>} opts.getChannel  an open channel to the host
   * @param {string} opts.arg  what 'stream-start' asks for (a game id, a display id)
   * @param {string} opts.title
   * @param {'game'|'desktop'} [opts.kind]
   * @param {string} [opts.serviceName]  'Game Streaming', for messages
   * @param {object} opts.prefs the client's saved choices: { quality, fps, priority, volume, muted, showStats }
   * @param {(patch: object) => void} opts.savePrefs save some of them (the menu's "Save as my defaults",
   *        and the volume, mute and stats overlay, which are remembered as they change)
   * @param {boolean} [opts.canStopGame] the menu offers to close the game on the host
   * @param {boolean} [opts.startFullScreen] open the window in full screen (Stream Settings)
   * @param {(w: StreamWindow) => void} opts.onClosed
   */
  constructor({ ctx, hostId, hostName, getChannel, arg, title, kind = 'game', serviceName = 'Game Streaming', prefs = {}, savePrefs = () => {}, canStopGame = false, startFullScreen = false, onClosed }) {
    Object.assign(this, { ctx, hostId, hostName, getChannel, arg, title, kind, serviceName, savePrefs, canStopGame, startFullScreen, onClosed });
    this.prefs = prefs;
    this.quality = cleanMode(prefs.quality);
    this.fps = cleanFps(prefs.fps);
    this.priority = cleanPriority(prefs.priority);
    this.sessionId = null;
    this.channel = null;
    this.closed = false;
    this.pending = []; // signals from the host that arrived before the window was ready
    this.ready = false;
    this.ended = false; // the stream is over; the window only shows why
    this.pcState = null; // the player's WebRTC connection state
  }

  /**
   * Over, or its connection to the host's picture is lost: the library's
   * Stream / Resume button starts it again instead of showing this window.
   */
  get restartable() {
    return this.ended || this.pcState === 'failed' || this.pcState === 'disconnected' || this.pcState === 'closed';
  }

  async open() {
    this.win = new BrowserWindow({
      width: 1280,
      height: 760,
      minWidth: 480,
      minHeight: 300,
      backgroundColor: '#000000',
      title: `${this.title} on ${this.hostName}`,
      autoHideMenuBar: true,
      // The page asks for full screen to keep Esc (player.js, "keyboard and
      // mouse"): not fullscreenable, that only fills this window. The
      // window's own full screen (F11) is _setFullScreen.
      fullscreenable: false,
      webPreferences: windowPrefs('gs-player'),
    });
    this.win.setMenu(null);
    this.win.webContents.ipc.on('gs', (event, msg) => this._fromPlayer(msg));
    this.win.on('enter-full-screen', () => this._toPlayer({ type: 'fullscreen', on: true }));
    this.win.on('leave-full-screen', () => {
      if (this.win && !this.win.isDestroyed()) this.win.setFullScreenable(false);
      this._toPlayer({ type: 'fullscreen', on: false });
    });
    // Esc held down: Chromium leaves the page's full screen. That leaves the
    // window's too, and the page goes back to filling the window.
    this.win.on('leave-html-full-screen', () => {
      if (this.win && !this.win.isDestroyed() && this.win.isFullScreen()) this._setFullScreen(false);
      setTimeout(() => this._pageFullScreen(), 100);
    });
    // This PC's pointer is hidden over a game while the page asks for it, and
    // never while the window isn't in front.
    this.cursor = new CursorHider(this.ctx.dataPath, this.ctx.log);
    this.win.on('blur', () => this.cursor.set(false));
    this.win.on('closed', () => {
      this.win = null;
      this.close();
    });
    await this.win.loadFile(path.join(__dirname, 'player.html'));
    if (this.startFullScreen) this._setFullScreen(true);
    this._pageFullScreen();
  }

  /** The page in full screen inside the window (as a user gesture: the page can't ask on its own). */
  _pageFullScreen() {
    if (!this.win || this.win.isDestroyed() || this.closed) return;
    this.win.webContents.executeJavaScript('document.fullscreenElement || document.documentElement.requestFullscreen().catch(() => {}), 0', true)
      .catch(() => {});
  }

  _setFullScreen(on) {
    if (!this.win || this.win.isDestroyed() || on === this.win.isFullScreen()) return;
    if (on) this.win.setFullScreenable(true); // back off on 'leave-full-screen'
    this.win.setFullScreen(on);
  }

  async _begin() {
    try {
      this.channel = await this.getChannel();
      this._toPlayer({ type: 'status', text: this.kind === 'desktop' ? `Asking ${this.hostName} to share ${this.title}…` : `Asking ${this.hostName} to start ${this.title}…` });
      const result = await this.channel.request('stream-start', this.arg, { quality: this.quality, fps: this.fps, priority: this.priority });
      if (this.closed) {
        this.channel.request('stream-stop', result.sessionId).catch(() => {});
        return;
      }
      this.sessionId = result.sessionId;
      this._toPlayer({ type: 'status', text: 'Connecting…' });
      for (const msg of this.pending.splice(0)) this.fromHost('signal', msg);
    } catch (err) {
      this.ended = true;
      const reason = /^Unknown request/.test(err.message)
        ? `${this.hostName} has an older version of ${this.serviceName} that can't do this. Update Game Library Manager there, or restart it if it was just updated.`
        : err.message;
      this._toPlayer({ type: 'ended', reason });
    }
  }

  _fromPlayer(msg) {
    if (!msg || typeof msg !== 'object' || this.closed) return;
    if (msg.type === 'ready') {
      this.ready = true;
      const p = this.prefs;
      this._toPlayer({
        type: 'init', title: this.title, hostName: this.hostName, kind: this.kind, canStopGame: this.canStopGame,
        quality: this.quality, fps: this.fps, priority: this.priority,
        volume: Number.isFinite(p.volume) ? p.volume : 1, muted: p.muted === true, showStats: p.showStats === true,
      });
      this._begin();
    } else if ((msg.type === 'answer' || msg.type === 'candidate') && this.sessionId && this.channel) {
      this.channel.request('signal', this.sessionId, msg).catch(() => {});
    } else if (msg.type === 'quality' && this.sessionId && this.channel) {
      this.quality = cleanMode(msg.mode);
      if (msg.fps !== undefined) this.fps = cleanFps(msg.fps);
      if (msg.priority !== undefined) this.priority = cleanPriority(msg.priority);
      this.channel.request('stream-quality', this.sessionId, this.quality, { fps: this.fps, priority: this.priority })
        .catch(() => this._toPlayer({ type: 'notice', text: `${this.hostName} can't change the quality during a stream (older version)` }));
    } else if (msg.type === 'save-defaults') {
      this._save({ quality: cleanMode(msg.quality), fps: cleanFps(msg.fps), priority: cleanPriority(msg.priority) });
      this._toPlayer({ type: 'notice', text: 'Saved: new streams start with these picture settings' });
    } else if (msg.type === 'prefs') {
      const patch = {};
      if (Number.isFinite(msg.volume)) patch.volume = Math.max(0, Math.min(1, msg.volume));
      if (typeof msg.muted === 'boolean') patch.muted = msg.muted;
      if (typeof msg.showStats === 'boolean') patch.showStats = msg.showStats;
      this._save(patch);
    } else if (msg.type === 'stop') {
      this._stop(msg.closeGame === true && this.canStopGame);
    } else if (msg.type === 'fill') {
      this._fill(msg.mode === 'key' || msg.mode === 'fill' ? msg.mode : undefined);
    } else if (msg.type === 'pc-state') {
      this._onPcState(String(msg.state));
    } else if (msg.type === 'disconnect') {
      this.close();
    } else if (msg.type === 'fullscreen') {
      this._setFullScreen(msg.on === true);
    } else if (msg.type === 'page-fullscreen') {
      this._pageFullScreen();
    } else if (msg.type === 'cursor') {
      const focused = this.win && !this.win.isDestroyed() && this.win.isFocused();
      if (this.cursor) this.cursor.set(msg.hide === true && this.kind === 'game' && focused);
    }
  }

  _save(patch) {
    if (!Object.keys(patch).length) return;
    Object.assign(this.prefs, patch);
    try {
      this.savePrefs(patch);
    } catch (err) {
      this.ctx.log.info(`Could not save the stream settings: ${err.message}`);
    }
  }

  /** The menu's Stop the game: end the stream, and ask the host to close the game. */
  _stop(closeGame) {
    if (!this.sessionId || !this.channel) {
      this.close();
      return;
    }
    const sessionId = this.sessionId;
    this.channel.request('stream-stop', sessionId, { closeGame })
      .catch(err => this._toPlayer({ type: 'notice', text: `Could not stop the game: ${err.message}` }));
  }

  /**
   * The picture's connection failed: the stream is over (the host ends its side
   * too; told here in case the link to it still works).
   */
  _onPcState(state) {
    this.pcState = state;
    if (state !== 'failed' || this.ended) return;
    if (this.sessionId && this.channel && !this.channel.closed) this.channel.request('stream-stop', this.sessionId).catch(() => {});
    this.sessionId = null;
    this.ended = true;
    this._toPlayer({ type: 'ended', reason: `The connection to ${this.hostName} failed. Stream the game again from the library to reconnect.` });
  }

  /**
   * The menu's "Full screen on host" / "Send F11 to the game" (mode 'key') and
   * "Fill the screen" / "Restore window" (mode 'fill'): the host picks the keys
   * and the window, and says how it went.
   */
  _fill(mode) {
    if (this.kind !== 'game' || !this.sessionId || !this.channel) return;
    this.channel.request('stream-fill', this.sessionId, { mode })
      .then((r) => {
        if (!r || typeof r !== 'object') return;
        this._toPlayer({ type: 'fill', on: r.filled === true, key: typeof r.key === 'string' ? r.key : null });
        this._toPlayer({ type: 'notice', text: String(r.text || '') });
      })
      .catch((err) => {
        const text = /^Unknown request/.test(err.message)
          ? `${this.hostName} has an older version of ${this.serviceName} that can't do this. Update Game Library Manager there.`
          : err.message;
        this._toPlayer({ type: 'notice', text });
      });
  }

  _toPlayer(msg) {
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send('gs', msg);
  }

  /** A push from the host's channel. */
  fromHost(type, payload) {
    if (!payload || typeof payload !== 'object') return;
    if (!this.sessionId) {
      if (type === 'signal') this.pending.push(payload);
      return;
    }
    if (payload.sessionId !== this.sessionId) return;
    if (type === 'signal' && payload.msg && typeof payload.msg === 'object') this._toPlayer(payload.msg);
    else if (type === 'stream-ended') {
      this.ended = true;
      this._toPlayer({ type: 'ended', reason: String(payload.reason || 'The host stopped the stream') });
      this.sessionId = null;
    }
  }

  /** The connection to the host closed. */
  hostGone(reason) {
    this.ended = true;
    const technical = /^(read |write )?E[A-Z]+$|Connection closed/.test(String(reason));
    this._toPlayer({
      type: 'ended',
      reason: technical
        ? `Lost the connection to ${this.hostName}. It may have closed the app, gone to sleep or left the network.`
        : `Lost the connection to ${this.hostName}: ${reason}`,
    });
    this.sessionId = null;
  }

  focus() {
    if (this.win && !this.win.isDestroyed()) {
      if (this.win.isMinimized()) this.win.restore();
      this.win.focus();
    }
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    if (this.sessionId && this.channel && !this.channel.closed) {
      this.channel.request('stream-stop', this.sessionId).catch(() => {});
    }
    this.sessionId = null;
    if (this.cursor) this.cursor.close();
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
    this.onClosed(this);
  }
}

module.exports = { HostSession, StreamWindow, listDisplays };
