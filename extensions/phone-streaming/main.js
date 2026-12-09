/**
 * Phone Streaming, main process. Serves a small web app over HTTPS on this
 * PC's own network, so a phone's browser can pair with a PIN, browse the
 * library and (phase 2) stream a game and play it with a controller paired
 * to the phone. Off until turned on in Settings.
 *
 * Saved in storage:
 *   settings: { enabled, port, name, closeUnwatched, overlayKey, padAs }
 *             overlayKey: the combination the phone's menu can have this PC
 *             press for its stats overlay (overlay-key.js), '' for none
 *             padAs: what a phone's controller becomes on this PC: 'match' (a DualShock 4
 *             for a DualShock 4, otherwise an Xbox 360 controller), 'xbox' or 'ds4'
 *   devices:  [{ id, name, tokenHash, pairedAt, lastSeen, lastAddress }]   paired phones
 * In ctx.dataPath:
 *   tls.json  the self-signed certificate; its private key sealed with
 *             Electron's safeStorage (Windows DPAPI) when Windows offers it
 *
 * A phone keeps its token in a cookie scripts can't read (HttpOnly, Secure,
 * SameSite=Strict); this PC keeps only the token's SHA-256.
 */
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const network = require('../_streaming/network');
const { attachStreamSettings } = require('../_streaming/stream-settings');
const { createCertificate, needsRenewal } = require('./cert');
const { startServer, sendDataUrl, HttpError, LATER } = require('./server');
const { qrSvg } = require('./qr');
const { createStreaming } = require('./stream');
const { parseOverlayKey, cleanOverlayKey } = require('./overlay-key');

const DEFAULT_PORT = 47730;
const PIN_TTL_MS = 2 * 60 * 1000;
const PIN_TRIES = 3;
const IP_FAILURE_LIMIT = 5;
const IP_BLOCK_MS = 10 * 60 * 1000;
const COOKIE = 'glmphone';
const POLL_HOLD_MS = 25000;       // a long poll is answered after this at the latest
const CONNECTION_GONE_MS = 20000; // a page that hasn't polled for this long has gone
const MAX_CONNECTIONS_PER_DEVICE = 4;
const MAX_QUEUED_EVENTS = 500;
const ONLINE_MS = 60000;
const NETWORK_CHECK_MS = 60000;

let ctx = null;
let server = null;
let serverPort = null;
let serverError = null;
let tls = null;           // { certPem, keyPem, fingerprint, notAfter, addresses, dnsNames }
let pairing = null;       // { pin, expiresAt, tries, timer }
let starting = null;
let sweepTimer = null;
let networkTimer = null;
let streaming = null;      // stream.js
let detachStreamSettings = null;
const ipFailures = new Map();  // address -> { count, first, blockedUntil }
const connections = new Map(); // cid -> connection (an open phone page)
const lastSeenWritten = new Map();

// -----------------------------------------------------------------
// Settings and paired phones
// -----------------------------------------------------------------

function defaultName() {
  return os.hostname() || 'This PC';
}

const PAD_AS = new Set(['match', 'xbox', 'ds4']);

function settings() {
  const s = ctx.storage.get('settings', {}) || {};
  const port = Number(s.port);
  return {
    enabled: s.enabled === true,
    port: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : DEFAULT_PORT,
    name: typeof s.name === 'string' && s.name.trim() ? s.name.trim().slice(0, 64) : defaultName(),
    closeUnwatched: s.closeUnwatched !== false,
    overlayKey: cleanOverlayKey(s.overlayKey),
    padAs: PAD_AS.has(s.padAs) ? s.padAs : 'match',
  };
}

const devices = () => (ctx.storage.get('devices', []) || []).filter(d => d && typeof d.id === 'string');
const saveDevices = list => ctx.storage.set('devices', list);

function updateDevice(id, patch) {
  saveDevices(devices().map(d => (d.id === id ? { ...d, ...patch } : d)));
}

const cleanName = (value, fallback) => {
  const text = String(value || '').replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 40);
  return text || fallback;
};

// -----------------------------------------------------------------
// Certificate
// -----------------------------------------------------------------

function safeStorage() {
  try {
    const { safeStorage: s } = require('electron');
    return s && s.isEncryptionAvailable() ? s : null;
  } catch {
    return null;
  }
}

function seal(text) {
  const s = safeStorage();
  if (s) return { kind: 'dpapi', data: s.encryptString(text).toString('base64') };
  return { kind: 'plain', data: Buffer.from(text, 'utf8').toString('base64') };
}

function unseal(sealed) {
  if (!sealed || typeof sealed.data !== 'string') return null;
  try {
    if (sealed.kind === 'dpapi') {
      const s = safeStorage();
      return s ? s.decryptString(Buffer.from(sealed.data, 'base64')) : null;
    }
    return Buffer.from(sealed.data, 'base64').toString('utf8');
  } catch {
    return null; // e.g. copied from another Windows account
  }
}

const tlsFile = () => path.join(ctx.dataPath, 'tls.json');

/** The names the certificate should cover: this PC's private IPv4 addresses, its .local name and localhost. */
function certNames() {
  const host = String(os.hostname() || '').toLowerCase().replace(/[^a-z0-9-]/g, '');
  return {
    addresses: [...new Set(network.localNetworks().map(n => n.address).filter(a => network.isPrivateAddress(a))), '127.0.0.1'],
    dnsNames: [...(host ? [`${host}.local`] : []), 'localhost'],
  };
}

function readTls() {
  try {
    const saved = JSON.parse(fs.readFileSync(tlsFile(), 'utf8'));
    const keyPem = unseal(saved.key);
    return keyPem ? { ...saved, keyPem } : null;
  } catch {
    return null;
  }
}

/** The saved certificate, made (again) when needed. Returns true when it changed. */
function ensureTls() {
  const names = certNames();
  const saved = tls || readTls();
  if (!needsRenewal(saved, names)) {
    tls = saved;
    return false;
  }
  // Keep the addresses the old one named (a network that comes and goes, like
  // a VPN), so the phone doesn't warn again each time.
  const stillValid = saved && saved.notAfter > Date.now() + 30 * 24 * 3600 * 1000;
  const addresses = [...new Set([...names.addresses, ...(stillValid ? saved.addresses || [] : [])])].slice(0, 16);
  const made = createCertificate({ commonName: `Game Library Manager on ${settings().name}`, dnsNames: names.dnsNames, addresses });
  ctx.ensureDataPath();
  const { keyPem, ...rest } = made;
  fs.writeFileSync(tlsFile(), JSON.stringify({ ...rest, key: seal(keyPem) }, null, 2));
  tls = made;
  ctx.log.info(`Made a new certificate for ${[...made.dnsNames, ...made.addresses].join(', ')}`);
  return true;
}

// -----------------------------------------------------------------
// Pairing and sign-in
// -----------------------------------------------------------------

function cancelPairing() {
  if (pairing) clearTimeout(pairing.timer);
  pairing = null;
}

function startPairing() {
  if (!server) throw new Error('Turn on Phone Streaming first');
  cancelPairing();
  const pin = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  pairing = { pin, expiresAt: Date.now() + PIN_TTL_MS, tries: PIN_TRIES };
  pairing.timer = setTimeout(() => { pairing = null; pushState(); }, PIN_TTL_MS);
  pushState();
  return state();
}

function clientAddress(req) {
  const a = String(req.socket.remoteAddress || '');
  return a.startsWith('::ffff:') ? a.slice(7) : a;
}

function ipBlocked(address) {
  const entry = ipFailures.get(address);
  return Boolean(entry && entry.blockedUntil > Date.now());
}

function noteIpFailure(address) {
  const now = Date.now();
  const entry = ipFailures.get(address) && now - ipFailures.get(address).first < IP_BLOCK_MS
    ? ipFailures.get(address) : { count: 0, first: now, blockedUntil: 0 };
  entry.count += 1;
  if (entry.count >= IP_FAILURE_LIMIT) entry.blockedUntil = now + IP_BLOCK_MS;
  ipFailures.set(address, entry);
}

const hashToken = token => crypto.createHash('sha256').update(token).digest('hex');

function readCookie(req) {
  const header = String(req.headers.cookie || '');
  for (const part of header.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return v.join('=');
  }
  return null;
}

/** The paired phone a request comes from, or null. */
function auth(req) {
  const value = readCookie(req);
  const m = value && /^([0-9a-f]{16})\.([A-Za-z0-9_-]{43})$/.exec(value);
  if (!m) return null;
  const device = devices().find(d => d.id === m[1]);
  if (!device || typeof device.tokenHash !== 'string') return null;
  const a = Buffer.from(hashToken(m[2]), 'hex');
  const b = Buffer.from(device.tokenHash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  const now = Date.now();
  if (now - (lastSeenWritten.get(device.id) || 0) > ONLINE_MS / 2) {
    lastSeenWritten.set(device.id, now);
    updateDevice(device.id, { lastSeen: now, lastAddress: clientAddress(req) });
    setImmediate(pushState);
  }
  return device;
}

function cookieHeader(value, maxAge) {
  return `${COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;
}

function pair(req, body, res) {
  const address = clientAddress(req);
  if (ipBlocked(address)) throw new HttpError(429, 'Too many wrong PINs. Try again in 10 minutes.');
  if (!pairing || pairing.expiresAt < Date.now()) {
    throw new HttpError(400, 'No PIN is showing on the PC. On the PC, open Settings → Extensions → Phone Streaming and choose Pair a phone.');
  }
  const pin = String(body.pin || '').replace(/\D/g, '');
  const ok = pin.length === 6 && crypto.timingSafeEqual(Buffer.from(pin), Buffer.from(pairing.pin));
  if (!ok) {
    noteIpFailure(address);
    pairing.tries -= 1;
    if (pairing.tries <= 0) {
      cancelPairing();
      pushState();
      throw new HttpError(403, 'Wrong PIN. That PIN no longer works: choose Pair a phone on the PC again for a new one.');
    }
    pushState();
    throw new HttpError(403, `Wrong PIN. ${pairing.tries} ${pairing.tries === 1 ? 'try' : 'tries'} left.`);
  }
  cancelPairing();
  const id = crypto.randomBytes(8).toString('hex');
  const token = crypto.randomBytes(32).toString('base64url');
  const name = cleanName(body.name, 'Phone');
  saveDevices([...devices(), { id, name, tokenHash: hashToken(token), pairedAt: Date.now(), lastSeen: Date.now(), lastAddress: address }]);
  res.setHeader('Set-Cookie', cookieHeader(`${id}.${token}`, 10 * 365 * 24 * 3600));
  ctx.log.info(`Paired ${name} (${address})`);
  ctx.notify(`Phone Streaming: paired ${name}`, 'success');
  pushState();
  return { ok: true, deviceName: name, hostName: settings().name };
}

function removeDevice(id) {
  saveDevices(devices().filter(d => d.id !== id));
  for (const conn of [...connections.values()]) {
    if (conn.deviceId !== id) continue;
    pushEvent(conn, 'revoked', {});
    setTimeout(() => closeConnection(conn, 'Removed'), 1500); // let the page hear it
  }
  pushState();
}

// -----------------------------------------------------------------
// Open phone pages: events by long polling
// -----------------------------------------------------------------
//
// The page opens a connection (POST /api/connect) and then keeps one
// GET /api/events?cid=…&after=… waiting. Events (library changes, and the
// stream's signaling in phase 2) queue per connection with a number, so a
// poll that got lost is answered again. A page that stops polling is gone.

function openConnection(device) {
  const mine = [...connections.values()].filter(c => c.deviceId === device.id).sort((a, b) => a.openedAt - b.openedAt);
  while (mine.length >= MAX_CONNECTIONS_PER_DEVICE) closeConnection(mine.shift(), 'Replaced');
  const conn = {
    cid: crypto.randomBytes(12).toString('base64url'),
    deviceId: device.id,
    name: device.name,
    openedAt: Date.now(),
    lastPoll: Date.now(),
    seq: 0,
    events: [],
    waiter: null,
    closed: false,
    onClose: new Set(),
  };
  connections.set(conn.cid, conn);
  return conn;
}

function pushEvent(conn, type, payload) {
  if (conn.closed) return;
  conn.seq += 1;
  conn.events.push({ seq: conn.seq, type, payload });
  if (conn.events.length > MAX_QUEUED_EVENTS) conn.events.splice(0, conn.events.length - MAX_QUEUED_EVENTS);
  flush(conn);
}

function flush(conn) {
  const w = conn.waiter;
  if (!w) return;
  const ready = conn.events.filter(e => e.seq > w.after);
  if (!ready.length && !w.timedOut && !conn.closed) return;
  clearTimeout(w.timer);
  conn.waiter = null;
  conn.lastPoll = Date.now();
  if (!w.res.writableEnded) {
    const body = Buffer.from(JSON.stringify({ events: ready, closed: conn.closed || undefined }));
    w.res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Length': body.length });
    w.res.end(body);
  }
}

function closeConnection(conn, reason) {
  if (conn.closed) return;
  conn.closed = true;
  connections.delete(conn.cid);
  flush(conn);
  for (const fn of conn.onClose) {
    try { fn(reason); } catch (err) { ctx.log.info(`Connection close handler failed: ${err.message}`); }
  }
}

function connectionFor(device, cid) {
  const conn = connections.get(String(cid || ''));
  if (!conn || conn.deviceId !== device.id) throw new HttpError(410, 'Gone');
  return conn;
}

function pollEvents(req, device, query, res) {
  const conn = connectionFor(device, query.get('cid'));
  const after = Number(query.get('after')) || 0;
  conn.events = conn.events.filter(e => e.seq > after); // acknowledged
  if (conn.waiter) {
    conn.waiter.timedOut = true; // an older poll is replaced by this one
    flush(conn);
  }
  conn.lastPoll = Date.now();
  conn.waiter = { res, after, timedOut: false };
  conn.waiter.timer = setTimeout(() => {
    if (conn.waiter && conn.waiter.res === res) {
      conn.waiter.timedOut = true;
      flush(conn);
    }
  }, POLL_HOLD_MS);
  req.on('close', () => {
    if (conn.waiter && conn.waiter.res === res) {
      clearTimeout(conn.waiter.timer);
      conn.waiter = null;
      conn.lastPoll = Date.now();
    }
  });
  res.setHeader('Content-Security-Policy', "default-src 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  flush(conn);
}

function sweepConnections() {
  const now = Date.now();
  for (const conn of [...connections.values()]) {
    if (!conn.waiter && now - conn.lastPoll > CONNECTION_GONE_MS) closeConnection(conn, 'The phone stopped answering');
  }
}

function broadcast(type, payload) {
  for (const conn of connections.values()) pushEvent(conn, type, payload);
}

// -----------------------------------------------------------------
// The library, as the phone sees it
// -----------------------------------------------------------------

function phoneLibrary() {
  const hidden = new Set(ctx.library.hidden());
  const favorites = new Set(ctx.library.favorites());
  const playing = new Set(ctx.games.playing());
  return ctx.games.list().filter(g => !hidden.has(g.id)).map(g => ({
    id: g.id,
    name: g.customName || g.name,
    favorite: favorites.has(g.id),
    playing: playing.has(g.id),
    lastPlayed: g.lastPlayed || (g.playtime && g.playtime.lastPlayed) || null,
    playtimeMs: (g.playtime && Number(g.playtime.totalMs)) || 0,
    launchable: Boolean(g.launchTarget || (g.executables && g.executables.length) || g.appid),
  }));
}

const routes = {
  'GET /api/me public': (req, { device }) => ({
    paired: Boolean(device),
    deviceName: device ? device.name : null,
    hostName: settings().name,
  }),
  'POST /api/pair public': (req, { body, res }) => pair(req, body, res),
  'POST /api/unpair': (req, { device, res }) => {
    removeDevice(device.id);
    res.setHeader('Set-Cookie', cookieHeader('', 0));
    return { ok: true };
  },
  'POST /api/connect': (req, { device }) => ({ cid: openConnection(device).cid }),
  'POST /api/disconnect': (req, { device, body }) => {
    const conn = connections.get(String(body.cid || ''));
    if (conn && conn.deviceId === device.id) closeConnection(conn, 'The phone left');
    return { ok: true };
  },
  'GET /api/events': (req, { device, query, res }) => {
    pollEvents(req, device, query, res);
    return LATER;
  },
  'GET /api/library': () => ({ hostName: settings().name, games: phoneLibrary() }),
  'GET /api/cover': async (req, { query, res }) => {
    const id = String(query.get('id') || '');
    const game = ctx.games.get(id);
    if (!game || ctx.library.hidden().includes(id)) throw new HttpError(404, 'No such game');
    sendDataUrl(res, await ctx.games.image(id, query.get('kind') === 'hero' ? 'hero' : 'cover'));
  },
};

// -----------------------------------------------------------------
// Server
// -----------------------------------------------------------------

// Adapters of virtual machines and containers (by name, or by the MAC prefix
// VirtualBox, VMware and Hyper-V give them): a phone can't reach those.
const VIRTUAL_NAME = /vEthernet|VirtualBox|VMware|Hyper-V|WSL|Docker|Loopback/i;
const VIRTUAL_MAC = /^(0a:00:27|08:00:27|00:50:56|00:0c:29|00:05:69|00:1c:14|00:15:5d)/i;

function isVirtualAddress(address) {
  for (const [ifname, addrs] of Object.entries(os.networkInterfaces())) {
    const a = (addrs || []).find(x => x.address === address);
    if (a) return VIRTUAL_NAME.test(ifname) || VIRTUAL_MAC.test(a.mac || '');
  }
  return false;
}

/** The addresses a phone can open, the likeliest (not a virtual adapter) first. */
function urls() {
  if (!server) return [];
  const list = network.localNetworks().map(n => n.address).filter(a => network.isPrivateAddress(a));
  // This PC's own network first, then Tailscale (from elsewhere), then virtual adapters.
  const rank = a => (isVirtualAddress(a) ? 2 : a.startsWith('100.') ? 1 : 0);
  return list.sort((a, b) => rank(a) - rank(b)).map(a => `https://${a}:${serverPort}/`);
}

function state() {
  const s = settings();
  const online = new Set([...connections.values()].map(c => c.deviceId));
  return {
    settings: s,
    running: Boolean(server),
    starting: Boolean(starting),
    error: serverError,
    port: serverPort,
    urls: urls(),
    fingerprint: server && tls ? tls.fingerprint : null,
    secureStorage: Boolean(safeStorage()),
    ...(streaming ? streaming.state() : { streaming: null, closing: [] }),
    pairing: pairing ? { pin: pairing.pin, expiresAt: pairing.expiresAt, tries: pairing.tries } : null,
    devices: devices().map(d => ({
      id: d.id, name: d.name, pairedAt: d.pairedAt || null, lastSeen: d.lastSeen || null, lastAddress: d.lastAddress || null,
      online: online.has(d.id),
    })),
  };
}

let pushQueued = false;
function pushState() {
  if (!ctx || pushQueued) return;
  pushQueued = true;
  setImmediate(() => {
    pushQueued = false;
    if (ctx) ctx.ipc.send('state', state());
  });
}

async function startServing() {
  if (server || starting) return starting;
  serverError = null;
  starting = (async () => {
    try {
      ensureTls();
      const port = settings().port;
      const s = await startServer({
        webDir: path.join(ctx.extensionPath, 'web'),
        key: tls.keyPem,
        cert: tls.certPem,
        port,
        auth,
        routes,
        log: ctx.log,
      });
      if (!ctx || !settings().enabled) {
        s.close();
        return;
      }
      server = s;
      serverPort = port;
      sweepTimer = setInterval(sweepConnections, 5000);
      networkTimer = setInterval(checkNetwork, NETWORK_CHECK_MS);
      ctx.log.info(`Serving phones on port ${port}`);
    } catch (err) {
      serverError = err.code === 'EADDRINUSE'
        ? `Port ${settings().port} is already in use by another program. Choose another port.`
        : `Could not start: ${err.message}`;
      if (ctx) ctx.log.info(serverError);
    } finally {
      starting = null;
      pushState();
    }
  })();
  pushState();
  return starting;
}

function stopServing() {
  cancelPairing();
  if (streaming) streaming.shutdown();
  clearInterval(sweepTimer);
  clearInterval(networkTimer);
  for (const conn of [...connections.values()]) closeConnection(conn, 'Phone Streaming was turned off');
  if (server) {
    server.close();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  }
  server = null;
  serverPort = null;
  pushState();
}

/** The PC woke from sleep: serve again if the server is gone, and check the network (its address may have changed). */
let resumeTimer = null;
function onResume() {
  clearTimeout(resumeTimer);
  resumeTimer = setTimeout(() => { // let the network come back first
    resumeTimer = null;
    if (!ctx || !settings().enabled) return;
    if (server) checkNetwork();
    else startServing();
  }, 3000);
}

/** A new network address (another Wi-Fi, DHCP): a certificate that names it. */
function checkNetwork() {
  if (!server) return;
  try {
    if (ensureTls()) server.setSecureContext({ key: tls.keyPem, cert: tls.certPem, minVersion: 'TLSv1.2' });
  } catch (err) {
    ctx.log.info(`Could not renew the certificate: ${err.message}`);
  }
  pushState();
}

async function setSettings(patch) {
  if (!patch || typeof patch !== 'object') throw new Error('Bad settings');
  const current = settings();
  const next = { ...current };
  if (typeof patch.enabled === 'boolean') next.enabled = patch.enabled;
  if (patch.port !== undefined) {
    const port = Number(patch.port);
    if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('The port must be a number from 1024 to 65535');
    next.port = port;
  }
  if (typeof patch.name === 'string') next.name = patch.name.trim().slice(0, 64) || defaultName();
  if (PAD_AS.has(patch.padAs)) next.padAs = patch.padAs; // takes effect at once, even mid-stream
  if (typeof patch.closeUnwatched === 'boolean') {
    next.closeUnwatched = patch.closeUnwatched;
    if (!patch.closeUnwatched && streaming) streaming.cancelUnwatched();
  }
  if (typeof patch.overlayKey === 'string') {
    next.overlayKey = patch.overlayKey.trim() ? parseOverlayKey(patch.overlayKey).label : ''; // throws with what's wrong
  }
  ctx.storage.set('settings', next);
  if (!next.enabled) stopServing();
  else if (server && next.port !== serverPort) {
    stopServing();
    await startServing();
  } else if (!server) await startServing();
  return state();
}

// -----------------------------------------------------------------
// Activation
// -----------------------------------------------------------------

function activate(context) {
  ctx = context;
  detachStreamSettings = attachStreamSettings(ctx); // this PC's Stream Settings section (shared with Game Streaming)
  streaming = createStreaming({
    ctx,
    settings,
    pushEvent,
    connection: connectionFor,
    pushState,
    alive: () => Boolean(ctx),
  });
  Object.assign(routes, streaming.routes);
  ctx.ipc.handle('state', () => state());
  ctx.ipc.handle('set-settings', patch => setSettings(patch));
  ctx.ipc.handle('start-pairing', () => startPairing());
  ctx.ipc.handle('cancel-pairing', () => { cancelPairing(); pushState(); return state(); });
  ctx.ipc.handle('stop-stream', () => { streaming.stopHere(); return state(); });
  ctx.ipc.handle('keep-running', (gameId) => { streaming.keepRunning(String(gameId)); pushState(); return state(); });
  ctx.ipc.handle('remove-device', (id) => { removeDevice(String(id)); return state(); });
  ctx.ipc.handle('qr', (url) => {
    if (!urls().includes(url)) throw new Error('Unknown address');
    return qrSvg(url);
  });

  const libraryChanged = () => broadcast('library-changed', {});
  ctx.on('games-scanned', libraryChanged);
  ctx.on('library-changed', libraryChanged);
  ctx.on('playing-changed', libraryChanged);

  if (settings().enabled) startServing();
  require('electron').powerMonitor.on('resume', onResume);
}

function deactivate() {
  if (!ctx) return;
  require('electron').powerMonitor.removeListener('resume', onResume);
  clearTimeout(resumeTimer);
  stopServing();
  detachStreamSettings();
  detachStreamSettings = null;
  streaming = null;
  ctx = null;
}

module.exports = { activate, deactivate };
