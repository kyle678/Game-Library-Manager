/**
 * Game Streaming, main process: hosting (a TCP server paired PCs connect to),
 * discovery, pairing with a PIN, and the client side that browses another PC's
 * library.
 *
 * Saved in storage:
 *   identity: { deviceId }                       this PC's random id
 *   settings: { hosting, name, port, allowOutside, allowInput, closeUnwatched, quality }
 *   clients:  [{ deviceId, name, pairedAt, lastSeen, lastAddress }]   PCs paired to stream from this one
 *   hosts:    [{ deviceId, name, address, port, pairedAt, lastConnected }] PCs this one streams from
 * The pairing secrets are kept apart, in ctx.dataPath\pairing-secrets.json
 * ("client:<id>" / "host:<id>"), so they're never in library exports, and are
 * sealed with Electron's safeStorage (Windows DPAPI) when Windows offers it.
 */
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { clientHandshake, serverHandshake } = require('./secure-channel');
const network = require('./network');
const { HostSession, StreamWindow } = require('./streams');
const { closeGame, idleMs } = require('./input');

const DEFAULT_PORT = 47700;
const DISCOVERY_PORT = 47701;
const PIN_TTL_MS = 2 * 60 * 1000;
const PIN_TRIES = 3;
const MAX_HANDSHAKES = 8;
const IP_FAILURE_LIMIT = 5;
const IP_BLOCK_MS = 10 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 8000;
const UNWATCHED_CLOSE_MS = 10 * 60 * 1000; // close a game no one has watched for this long
const CLOSE_GRACE_S = 20;                  // time a game gets to close itself before it's ended

let ctx = null;
let server = null;
let responder = null;
let hostStatus = { listening: false, port: null, error: null };
let pairing = null;        // { pin, expiresAt, failures, timer }
let handshakes = 0;
const ipFailures = new Map(); // address -> { count, until }
const sessions = new Set();   // host side: open channels from clients
const remotes = new Map();    // client side: host deviceId -> { channel } | { connecting: Promise }
let hostSession = null;       // host side: the stream being sent (one at a time)
let streamWindow = null;      // client side: the stream being watched (one at a time)
const unwatched = new Map();  // host side: gameId -> { timer, since, title }, games waiting to be closed

// -----------------------------------------------------------------
// Storage
// -----------------------------------------------------------------

function safeStorage() {
  try {
    const { safeStorage: s } = require('electron');
    return s && s.isEncryptionAvailable() ? s : null;
  } catch {
    return null;
  }
}

function seal(buffer) {
  const s = safeStorage();
  if (s) return { kind: 'dpapi', data: s.encryptString(buffer.toString('base64')).toString('base64') };
  return { kind: 'plain', data: buffer.toString('base64') };
}

function unseal(sealed) {
  if (!sealed || typeof sealed.data !== 'string') return null;
  try {
    if (sealed.kind === 'dpapi') {
      const s = safeStorage();
      if (!s) return null;
      return Buffer.from(s.decryptString(Buffer.from(sealed.data, 'base64')), 'base64');
    }
    return Buffer.from(sealed.data, 'base64');
  } catch {
    return null; // e.g. data imported from another Windows account
  }
}

function secretsFile() {
  return path.join(ctx.dataPath, 'pairing-secrets.json');
}

function readSecrets() {
  try {
    const data = JSON.parse(fs.readFileSync(secretsFile(), 'utf8'));
    return data && typeof data === 'object' ? data : {};
  } catch {
    return {};
  }
}

function writeSecrets(all) {
  ctx.ensureDataPath();
  const tmp = `${secretsFile()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(all));
  fs.renameSync(tmp, secretsFile());
}

/** The pairing secret for 'client:<id>' or 'host:<id>', or null. */
function getSecret(key) {
  const secret = unseal(readSecrets()[key]);
  return secret && secret.length === 32 ? secret : null;
}

function setSecret(key, buffer) {
  writeSecrets({ ...readSecrets(), [key]: seal(buffer) });
}

function deleteSecret(key) {
  const all = readSecrets();
  if (!(key in all)) return;
  delete all[key];
  writeSecrets(all);
}

function identity() {
  let saved = ctx.storage.get('identity', null);
  if (!saved || typeof saved.deviceId !== 'string' || !/^[0-9a-f]{32}$/.test(saved.deviceId)) {
    saved = { deviceId: crypto.randomBytes(16).toString('hex') };
    ctx.storage.set('identity', saved);
  }
  return { deviceId: saved.deviceId, name: deviceName() };
}

function cleanName(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, 64);
}

function settings() {
  const s = ctx.storage.get('settings', {}) || {};
  const port = Number(s.port);
  return {
    hosting: s.hosting === true,
    name: cleanName(s.name),
    port: Number.isInteger(port) && port >= 1024 && port <= 65535 && port !== DISCOVERY_PORT ? port : DEFAULT_PORT,
    allowOutside: s.allowOutside === true,
    allowInput: s.allowInput !== false,
    closeUnwatched: s.closeUnwatched !== false,
    quality: ['auto', 'high', 'medium', 'low'].includes(s.quality) ? s.quality : 'auto', // as a client
  };
}

function deviceName() {
  return settings().name || cleanName(os.hostname()) || 'This PC';
}

const list = key => (Array.isArray(ctx.storage.get(key, [])) ? ctx.storage.get(key, []) : [])
  .filter(e => e && typeof e.deviceId === 'string');
const clients = () => list('clients');
const hosts = () => list('hosts');

function saveClient(entry) {
  ctx.storage.set('clients', [...clients().filter(c => c.deviceId !== entry.deviceId), entry]);
}

function saveHost(entry) {
  ctx.storage.set('hosts', [...hosts().filter(h => h.deviceId !== entry.deviceId), entry]);
}

function updateClient(deviceId, patch) {
  const entry = clients().find(c => c.deviceId === deviceId);
  if (entry) saveClient({ ...entry, ...patch });
}

function updateHost(deviceId, patch) {
  const entry = hosts().find(h => h.deviceId === deviceId);
  if (entry) saveHost({ ...entry, ...patch });
}

// -----------------------------------------------------------------
// State for the page
// -----------------------------------------------------------------

function state() {
  const me = identity();
  const connectedClients = new Set([...sessions].map(ch => ch.peer.deviceId));
  return {
    deviceId: me.deviceId,
    name: me.name,
    defaultName: cleanName(os.hostname()) || 'This PC',
    settings: settings(),
    secureStorage: Boolean(safeStorage()),
    hosting: {
      ...hostStatus,
      addresses: network.localNetworks().map(n => n.address),
    },
    pairing: pairing ? { pin: pairing.pin, expiresAt: pairing.expiresAt } : null,
    clients: clients().map(c => ({
      deviceId: c.deviceId, name: c.name, pairedAt: c.pairedAt || null, lastSeen: c.lastSeen || null,
      connected: connectedClients.has(c.deviceId),
    })),
    hosts: hosts().map(h => ({
      deviceId: h.deviceId, name: h.name, address: h.address, port: h.port,
      pairedAt: h.pairedAt || null, lastConnected: h.lastConnected || null,
      connected: Boolean(remotes.get(h.deviceId) && remotes.get(h.deviceId).channel),
      usable: Boolean(getSecret(`host:${h.deviceId}`)),
    })),
    closing: [...unwatched].map(([gameId, u]) => ({ gameId, title: u.title, at: u.since + UNWATCHED_CLOSE_MS })),
    streaming: hostSession ? {
      title: hostSession.title, to: hostSession.channel.peer.name, state: hostSession.state, since: hostSession.startedAt,
    } : null,
    watching: streamWindow ? { hostId: streamWindow.hostId, title: streamWindow.title } : null,
  };
}

let stateTimer = null;
function pushState() {
  if (!ctx || stateTimer) return;
  stateTimer = setTimeout(() => {
    stateTimer = null;
    if (ctx) ctx.ipc.send('state', state());
  }, 50);
}

// -----------------------------------------------------------------
// Hosting
// -----------------------------------------------------------------

function cancelPairing() {
  if (!pairing) return;
  clearTimeout(pairing.timer);
  pairing = null;
  pushState();
}

function startPairing() {
  if (!hostStatus.listening) throw new Error('Turn hosting on first');
  cancelPairing();
  const pin = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  pairing = {
    pin,
    expiresAt: Date.now() + PIN_TTL_MS,
    failures: 0,
    timer: setTimeout(cancelPairing, PIN_TTL_MS),
  };
  pushState();
  return { pin, expiresAt: pairing.expiresAt };
}

function ipBlocked(address) {
  const entry = ipFailures.get(address);
  return Boolean(entry && entry.until && entry.until > Date.now());
}

function noteIpFailure(address) {
  const entry = ipFailures.get(address) || { count: 0, until: 0 };
  entry.count += 1;
  if (entry.count >= IP_FAILURE_LIMIT) {
    entry.count = 0;
    entry.until = Date.now() + IP_BLOCK_MS;
    ctx.log.warn(`Blocked ${address} for 10 minutes after repeated failed connections`);
  }
  ipFailures.set(address, entry);
}

/** The library as a paired client sees it: installed games that aren't hidden. */
function remoteLibrary() {
  const hidden = new Set(ctx.library.hidden());
  const favorites = new Set(ctx.library.favorites());
  return ctx.games.list().filter(g => !hidden.has(g.id)).map((g) => {
    const playtime = g.playtime || {};
    return {
      id: g.id,
      name: g.customName || g.name,
      genres: (Array.isArray(g.customGenres) ? g.customGenres : g.genres || []).slice(0, 20),
      source: g.source,
      playtimeMs: Number(playtime.totalMs) || 0,
      lastPlayed: g.lastPlayed || playtime.lastPlayed || null,
      folderSize: typeof g.folderSize === 'number' ? g.folderSize : null,
      favorite: favorites.has(g.id),
      launchable: Boolean(g.launchTarget || (g.executables && g.executables.length) || g.appid),
    };
  });
}

function attachSession(channel) {
  sessions.add(channel);
  const { deviceId } = channel.peer;
  updateClient(deviceId, { lastSeen: Date.now(), lastAddress: channel.remoteAddress, name: channel.peer.name });
  channel.handle('library', () => ({ hostName: deviceName(), games: remoteLibrary() }));
  channel.handle('image', async (gameId, kind) => {
    if (typeof gameId !== 'string' || !ctx.games.get(gameId)) return null;
    if (new Set(ctx.library.hidden()).has(gameId)) return null;
    return ctx.games.image(gameId, kind === 'hero' ? 'hero' : 'cover');
  });
  // The client forgot this host: forget it too.
  channel.handle('unpair', () => {
    ctx.storage.set('clients', clients().filter(c => c.deviceId !== deviceId));
    deleteSecret(`client:${deviceId}`);
    setTimeout(() => channel.close('Unpaired'), 100);
    pushState();
    return true;
  });
  channel.handle('stream-start', (gameId, opts) => startHostSession(channel, gameId, opts));
  channel.handle('stream-quality', (sessionId, mode) => {
    if (!hostSession || hostSession.channel !== channel || hostSession.id !== sessionId) return false;
    hostSession.setQuality(String(mode));
    return true;
  });
  channel.handle('signal', (sessionId, msg) => {
    if (!hostSession || hostSession.channel !== channel || hostSession.id !== sessionId) return false;
    hostSession.signal(msg);
    return true;
  });
  channel.handle('stream-stop', (sessionId) => {
    if (hostSession && hostSession.channel === channel && hostSession.id === sessionId) hostSession.end('Stopped by the other PC');
    return true;
  });
  channel.on('close', () => {
    sessions.delete(channel);
    if (hostSession && hostSession.channel === channel) hostSession.end('The other PC disconnected');
    if (ctx) updateClient(deviceId, { lastSeen: Date.now() });
    pushState();
  });
  ctx.log.info(`${channel.peer.name} connected from ${channel.remoteAddress}`);
  pushState();
}

/** A paired client asked to stream a game. Only games: never the desktop. */
async function startHostSession(channel, gameId, opts) {
  if (gameId === null || gameId === undefined) throw new Error(`${deviceName()} only streams games, not its desktop`);
  const game = typeof gameId === 'string' ? ctx.games.get(gameId) : null;
  if (!game || new Set(ctx.library.hidden()).has(gameId)) throw new Error('That game is not installed on this PC');
  if (hostSession) {
    if (hostSession.channel !== channel) throw new Error(`${deviceName()} is already streaming to ${hostSession.channel.peer.name}`);
    hostSession.end('Replaced by a new stream', { local: true });
  }
  cancelUnwatched(game.id); // someone is watching it again
  const session = new HostSession({
    ctx,
    channel,
    game,
    allowInput: settings().allowInput,
    quality: opts && typeof opts === 'object' ? String(opts.quality) : 'auto',
    onEnd: (ended, reason, local) => {
      if (hostSession === ended) hostSession = null;
      if (ctx && !local) watchUnwatched(ended.game);
      if (ctx) {
        ctx.notify(`Game Streaming: stopped streaming to ${channel.peer.name}. ${reason}`, 'info');
        pushState();
      }
    },
  });
  hostSession = session;
  pushState();
  try {
    await session.start();
  } catch (err) {
    session.end(err.message);
    throw err;
  }
  ctx.notify(`Game Streaming: streaming ${session.title} to ${channel.peer.name}`, 'info');
  return { sessionId: session.id, title: session.title };
}

// -----------------------------------------------------------------
// Closing games no one watches
// -----------------------------------------------------------------

/**
 * A stream of `game` ended because the client stopped or the connection was
 * lost. If no one streams it again within UNWATCHED_CLOSE_MS, and no one used
 * this PC's own keyboard or mouse meanwhile, close the game.
 */
function watchUnwatched(game) {
  if (!settings().closeUnwatched) return;
  cancelUnwatched(game.id);
  const since = Date.now();
  const title = game.customName || game.name;
  const timer = setTimeout(() => {
    unwatched.delete(game.id);
    closeUnwatched(game, since).catch(err => ctx && ctx.log.info(`Could not close ${title}: ${err.message}`))
      .finally(() => pushState());
  }, UNWATCHED_CLOSE_MS);
  unwatched.set(game.id, { timer, since, title });
  ctx.log.info(`${title} will be closed in ${UNWATCHED_CLOSE_MS / 60000} minutes unless it's streamed again`);
}

function cancelUnwatched(gameId) {
  for (const [id, entry] of unwatched) {
    if (gameId !== undefined && id !== gameId) continue;
    clearTimeout(entry.timer);
    unwatched.delete(id);
  }
}

async function closeUnwatched(game, since) {
  if (!ctx || !settings().closeUnwatched) return;
  const title = game.customName || game.name;
  const current = ctx.games.get(game.id) || game;
  if (!ctx.games.playing().includes(game.id)) return; // already closed
  // Someone is playing on this PC itself: leave the game alone.
  const idle = await idleMs(ctx.dataPath);
  if (idle < Date.now() - since - 15000) {
    ctx.log.info(`Not closing ${title}: this PC was used ${Math.round(idle / 1000)} s ago`);
    return;
  }
  const result = await closeGame(ctx.dataPath, current.path, CLOSE_GRACE_S);
  ctx.log.info(`Closed ${title}: ${result.found} programs, ${result.asked} asked to close, ${result.ended} ended, ${result.failed} could not be ended`);
  if (ctx) {
    ctx.notify(`Game Streaming: closed ${title}, which no one had watched for ${UNWATCHED_CLOSE_MS / 60000} minutes`, 'info');
  }
}

async function onConnection(socket) {
  const address = socket.remoteAddress;
  const s = settings();
  if ((!s.allowOutside && !network.isPrivateAddress(address)) || ipBlocked(address) || handshakes >= MAX_HANDSHAKES) {
    socket.destroy();
    return;
  }
  socket.setNoDelay(true);
  socket.on('error', () => {});
  handshakes += 1;
  try {
    const { channel } = await serverHandshake(socket, {
      identity: identity(),
      decide(hello) {
        if (hello.deviceId === identity().deviceId) {
          return { error: { code: 'self', message: 'That is this PC' } };
        }
        if (hello.mode === 'pair') {
          if (!pairing || pairing.expiresAt < Date.now()) {
            return { error: { code: 'not-pairing', message: `${deviceName()} isn't waiting to pair. On it, open Settings → Extensions → Game Streaming and click "Pair a device".` } };
          }
          return { proof: { kind: 'pin', pin: pairing.pin } };
        }
        const client = clients().find(c => c.deviceId === hello.deviceId);
        const secret = client && getSecret(`client:${client.deviceId}`);
        if (!secret) {
          return { error: { code: 'not-paired', message: `This PC isn't paired with ${deviceName()} any more. Pair it again.` } };
        }
        return { proof: { kind: 'secret', secret } };
      },
      onProofFailed(hello) {
        if (hello.mode === 'pair' && pairing) {
          pairing.failures += 1;
          if (pairing.failures >= PIN_TRIES) {
            cancelPairing();
            ctx.notify(`Game Streaming: pairing stopped after ${PIN_TRIES} wrong PINs. Start again for a new PIN.`, 'error');
          }
        } else {
          noteIpFailure(address);
        }
      },
      welcomeFor(hello) {
        if (hello.mode !== 'pair') return {};
        const secret = crypto.randomBytes(32);
        setSecret(`client:${hello.deviceId}`, secret);
        saveClient({
          deviceId: hello.deviceId, name: cleanName(hello.name) || 'PC',
          pairedAt: Date.now(), lastSeen: Date.now(), lastAddress: address,
        });
        cancelPairing(); // a PIN pairs one PC
        ctx.notify(`Game Streaming: paired with ${cleanName(hello.name) || 'a PC'}`, 'success');
        return { secret: secret.toString('base64') };
      },
    });
    if (!ctx) {
      channel.close('Stopped');
      return;
    }
    attachSession(channel);
  } catch (err) {
    if (ctx) ctx.log.info(`Connection from ${address} refused: ${err.message}`);
  } finally {
    handshakes -= 1;
  }
}

function stopHosting() {
  cancelPairing();
  if (hostSession) hostSession.end('Hosting turned off', { local: true });
  cancelUnwatched();
  if (responder) responder.close();
  responder = null;
  if (server) server.close();
  server = null;
  for (const channel of [...sessions]) channel.close('Hosting turned off');
  hostStatus = { listening: false, port: null, error: null };
  pushState();
}

function startHosting() {
  stopHosting();
  const s = settings();
  if (!s.hosting) return;
  const srv = net.createServer(socket => onConnection(socket));
  server = srv;
  srv.on('error', (err) => {
    if (server !== srv) return;
    hostStatus = {
      listening: false,
      port: s.port,
      error: err.code === 'EADDRINUSE' ? `Port ${s.port} is already used by another program. Pick another port.` : `Could not start hosting: ${err.message}`,
    };
    server = null;
    if (responder) responder.close();
    responder = null;
    pushState();
  });
  srv.listen(s.port, () => {
    if (server !== srv) return;
    hostStatus = { listening: true, port: s.port, error: null };
    pushState();
  });
  responder = network.startResponder({
    port: DISCOVERY_PORT,
    getInfo: () => ({ deviceId: identity().deviceId, name: deviceName(), port: s.port }),
    onError: (err) => ctx && ctx.log.warn('Discovery responder stopped:', err.message),
  });
}

// -----------------------------------------------------------------
// Client side
// -----------------------------------------------------------------

function connectSocket(host, port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new Error(`No answer from ${host}:${port}`));
    }, CONNECT_TIMEOUT_MS);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.setNoDelay(true);
      resolve(socket);
    });
    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(new Error(err.code === 'ECONNREFUSED'
        ? `${host}:${port} refused the connection. Is hosting on there?`
        : `Could not reach ${host}:${port} (${err.code || err.message})`));
    });
  });
}

function adoptRemote(hostId, channel) {
  remotes.set(hostId, { channel });
  channel.on('push', (type, payload) => {
    if (type === 'library-changed' && ctx) ctx.ipc.send('library-changed', { hostId });
    if ((type === 'signal' || type === 'stream-ended') && streamWindow && streamWindow.hostId === hostId) {
      streamWindow.fromHost(type, payload);
    }
  });
  channel.on('close', (reason) => {
    if (remotes.get(hostId) && remotes.get(hostId).channel === channel) remotes.delete(hostId);
    if (streamWindow && streamWindow.hostId === hostId && streamWindow.channel === channel) streamWindow.hostGone(reason);
    if (ctx) {
      ctx.ipc.send('disconnected', { hostId, reason });
      pushState();
    }
  });
  pushState();
}

async function pair(addressText, pin) {
  const target = network.parseAddress(addressText, DEFAULT_PORT);
  if (!target) throw new Error('Enter an address like 192.168.1.20 or 192.168.1.20:47700');
  if (!/^\d{6}$/.test(String(pin || '').trim())) throw new Error('The PIN has 6 digits');
  const socket = await connectSocket(target.host, target.port);
  const { channel, welcome } = await clientHandshake(socket, {
    mode: 'pair', identity: identity(), proof: { kind: 'pin', pin: String(pin).trim() },
  });
  let secret = null;
  try {
    secret = Buffer.from(String(welcome.secret || ''), 'base64');
  } catch { /* checked below */ }
  if (!secret || secret.length !== 32) {
    channel.close('Bad pairing answer');
    throw new Error('The host sent a bad pairing answer');
  }
  const hostId = channel.peer.deviceId;
  const old = remotes.get(hostId);
  if (old && old.channel) old.channel.close('Paired again');
  setSecret(`host:${hostId}`, secret);
  saveHost({
    deviceId: hostId, name: cleanName(channel.peer.name) || 'PC', address: target.host, port: target.port,
    pairedAt: Date.now(), lastConnected: Date.now(),
  });
  adoptRemote(hostId, channel);
  return { hostId, name: channel.peer.name };
}

async function openToHost(saved, address, port) {
  const secret = getSecret(`host:${saved.deviceId}`);
  if (!secret) throw new Error(`The pairing with ${saved.name} can't be read on this PC. Forget it and pair again.`);
  const socket = await connectSocket(address, port);
  const { channel } = await clientHandshake(socket, {
    mode: 'auth', identity: identity(), proof: { kind: 'secret', secret }, expectHostId: saved.deviceId,
  });
  return channel;
}

/** An open channel to a paired host, connecting (and finding its new address) if needed. */
async function remote(hostId) {
  const existing = remotes.get(hostId);
  if (existing && existing.channel && !existing.channel.closed) return existing.channel;
  if (existing && existing.connecting) return existing.connecting;
  const saved = hosts().find(h => h.deviceId === hostId);
  if (!saved) throw new Error('That PC is not paired');

  const connecting = (async () => {
    let channel;
    try {
      channel = await openToHost(saved, saved.address, saved.port);
    } catch (err) {
      if (err.code && err.code !== 'failed') throw err; // the host answered and refused
      // Its address may have changed: look for it on the network.
      const found = (await network.discover({ port: DISCOVERY_PORT, ownDeviceId: identity().deviceId }))
        .find(h => h.deviceId === hostId);
      if (!found || (found.address === saved.address && found.port === saved.port)) throw err;
      channel = await openToHost(saved, found.address, found.port);
      updateHost(hostId, { address: found.address, port: found.port });
    }
    updateHost(hostId, { lastConnected: Date.now(), name: cleanName(channel.peer.name) || saved.name });
    adoptRemote(hostId, channel);
    return channel;
  })();
  remotes.set(hostId, { connecting });
  try {
    return await connecting;
  } catch (err) {
    if (remotes.get(hostId) && remotes.get(hostId).connecting === connecting) remotes.delete(hostId);
    throw err;
  }
}

async function forgetHost(hostId) {
  const entry = remotes.get(hostId);
  if (entry && entry.channel) {
    // Best effort: ask the host to forget this PC too.
    await Promise.race([entry.channel.request('unpair').catch(() => {}), new Promise(r => setTimeout(r, 1500))]);
    entry.channel.close('Forgotten');
  }
  remotes.delete(hostId);
  ctx.storage.set('hosts', hosts().filter(h => h.deviceId !== hostId));
  deleteSecret(`host:${hostId}`);
  pushState();
}

function revokeClient(deviceId) {
  ctx.storage.set('clients', clients().filter(c => c.deviceId !== deviceId));
  deleteSecret(`client:${deviceId}`);
  for (const channel of [...sessions]) {
    if (channel.peer.deviceId === deviceId) channel.close('Removed');
  }
  pushState();
}

/** Open a stream window for a game on a paired host. */
async function watch(hostId, gameId) {
  if (typeof gameId !== 'string') throw new Error('Choose a game to stream');
  const saved = hosts().find(h => h.deviceId === hostId);
  if (!saved) throw new Error('That PC is not paired');
  if (streamWindow && streamWindow.ended) streamWindow.close(); // a finished stream: start again
  if (streamWindow) {
    if (streamWindow.hostId === hostId && streamWindow.gameId === gameId) {
      streamWindow.focus();
      return true;
    }
    throw new Error(`Already streaming ${streamWindow.title}. Close its window first.`);
  }
  const lib = await (await remote(hostId)).request('library');
  const game = (lib.games || []).find(g => g.id === gameId);
  if (!game) throw new Error('That game is no longer on the other PC');
  const { name: title } = game;
  const win = new StreamWindow({
    ctx,
    hostId,
    hostName: saved.name,
    getChannel: () => remote(hostId),
    gameId,
    title,
    quality: settings().quality,
    onClosed: (closed) => {
      if (streamWindow === closed) streamWindow = null;
      pushState();
    },
  });
  streamWindow = win;
  pushState();
  await win.open();
  return true;
}

/** Close connections to hosts, except one a stream window is using (unless everything). */
function disconnectAll(everything = false) {
  for (const [hostId, entry] of remotes) {
    if (!everything && streamWindow && streamWindow.hostId === hostId) continue;
    if (entry.channel) entry.channel.close('Closed');
    remotes.delete(hostId);
  }
  pushState();
}

// -----------------------------------------------------------------
// Activation
// -----------------------------------------------------------------

function setSettings(patch) {
  const before = settings();
  const next = { ...before };
  if (patch && typeof patch === 'object') {
    if ('hosting' in patch) next.hosting = patch.hosting === true;
    if ('name' in patch) next.name = cleanName(patch.name);
    if ('allowOutside' in patch) next.allowOutside = patch.allowOutside === true;
    if ('allowInput' in patch) next.allowInput = patch.allowInput === true;
    if ('closeUnwatched' in patch) next.closeUnwatched = patch.closeUnwatched === true;
    if ('quality' in patch && ['auto', 'high', 'medium', 'low'].includes(patch.quality)) next.quality = patch.quality;
    if ('port' in patch) {
      const port = Number(patch.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === DISCOVERY_PORT) {
        throw new Error(`The port must be a number from 1024 to 65535, not ${DISCOVERY_PORT}`);
      }
      next.port = port;
    }
  }
  ctx.storage.set('settings', next);
  if (!next.closeUnwatched) cancelUnwatched();
  if (!next.allowInput && hostSession) {
    hostSession.allowInput = false; // view-only from now on
    if (hostSession.input) hostSession.input.send({ t: 'r' });
  }
  if (next.hosting !== before.hosting || next.port !== before.port) startHosting();
  if (!next.allowOutside && before.allowOutside) {
    for (const channel of [...sessions]) {
      if (!network.isPrivateAddress(channel.remoteAddress)) channel.close('Outside connections turned off');
    }
  }
  pushState();
  return state();
}

function activate(context) {
  ctx = context;
  identity();

  ctx.ipc.handle('state', () => state());
  ctx.ipc.handle('set-settings', patch => setSettings(patch));
  ctx.ipc.handle('start-pairing', () => startPairing());
  ctx.ipc.handle('cancel-pairing', () => { cancelPairing(); return true; });
  ctx.ipc.handle('revoke-client', (deviceId) => { revokeClient(String(deviceId)); return state(); });
  ctx.ipc.handle('discover', async () => {
    const me = identity().deviceId;
    const found = await network.discover({ port: DISCOVERY_PORT, ownDeviceId: me });
    const paired = new Set(hosts().map(h => h.deviceId));
    return found.map(h => ({ ...h, paired: paired.has(h.deviceId) }));
  });
  ctx.ipc.handle('pair', (address, pin) => pair(address, pin));
  ctx.ipc.handle('forget-host', async (hostId) => { await forgetHost(String(hostId)); return state(); });
  ctx.ipc.handle('library', async (hostId) => (await remote(String(hostId))).request('library'));
  ctx.ipc.handle('image', async (hostId, gameId, kind) => (await remote(String(hostId))).request('image', gameId, kind));
  ctx.ipc.handle('disconnect', () => { disconnectAll(); return true; });
  ctx.ipc.handle('watch', (hostId, gameId) => watch(String(hostId), typeof gameId === 'string' ? gameId : null));
  ctx.ipc.handle('keep-running', (gameId) => { cancelUnwatched(String(gameId)); return state(); });
  ctx.ipc.handle('stop-hosting-stream', () => {
    if (hostSession) hostSession.end(`Stopped on ${deviceName()}`, { local: true });
    return state();
  });

  // Tell connected clients when the library changes, so an open browser refreshes.
  const libraryChanged = () => {
    for (const channel of sessions) channel.push('library-changed');
  };
  ctx.on('games-scanned', libraryChanged);
  ctx.on('library-changed', libraryChanged);

  startHosting();
}

function deactivate() {
  if (!ctx) return;
  if (streamWindow) streamWindow.close();
  disconnectAll(true);
  stopHosting();
  clearTimeout(stateTimer);
  stateTimer = null;
  ctx = null;
}

module.exports = { activate, deactivate };
