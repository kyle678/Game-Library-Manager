/**
 * The encrypted, authenticated connection between a client and a host.
 *
 * On the wire: frames of a 4-byte big-endian length, then the body. The two
 * hello frames are plain JSON; every frame after them is AES-256-GCM.
 *
 * Handshake (the client speaks first):
 *   1. client -> hello { mode: 'pair' | 'auth', service, deviceId, name, eph, nonce }
 *   2. host   -> hello { deviceId, name, eph, nonce }   (or { t: 'error' } and close)
 *   3. Both: shared = X25519(own ephemeral, peer's ephemeral);
 *      transcript = SHA-256 of both hello frames;
 *      proof material = the 256-bit pairing secret ('auth'), or
 *                       scrypt(PIN, transcript) ('pair');
 *      keys = HKDF-SHA256(shared || proof material, salt transcript,
 *                         info "glm-<service> v1") -> one key per direction.
 *   The service ('game-streaming', 'remote-desktop') keeps the two apart:
 *   pairing one never lets a PC into the other, even on the wrong port. A
 *   hello without one is Game Streaming (its first versions).
 *   4. client -> encrypted { t: 'auth' }: the host can only decrypt it if the client
 *      used the same PIN or secret.
 *   5. host   -> encrypted { t: 'welcome', ... }: the client can only decrypt it if
 *      the host did. In 'pair' mode it carries the new pairing secret.
 *
 * The ephemeral keys mean someone who only listens learns nothing, not even the
 * PIN. Someone who sits in the middle while pairing could try PINs offline;
 * scrypt makes each guess slow (about 0.1 s and 64 MB), so trying a
 * million PINs takes over a day on one core, while a PIN lasts 2 minutes and a handshake 20 s.
 */
const crypto = require('crypto');
const { EventEmitter } = require('events');

const PROTOCOL_VERSION = 1;
const MAX_HELLO_BYTES = 4 * 1024;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
const HANDSHAKE_TIMEOUT_MS = 20000;
const REQUEST_TIMEOUT_MS = 30000;
const PING_EVERY_MS = 15000;
const IDLE_TIMEOUT_MS = 45000;
const DEFAULT_SERVICE = 'game-streaming';
const SERVICES = new Set(['game-streaming', 'remote-desktop']);
const SERVICE_NAMES = { 'game-streaming': 'Game Streaming', 'remote-desktop': 'Remote Desktop' };
const SCRYPT = { N: 1 << 16, r: 8, p: 1, maxmem: 128 * 1024 * 1024 };
const TAG_BYTES = 16;

const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

function makeEphemeral() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const raw = publicKey.export({ type: 'spki', format: 'der' }).subarray(X25519_SPKI_PREFIX.length);
  return { privateKey, raw };
}

function x25519(privateKey, peerRaw) {
  if (!Buffer.isBuffer(peerRaw) || peerRaw.length !== 32) throw new Error('Bad key');
  const publicKey = crypto.createPublicKey({ key: Buffer.concat([X25519_SPKI_PREFIX, peerRaw]), format: 'der', type: 'spki' });
  return crypto.diffieHellman({ privateKey, publicKey });
}

function scryptAsync(pin, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(String(pin), salt, 32, SCRYPT, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

function lengthPrefixed(...parts) {
  return Buffer.concat(parts.flatMap((p) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(p.length);
    return [len, p];
  }));
}

async function deriveKeys(shared, proofMaterial, helloClient, helloHost, service) {
  const transcript = crypto.createHash('sha256').update(lengthPrefixed(helloClient, helloHost)).digest();
  const material = proofMaterial.kind === 'pin' ? await scryptAsync(proofMaterial.pin, transcript) : proofMaterial.secret;
  const okm = Buffer.from(crypto.hkdfSync('sha256', Buffer.concat([shared, material]), transcript, `glm-${service} v1`, 64));
  return { c2s: okm.subarray(0, 32), s2c: okm.subarray(32, 64) };
}

/** Reads length-prefixed frames from a socket. */
class FrameReader {
  constructor(socket, onFrame, onError) {
    this.buffer = Buffer.alloc(0);
    this.limit = MAX_HELLO_BYTES;
    this.onFrame = onFrame;
    this.onError = onError;
    this.listener = (chunk) => this._push(chunk);
    socket.on('data', this.listener);
  }

  _push(chunk) {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, chunk]) : chunk;
    while (this.buffer.length >= 4) {
      const len = this.buffer.readUInt32BE(0);
      if (len > this.limit) {
        this.onError(new Error('Frame too large'));
        this.buffer = Buffer.alloc(0);
        return;
      }
      if (this.buffer.length < 4 + len) return;
      const frame = this.buffer.subarray(4, 4 + len);
      this.buffer = this.buffer.subarray(4 + len);
      this.onFrame(Buffer.from(frame));
    }
  }
}

function writeFrame(socket, body) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(body.length);
  socket.write(Buffer.concat([len, body]));
}

function parseJson(buf) {
  try {
    const value = JSON.parse(buf.toString('utf8'));
    return value && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

function nonceFor(counter) {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(BigInt(counter), 4);
  return nonce;
}

/**
 * An authenticated connection. Messages are JSON objects.
 * Events: 'push' (type, payload), 'close' (reason).
 * request(type, ...args) -> promise; handle(type, fn) answers the peer's requests.
 */
class SecureChannel extends EventEmitter {
  constructor(socket, reader, sendKey, recvKey, peer) {
    super();
    this.socket = socket;
    this.reader = reader;
    this.sendKey = sendKey;
    this.recvKey = recvKey;
    this.sendCounter = 0;
    this.recvCounter = 0;
    this.peer = peer;
    this.closed = false;
    this.pending = new Map();
    this.nextId = 1;
    this.handlers = new Map();
    this.lastSeen = Date.now();
    this.remoteAddress = socket.remoteAddress;
    this.localAddress = socket.localAddress;

    reader.limit = MAX_FRAME_BYTES;
    reader.onFrame = (frame) => this._receive(frame);
    reader.onError = (err) => this.close(err.message);
    socket.on('close', () => this.close('Connection closed'));
    socket.on('error', (err) => this.close(err.message));
    this.pinger = setInterval(() => {
      if (Date.now() - this.lastSeen > IDLE_TIMEOUT_MS) this.close('The other PC stopped answering');
      else this._send({ t: 'ping' });
    }, PING_EVERY_MS);
  }

  _encrypt(obj) {
    const cipher = crypto.createCipheriv('aes-256-gcm', this.sendKey, nonceFor(this.sendCounter++));
    const body = Buffer.concat([cipher.update(JSON.stringify(obj), 'utf8'), cipher.final(), cipher.getAuthTag()]);
    return body;
  }

  _decrypt(frame) {
    if (frame.length < TAG_BYTES) throw new Error('Short frame');
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.recvKey, nonceFor(this.recvCounter));
    decipher.setAuthTag(frame.subarray(frame.length - TAG_BYTES));
    const plain = Buffer.concat([decipher.update(frame.subarray(0, frame.length - TAG_BYTES)), decipher.final()]);
    this.recvCounter++;
    return parseJson(plain);
  }

  _send(obj) {
    if (this.closed) return false;
    writeFrame(this.socket, this._encrypt(obj));
    return true;
  }

  async _receive(frame) {
    let msg;
    try {
      msg = this._decrypt(frame);
    } catch {
      this.close('A message failed its integrity check');
      return;
    }
    if (!msg) return;
    this.lastSeen = Date.now();
    switch (msg.t) {
      case 'ping':
        this._send({ t: 'pong' });
        break;
      case 'pong':
        break;
      case 'res': {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(new Error(typeof msg.error === 'string' ? msg.error : 'Request failed'));
        break;
      }
      case 'req': {
        const handler = this.handlers.get(msg.type);
        let reply;
        try {
          if (!handler) throw new Error(`Unknown request "${msg.type}"`);
          const args = Array.isArray(msg.args) ? msg.args : [];
          reply = { t: 'res', id: msg.id, ok: true, result: await handler(...args) };
        } catch (err) {
          reply = { t: 'res', id: msg.id, ok: false, error: String(err && err.message || err) };
        }
        this._send(reply);
        break;
      }
      case 'push':
        this.emit('push', msg.type, msg.payload);
        break;
      default:
        break;
    }
  }

  handle(type, fn) {
    this.handlers.set(type, fn);
  }

  request(type, ...args) {
    if (this.closed) return Promise.reject(new Error('Not connected'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('The other PC took too long to answer'));
      }, REQUEST_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, timer });
      this._send({ t: 'req', id, type, args });
    });
  }

  push(type, payload) {
    return this._send({ t: 'push', type, payload });
  }

  close(reason = 'Closed') {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pinger);
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    this.pending.clear();
    this.socket.destroy();
    this.emit('close', reason);
  }
}

/** Waits for the next frame from a FrameReader during the handshake. */
function frameQueue(socket) {
  const frames = [];
  const waiters = [];
  let failure = null;
  const fail = (err) => {
    failure = failure || err;
    while (waiters.length) waiters.shift().reject(failure);
  };
  const reader = new FrameReader(socket, (frame) => {
    if (waiters.length) waiters.shift().resolve(frame);
    else frames.push(frame);
  }, fail);
  socket.on('close', () => fail(new Error('The connection closed during the handshake')));
  socket.on('error', fail);
  return {
    reader,
    /** Frames that arrived after the handshake's last one, for the SecureChannel. */
    drain() {
      return frames.splice(0);
    },
    next() {
      if (frames.length) return Promise.resolve(frames.shift());
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => waiters.push({ resolve, reject }));
    },
  };
}

function withTimeout(promise, ms, message) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

class HandshakeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

function checkHello(msg) {
  return msg && msg.t === 'hello' && msg.v === PROTOCOL_VERSION
    && typeof msg.deviceId === 'string' && /^[0-9a-f]{32}$/.test(msg.deviceId)
    && typeof msg.name === 'string' && msg.name.length <= 64
    && typeof msg.eph === 'string' && typeof msg.nonce === 'string';
}

/**
 * Client side. proof is { kind: 'pin', pin } or { kind: 'secret', secret: Buffer }.
 * expectHostId: in 'auth' mode, the host's device id we paired with.
 * Resolves to { channel, welcome } or rejects with a HandshakeError.
 */
async function clientHandshake(socket, { mode, identity, proof, expectHostId = null, service = DEFAULT_SERVICE }) {
  const queue = frameQueue(socket);
  const run = async () => {
    const eph = makeEphemeral();
    const helloClient = Buffer.from(JSON.stringify({
      t: 'hello', v: PROTOCOL_VERSION, mode, service, deviceId: identity.deviceId, name: identity.name,
      eph: eph.raw.toString('base64'), nonce: crypto.randomBytes(32).toString('base64'),
    }));
    writeFrame(socket, helloClient);
    const helloHost = await queue.next();
    const msg = parseJson(helloHost);
    if (msg && msg.t === 'error') throw new HandshakeError(String(msg.code || 'refused'), String(msg.message || 'The host refused the connection'));
    if (!checkHello(msg)) throw new HandshakeError('protocol', 'The other PC answered with something unexpected');
    if (expectHostId && msg.deviceId !== expectHostId) throw new HandshakeError('wrong-host', 'A different PC answered at this address');
    const shared = x25519(eph.privateKey, Buffer.from(msg.eph, 'base64'));
    const keys = await deriveKeys(shared, proof, helloClient, helloHost, service);
    const peer = { deviceId: msg.deviceId, name: msg.name };
    // Our first encrypted frame; then the host's welcome proves it knew the same PIN or secret.
    const tmp = new SecureChannelBuilder(keys.c2s, keys.s2c);
    writeFrame(socket, tmp.encrypt({ t: 'auth' }));
    const reply = await queue.next();
    const plain = parseJson(reply);
    if (plain && plain.t === 'error') throw new HandshakeError(String(plain.code || 'refused'), String(plain.message || 'Refused'));
    let welcome;
    try {
      welcome = tmp.decrypt(reply);
    } catch {
      throw new HandshakeError('bad-proof', 'The other PC could not prove it is the one you paired with');
    }
    if (!welcome || welcome.t !== 'welcome') throw new HandshakeError('protocol', 'Unexpected answer');
    const channel = new SecureChannel(socket, queue.reader, keys.c2s, keys.s2c, peer);
    channel.sendCounter = tmp.sendCounter;
    channel.recvCounter = tmp.recvCounter;
    for (const frame of queue.drain()) channel._receive(frame);
    return { channel, welcome };
  };
  try {
    return await withTimeout(run(), HANDSHAKE_TIMEOUT_MS, 'The connection timed out');
  } catch (err) {
    socket.destroy();
    throw err instanceof HandshakeError ? err : new HandshakeError('failed', err.message);
  }
}

/**
 * Host side. decide(hello) returns { proof } to go on, or { error: { code, message } }.
 * onProofFailed(hello) is told about a wrong PIN or secret.
 * welcomeFor(hello) returns extra fields for the welcome (e.g. a new pairing secret).
 * Resolves to { channel, hello } or rejects.
 */
async function serverHandshake(socket, { identity, decide, onProofFailed, welcomeFor, service = DEFAULT_SERVICE }) {
  const queue = frameQueue(socket);
  const run = async () => {
    const helloClient = await queue.next();
    const msg = parseJson(helloClient);
    if (!checkHello(msg) || (msg.mode !== 'pair' && msg.mode !== 'auth')) {
      writeFrame(socket, Buffer.from(JSON.stringify({ t: 'error', code: 'protocol', message: 'Unsupported client version' })));
      throw new HandshakeError('protocol', 'Bad hello');
    }
    const theirs = msg.service === undefined ? DEFAULT_SERVICE : msg.service;
    if (theirs !== service) {
      const name = SERVICE_NAMES[theirs] || 'another service';
      const message = `This address is for ${SERVICE_NAMES[service]}, not ${name}. Check the port.`;
      writeFrame(socket, Buffer.from(JSON.stringify({ t: 'error', code: 'wrong-service', message })));
      throw new HandshakeError('wrong-service', message);
    }
    const decision = await decide(msg);
    if (decision.error) {
      writeFrame(socket, Buffer.from(JSON.stringify({ t: 'error', ...decision.error })));
      throw new HandshakeError(decision.error.code, decision.error.message);
    }
    const eph = makeEphemeral();
    const helloHost = Buffer.from(JSON.stringify({
      t: 'hello', v: PROTOCOL_VERSION, deviceId: identity.deviceId, name: identity.name,
      eph: eph.raw.toString('base64'), nonce: crypto.randomBytes(32).toString('base64'),
    }));
    writeFrame(socket, helloHost);
    const shared = x25519(eph.privateKey, Buffer.from(msg.eph, 'base64'));
    const keys = await deriveKeys(shared, decision.proof, helloClient, helloHost, service);
    const tmp = new SecureChannelBuilder(keys.s2c, keys.c2s);
    const auth = await queue.next();
    let opened;
    try {
      opened = tmp.decrypt(auth);
    } catch {
      opened = null;
    }
    if (!opened || opened.t !== 'auth') {
      onProofFailed(msg);
      const wrong = msg.mode === 'pair' ? 'Wrong PIN' : 'This PC is not paired any more';
      writeFrame(socket, Buffer.from(JSON.stringify({ t: 'error', code: 'bad-proof', message: wrong })));
      throw new HandshakeError('bad-proof', wrong);
    }
    const extra = (await welcomeFor(msg)) || {};
    writeFrame(socket, tmp.encrypt({ ...extra, t: 'welcome' }));
    const channel = new SecureChannel(socket, queue.reader, keys.s2c, keys.c2s, { deviceId: msg.deviceId, name: msg.name });
    channel.sendCounter = tmp.sendCounter;
    channel.recvCounter = tmp.recvCounter;
    for (const frame of queue.drain()) channel._receive(frame);
    return { channel, hello: msg };
  };
  try {
    return await withTimeout(run(), HANDSHAKE_TIMEOUT_MS, 'Handshake timed out');
  } catch (err) {
    // Give the error frame a moment to leave before closing.
    socket.end();
    setTimeout(() => socket.destroy(), 500);
    throw err;
  }
}

/** Encrypts/decrypts the handshake's last two frames with the same counters a SecureChannel uses. */
class SecureChannelBuilder {
  constructor(sendKey, recvKey) {
    this.sendKey = sendKey;
    this.recvKey = recvKey;
    this.sendCounter = 0;
    this.recvCounter = 0;
  }

  encrypt(obj) {
    return SecureChannel.prototype._encrypt.call(this, obj);
  }

  decrypt(frame) {
    return SecureChannel.prototype._decrypt.call(this, frame);
  }
}

module.exports = { clientHandshake, serverHandshake, HandshakeError, PROTOCOL_VERSION, SERVICES };
