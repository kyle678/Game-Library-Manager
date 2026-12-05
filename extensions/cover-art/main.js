// ===================================
// Cover Art, main side.
//
// For games with no cover (no Steam library art, no image in the game folder,
// no cover the user picked) it looks one up on SteamGridDB with the user's own
// API key, saves it in ctx.dataPath\covers and suggests it with ctx.metadata.
// Folder-style names are tried in cleaned-up forms too (names.js). When
// SteamGridDB has no cover for the game, the game's own library cover from
// Steam's store is used (steam.js). The user can pick another cover, or remove
// it, from the game's panel.
//
// All network calls are made here (never from the page), one API call at a
// time about a second apart, and cancelled when the extension is turned off.
// Answers are remembered: a game is looked up once (a game with no match is
// tried again after a week, or when the user asks).
//
// The API key is kept in ctx.dataPath\api-key, encrypted with Electron's
// safeStorage when Windows offers it. It is not in ctx.storage, so it isn't
// in library exports.
//
// Storage:
//   settings: { auto: true }
//   covers:   { [gameId]: { file, sgdbId, sgdbName, gridId, at, picked } }
//             or, from Steam: { file, source: 'Steam', steamAppId, name, at, picked: false }
//   misses:   { [gameId]: at }      no match on SteamGridDB or Steam
//   lookupVersion: LOOKUP_VERSION   misses from older lookups are tried again
//   off:      [gameId]              the user removed the cover: don't look again
// ===================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { SteamGridDB } = require('./sgdb');
const { Steam } = require('./steam');
const { nameVariants, bestMatch } = require('./names');

const SOURCE = 'SteamGridDB';
const KEY_PAGE = 'https://www.steamgriddb.com/profile/preferences/api';
const RETRY_MISS_MS = 7 * 24 * 60 * 60 * 1000;
const RETRY_ERROR_MS = 60 * 60 * 1000;
const THUMB_BYTES = 512 * 1024;
const THUMB_PARALLEL = 3;
const GRID_CACHE = 30;
const LOOKUP_VERSION = 2; // 2: name variants and Steam's store

let ctx = null;
let sgdb = null;
let steam = null;
let queue = [];               // game ids waiting for a lookup
let working = false;
let keyProblem = null;        // set when SteamGridDB refused the key
let lastError = null;
const failedAt = new Map();   // game id -> time of a failed lookup (this run only)
const gridCache = new Map();  // SteamGridDB game id -> grids (first page)
const thumbCache = new Map(); // thumb url -> data: URL

// -----------------------------------------------------------------
// The API key
// -----------------------------------------------------------------

function keyFile() {
  return path.join(ctx.dataPath, 'api-key');
}

function safeStorage() {
  try {
    const electron = require('electron');
    const store = electron && typeof electron === 'object' ? electron.safeStorage : null;
    return store && store.isEncryptionAvailable() ? store : null;
  } catch {
    return null;
  }
}

function readKey() {
  try {
    const saved = JSON.parse(fs.readFileSync(keyFile(), 'utf8'));
    if (saved.encrypted) {
      const store = safeStorage();
      return store ? store.decryptString(Buffer.from(saved.data, 'base64')) : null;
    }
    return typeof saved.data === 'string' ? saved.data : null;
  } catch {
    return null;
  }
}

function writeKey(key) {
  ctx.ensureDataPath();
  const store = safeStorage();
  const saved = store
    ? { encrypted: true, data: store.encryptString(key).toString('base64') }
    : { encrypted: false, data: key };
  fs.writeFileSync(keyFile(), JSON.stringify(saved), { mode: 0o600 });
}

function cleanKey(key) {
  const text = typeof key === 'string' ? key.trim() : '';
  if (!/^[A-Za-z0-9_-]{16,128}$/.test(text)) throw new Error("That doesn't look like a SteamGridDB API key");
  return text;
}

// -----------------------------------------------------------------
// Saved covers
// -----------------------------------------------------------------

const readMap = (name) => {
  const value = ctx.storage.get(name, {});
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
};
const offSet = () => new Set((ctx.storage.get('off', []) || []).filter(id => typeof id === 'string'));
const settings = () => ({ auto: ctx.storage.get('settings', {}).auto !== false });

function coversDir() {
  return path.join(ctx.dataPath, 'covers');
}

function fileBase(gameId) {
  return crypto.createHash('sha1').update(gameId.toLowerCase()).digest('hex').slice(0, 20);
}

/** Suggest a saved cover; drops the entry if its file is gone or refused. */
function suggestSaved(gameId, entry) {
  const file = path.join(coversDir(), path.basename(entry.file || ''));
  try {
    if (!entry.file || !fs.existsSync(file)) throw new Error('file missing');
    ctx.metadata.suggest(gameId, { source: entry.source === 'Steam' ? 'Steam' : SOURCE, cover: file });
    return true;
  } catch (err) {
    ctx.log.warn(`Saved cover for ${gameId} can't be used (${err.message}); forgetting it`);
    const covers = readMap('covers');
    delete covers[gameId];
    ctx.storage.set('covers', covers);
    return false;
  }
}

function deleteFile(entry) {
  if (!entry || !entry.file) return;
  fs.promises.rm(path.join(coversDir(), path.basename(entry.file)), { force: true }).catch(() => {});
}

/** Save a downloaded cover for a game, remember it as `entry` and suggest it. */
async function keepCover(gameId, { buffer, ext }, tag, entry) {
  if (!ctx) return; // turned off meanwhile
  ctx.ensureDataPath();
  await fs.promises.mkdir(coversDir(), { recursive: true });
  const name = `${fileBase(gameId)}-${tag}${ext}`;
  const file = path.join(coversDir(), name);
  const temp = `${file}.tmp`;
  await fs.promises.writeFile(temp, buffer);
  await fs.promises.rename(temp, file);
  if (!ctx) return;
  const covers = readMap('covers');
  const old = covers[gameId];
  covers[gameId] = { file: name, ...entry, at: Date.now() };
  ctx.storage.set('covers', covers);
  if (old && old.file !== name) deleteFile(old);
  suggestSaved(gameId, covers[gameId]);
}

/** Download grid `grid` for a game, save it and suggest it. */
async function saveCover(gameId, sgdbGame, grid, picked) {
  const image = await sgdb.image(grid.url);
  await keepCover(gameId, image, grid.id, { sgdbId: sgdbGame.id, sgdbName: sgdbGame.name, gridId: grid.id, picked: Boolean(picked) });
}

/** Download a Steam store game's cover, save it and suggest it. */
async function saveSteamCover(gameId, steamGame) {
  const image = await steam.image(steamGame.cover);
  await keepCover(gameId, image, `steam${steamGame.appid}`, { source: 'Steam', steamAppId: steamGame.appid, name: steamGame.name, picked: false });
}

// -----------------------------------------------------------------
// Looking covers up
// -----------------------------------------------------------------

/** Games that get a cover on their own: no art from the scan, none the user picked. */
function wantsCover(game) {
  return Boolean(game) && game.installed !== false && !game.customCover && !game.foundCoverImage;
}

/**
 * SteamGridDB's game for one of ours: { match, guess }. `match` is found by
 * Steam app id or by name (or a cleaned-up form of it, names.js); `guess` is
 * SteamGridDB's first answer for the name as it is, for when nothing matches.
 */
async function findGame(game) {
  if (game.appid) {
    const byId = await sgdb.gameBySteamId(game.appid);
    if (byId && Number.isInteger(byId.id)) return { match: { id: byId.id, name: byId.name }, guess: null };
  }
  let guess = null;
  for (const variant of nameVariants(game.customName || game.name)) {
    const results = await sgdb.search(variant.text);
    const match = bestMatch(results, variant.text, variant.kind);
    if (match) return { match, guess: null };
    if (!guess && variant.kind === 'name' && results.length > 0) guess = results[0];
  }
  return { match: null, guess };
}

/** The game in Steam's store with a cover, by app id or by name; null when none. */
async function findSteamGame(game) {
  if (game.appid) {
    const [byId] = await steam.games([game.appid]);
    if (byId) return byId;
  }
  for (const variant of nameVariants(game.customName || game.name)) {
    const results = await steam.search(variant.text);
    if (results.length === 0) continue;
    const games = await steam.games(results.map(r => r.appid));
    const match = bestMatch(games, variant.text, variant.kind);
    if (match) return match;
  }
  return null;
}

/** Save the first of a SteamGridDB game's best few covers that downloads; false if it has none. */
async function trySgdbGame(gameId, sgdbGame) {
  const grids = await gridsFor(sgdbGame.id);
  let lastErr = null;
  for (const grid of grids.slice(0, 3)) { // the best few; skip any too big or broken
    try {
      await saveCover(gameId, sgdbGame, grid, false);
      return true;
    } catch (err) {
      if (err.code === 'cancelled') throw err;
      lastErr = err;
    }
  }
  if (lastErr) throw lastErr;
  return false;
}

async function gridsFor(sgdbId) {
  if (gridCache.has(sgdbId)) return gridCache.get(sgdbId);
  const grids = await sgdb.grids(sgdbId);
  gridCache.set(sgdbId, grids);
  while (gridCache.size > GRID_CACHE) gridCache.delete(gridCache.keys().next().value);
  return grids;
}

function isDue(game, now = Date.now()) {
  if (!wantsCover(game)) return false;
  if (readMap('covers')[game.id] || offSet().has(game.id)) return false;
  const missed = readMap('misses')[game.id];
  if (missed && now - missed < RETRY_MISS_MS) return false;
  const failed = failedAt.get(game.id);
  return !(failed && now - failed < RETRY_ERROR_MS);
}

/** Queue every game that should get a cover and doesn't have one yet. */
function queueDue() {
  if (!ctx || !sgdb.key || keyProblem || !settings().auto) return;
  for (const game of ctx.games.list()) {
    if (isDue(game) && !queue.includes(game.id)) queue.push(game.id);
  }
  changed();
  work().catch(err => ctx && ctx.log.error("Cover lookups stopped:", err.message));
}

/**
 * Find a game a cover: SteamGridDB's game that matches, else Steam's store,
 * else SteamGridDB's best guess for the name. Records a miss when none has one.
 */
async function lookUp(gameId) {
  const game = ctx.games.get(gameId);
  if (!isDue(game)) return;
  let lastErr = null;
  const attempt = async (find) => {
    try {
      return await find();
    } catch (err) {
      if (err.code === 'cancelled' || err.code === 'bad-key') throw err;
      lastErr = err;
      return false;
    }
  };
  const { match, guess } = await findGame(game);
  if (!ctx) return;
  if (match && await attempt(() => trySgdbGame(gameId, match))) return;
  if (!ctx) return;
  if (await attempt(async () => {
    const steamGame = await findSteamGame(game);
    if (!steamGame || !ctx) return false;
    await saveSteamCover(gameId, steamGame);
    return true;
  })) return;
  if (!ctx) return;
  if (guess && await attempt(() => trySgdbGame(gameId, guess))) return;
  if (!ctx) return;
  if (lastErr) throw lastErr;
  const misses = readMap('misses');
  misses[gameId] = Date.now();
  ctx.storage.set('misses', misses);
}

async function work() {
  if (working) return;
  working = true;
  try {
    while (ctx && queue.length > 0 && sgdb.key && !keyProblem) {
      const gameId = queue.shift();
      try {
        await lookUp(gameId);
        lastError = null;
      } catch (err) {
        if (err.code === 'cancelled' || !ctx) break; // turned off meanwhile
        if (err.code === 'bad-key') {
          keyProblem = err.message;
          ctx.notify('SteamGridDB refused the API key. Check it in Settings → Cover Art.', 'error');
          break;
        }
        failedAt.set(gameId, Date.now());
        lastError = err.message;
        ctx.log.warn(`Cover lookup failed for ${gameId}: ${err.message}`);
      }
      changed();
    }
  } finally {
    working = false;
    changed();
  }
}

// -----------------------------------------------------------------
// For the page
// -----------------------------------------------------------------

let changeTimer = null;
function changed() {
  if (!ctx || changeTimer) return;
  changeTimer = setTimeout(() => {
    changeTimer = null;
    if (ctx) ctx.ipc.send('changed', null);
  }, 300);
}

function status() {
  const covers = readMap('covers');
  const misses = readMap('misses');
  return {
    hasKey: Boolean(sgdb.key),
    keyProblem,
    lastError,
    settings: settings(),
    found: Object.keys(covers).length,
    misses: Object.keys(misses).length,
    waiting: queue.length + (working ? 1 : 0),
    covers: Object.fromEntries(Object.entries(covers).map(([id, c]) => [id, {
      source: c.source === 'Steam' ? 'Steam' : SOURCE,
      name: c.source === 'Steam' ? c.name : c.sgdbName,
      picked: c.picked,
    }])),
    off: [...offSet()],
  };
}

async function thumbData(url) {
  if (thumbCache.has(url)) return thumbCache.get(url);
  try {
    const { buffer, ext } = await sgdb.image(url, THUMB_BYTES);
    const type = { '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp' }[ext];
    const data = `data:${type};base64,${buffer.toString('base64')}`;
    thumbCache.set(url, data);
    if (thumbCache.size > 200) thumbCache.delete(thumbCache.keys().next().value);
    return data;
  } catch (err) {
    if (err.code === 'cancelled') throw err;
    return null;
  }
}

/** Thumbnails for the picker, a few downloads at a time. */
async function withThumbs(grids) {
  const out = grids.map(g => ({ id: g.id, width: g.width, height: g.height, style: g.style, author: g.author, thumb: null }));
  let next = 0;
  const worker = async () => {
    while (next < grids.length) {
      const i = next++;
      out[i].thumb = await thumbData(grids[i].thumb);
    }
  };
  await Promise.all(Array.from({ length: THUMB_PARALLEL }, worker));
  return out;
}

function needGame(gameId) {
  const game = typeof gameId === 'string' ? ctx.games.get(gameId) : null;
  if (!game) throw new Error('Unknown game');
  return game;
}

function needKey() {
  if (!sgdb.key) throw new Error('Add your SteamGridDB API key in Settings first');
  if (keyProblem) throw new Error(keyProblem);
}

function activate(context) {
  ctx = context;
  sgdb = new SteamGridDB();
  sgdb.setKey(readKey());
  steam = new Steam();

  // Games older lookups found nothing for get another try with the newer one.
  if (ctx.storage.get('lookupVersion', 1) < LOOKUP_VERSION) {
    ctx.storage.set('misses', {});
    ctx.storage.set('lookupVersion', LOOKUP_VERSION);
  }

  // Covers found before: shown right away, no network.
  for (const [gameId, entry] of Object.entries(readMap('covers'))) suggestSaved(gameId, entry);

  ctx.on('games-scanned', () => queueDue());
  ctx.on('game-removed', ({ id }) => {
    const covers = readMap('covers');
    if (covers[id]) {
      deleteFile(covers[id]);
      delete covers[id];
      ctx.storage.set('covers', covers);
    }
    const misses = readMap('misses');
    if (id in misses) {
      delete misses[id];
      ctx.storage.set('misses', misses);
    }
    const off = offSet();
    if (off.delete(id)) ctx.storage.set('off', [...off]);
    ctx.metadata.clear(id);
  });
  queueDue(); // games from a scan that finished before this extension started

  ctx.ipc.handle('status', () => status());

  ctx.ipc.handle('set-key', async (key) => {
    const clean = cleanKey(key);
    // One call to check the key before keeping it.
    await sgdb.api('/search/autocomplete/portal', clean);
    writeKey(clean);
    sgdb.setKey(clean);
    keyProblem = null;
    failedAt.clear();
    queueDue();
    return status();
  });

  ctx.ipc.handle('clear-key', () => {
    sgdb.cancelAll();
    steam.cancelAll();
    sgdb.setKey(null);
    queue = [];
    keyProblem = null;
    fs.rmSync(keyFile(), { force: true });
    return status();
  });

  ctx.ipc.handle('open-key-page', () => require('electron').shell.openExternal(KEY_PAGE));

  ctx.ipc.handle('set-settings', (patch) => {
    const next = { ...settings(), ...(patch && typeof patch.auto === 'boolean' ? { auto: patch.auto } : {}) };
    ctx.storage.set('settings', next);
    if (next.auto) queueDue();
    else queue = [];
    return status();
  });

  ctx.ipc.handle('retry', () => {
    ctx.storage.set('misses', {});
    failedAt.clear();
    lastError = null;
    queueDue();
    return status();
  });

  // The picker: what we matched, a search, a game's covers, picking one.
  ctx.ipc.handle('match', async (gameId) => {
    const game = needGame(gameId);
    const saved = readMap('covers')[gameId];
    const name = game.customName || game.name;
    if (saved && saved.sgdbId) return { term: name, game: { id: saved.sgdbId, name: saved.sgdbName }, currentGrid: saved.gridId };
    needKey();
    const { match, guess } = await findGame(game);
    return { term: name, game: match || guess || null, currentGrid: null };
  });

  ctx.ipc.handle('search', async (term) => {
    needKey();
    return (await sgdb.search(term)).slice(0, 12);
  });

  ctx.ipc.handle('grids', async (sgdbId) => {
    needKey();
    if (!Number.isInteger(sgdbId)) throw new Error('Not a SteamGridDB game');
    return withThumbs((await gridsFor(sgdbId)).slice(0, 24));
  });

  ctx.ipc.handle('pick', async (gameId, sgdbGame, gridId) => {
    needGame(gameId);
    needKey();
    if (!sgdbGame || !Number.isInteger(sgdbGame.id)) throw new Error('Not a SteamGridDB game');
    const grid = (await gridsFor(sgdbGame.id)).find(g => g.id === gridId);
    if (!grid) throw new Error('That cover is no longer on SteamGridDB');
    await saveCover(gameId, { id: sgdbGame.id, name: String(sgdbGame.name || '').slice(0, 200) }, grid, true);
    const off = offSet();
    if (off.delete(gameId)) ctx.storage.set('off', [...off]);
    changed();
    return status();
  });

  ctx.ipc.handle('remove', (gameId) => {
    if (typeof gameId !== 'string') throw new Error('Unknown game');
    const covers = readMap('covers');
    deleteFile(covers[gameId]);
    delete covers[gameId];
    ctx.storage.set('covers', covers);
    const off = offSet();
    off.add(gameId);
    ctx.storage.set('off', [...off]);
    queue = queue.filter(id => id !== gameId);
    ctx.metadata.clear(gameId);
    changed();
    return status();
  });

  ctx.ipc.handle('open-folder', () => {
    ctx.ensureDataPath();
    fs.mkdirSync(coversDir(), { recursive: true });
    return require('electron').shell.openPath(coversDir());
  });
}

function deactivate() {
  if (sgdb) sgdb.cancelAll(); // stops lookups and downloads in flight
  if (steam) steam.cancelAll();
  queue = [];
  clearTimeout(changeTimer);
  changeTimer = null;
  gridCache.clear();
  thumbCache.clear();
  failedAt.clear();
  ctx = null; // ctx.metadata suggestions are removed by the app
}

module.exports = { activate, deactivate, wantsCover };
