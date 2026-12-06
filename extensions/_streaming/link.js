/**
 * The part Game Streaming and Remote Desktop share in the main process:
 * hosting (a TCP server paired PCs connect to), discovery, pairing with a
 * PIN, connecting to paired hosts, and one stream at a time each way.
 * Each extension makes its own link with createLink(), so each has its own
 * identity, pairings, ports and settings: pairing a PC for one never lets it
 * into the other (the handshake also names the service, see secure-channel.js).
 *
 * Saved in the extension's storage:
 *   identity: { deviceId }                       this PC's random id
 *   settings: { hosting, name, port, allowOutside, allowInput, quality, ...extra }
 *   clients:  [{ deviceId, name, pairedAt, lastSeen, lastAddress }]   PCs paired to connect to this one
 *   hosts:    [{ deviceId, name, address, port, pairedAt, lastConnected, wake }] PCs this one connects to
 *             (wake: { mac, address, netmask, wifi }, the host's network card, to wake it, see wake.js)
 * The pairing secrets are kept apart, in ctx.dataPath\pairing-secrets.json
 * ("client:<id>" / "host:<id>"), so they're never in library exports, and are
 * sealed with Electron's safeStorage (Windows DPAPI) when Windows offers it.
 *
 * Shared code: extensions/_streaming/ is skipped as an extension (its name
 * starts with "_") but packed into builds. Modules here aren't reloaded when
 * an extension is turned off and on; restart the app after changing them.
 */
const crypto = require('crypto');
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { clientHandshake, serverHandshake } = require('./secure-channel');
const network = require('./network');
const { HostSession, StreamWindow } = require('./streams');
const wake = require('./wake');

const PIN_TTL_MS = 2 * 60 * 1000;
const PIN_TRIES = 3;
const MAX_HANDSHAKES = 8;
const IP_FAILURE_LIMIT = 5;
const IP_BLOCK_MS = 10 * 60 * 1000;
const CONNECT_TIMEOUT_MS = 8000;
const QUALITY_MODES = ['auto', 'high', 'medium', 'low'];
const FPS_CAPS = [30, 60, 120];
const PRIORITIES = ['latency', 'balanced', 'quality'];
const WAKE_WAIT_MS = 2 * 60 * 1000;   // how long a client waits for a host it woke
const WAKE_RETRY_MS = 4000;
const WAKE_RESEND_AT_MS = [10000, 30000, 60000];
// Before a stream reuses an open link: how long the host gets to answer. A link
// that died without closing (Wi-Fi dropped, the other PC slept) only closes
// after secure-channel.js's idle timeout, and a request on it waits 30 s.
const LINK_CHECK_MS = 3000;

/**
 * @param {object} o
 * @param {object} o.ctx
 * @param {string} o.service          'game-streaming' | 'remote-desktop'
 * @param {string} o.title            shown in messages: 'Game Streaming'
 * @param {number} o.defaultPort
 * @param {number} o.discoveryPort
 * @param {object} [o.extraSettings]  { key: { fallback, clean(value) -> value | undefined } }
 * @param {(channel) => void} [o.serve]  add this service's requests to a client's channel
 * @param {object} o.stream
 * @param {(channel, arg, opts) => Promise<object>} o.stream.target
 *        host: what a client asked to stream ('stream-start' arg) -> a HostSession target; throws to refuse
 * @param {(session, reason, local) => void} [o.stream.onEnded]
 * @param {(session) => void} [o.stream.onStarted]
 * @param {(hostId, arg, channel) => Promise<string>} o.stream.title
 *        client: the stream window's title for 'stream-start' arg (throws if it can't be streamed)
 * @param {'game'|'desktop'} [o.stream.kind]  what the player shows (default 'game')
 * @param {boolean} [o.stream.canStopGame]  client: the stream window's menu offers Stop the game
 * @param {(session) => Promise} [o.stream.closeGame]
 *        host: the client chose Stop the game; the session has already ended
 * @param {(hostId, type, payload) => void} [o.onPush]   other pushes from a host
 * @param {() => object} [o.extraState]
 * @param {(next, before) => void} [o.onSettings]
 * @param {() => void} [o.onStopHosting]
 */
function createLink(o) {
  const { ctx, service, title, defaultPort, discoveryPort } = o;
  const extraSettings = o.extraSettings || {};
  let server = null;
  let responder = null;
  let hostStatus = { listening: false, port: null, error: null };
  let pairing = null; // { pin, expiresAt, failures, timer }
  let handshakes = 0;
  let active = true;
  const ipFailures = new Map(); // address -> { count, until }
  const sessions = new Set(); // host side: open channels from clients
  const remotes = new Map(); // client side: host deviceId -> { channel } | { connecting: Promise }
  let hostSession = null; // host side: the stream being sent
  let streamWindow = null; // client side: the stream being watched
  let stateTimer = null;
  const waking = new Map(); // client side: host deviceId -> promise of wakeHost()
  let resumeTimer = null;

  // ---------- storage ----------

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

  const secretsFile = () => path.join(ctx.dataPath, 'pairing-secrets.json');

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

  const setSecret = (key, buffer) => writeSecrets({ ...readSecrets(), [key]: seal(buffer) });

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

  const cleanName = value => String(value || '').replace(/\s+/g, ' ').trim().slice(0, 64);

  function settings() {
    const s = ctx.storage.get('settings', {}) || {};
    const port = Number(s.port);
    const out = {
      hosting: s.hosting === true,
      name: cleanName(s.name),
      port: Number.isInteger(port) && port >= 1024 && port <= 65535 && port !== discoveryPort ? port : defaultPort,
      allowOutside: s.allowOutside === true,
      allowInput: s.allowInput !== false,
      // As a client: what new streams start with (the stream window's menu can save these)
      quality: QUALITY_MODES.includes(s.quality) ? s.quality : 'auto',
      fps: FPS_CAPS.includes(s.fps) ? s.fps : 60,
      priority: PRIORITIES.includes(s.priority) ? s.priority : 'balanced',
      volume: Number.isFinite(s.volume) ? Math.max(0, Math.min(1, s.volume)) : 1,
      muted: s.muted === true,
      showStats: s.showStats === true,
    };
    for (const [key, def] of Object.entries(extraSettings)) {
      const v = key in s ? def.clean(s[key]) : undefined;
      out[key] = v === undefined ? def.fallback : v;
    }
    return out;
  }

  const deviceName = () => settings().name || cleanName(os.hostname()) || 'This PC';

  const list = key => (Array.isArray(ctx.storage.get(key, [])) ? ctx.storage.get(key, []) : [])
    .filter(e => e && typeof e.deviceId === 'string');
  const clients = () => list('clients');
  const hosts = () => list('hosts');
  const saveClient = entry => ctx.storage.set('clients', [...clients().filter(c => c.deviceId !== entry.deviceId), entry]);
  const saveHost = entry => ctx.storage.set('hosts', [...hosts().filter(h => h.deviceId !== entry.deviceId), entry]);

  function updateClient(deviceId, patch) {
    const entry = clients().find(c => c.deviceId === deviceId);
    if (entry) saveClient({ ...entry, ...patch });
  }

  function updateHost(deviceId, patch) {
    const entry = hosts().find(h => h.deviceId === deviceId);
    if (entry) saveHost({ ...entry, ...patch });
  }

  // ---------- state for the page ----------

  function state() {
    const me = identity();
    const connectedClients = new Set([...sessions].map(ch => ch.peer.deviceId));
    return {
      deviceId: me.deviceId,
      name: me.name,
      defaultName: cleanName(os.hostname()) || 'This PC',
      settings: settings(),
      secureStorage: Boolean(safeStorage()),
      hosting: { ...hostStatus, addresses: network.localNetworks().map(n => n.address) },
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
        canWake: Boolean(wake.cleanWake(h.wake)),
        waking: waking.has(h.deviceId),
      })),
      streaming: hostSession ? {
        title: hostSession.title, to: hostSession.channel.peer.name, state: hostSession.state, since: hostSession.startedAt,
      } : null,
      watching: streamWindow ? { hostId: streamWindow.hostId, title: streamWindow.title } : null,
      ...(o.extraState ? o.extraState() : {}),
    };
  }

  function pushState() {
    if (!active || stateTimer) return;
    stateTimer = setTimeout(() => {
      stateTimer = null;
      if (active) ctx.ipc.send('state', state());
    }, 50);
  }

  // ---------- hosting ----------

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
    pairing = { pin, expiresAt: Date.now() + PIN_TTL_MS, failures: 0, timer: setTimeout(cancelPairing, PIN_TTL_MS) };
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

  const lockedMessage = () => `${deviceName()} is locked. Sign in on it, or let it skip sign-in after sleep: on ${deviceName()}, Settings → Accounts → Sign-in options → "If you've been away, when should Windows require you to sign in again?" → Never.`;

  /** Keep this PC awake while a paired PC is connected (it may have just woken it). */
  const updateAwake = () => wake.stayAwake(service, active && sessions.size > 0);

  const ownsSession = (channel, sessionId) => hostSession && hostSession.channel === channel && hostSession.id === sessionId;

  function attachSession(channel) {
    sessions.add(channel);
    const { deviceId } = channel.peer;
    updateClient(deviceId, { lastSeen: Date.now(), lastAddress: channel.remoteAddress, name: channel.peer.name });
    // The client forgot this host: forget it too.
    channel.handle('unpair', () => {
      ctx.storage.set('clients', clients().filter(c => c.deviceId !== deviceId));
      deleteSecret(`client:${deviceId}`);
      setTimeout(() => channel.close('Unpaired'), 100);
      pushState();
      return true;
    });
    channel.handle('stream-start', (arg, opts) => startHostSession(channel, arg, opts));
    // The client checks that this link still answers before it starts a stream on it.
    channel.handle('ping', () => true);
    // How to wake this PC later, and whether it's locked now.
    channel.handle('wake-info', () => ({ wake: wake.wakeAddress(channel.localAddress), locked: wake.isLocked(), lockedMessage: lockedMessage() }));
    channel.handle('stream-quality', (sessionId, mode, opts) => {
      if (!ownsSession(channel, sessionId)) return false;
      hostSession.setQuality(String(mode), opts);
      return true;
    });
    channel.handle('signal', (sessionId, msg) => {
      if (!ownsSession(channel, sessionId)) return false;
      hostSession.signal(msg);
      return true;
    });
    // Full screen on the host / "Fill the screen": only a mode, the host picks the keys and the game's own window.
    channel.handle('stream-fill', (sessionId, opts) => {
      if (!ownsSession(channel, sessionId)) throw new Error('This stream has ended');
      const mode = opts && typeof opts === 'object' ? opts.mode : undefined;
      return hostSession.toggleFill(mode === 'key' || mode === 'fill' ? mode : undefined);
    });
    channel.handle('stream-stop', (sessionId, opts) => {
      if (!ownsSession(channel, sessionId)) return true;
      const session = hostSession;
      const closing = Boolean(opts && opts.closeGame === true && o.stream.closeGame && session.game);
      // local: the game is being closed, so it isn't left waiting for someone to watch it again
      session.end(closing ? `${session.title} was closed from ${channel.peer.name}` : 'Stopped by the other PC', { local: closing });
      if (closing) {
        Promise.resolve(o.stream.closeGame(session))
          .catch(err => ctx.log.info(`Could not close ${session.title}: ${err.message}`));
      }
      return true;
    });
    if (o.serve) o.serve(channel);
    channel.on('close', () => {
      sessions.delete(channel);
      updateAwake();
      if (hostSession && hostSession.channel === channel) hostSession.end('The other PC disconnected');
      if (active) updateClient(deviceId, { lastSeen: Date.now() });
      pushState();
    });
    ctx.log.info(`${channel.peer.name} connected from ${channel.remoteAddress}`);
    updateAwake();
    pushState();
  }

  /** A paired client asked to start a stream. */
  async function startHostSession(channel, arg, opts) {
    // Nothing can be shown or played behind Windows' sign-in screen: say so instead of starting a game.
    if (wake.isLocked()) throw new Error(lockedMessage());
    const target = await o.stream.target(channel, arg, opts);
    if (hostSession) {
      const old = hostSession;
      // The same PC on a new link: it lost the old one (which may not have closed
      // here yet). Another PC: only when its stream's connection is lost.
      const samePc = old.channel.peer.deviceId === channel.peer.deviceId;
      if (old.channel !== channel && !samePc && old.state !== 'disconnected') {
        throw new Error(`${deviceName()} is already streaming to ${old.channel.peer.name}`);
      }
      old.end('Replaced by a new stream', { local: true });
      if (old.channel !== channel && samePc) old.channel.close('Replaced by a new connection');
    }
    // Per-game choices the host's own extensions made for this stream (Stream Settings), never the client's.
    const extra = target.session && typeof target.session === 'object' ? target.session : {};
    const session = new HostSession({
      ctx,
      channel,
      target,
      allowInput: settings().allowInput,
      inputKinds: extra.inputKinds === 'pad' ? 'pad' : 'all',
      padAs: typeof extra.padAs === 'function' ? extra.padAs : undefined,
      fullscreenOnStart: extra.fullscreenOnStart === true,
      quality: opts && typeof opts === 'object' ? String(opts.quality) : 'auto',
      fps: opts && typeof opts === 'object' ? opts.fps : undefined,
      priority: opts && typeof opts === 'object' ? opts.priority : undefined,
      onEnd: (ended, reason, local) => {
        if (hostSession === ended) hostSession = null;
        if (!active) return;
        if (o.stream.onEnded) o.stream.onEnded(ended, reason, local);
        ctx.notify(`${title}: stopped streaming to ${channel.peer.name}. ${reason}`, 'info');
        pushState();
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
    if (o.stream.onStarted) o.stream.onStarted(session);
    ctx.notify(`${title}: streaming ${session.title} to ${channel.peer.name}`, 'info');
    return { sessionId: session.id, title: session.title };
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
        service,
        identity: identity(),
        decide(hello) {
          if (hello.deviceId === identity().deviceId) return { error: { code: 'self', message: 'That is this PC' } };
          if (hello.mode === 'pair') {
            if (!pairing || pairing.expiresAt < Date.now()) {
              return { error: { code: 'not-pairing', message: `${deviceName()} isn't waiting to pair. On it, open Settings → Extensions → ${title} and click "Pair a device".` } };
            }
            return { proof: { kind: 'pin', pin: pairing.pin } };
          }
          const client = clients().find(c => c.deviceId === hello.deviceId);
          const secret = client && getSecret(`client:${client.deviceId}`);
          if (!secret) return { error: { code: 'not-paired', message: `This PC isn't paired with ${deviceName()} any more. Pair it again.` } };
          return { proof: { kind: 'secret', secret } };
        },
        onProofFailed(hello) {
          if (hello.mode === 'pair' && pairing) {
            pairing.failures += 1;
            if (pairing.failures >= PIN_TRIES) {
              cancelPairing();
              ctx.notify(`${title}: pairing stopped after ${PIN_TRIES} wrong PINs. Start again for a new PIN.`, 'error');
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
          ctx.notify(`${title}: paired with ${cleanName(hello.name) || 'a PC'}`, 'success');
          return { secret: secret.toString('base64') };
        },
      });
      if (!active) {
        channel.close('Stopped');
        return;
      }
      attachSession(channel);
    } catch (err) {
      if (active) ctx.log.info(`Connection from ${address} refused: ${err.message}`);
    } finally {
      handshakes -= 1;
    }
  }

  function stopHosting() {
    cancelPairing();
    if (hostSession) hostSession.end('Hosting turned off', { local: true });
    if (o.onStopHosting) o.onStopHosting();
    if (responder) responder.close();
    responder = null;
    if (server) server.close();
    server = null;
    for (const channel of [...sessions]) channel.close('Hosting turned off');
    hostStatus = { listening: false, port: null, error: null };
    updateAwake();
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
    startResponder();
  }

  function startResponder() {
    if (responder) responder.close();
    responder = network.startResponder({
      port: discoveryPort,
      getInfo: () => ({ deviceId: identity().deviceId, name: deviceName(), port: settings().port }),
      onError: err => active && ctx.log.warn('Discovery responder stopped:', err.message),
    });
  }

  /**
   * The PC woke from sleep. The listening socket normally survives; start
   * hosting again if it didn't, and always answer discovery afresh (its
   * socket can die with the network while asleep, and stops for good on an error).
   */
  function onResume() {
    clearTimeout(resumeTimer);
    resumeTimer = setTimeout(() => { // let the network come back first
      resumeTimer = null;
      if (!active || !settings().hosting) return;
      if (!server || !hostStatus.listening) {
        ctx.log.info('Starting hosting again after sleep');
        startHosting();
        return;
      }
      startResponder();
      pushState();
    }, 3000);
  }

  function revokeClient(deviceId) {
    ctx.storage.set('clients', clients().filter(c => c.deviceId !== deviceId));
    deleteSecret(`client:${deviceId}`);
    for (const channel of [...sessions]) {
      if (channel.peer.deviceId === deviceId) channel.close('Removed');
    }
    pushState();
  }

  // ---------- client side ----------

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
      if ((type === 'signal' || type === 'stream-ended') && streamWindow && streamWindow.hostId === hostId) {
        streamWindow.fromHost(type, payload);
      } else if (o.onPush && active) {
        o.onPush(hostId, type, payload);
      }
    });
    channel.on('close', (reason) => {
      if (remotes.get(hostId) && remotes.get(hostId).channel === channel) remotes.delete(hostId);
      if (streamWindow && streamWindow.hostId === hostId && streamWindow.channel === channel) streamWindow.hostGone(reason);
      if (active) {
        ctx.ipc.send('disconnected', { hostId, reason });
        pushState();
      }
    });
    pushState();
  }

  async function pair(addressText, pin) {
    const target = network.parseAddress(addressText, defaultPort);
    if (!target) throw new Error(`Enter an address like 192.168.1.20 or 192.168.1.20:${defaultPort}`);
    if (!/^\d{6}$/.test(String(pin || '').trim())) throw new Error('The PIN has 6 digits');
    const socket = await connectSocket(target.host, target.port);
    const { channel, welcome } = await clientHandshake(socket, {
      service, mode: 'pair', identity: identity(), proof: { kind: 'pin', pin: String(pin).trim() },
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
    learnWake(hostId, channel);
    return { hostId, name: channel.peer.name };
  }

  async function openToHost(saved, address, port) {
    const secret = getSecret(`host:${saved.deviceId}`);
    if (!secret) throw new Error(`The pairing with ${saved.name} can't be read on this PC. Forget it and pair again.`);
    const socket = await connectSocket(address, port);
    const { channel } = await clientHandshake(socket, {
      service, mode: 'auth', identity: identity(), proof: { kind: 'secret', secret }, expectHostId: saved.deviceId,
    });
    return channel;
  }

  /**
   * An open channel to a paired host, connecting (and finding its new address) if needed.
   * @param {{ check?: boolean }} [opts] check: make sure an open link still answers (LINK_CHECK_MS),
   *        else close it and connect again (before a stream or the library, which would wait on a dead one)
   */
  async function remote(hostId, { check = false } = {}) {
    const existing = remotes.get(hostId);
    if (existing && existing.channel && !existing.channel.closed) {
      if (!check || await answers(existing.channel)) return existing.channel;
      ctx.log.info(`The link to ${existing.channel.peer.name} stopped answering: connecting again`);
      existing.channel.close('The other PC stopped answering');
      return remote(hostId);
    }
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
        const found = (await network.discover({ port: discoveryPort, ownDeviceId: identity().deviceId }))
          .find(h => h.deviceId === hostId);
        if (!found || (found.address === saved.address && found.port === saved.port)) throw err;
        channel = await openToHost(saved, found.address, found.port);
        updateHost(hostId, { address: found.address, port: found.port });
      }
      updateHost(hostId, { lastConnected: Date.now(), name: cleanName(channel.peer.name) || saved.name });
      adoptRemote(hostId, channel);
      learnWake(hostId, channel);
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

  /** Whether a link answers a request within LINK_CHECK_MS (any answer: hosts before 'ping' refuse it). */
  function answers(channel) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(false), LINK_CHECK_MS);
      channel.request('ping').then(() => true, err => !channel.closed && /^Unknown request/.test(err.message))
        .then((ok) => { clearTimeout(timer); resolve(ok); });
    });
  }

  /** Ask a host how to wake it later (hosts before this version don't know: ignored). */
  async function learnWake(hostId, channel) {
    try {
      const info = await channel.request('wake-info');
      const w = wake.cleanWake(info && info.wake);
      if (w && active) {
        updateHost(hostId, { wake: w });
        pushState();
      }
      return info || null;
    } catch {
      return null;
    }
  }

  /**
   * Wake a sleeping host with a magic packet, then wait until it answers:
   * { name, alreadyAwake, locked, lockedMessage }. Throws if it doesn't wake.
   */
  function wakeHost(hostId) {
    if (waking.has(hostId)) return waking.get(hostId);
    const run = (async () => {
      const saved = hosts().find(h => h.deviceId === hostId);
      if (!saved) throw new Error('That PC is not paired');
      const info = wake.cleanWake(saved.wake);
      if (!info) throw new Error(`This PC can't wake ${saved.name} yet: connect to it once while it's awake, so it can learn how.`);
      const existing = remotes.get(hostId);
      if (existing && existing.channel && !existing.channel.closed) {
        const now = await learnWake(hostId, existing.channel);
        return { name: saved.name, alreadyAwake: true, locked: Boolean(now && now.locked), lockedMessage: now && now.lockedMessage };
      }
      const started = Date.now();
      await wake.sendMagicPacket(info);
      ctx.log.info(`Sent a wake message to ${saved.name} (${info.mac})`);
      const resends = [...WAKE_RESEND_AT_MS];
      let lastErr = null;
      while (active && Date.now() - started < WAKE_WAIT_MS) {
        try {
          const channel = await remote(hostId);
          const now = await learnWake(hostId, channel);
          return { name: saved.name, alreadyAwake: false, locked: Boolean(now && now.locked), lockedMessage: now && now.lockedMessage };
        } catch (err) {
          if (err.code && err.code !== 'failed') throw err; // it answered and refused
          lastErr = err;
        }
        if (resends.length && Date.now() - started >= resends[0]) {
          resends.shift();
          wake.sendMagicPacket(info).catch(() => {});
        }
        await new Promise(r => setTimeout(r, WAKE_RETRY_MS));
      }
      const sameNetwork = info.address && network.localNetworks().some(n => n.broadcast === wake.broadcastOf(info));
      throw new Error(`${saved.name} didn't wake up${lastErr ? ` (${lastErr.message})` : ''}. ${sameNetwork
        ? 'Check that it is asleep, not shut down, and that waking is set up on it (its Settings section for this extension says what it needs).'
        : 'Waking only works from the same home network as that PC.'}`);
    })();
    waking.set(hostId, run);
    pushState();
    run.finally(() => {
      waking.delete(hostId);
      pushState();
    }).catch(() => {});
    return run;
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

  /**
   * Open a stream window: arg is what 'stream-start' asks the host for (a game id, a display).
   * opts (Stream Settings, this PC's choices for that game): { quality, fps, priority } replace the
   * saved defaults for this stream only; fullScreen opens the window in full screen.
   */
  async function watch(hostId, arg, opts = {}) {
    const saved = hosts().find(h => h.deviceId === hostId);
    if (!saved) throw new Error('That PC is not paired');
    // A finished stream, or one whose picture's connection is lost: start again.
    if (streamWindow && (streamWindow.ended || (streamWindow.restartable && streamWindow.hostId === hostId && streamWindow.arg === arg))) {
      streamWindow.close();
    }
    if (streamWindow) {
      if (streamWindow.hostId === hostId && streamWindow.arg === arg) {
        streamWindow.focus();
        return true;
      }
      throw new Error(`Already streaming ${streamWindow.title}. Close its window first.`);
    }
    // The link may have died without closing (the other PC slept, Wi-Fi dropped): check it first.
    const windowTitle = await o.stream.title(hostId, arg, await remote(hostId, { check: true }));
    if (streamWindow) throw new Error(`Already streaming ${streamWindow.title}. Close its window first.`);
    const win = new StreamWindow({
      ctx,
      hostId,
      hostName: saved.name,
      getChannel: () => remote(hostId),
      arg,
      title: windowTitle,
      kind: o.stream.kind || 'game',
      serviceName: title,
      prefs: { ...settings(), ...streamOverrides(opts) },
      savePrefs: patch => setSettings(patch),
      canStopGame: Boolean(o.stream.canStopGame),
      startFullScreen: Boolean(opts && opts.fullScreen === true),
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

  /** The picture choices a stream may start with instead of the saved defaults (only valid ones). */
  function streamOverrides(opts) {
    const out = {};
    if (!opts || typeof opts !== 'object') return out;
    if (QUALITY_MODES.includes(opts.quality)) out.quality = opts.quality;
    if (FPS_CAPS.includes(opts.fps)) out.fps = opts.fps;
    if (PRIORITIES.includes(opts.priority)) out.priority = opts.priority;
    return out;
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

  // ---------- settings and activation ----------

  function setSettings(patch) {
    const before = settings();
    const next = { ...before };
    if (patch && typeof patch === 'object') {
      if ('hosting' in patch) next.hosting = patch.hosting === true;
      if ('name' in patch) next.name = cleanName(patch.name);
      if ('allowOutside' in patch) next.allowOutside = patch.allowOutside === true;
      if ('allowInput' in patch) next.allowInput = patch.allowInput === true;
      if ('quality' in patch && QUALITY_MODES.includes(patch.quality)) next.quality = patch.quality;
      if ('fps' in patch && FPS_CAPS.includes(Number(patch.fps))) next.fps = Number(patch.fps);
      if ('priority' in patch && PRIORITIES.includes(patch.priority)) next.priority = patch.priority;
      if ('volume' in patch && Number.isFinite(patch.volume)) next.volume = Math.max(0, Math.min(1, patch.volume));
      if ('muted' in patch) next.muted = patch.muted === true;
      if ('showStats' in patch) next.showStats = patch.showStats === true;
      for (const [key, def] of Object.entries(extraSettings)) {
        if (!(key in patch)) continue;
        const v = def.clean(patch[key]);
        if (v !== undefined) next[key] = v;
      }
      if ('port' in patch) {
        const port = Number(patch.port);
        if (!Number.isInteger(port) || port < 1024 || port > 65535 || port === discoveryPort) {
          throw new Error(`The port must be a number from 1024 to 65535, not ${discoveryPort}`);
        }
        next.port = port;
      }
    }
    ctx.storage.set('settings', next);
    if (!next.allowInput && hostSession) {
      hostSession.allowInput = false; // view-only from now on
      if (hostSession.input) hostSession.input.send({ t: 'r' });
    }
    if (o.onSettings) o.onSettings(next, before);
    if (next.hosting !== before.hosting || next.port !== before.port) startHosting();
    if (!next.allowOutside && before.allowOutside) {
      for (const channel of [...sessions]) {
        if (!network.isPrivateAddress(channel.remoteAddress)) channel.close('Outside connections turned off');
      }
    }
    pushState();
    return state();
  }

  function activate() {
    identity();
    ctx.ipc.handle('state', () => state());
    ctx.ipc.handle('set-settings', patch => setSettings(patch));
    ctx.ipc.handle('start-pairing', () => startPairing());
    ctx.ipc.handle('cancel-pairing', () => { cancelPairing(); return true; });
    ctx.ipc.handle('revoke-client', (deviceId) => { revokeClient(String(deviceId)); return state(); });
    ctx.ipc.handle('discover', async () => {
      const found = await network.discover({ port: discoveryPort, ownDeviceId: identity().deviceId });
      const paired = new Set(hosts().map(h => h.deviceId));
      return found.map(h => ({ ...h, paired: paired.has(h.deviceId) }));
    });
    ctx.ipc.handle('pair', (address, pin) => pair(address, pin));
    ctx.ipc.handle('forget-host', async (hostId) => { await forgetHost(String(hostId)); return state(); });
    ctx.ipc.handle('disconnect', () => { disconnectAll(); return true; });
    ctx.ipc.handle('wake', hostId => wakeHost(String(hostId)));
    ctx.ipc.handle('wake-check', () => wake.checkHost());
    ctx.ipc.handle('stop-hosting-stream', () => {
      if (hostSession) hostSession.end(`Stopped on ${deviceName()}`, { local: true });
      return state();
    });
    startHosting();
    require('electron').powerMonitor.on('resume', onResume);
  }

  function deactivate() {
    require('electron').powerMonitor.removeListener('resume', onResume);
    clearTimeout(resumeTimer);
    if (streamWindow) streamWindow.close();
    disconnectAll(true);
    stopHosting();
    clearTimeout(stateTimer);
    stateTimer = null;
    active = false;
    updateAwake();
  }

  return {
    activate,
    deactivate,
    state,
    pushState,
    settings,
    deviceName,
    remote,
    wakeHost,
    watch,
    sessions,
    get hostSession() { return hostSession; },
  };
}

module.exports = { createLink };
