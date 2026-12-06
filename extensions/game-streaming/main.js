/**
 * Game Streaming, main process. Hosting, discovery, pairing and the stream
 * itself are in ../_streaming (shared with Remote Desktop, see link.js);
 * this file adds what is about games: the library a paired PC browses, its
 * pictures, streaming one game (never the desktop), and closing a game no
 * one has watched for a while.
 *
 * Per-game settings before a launch: a paired client lists a game's settings
 * groups ('game-settings', one request) and changes one group's values
 * ('game-settings-set'); only what extensions declared with
 * ctx.gameSettings, checked on this PC (see _streaming/game-settings-remote.js).
 *
 * Saved in storage (besides what link.js keeps):
 *   settings.closeUnwatched   close a game 10 minutes after its stream ends unwatched
 *   streamPrefs               as a client, Stream Settings' choices kept on this PC per host and
 *                             game: { "<hostId>|<gameId>": { quality, fps, priority, fullScreen } }
 */
const { createLink } = require('../_streaming/link');
const { closeGame, idleMs, gameIdentity } = require('../_streaming/input');
const { createRemoteGameSettings } = require('../_streaming/game-settings-remote');
const { attachStreamSettings, streamPrefsFor } = require('../_streaming/stream-settings');

const DEFAULT_PORT = 47700;
const DISCOVERY_PORT = 47701;
const UNWATCHED_CLOSE_MS = 10 * 60 * 1000; // close a game no one has watched for this long
const CLOSE_GRACE_S = 20;                  // time a game gets to close itself before it's ended

const MAX_STREAM_PREFS = 500;

/**
 * Stream Settings' choices a client keeps for itself, per host and game: how
 * this PC shows the stream. Same schema as ctx.gameSettings fields; "default"
 * is the stream window's own saved choice.
 */
const CLIENT_STREAM_FIELDS = Object.freeze([
  { key: 'quality', label: 'Quality', type: 'enum', options: [
    { value: 'default', label: 'My default' }, { value: 'auto', label: 'Auto' }, { value: 'high', label: 'High' },
    { value: 'medium', label: 'Medium' }, { value: 'low', label: 'Low' }] },
  { key: 'fps', label: 'Frame rate cap', type: 'enum', options: [
    { value: 'default', label: 'My default' }, { value: 30, label: '30 fps' }, { value: 60, label: '60 fps' }, { value: 120, label: '120 fps' }] },
  { key: 'priority', label: 'Auto aims for', type: 'enum', options: [
    { value: 'default', label: 'My default' }, { value: 'latency', label: 'Fast response' },
    { value: 'balanced', label: 'Balanced' }, { value: 'quality', label: 'Sharp picture' }] },
  { key: 'fullScreen', label: 'Open the stream window in full screen', type: 'boolean' },
]);
const CLIENT_STREAM_DEFAULTS = Object.freeze({ quality: 'default', fps: 'default', priority: 'default', fullScreen: false });

let ctx = null;
let link = null;
let remoteSettings = null;
let detachStreamSettings = null;
const unwatched = new Map(); // host side: gameId -> { timer, since, title }, games waiting to be closed

const hiddenIds = () => new Set(ctx.library.hidden());

/**
 * The library as a paired client sees it: installed games that aren't hidden.
 * playing: launched from the app on this PC and running now (ctx.games.playing(),
 * which knows only games the app started): the client offers to resume it, and
 * streaming it attaches to it without starting it again (HostSession.start).
 */
function remoteLibrary() {
  const hidden = hiddenIds();
  const favorites = new Set(ctx.library.favorites());
  const playing = new Set(ctx.games.playing());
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
      playing: playing.has(g.id),
    };
  });
}

/** Requests a paired client can make besides the stream's own (link.js). */
function serve(channel) {
  channel.handle('library', () => ({ hostName: link.deviceName(), games: remoteLibrary() }));
  channel.handle('image', async (gameId, kind) => {
    if (typeof gameId !== 'string' || !ctx.games.get(gameId)) return null;
    if (hiddenIds().has(gameId)) return null;
    return ctx.games.image(gameId, kind === 'hero' ? 'hero' : 'cover');
  });
  // Per-game settings before a launch: only declared fields, checked on this PC (game-settings-remote.js).
  channel.handle('game-settings', gameId => remoteSettings.list(gameId));
  channel.handle('game-settings-set', (gameId, group, values) => remoteSettings.set(channel.peer.deviceId, gameId, group, values));
}

// -----------------------------------------------------------------
// Stream Settings kept on this PC as a client (per host and game)
// -----------------------------------------------------------------

const prefsKey = (hostId, gameId) => `${hostId}|${gameId}`;

function allStreamPrefs() {
  const saved = ctx.storage.get('streamPrefs', {});
  return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
}

const fieldAllows = (field, value) => (field.type === 'boolean' ? typeof value === 'boolean' : field.options.some(o => o.value === value));

function streamPrefs(hostId, gameId) {
  const saved = allStreamPrefs()[prefsKey(hostId, gameId)] || {};
  const out = {};
  for (const f of CLIENT_STREAM_FIELDS) out[f.key] = fieldAllows(f, saved[f.key]) ? saved[f.key] : CLIENT_STREAM_DEFAULTS[f.key];
  return out;
}

function setStreamPrefs(hostId, gameId, patch) {
  if (typeof hostId !== 'string' || typeof gameId !== 'string' || !gameId || gameId.length > 500) throw new Error('Unknown game');
  if (!patch || typeof patch !== 'object') throw new Error('Nothing to change');
  const next = streamPrefs(hostId, gameId);
  for (const [key, value] of Object.entries(patch)) {
    const field = CLIENT_STREAM_FIELDS.find(f => f.key === key);
    if (!field) throw new Error(`Unknown setting "${key}"`);
    if (!fieldAllows(field, value)) throw new Error(`"${field.label}" can't be ${JSON.stringify(value)}`);
    next[key] = value;
  }
  const all = allStreamPrefs();
  const key = prefsKey(hostId, gameId);
  delete all[key];
  if (CLIENT_STREAM_FIELDS.some(f => next[f.key] !== CLIENT_STREAM_DEFAULTS[f.key])) all[key] = next;
  const keys = Object.keys(all);
  for (const old of keys.slice(0, Math.max(0, keys.length - MAX_STREAM_PREFS))) delete all[old];
  ctx.storage.set('streamPrefs', all);
  return next;
}

/** What 'watch' gets from the page for a stream: this PC's Stream Settings for the game, or nothing. */
function watchOptions(hostId, gameId, opts) {
  if (!opts || opts.streamSettings !== true || typeof gameId !== 'string') return {};
  const p = streamPrefs(hostId, gameId);
  return {
    ...(p.quality !== 'default' ? { quality: p.quality } : {}),
    ...(p.fps !== 'default' ? { fps: p.fps } : {}),
    ...(p.priority !== 'default' ? { priority: p.priority } : {}),
    fullScreen: p.fullScreen,
  };
}

/** A paired client asked to stream a game. Only games: never the desktop. */
async function streamTarget(channel, gameId) {
  if (gameId === null || gameId === undefined) throw new Error(`${link.deviceName()} only streams games, not its desktop`);
  const game = typeof gameId === 'string' ? ctx.games.get(gameId) : null;
  if (!game || hiddenIds().has(gameId)) throw new Error('That game is not installed on this PC');
  cancelUnwatched(game.id); // someone is watching it again
  // Stream Settings on this PC: controller only, what controllers become, full screen key on start.
  const prefs = streamPrefsFor(game.id);
  return {
    kind: 'game',
    game,
    session: {
      inputKinds: prefs.input,
      padAs: prefs.padAs ? () => prefs.padAs : undefined,
      fullscreenOnStart: prefs.fullscreenKey,
    },
  };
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
  if (!link.settings().closeUnwatched) return;
  cancelUnwatched(game.id);
  const since = Date.now();
  const title = game.customName || game.name;
  const timer = setTimeout(() => {
    unwatched.delete(game.id);
    closeUnwatched(game, since).catch(err => ctx && ctx.log.info(`Could not close ${title}: ${err.message}`))
      .finally(() => link && link.pushState());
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
  if (!ctx || !link.settings().closeUnwatched) return;
  const title = game.customName || game.name;
  const current = ctx.games.get(game.id) || game;
  if (!ctx.games.playing().includes(game.id)) return; // already closed
  // Someone is playing on this PC itself: leave the game alone.
  const idle = await idleMs(ctx.dataPath);
  if (idle < Date.now() - since - 15000) {
    ctx.log.info(`Not closing ${title}: this PC was used ${Math.round(idle / 1000)} s ago`);
    return;
  }
  const result = await closeGame(ctx.dataPath, gameIdentity(ctx, current), CLOSE_GRACE_S);
  ctx.log.info(`Closed ${title}: ${result.found} programs, ${result.asked} asked to close, ${result.ended} ended, ${result.failed} could not be ended`);
  if (ctx) ctx.notify(`Game Streaming: closed ${title}, which no one had watched for ${UNWATCHED_CLOSE_MS / 60000} minutes`, 'info');
}

// -----------------------------------------------------------------
// Activation
// -----------------------------------------------------------------

function activate(context) {
  ctx = context;
  remoteSettings = createRemoteGameSettings(ctx);
  detachStreamSettings = attachStreamSettings(ctx); // this PC's Stream Settings section (shared with Phone Streaming)
  link = createLink({
    ctx,
    service: 'game-streaming',
    title: 'Game Streaming',
    defaultPort: DEFAULT_PORT,
    discoveryPort: DISCOVERY_PORT,
    extraSettings: {
      closeUnwatched: { fallback: true, clean: v => (typeof v === 'boolean' ? v : undefined) },
    },
    serve,
    stream: {
      kind: 'game',
      target: streamTarget,
      onEnded: (session, reason, local) => { if (!local) watchUnwatched(session.game); },
      canStopGame: true,
      // The client chose Stop the game in its stream window's menu.
      async closeGame(session) {
        const { game } = session;
        cancelUnwatched(game.id);
        if (!ctx.games.playing().includes(game.id)) return;
        const current = ctx.games.get(game.id) || game;
        const result = await closeGame(ctx.dataPath, gameIdentity(ctx, current), CLOSE_GRACE_S);
        ctx.log.info(`Closed ${session.title} for ${session.channel.peer.name}: ${result.found} programs, ${result.asked} asked to close, ${result.ended} ended, ${result.failed} could not be ended`);
      },
      async title(hostId, gameId, channel) {
        if (typeof gameId !== 'string') throw new Error('Choose a game to stream');
        const lib = await channel.request('library');
        const game = (lib.games || []).find(g => g.id === gameId);
        if (!game) throw new Error('That game is no longer on the other PC');
        return game.name;
      },
    },
    onPush: (hostId, type) => {
      if (type === 'library-changed') ctx.ipc.send('library-changed', { hostId });
    },
    extraState: () => ({
      closing: [...unwatched].map(([gameId, u]) => ({ gameId, title: u.title, at: u.since + UNWATCHED_CLOSE_MS })),
    }),
    onSettings: (next) => { if (!next.closeUnwatched) cancelUnwatched(); },
    onStopHosting: () => cancelUnwatched(),
  });

  // check: a link that died without closing is replaced instead of waited on.
  ctx.ipc.handle('library', async (hostId) => (await link.remote(String(hostId), { check: true })).request('library'));
  ctx.ipc.handle('image', async (hostId, gameId, kind) => (await link.remote(String(hostId))).request('image', gameId, kind));
  // opts.streamSettings: start with this PC's Stream Settings for the game (the pre-launch panel).
  ctx.ipc.handle('watch', (hostId, gameId, opts) => link.watch(String(hostId), typeof gameId === 'string' ? gameId : null, watchOptions(String(hostId), gameId, opts)));
  // The pre-launch panel: the host's groups for a game (one request), and changes to one group.
  ctx.ipc.handle('game-settings', async (hostId, gameId) => (await link.remote(String(hostId), { check: true })).request('game-settings', gameId));
  ctx.ipc.handle('game-settings-set', async (hostId, gameId, group, values) => (await link.remote(String(hostId))).request('game-settings-set', gameId, group, values));
  ctx.ipc.handle('stream-prefs', (hostId, gameId) => ({ fields: CLIENT_STREAM_FIELDS, values: streamPrefs(String(hostId), String(gameId)) }));
  ctx.ipc.handle('set-stream-prefs', (hostId, gameId, patch) => setStreamPrefs(String(hostId), String(gameId), patch));
  ctx.ipc.handle('keep-running', (gameId) => { cancelUnwatched(String(gameId)); return link.state(); });

  // Tell connected clients when the library changes, so an open browser refreshes.
  const libraryChanged = () => {
    for (const channel of link.sessions) channel.push('library-changed');
  };
  ctx.on('games-scanned', libraryChanged);
  ctx.on('library-changed', libraryChanged);
  ctx.on('playing-changed', libraryChanged); // a game started or closed: "Playing on <host>"

  link.activate();
}

function deactivate() {
  if (!ctx) return;
  detachStreamSettings();
  detachStreamSettings = null;
  link.deactivate();
  cancelUnwatched();
  link = null;
  remoteSettings = null;
  ctx = null;
}

module.exports = { activate, deactivate };
