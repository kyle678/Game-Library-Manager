/**
 * Game Streaming, main process. Hosting, discovery, pairing and the stream
 * itself are in ../_streaming (shared with Remote Desktop, see link.js);
 * this file adds what is about games: the library a paired PC browses, its
 * pictures, streaming one game (never the desktop), and closing a game no
 * one has watched for a while.
 *
 * Saved in storage (besides what link.js keeps):
 *   settings.closeUnwatched   close a game 10 minutes after its stream ends unwatched
 */
const { createLink } = require('../_streaming/link');
const { closeGame, idleMs, gameIdentity } = require('../_streaming/input');

const DEFAULT_PORT = 47700;
const DISCOVERY_PORT = 47701;
const UNWATCHED_CLOSE_MS = 10 * 60 * 1000; // close a game no one has watched for this long
const CLOSE_GRACE_S = 20;                  // time a game gets to close itself before it's ended

let ctx = null;
let link = null;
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
}

/** A paired client asked to stream a game. Only games: never the desktop. */
async function streamTarget(channel, gameId) {
  if (gameId === null || gameId === undefined) throw new Error(`${link.deviceName()} only streams games, not its desktop`);
  const game = typeof gameId === 'string' ? ctx.games.get(gameId) : null;
  if (!game || hiddenIds().has(gameId)) throw new Error('That game is not installed on this PC');
  cancelUnwatched(game.id); // someone is watching it again
  return { kind: 'game', game };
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
  ctx.ipc.handle('watch', (hostId, gameId) => link.watch(String(hostId), typeof gameId === 'string' ? gameId : null));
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
  link.deactivate();
  cancelUnwatched();
  link = null;
  ctx = null;
}

module.exports = { activate, deactivate };
