/**
 * Discord Rich Presence, main process side.
 *
 * While a game started from the app is running, shows it as your Discord
 * activity, through the Discord desktop app's local pipe (discord-ipc.js). No
 * network requests and no Discord login: Discord shows the activity for
 * whichever account its desktop app is signed in to.
 *
 * Discord needs an "application ID" for every activity. The application's name
 * is what your profile says you are playing ("Playing <application name>"), and
 * the game's name goes in the line under it, so users make their own free
 * application (named e.g. "a game") at https://discord.com/developers/applications.
 *
 * A global message can also be shown the whole time the app is open, the same
 * for every game: either in place of the game's name, or only while no game
 * is running.
 *
 * Saved in the extension's storage:
 *   'settings': { clientId, showElapsed, showCover, showPlaytime, nameInStatus,
 *                 globalEnabled, globalText, globalState, globalDuringGames }
 *   'hidden':   gameId -> true, for games never shown on Discord
 *   'names':    gameId -> the name to show on Discord instead of the app's
 */
const { shell } = require('electron');
const { DiscordIpc } = require('./discord-ipc');

const PORTAL_URL = 'https://discord.com/developers/applications';
const DEFAULTS = {
  clientId: '',
  showElapsed: true,
  showCover: true,
  showPlaytime: false,
  nameInStatus: true,
  globalEnabled: false,
  globalText: '',
  globalState: '',
  globalDuringGames: 'message', // 'message': keep it while a game runs; 'game': show the game
};
const TEXT_MAX = 128;
const RETRY_MS = 15000;

let ctx = null;
let client = null;          // DiscordIpc while connected or connecting
let clientKey = null;       // the clientId `client` was made for
let retryTimer = null;
let queue = Promise.resolve();
let startOrder = [];        // ids of playing games, oldest first
const firstSeen = new Map(); // id -> ms, used when the tracker has no start time yet
let shown = null;           // JSON of the activity Discord has, to skip repeats
let noStatusType = false;   // this Discord build rejected status_display_type
let status = { state: 'idle' };

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function settings() {
  const saved = ctx.storage.get('settings', {});
  const s = isObject(saved) ? saved : {};
  const bool = (key) => (typeof s[key] === 'boolean' ? s[key] : DEFAULTS[key]);
  return {
    clientId: typeof s.clientId === 'string' && /^\d{15,25}$/.test(s.clientId) ? s.clientId : '',
    showElapsed: bool('showElapsed'),
    showCover: bool('showCover'),
    showPlaytime: bool('showPlaytime'),
    nameInStatus: bool('nameInStatus'),
    globalEnabled: bool('globalEnabled'),
    globalText: text(s.globalText),
    globalState: text(s.globalState),
    globalDuringGames: s.globalDuringGames === 'game' ? 'game' : 'message',
  };
}

function text(value) {
  return typeof value === 'string' ? value.trim().slice(0, TEXT_MAX) : '';
}

/** When the app started, for the global message's timer. */
const appStart = Date.now() - Math.round(process.uptime() * 1000);

/** The global message is on and has something to say. */
function globalOn(s) {
  return s.globalEnabled && Boolean(s.globalText);
}

function hidden() {
  const saved = ctx.storage.get('hidden', {});
  return isObject(saved) ? saved : {};
}

function names() {
  const saved = ctx.storage.get('names', {});
  return isObject(saved) ? saved : {};
}

function setStatus(next) {
  status = next;
  if (ctx) ctx.ipc.send('status', status);
}

/** The name Discord shows: this extension's per-game name, else the app's. */
function displayName(game) {
  const own = names()[game.id];
  if (typeof own === 'string' && own.trim()) return own.trim();
  return game.customName || game.name || 'a game';
}

function formatHours(ms) {
  const hours = ms / 3600000;
  if (hours < 1) return `${Math.max(1, Math.round(ms / 60000))} min played`;
  return `${hours < 10 ? hours.toFixed(1).replace(/\.0$/, '') : Math.round(hours)} h played`;
}

/** Discord wants 2–128 characters for text fields. */
function field(text) {
  let s = String(text).trim();
  if (s.length > 128) s = `${s.slice(0, 127)}…`;
  while (s.length < 2) s += '⠀'; // blank braille: counts as a character, shows as space
  return s;
}

/** The game to show: the most recently started one that isn't hidden. */
function gameToShow() {
  const skip = hidden();
  for (let i = startOrder.length - 1; i >= 0; i--) {
    const id = startOrder[i];
    if (skip[id]) continue;
    const game = ctx.games.get(id);
    if (game) return game;
  }
  return null;
}

function buildActivity(game, s) {
  const name = displayName(game);
  const activity = { type: 0, details: field(name) };
  if (s.showPlaytime && game.playtime && game.playtime.totalMs > 0) {
    activity.state = field(formatHours(game.playtime.totalMs));
  }
  if (s.showElapsed) {
    const start = (game.playtime && game.playtime.playingSince) || firstSeen.get(game.id) || Date.now();
    activity.timestamps = { start };
  }
  if (s.showCover && game.appid) {
    activity.assets = {
      large_image: `https://cdn.cloudflare.steamstatic.com/steam/apps/${encodeURIComponent(game.appid)}/header.jpg`,
      large_text: field(name),
    };
  }
  // Show the game's name instead of the application's in the member list
  // ("Playing <game>"). Newer Discord builds only.
  if (s.nameInStatus && !noStatusType) activity.status_display_type = 2;
  return activity;
}

/** The global message; `game` (if any) is running and only sets the timer. */
function buildGlobalActivity(s, game) {
  const activity = { type: 0, details: field(s.globalText) };
  if (s.globalState) activity.state = field(s.globalState);
  if (s.showElapsed) {
    const start = game
      ? (game.playtime && game.playtime.playingSince) || firstSeen.get(game.id) || Date.now()
      : appStart;
    activity.timestamps = { start };
  }
  if (s.nameInStatus && !noStatusType) activity.status_display_type = 2;
  return activity;
}

/** What to show now: { activity(), label, gameId } or null for nothing. */
function target(s) {
  const game = gameToShow();
  if (globalOn(s) && (!game || s.globalDuringGames === 'message')) {
    return { build: () => buildGlobalActivity(s, game), label: s.globalText, gameId: null, global: true };
  }
  if (game) return { build: () => buildActivity(game, s), label: displayName(game), gameId: game.id, global: false };
  return null;
}

function disconnect() {
  clearTimeout(retryTimer);
  retryTimer = null;
  if (client) client.close();
  client = null;
  clientKey = null;
  shown = null;
}

function scheduleRetry() {
  clearTimeout(retryTimer);
  retryTimer = setTimeout(() => {
    retryTimer = null;
    update();
  }, RETRY_MS);
}

async function connect(clientId) {
  const me = ctx;
  const c = new DiscordIpc(clientId);
  client = c;
  clientKey = clientId;
  shown = null;
  setStatus({ state: 'connecting' });
  try {
    const user = await c.connect();
    if (ctx !== me || client !== c) {
      c.close();
      return false;
    }
    c.on('close', (reason) => {
      if (client !== c) return;
      client = null;
      clientKey = null;
      shown = null;
      if (!ctx) return;
      setStatus({ state: 'error', error: reason });
      scheduleRetry();
    });
    setStatus({ state: 'connected', user: user ? (user.global_name || user.username) : null });
    return true;
  } catch (err) {
    c.close();
    if (client === c) {
      client = null;
      clientKey = null;
    }
    if (ctx !== me) return false;
    if (err.code === 'BAD_CLIENT') {
      setStatus({ state: 'error', error: 'Discord doesn\'t know that application ID. Check it in Settings.' });
    } else {
      setStatus({ state: 'error', error: err.message });
      scheduleRetry();
    }
    return false;
  }
}

async function apply() {
  if (!ctx) return;
  const s = settings();
  const show = target(s);

  if (!show || !s.clientId) {
    disconnect();
    setStatus(s.clientId ? { state: 'idle' } : { state: 'setup' });
    return;
  }
  if (client && clientKey !== s.clientId) disconnect();
  if (!client) {
    if (retryTimer) return; // waiting to try again
    if (!(await connect(s.clientId))) return;
  }
  if (!client || !client.connected) return;

  let activity = show.build();
  const json = JSON.stringify(activity);
  if (json === shown) return;
  try {
    await client.setActivity(activity);
  } catch (err) {
    if (!ctx) return; // turned off while waiting
    if (activity.status_display_type !== undefined && !noStatusType && client) {
      // Older Discord builds reject fields they don't know; try once without it.
      noStatusType = true;
      ctx.log.warn('Discord rejected status_display_type; showing the application name instead:', err.message);
      activity = show.build();
      try {
        await client.setActivity(activity);
      } catch (err2) {
        if (ctx) setStatus({ state: 'error', error: `Discord refused the activity: ${err2.message}` });
        return;
      }
    } else {
      if (ctx) setStatus({ state: 'error', error: `Discord refused the activity: ${err.message}` });
      return;
    }
  }
  shown = JSON.stringify(activity);
  setStatus({ ...status, state: 'connected', game: show.label, gameId: show.gameId, global: show.global });
}

/** Runs apply() one at a time, so connects and activity changes never overlap. */
function update() {
  queue = queue.then(apply).catch((err) => {
    if (ctx) ctx.log.error('Discord presence update failed:', err);
  });
  return queue;
}

function onPlayingChanged(playing) {
  const now = Date.now();
  const set = new Set(playing);
  startOrder = startOrder.filter(id => set.has(id));
  for (const id of playing) {
    if (!startOrder.includes(id)) {
      startOrder.push(id);
      firstSeen.set(id, now);
    }
  }
  for (const id of firstSeen.keys()) if (!set.has(id)) firstSeen.delete(id);
  update();
}

function saveSettings(input) {
  if (!isObject(input)) return { success: false, error: 'Invalid settings' };
  const current = settings();
  const clientId = typeof input.clientId === 'string' ? input.clientId.trim() : current.clientId;
  if (clientId && !/^\d{15,25}$/.test(clientId)) {
    return { success: false, error: 'An application ID is a long number, like 1234567890123456789.' };
  }
  const next = { ...current, clientId };
  for (const key of ['showElapsed', 'showCover', 'showPlaytime', 'nameInStatus', 'globalEnabled']) {
    if (typeof input[key] === 'boolean') next[key] = input[key];
  }
  for (const key of ['globalText', 'globalState']) {
    if (typeof input[key] === 'string') next[key] = text(input[key]);
  }
  if (input.globalDuringGames === 'message' || input.globalDuringGames === 'game') {
    next.globalDuringGames = input.globalDuringGames;
  }
  ctx.storage.set('settings', next);
  if (next.clientId !== current.clientId || next.nameInStatus !== current.nameInStatus) noStatusType = false;
  // A new ID gets a fresh connection straight away, not after the retry wait.
  if (next.clientId !== current.clientId) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
  update();
  return { success: true, settings: next };
}

function activate(context) {
  ctx = context;

  ctx.ipc.handle('get', () => ({ settings: settings(), status }));
  ctx.ipc.handle('save', saveSettings);
  ctx.ipc.handle('hidden-get', () => Object.keys(hidden()));
  ctx.ipc.handle('hidden-set', (gameId, hide) => {
    if (typeof gameId !== 'string') return { success: false };
    const all = hidden();
    if (hide) all[gameId] = true;
    else delete all[gameId];
    ctx.storage.set('hidden', all);
    update();
    return { success: true };
  });
  ctx.ipc.handle('names-get', () => names());
  ctx.ipc.handle('name-set', (gameId, name) => {
    if (typeof gameId !== 'string') return { success: false };
    const clean = typeof name === 'string' ? name.trim().slice(0, 128) : '';
    const all = names();
    if (clean) all[gameId] = clean;
    else delete all[gameId];
    ctx.storage.set('names', all);
    update();
    return { success: true, name: clean };
  });
  ctx.ipc.handle('open-portal', () => shell.openExternal(PORTAL_URL));
  ctx.ipc.handle('retry', () => {
    clearTimeout(retryTimer);
    retryTimer = null;
    return update().then(() => status);
  });

  ctx.on('playing-changed', ({ playing }) => onPlayingChanged(playing));
  // Names, covers and playtime can change with a rescan.
  ctx.on('games-scanned', () => update());

  setStatus(settings().clientId ? { state: 'idle' } : { state: 'setup' });
  onPlayingChanged(ctx.games.playing());
}

async function deactivate() {
  const done = queue;
  ctx = null;
  disconnect(); // closing the pipe clears the activity
  await done.catch(() => {});
  disconnect(); // in case a connect finished while waiting
}

module.exports = { activate, deactivate };
