/**
 * Phone Streaming, the stream itself (host side). Uses the shared engine's
 * HostSession (../_streaming/streams.js) as Game Streaming does: it launches
 * the game, captures the screen and sound in a hidden window, adapts the
 * quality (adapt.js), and passes controller input to input-helper.cs with the
 * same games-only rules (input only while the game is in front, the Guide
 * button never sent, the picture hidden while something else is in front).
 * HostSession is told to take only controller input ('pad'): keyboard and
 * mouse events from a phone are dropped.
 *
 * Instead of Game Streaming's paired PC link, HostSession gets a small
 * "channel" that sends its messages to the phone page's event queue (long
 * poll, see main.js), and the phone's answers arrive as API requests:
 *   POST /api/stream/start   { cid, gameId, quality, fps, priority } -> { sessionId, title }
 *   POST /api/stream/signal  { sessionId, msgs: [answer | candidate, …] }
 *   POST /api/stream/quality { sessionId, mode, fps, priority }
 *   POST /api/stream/stop    { sessionId, closeGame }
 *   POST /api/stream/overlay-key { sessionId }  press the stats overlay shortcut set
 *                            in Settings (overlay-key.js): the phone never names keys
 *   POST /api/stream/fill    { sessionId, mode } -> { filled, text, key }  mode 'key': "Full screen on
 *                            the PC (<key>)" (the game's own shortcut, set in the app) or "Send F11 to
 *                            the game"; mode 'fill': "Fill the screen" / "Restore window"
 *                            (HostSession.toggleFill): the phone never names a window or a key
 *   GET  /api/game-settings?id=<gameId> -> { groups }   the game's settings groups (one request)
 *   POST /api/game-settings  { gameId, group, values } -> { values, error? }
 *                            only fields extensions declared (ctx.gameSettings), checked on this
 *                            PC, writes rate-limited per phone (_streaming/game-settings-remote.js)
 * Events to the page: 'signal' { sessionId, msg }, 'stream-ended' { sessionId, reason }.
 *
 * One stream at a time. A game whose stream ended without being stopped (the
 * phone slept, left the network) is closed after 10 minutes unless it's
 * streamed again or someone used this PC meanwhile, like Game Streaming.
 */
const { HostSession } = require('../_streaming/streams');
const { closeGame, idleMs, gameIdentity } = require('../_streaming/input');
const { HttpError } = require('./server');
const { parseOverlayKey } = require('./overlay-key');
const { createRemoteGameSettings } = require('../_streaming/game-settings-remote');
const { streamPrefsFor } = require('../_streaming/stream-settings');

const UNWATCHED_CLOSE_MS = 10 * 60 * 1000;
const CLOSE_GRACE_S = 20;
const QUALITY_MODES = new Set(['auto', 'high', 'medium', 'low']);
const OVERLAY_KEY_HOLD_MS = 80;   // long enough for games and overlays that poll the keyboard
const OVERLAY_KEY_GAP_MS = 400;   // presses closer together than this are dropped

/**
 * Browsers may name their own address in ICE candidates with a random
 * "<uuid>.local" name (mDNS) instead of the IP. A phone can't always look
 * that up, so the host's candidates get the address the phone already
 * reaches this PC on.
 */
function withRealAddress(text, address) {
  if (!address) return text;
  return String(text).replace(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.local)/gi, address);
}

function rewriteSignal(payload, address) {
  if (!payload || !payload.msg || typeof payload.msg !== 'object') return payload;
  const msg = payload.msg;
  if (msg.type === 'candidate' && msg.candidate && typeof msg.candidate.candidate === 'string') {
    return { ...payload, msg: { ...msg, candidate: { ...msg.candidate, candidate: withRealAddress(msg.candidate.candidate, address) } } };
  }
  if (msg.type === 'offer' && typeof msg.sdp === 'string') {
    return { ...payload, msg: { ...msg, sdp: withRealAddress(msg.sdp, address) } };
  }
  return payload;
}

/**
 * @param {object} o
 * @param {object} o.ctx
 * @param {() => object} o.settings        { name, closeUnwatched, padAs, … }
 * @param {(conn, type, payload) => void} o.pushEvent
 * @param {(device, cid) => object} o.connection   the page's open connection (throws if gone)
 * @param {() => void} o.pushState
 */
function createStreaming(o) {
  const { ctx } = o;
  let session = null;        // the HostSession
  let sessionConn = null;    // the page it streams to
  let lastOverlayKey = 0;
  const unwatched = new Map(); // gameId -> { timer, since, title }
  const remoteSettings = createRemoteGameSettings(ctx);

  const hiddenIds = () => new Set(ctx.library.hidden());

  function owns(device, sessionId) {
    return session && sessionConn && sessionConn.deviceId === device.id && session.id === sessionId;
  }

  async function start(req, device, body) {
    const conn = o.connection(device, String(body.cid || ''));
    const gameId = typeof body.gameId === 'string' ? body.gameId : '';
    const game = ctx.games.get(gameId);
    if (!game || hiddenIds().has(gameId)) throw new HttpError(404, 'That game is not installed on this PC');
    // Stream Settings on this PC: what the phone's controller becomes, full screen key on start
    // (a phone's input is always controller only).
    const prefs = streamPrefsFor(game.id);
    // Another phone: only when its stream's connection is lost (it's then replaced).
    if (session && sessionConn && sessionConn.deviceId !== device.id && session.state !== 'disconnected') {
      throw new HttpError(409, `${o.settings().name} is already streaming to ${sessionConn.name}`);
    }
    if (session) session.end('Replaced by a new stream', { local: true });
    cancelUnwatched(game.id);

    // Signaling goes to this page, with the address it reached this PC on.
    const address = String(req.socket.localAddress || '').replace(/^::ffff:/, '');
    const channel = {
      peer: { name: conn.name, deviceId: conn.deviceId },
      remoteAddress: String(req.socket.remoteAddress || '').replace(/^::ffff:/, ''),
      get closed() { return conn.closed; },
      push: (type, payload) => {
        o.pushEvent(conn, type, type === 'signal' ? rewriteSignal(payload, address) : payload);
        if (type === 'signal' && payload && payload.msg && payload.msg.type === 'state') o.pushState(); // Settings: connected
      },
    };
    const quality = QUALITY_MODES.has(body.quality) ? body.quality : 'auto';
    const s = new HostSession({
      ctx,
      channel,
      target: { kind: 'game', game },
      allowInput: true,
      inputKinds: 'pad', // controllers and taps only: a phone never types or moves the mouse here
      hidePointer: true, // no Windows pointer in the picture: a phone has no use for one
      padAs: () => prefs.padAs || o.settings().padAs, // a DualShock 4 or an Xbox 360 controller on this PC
      fullscreenOnStart: prefs.fullscreenKey,
      quality,
      fps: body.fps,
      priority: body.priority,
      onEnd: (ended, reason, local) => {
        conn.onClose.delete(onPageGone);
        if (session === ended) {
          session = null;
          sessionConn = null;
        }
        if (!o.alive()) return;
        if (!local) watchUnwatched(ended.game);
        ctx.notify(`Phone Streaming: stopped streaming to ${conn.name}. ${reason}`, 'info');
        o.pushState();
      },
    });
    const onPageGone = () => s.end('The phone disconnected');
    conn.onClose.add(onPageGone);
    session = s;
    sessionConn = conn;
    o.pushState();
    try {
      await s.start();
    } catch (err) {
      s.end(err.message);
      throw new HttpError(500, err.message);
    }
    if (s.ended) throw new HttpError(500, 'The stream ended before it started');
    ctx.notify(`Phone Streaming: streaming ${s.title} to ${conn.name}`, 'info');
    return { sessionId: s.id, title: s.title, overlayKey: o.settings().overlayKey || null };
  }

  function signal(device, body) {
    if (!owns(device, body.sessionId)) return { ok: false };
    const msgs = Array.isArray(body.msgs) ? body.msgs.slice(0, 50) : [body.msg];
    for (const msg of msgs) session.signal(msg);
    return { ok: true };
  }

  function quality(device, body) {
    if (!owns(device, body.sessionId)) return { ok: false };
    session.setQuality(String(body.mode), { fps: body.fps, priority: body.priority });
    return { ok: true };
  }

  /**
   * The phone's "PC stats overlay" menu item: press the combination set at this
   * PC, through the stream's input helper, which types only while the game is
   * in front on the streamed display (and never Alt+Tab, the Windows keys, …).
   * Only for the paired phone that owns the connected stream. The phone's
   * keyboard and mouse events stay dropped ('pad' input): this is the only key
   * it can cause, and it can't choose it.
   */
  function pressOverlayKey(device, body) {
    if (!owns(device, body.sessionId)) throw new HttpError(409, 'This stream has ended');
    const s = session;
    const label = o.settings().overlayKey;
    if (!label) throw new HttpError(409, `No stats overlay shortcut is set on ${o.settings().name}`);
    if (s.state !== 'connected' || !s.input) throw new HttpError(409, 'The stream is still connecting');
    if (!s.front || s.away) throw new HttpError(409, `${s.title} isn't in front on the PC, so no keys are pressed`);
    const now = Date.now();
    if (now - lastOverlayKey < OVERLAY_KEY_GAP_MS) return { ok: true, shortcut: label };
    lastOverlayKey = now;
    const { codes } = parseOverlayKey(label);
    const input = s.input;
    for (const c of codes) input.send({ t: 'k', c, d: 1 });
    // Let go in reverse order. If the stream ends first, the helper lets go of everything as it exits.
    setTimeout(() => { for (const c of [...codes].reverse()) input.send({ t: 'k', c, d: 0 }); }, OVERLAY_KEY_HOLD_MS);
    return { ok: true, shortcut: label };
  }

  /**
   * The phone's "Toggle full screen" (the game's full screen shortcut, set in
   * the app, pressed on this PC) or "Fill the screen" / "Restore window": the
   * game's own window on this PC made borderless and the size of the streamed
   * display, or put back (HostSession.toggleFill picks the key or the window;
   * the phone sends nothing else).
   * Gated as pressOverlayKey: the paired phone that owns the connected stream,
   * with the game in front on the streamed display.
   */
  async function toggleFill(device, body) {
    if (!owns(device, body.sessionId)) throw new HttpError(409, 'This stream has ended');
    const s = session;
    if (s.state !== 'connected' || !s.input) throw new HttpError(409, 'The stream is still connecting');
    if (!s.front || s.away) throw new HttpError(409, `${s.title} isn't in front on the PC, so its window wasn't changed`);
    try {
      return await s.toggleFill(body.mode === 'key' || body.mode === 'fill' ? body.mode : undefined);
    } catch (err) {
      throw new HttpError(409, err.message);
    }
  }

  /** Per-game settings: the paired phone (checked by server.js) and a game it may see. */
  async function listSettings(device, query) {
    try {
      return await remoteSettings.list(String(query.get('id') || ''));
    } catch (err) {
      throw new HttpError(404, err.message);
    }
  }

  async function setSettings(device, body) {
    try {
      return await remoteSettings.set(device.id, body.gameId, body.group, body.values);
    } catch (err) {
      throw new HttpError(/^Too many/.test(err.message) ? 429 : 400, err.message);
    }
  }

  function stop(device, body) {
    if (!owns(device, body.sessionId)) return { ok: true };
    const s = session;
    const closing = body.closeGame === true;
    s.end(closing ? `${s.title} was closed from ${sessionConn.name}` : 'Stopped on the phone', { local: closing });
    if (closing) {
      closeNow(s.game).catch(err => ctx.log.info(`Could not close ${s.title}: ${err.message}`));
    }
    return { ok: true };
  }

  async function closeNow(game) {
    cancelUnwatched(game.id);
    if (!ctx.games.playing().includes(game.id)) return;
    const current = ctx.games.get(game.id) || game;
    const result = await closeGame(ctx.dataPath, gameIdentity(ctx, current), CLOSE_GRACE_S);
    ctx.log.info(`Closed ${current.customName || current.name}: ${result.found} programs, ${result.asked} asked to close, ${result.ended} ended, ${result.failed} could not be ended`);
  }

  // ---------- closing games no one watches (as Game Streaming) ----------

  function watchUnwatched(game) {
    if (!o.settings().closeUnwatched) return;
    cancelUnwatched(game.id);
    const since = Date.now();
    const title = game.customName || game.name;
    const timer = setTimeout(() => {
      unwatched.delete(game.id);
      closeUnwatched(game, since).catch(err => o.alive() && ctx.log.info(`Could not close ${title}: ${err.message}`))
        .finally(() => o.alive() && o.pushState());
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
    if (!o.alive() || !o.settings().closeUnwatched) return;
    const title = game.customName || game.name;
    if (!ctx.games.playing().includes(game.id)) return;
    const idle = await idleMs(ctx.dataPath);
    if (idle < Date.now() - since - 15000) {
      ctx.log.info(`Not closing ${title}: this PC was used ${Math.round(idle / 1000)} s ago`);
      return;
    }
    const current = ctx.games.get(game.id) || game;
    const result = await closeGame(ctx.dataPath, gameIdentity(ctx, current), CLOSE_GRACE_S);
    ctx.log.info(`Closed ${title}: ${result.found} programs, ${result.asked} asked to close, ${result.ended} ended, ${result.failed} could not be ended`);
    if (o.alive()) ctx.notify(`Phone Streaming: closed ${title}, which no one had watched for ${UNWATCHED_CLOSE_MS / 60000} minutes`, 'info');
  }

  return {
    routes: {
      'POST /api/stream/start': (req, { device, body }) => start(req, device, body),
      'POST /api/stream/signal': (req, { device, body }) => signal(device, body),
      'POST /api/stream/quality': (req, { device, body }) => quality(device, body),
      'POST /api/stream/stop': (req, { device, body }) => stop(device, body),
      'POST /api/stream/overlay-key': (req, { device, body }) => pressOverlayKey(device, body),
      'POST /api/stream/fill': (req, { device, body }) => toggleFill(device, body),
      'GET /api/game-settings': (req, { device, query }) => listSettings(device, query),
      'POST /api/game-settings': (req, { device, body }) => setSettings(device, body),
    },
    state: () => ({
      streaming: session ? {
        title: session.title, to: sessionConn ? sessionConn.name : '', state: session.state, since: session.startedAt,
      } : null,
      closing: [...unwatched].map(([gameId, u]) => ({ gameId, title: u.title, at: u.since + UNWATCHED_CLOSE_MS })),
    }),
    /** Stop from this PC (Settings). */
    stopHere: () => { if (session) session.end(`Stopped on ${o.settings().name}`, { local: true }); },
    keepRunning: gameId => cancelUnwatched(gameId),
    /** Everything off (Phone Streaming turned off). */
    shutdown: () => {
      if (session) session.end('Phone Streaming was turned off', { local: true });
      session = null;
      sessionConn = null;
      cancelUnwatched();
    },
    cancelUnwatched,
  };
}

module.exports = { createStreaming, withRealAddress };
