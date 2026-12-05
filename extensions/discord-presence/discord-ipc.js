/**
 * A minimal client for the Discord desktop app's local RPC pipe, enough to set
 * and clear a Rich Presence activity. No dependencies.
 *
 * Discord listens on the named pipes \\?\pipe\discord-ipc-0 … -9 (the first free
 * number; more than one when several Discord builds run at once). Each frame is
 *   int32 LE opcode | int32 LE length | UTF-8 JSON payload
 * Opcodes: 0 handshake, 1 frame, 2 close, 3 ping, 4 pong.
 *
 * The activity is tied to the pid passed with SET_ACTIVITY (this app's process),
 * and Discord clears it on its own when the pipe closes.
 */
const net = require('net');
const crypto = require('crypto');
const { EventEmitter } = require('events');

const OP = { HANDSHAKE: 0, FRAME: 1, CLOSE: 2, PING: 3, PONG: 4 };
const PIPE_COUNT = 10;
const CONNECT_TIMEOUT_MS = 2000;
const READY_TIMEOUT_MS = 5000;
const REPLY_TIMEOUT_MS = 5000;

function pipePath(n) {
  return process.platform === 'win32'
    ? `\\\\?\\pipe\\discord-ipc-${n}`
    : `${process.env.XDG_RUNTIME_DIR || process.env.TMPDIR || '/tmp'}/discord-ipc-${n}`;
}

function encode(op, payload) {
  const json = Buffer.from(JSON.stringify(payload), 'utf8');
  const header = Buffer.alloc(8);
  header.writeInt32LE(op, 0);
  header.writeInt32LE(json.length, 4);
  return Buffer.concat([header, json]);
}

function openPipe(file) {
  return new Promise((resolve, reject) => {
    const socket = net.createConnection(file);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error('timed out'));
    }, CONNECT_TIMEOUT_MS);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.removeAllListeners('error');
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

/**
 * Events: 'close' (the pipe closed or Discord sent CLOSE; payload: reason string).
 */
class DiscordIpc extends EventEmitter {
  /** @param {object} [opts] opts.pipePath(n) overrides where to look (tests) */
  constructor(clientId, opts = {}) {
    super();
    this.clientId = clientId;
    this.pipePath = opts.pipePath || pipePath;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.pending = new Map(); // nonce -> { resolve, reject, timer }
    this.user = null;         // from READY: { username, global_name, … }
    this.closed = false;
  }

  /** Connects to the first pipe that answers and completes the handshake. */
  async connect() {
    let lastError = null;
    for (let n = 0; n < PIPE_COUNT; n++) {
      if (this.closed) throw new Error('closed');
      let socket;
      try {
        socket = await openPipe(this.pipePath(n));
      } catch (err) {
        lastError = err;
        continue;
      }
      try {
        await this._handshake(socket);
        return this.user;
      } catch (err) {
        socket.destroy();
        this.socket = null;
        lastError = err;
        // A bad client id fails the same way on every pipe; stop here.
        if (err.code === 'BAD_CLIENT') throw err;
      }
    }
    const err = new Error(lastError && lastError.code === 'ENOENT'
      ? 'Discord isn\'t running'
      : `Couldn't connect to Discord${lastError ? ` (${lastError.message})` : ''}`);
    err.code = 'NOT_RUNNING';
    throw err;
  }

  _handshake(socket) {
    return new Promise((resolve, reject) => {
      this.socket = socket;
      this.buffer = Buffer.alloc(0);
      const timer = setTimeout(() => fail(new Error('Discord didn\'t answer the handshake')), READY_TIMEOUT_MS);
      const fail = (err) => {
        clearTimeout(timer);
        this.removeListener('_ready', ready);
        reject(err);
      };
      const ready = (data) => {
        clearTimeout(timer);
        this.user = (data && data.user) || null;
        resolve();
      };
      this.once('_ready', ready);
      this._handshakeFail = fail;

      socket.on('data', (chunk) => this._onData(chunk));
      socket.on('error', () => { /* 'close' follows */ });
      socket.on('close', () => {
        if (this.socket !== socket) return;
        this.socket = null;
        this._failPending(new Error('Discord closed the connection'));
        if (this._handshakeFail) fail(new Error('Discord closed the connection'));
        else this.emit('close', 'Discord closed the connection');
      });
      socket.write(encode(OP.HANDSHAKE, { v: 1, client_id: this.clientId }));
    }).finally(() => { this._handshakeFail = null; });
  }

  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 8) {
      const op = this.buffer.readInt32LE(0);
      const len = this.buffer.readInt32LE(4);
      if (this.buffer.length < 8 + len) return;
      const raw = this.buffer.subarray(8, 8 + len).toString('utf8');
      this.buffer = this.buffer.subarray(8 + len);
      let msg = null;
      try { msg = JSON.parse(raw); } catch { continue; }
      this._onMessage(op, msg);
    }
  }

  _onMessage(op, msg) {
    if (op === OP.PING) {
      this._write(OP.PONG, msg);
      return;
    }
    if (op === OP.CLOSE) {
      // e.g. { code: 4000, message: 'Invalid Client ID' }
      const err = new Error(msg && msg.message ? `Discord: ${msg.message}` : 'Discord closed the connection');
      if (msg && (msg.code === 4000 || /client id/i.test(msg.message || ''))) err.code = 'BAD_CLIENT';
      if (this._handshakeFail) this._handshakeFail(err);
      const socket = this.socket;
      this.socket = null;
      this._failPending(err);
      if (socket) socket.destroy();
      this.emit('close', err.message);
      return;
    }
    if (op !== OP.FRAME || !msg) return;
    if (msg.cmd === 'DISPATCH' && msg.evt === 'READY') {
      this.emit('_ready', msg.data);
      return;
    }
    if (msg.nonce && this.pending.has(msg.nonce)) {
      const { resolve, reject, timer } = this.pending.get(msg.nonce);
      this.pending.delete(msg.nonce);
      clearTimeout(timer);
      if (msg.evt === 'ERROR') {
        const err = new Error((msg.data && msg.data.message) || 'Discord returned an error');
        err.code = msg.data && msg.data.code;
        reject(err);
      } else {
        resolve(msg.data);
      }
    }
  }

  _write(op, payload) {
    if (!this.socket) return false;
    this.socket.write(encode(op, payload));
    return true;
  }

  _failPending(err) {
    for (const { reject, timer } of this.pending.values()) {
      clearTimeout(timer);
      reject(err);
    }
    this.pending.clear();
  }

  request(cmd, args) {
    return new Promise((resolve, reject) => {
      const nonce = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(nonce);
        reject(new Error('Discord didn\'t answer'));
      }, REPLY_TIMEOUT_MS);
      this.pending.set(nonce, { resolve, reject, timer });
      if (!this._write(OP.FRAME, { cmd, args, nonce })) {
        this.pending.delete(nonce);
        clearTimeout(timer);
        reject(new Error('Not connected to Discord'));
      }
    });
  }

  /** Sets the activity, or clears it with null. */
  setActivity(activity) {
    return this.request('SET_ACTIVITY', { pid: process.pid, activity: activity || undefined });
  }

  get connected() {
    return Boolean(this.socket) && !this._handshakeFail;
  }

  /** Closes the pipe; Discord drops the activity. Safe to call more than once. */
  close() {
    this.closed = true;
    const socket = this.socket;
    this.socket = null;
    this._failPending(new Error('closed'));
    if (socket) {
      try { socket.write(encode(OP.CLOSE, {})); } catch { /* already gone */ }
      socket.destroy();
    }
  }
}

module.exports = { DiscordIpc };
