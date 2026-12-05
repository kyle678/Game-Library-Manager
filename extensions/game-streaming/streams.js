/**
 * Streaming sessions, main process.
 *
 * Host side (HostSession): launches the game, opens a hidden capture window
 * (capture.html) that captures the screen and sound, and relays WebRTC
 * signaling between it and the client over the paired SecureChannel.
 *
 * Client side (StreamWindow): opens the stream window (player.html), asks the
 * host to start, and relays signaling between the window and the host.
 *
 * Over the SecureChannel:
 *   client -> host requests: 'stream-start' (gameId | null, { quality }) -> { sessionId, title }
 *                            'signal' (sessionId, msg), 'stream-stop' (sessionId)
 *                            'stream-quality' (sessionId, mode): auto | high | medium | low
 *   host -> client pushes:   'signal' { sessionId, msg }, 'stream-ended' { sessionId, reason }
 * Signal messages: offer / answer / candidate (WebRTC), and stats / state from the host.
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
const { InputSink } = require('./input');

const PRELOAD = path.join(__dirname, 'window-preload.js');
const CONNECT_TIMEOUT_MS = 30000;
const DISCONNECTED_GRACE_MS = 10000;

// The most a stream sends; adapt.js picks a step at or below it.
const VIDEO = { maxHeight: 1080, fps: 60, bitrate: 20000000 };
const QUALITY_MODES = new Set(['auto', 'high', 'medium', 'low']);
const cleanMode = mode => (QUALITY_MODES.has(mode) ? mode : 'auto');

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

/** The screen to capture: the one with the game's window would be ideal; for now the main display. */
async function primaryScreenSource() {
  const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: 0, height: 0 } });
  const display = screen.getPrimaryDisplay();
  const source = sources.find(s => s.display_id === String(display.id)) || sources[0];
  if (!source) throw new Error('No screen to capture');
  return {
    sourceId: source.id,
    width: Math.round(display.size.width * display.scaleFactor),
    height: Math.round(display.size.height * display.scaleFactor),
    rect: screen.dipToScreenRect(null, display.bounds), // physical pixels, for the mouse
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
   * @param {object|null} opts.game the game to launch, or null for the desktop
   * @param {boolean} opts.allowInput let the client use this PC's keyboard and mouse
   * @param {string} [opts.quality] auto | high | medium | low
   * @param {(session: HostSession, reason: string, local: boolean) => void} opts.onEnd
   *        local: stopped on this PC (not by the client or a lost connection)
   */
  constructor({ ctx, channel, game, allowInput, quality, onEnd }) {
    this.ctx = ctx;
    this.channel = channel;
    this.game = game;
    this.allowInput = allowInput;
    this.quality = cleanMode(quality);
    this.input = null;
    this.onEnd = onEnd;
    this.id = crypto.randomBytes(8).toString('hex');
    this.win = null;
    this.ended = false;
    this.state = 'starting';
    this.startedAt = Date.now();
    this.timers = [];
    this.lastStats = null;
  }

  get title() {
    return this.game ? (this.game.customName || this.game.name) : 'Desktop';
  }

  async start() {
    if (this.game) {
      const running = this.ctx.games.playing().includes(this.game.id);
      if (!running) {
        const result = await this.ctx.games.launch(this.game.id);
        if (!result.success) throw new Error(`Could not start ${this.title}: ${result.error || 'unknown error'}`);
      }
    }
    const { rect, ...source } = await primaryScreenSource();
    if (this.ended) return;
    if (this.allowInput) {
      this.input = new InputSink(this.ctx.dataPath, rect, this.ctx.log,
        text => this.channel.push('signal', { sessionId: this.id, msg: { type: 'notice', text } }));
    }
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
        this._toCapture({ type: 'init', ...source, ...VIDEO, mode: this.quality, input: Boolean(this.input) });
        break;
      case 'input':
        if (this.input) this.input.send(msg.e);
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
    this.state = state;
    clearTimeout(this.disconnectTimer);
    if (state !== 'connected' && this.input) this.input.send({ t: 'r' }); // don't leave keys held
    if (state === 'failed' || state === 'closed') this.end('The connection was lost');
    else if (state === 'disconnected') {
      this.disconnectTimer = setTimeout(() => this.end('The connection was lost'), DISCONNECTED_GRACE_MS);
    }
  }

  _toCapture(msg) {
    if (this.win && !this.win.isDestroyed()) this.win.webContents.send('gs', msg);
  }

  setQuality(mode) {
    this.quality = cleanMode(mode);
    this._toCapture({ type: 'quality', mode: this.quality });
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
    for (const t of this.timers) clearTimeout(t);
    clearTimeout(this.disconnectTimer);
    if (this.input) this.input.close();
    this.input = null;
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
   * @param {string|null} opts.gameId
   * @param {string} opts.title
   * @param {string} opts.quality auto | high | medium | low
   * @param {(w: StreamWindow) => void} opts.onClosed
   */
  constructor({ ctx, hostId, hostName, getChannel, gameId, title, quality, onClosed }) {
    Object.assign(this, { ctx, hostId, hostName, getChannel, gameId, title, onClosed });
    this.quality = cleanMode(quality);
    this.sessionId = null;
    this.channel = null;
    this.closed = false;
    this.pending = []; // signals from the host that arrived before the window was ready
    this.ready = false;
    this.ended = false; // the stream is over; the window only shows why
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
      webPreferences: windowPrefs('gs-player'),
    });
    this.win.setMenu(null);
    this.win.webContents.ipc.on('gs', (event, msg) => this._fromPlayer(msg));
    this.win.on('closed', () => {
      this.win = null;
      this.close();
    });
    await this.win.loadFile(path.join(__dirname, 'player.html'));
  }

  async _begin() {
    try {
      this.channel = await this.getChannel();
      this._toPlayer({ type: 'status', text: `Asking ${this.hostName} to start ${this.title}…` });
      const result = await this.channel.request('stream-start', this.gameId, { quality: this.quality });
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
        ? `${this.hostName} has an older version of Game Streaming that can't do this. Update Game Library Manager there, or restart it if it was just updated.`
        : err.message;
      this._toPlayer({ type: 'ended', reason });
    }
  }

  _fromPlayer(msg) {
    if (!msg || typeof msg !== 'object' || this.closed) return;
    if (msg.type === 'ready') {
      this.ready = true;
      this._toPlayer({ type: 'init', title: this.title, hostName: this.hostName, quality: this.quality });
      this._begin();
    } else if ((msg.type === 'answer' || msg.type === 'candidate') && this.sessionId && this.channel) {
      this.channel.request('signal', this.sessionId, msg).catch(() => {});
    } else if (msg.type === 'quality' && this.sessionId && this.channel) {
      this.quality = cleanMode(msg.mode);
      this.channel.request('stream-quality', this.sessionId, this.quality)
        .catch(() => this._toPlayer({ type: 'notice', text: `${this.hostName} can't change the quality during a stream (older version)` }));
    }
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
    if (this.win && !this.win.isDestroyed()) this.win.destroy();
    this.win = null;
    this.onClosed(this);
  }
}

module.exports = { HostSession, StreamWindow };
