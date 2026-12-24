/**
 * Games the user owns in a store (Steam, Epic…) but that a scan didn't find.
 *
 * Extensions read a store's list (ctx.stores.register, see extensions/README.md)
 * and this merges those lists with the scan: a store's copy of a game that is
 * already in the library is noted on that game (game.stores), and every other
 * game gets one entry of its own, however many stores it is owned in.
 *
 * Nothing here is saved: the entries are made again at every scan. Their ids
 * ("owned:" + the name) stay the same, so favorites, collections and so on keep.
 *
 * Kept apart from main.js so it can be tested without Electron.
 */
const path = require('path');

const OWNED_PREFIX = 'owned:';

/** A name for comparing between stores: no case, trademark signs, accents, spaces or punctuation. */
function nameKey(name) {
  return String(name || '').normalize('NFKD').replace(/[™®©]|\p{M}/gu, '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

const isOwnedId = id => typeof id === 'string' && id.startsWith(OWNED_PREFIX);
const refId = (store, ref) => `${OWNED_PREFIX}${store}:${ref}`;
const pathKey = p => path.resolve(p).toLowerCase();

/** The scanned games without those a store is still downloading: their folder is there, the game isn't. */
function withoutUnfinished(games, stores) {
  const unfinished = new Set(stores.flatMap(s => s.games).filter(g => g.unfinishedDir).map(g => pathKey(g.unfinishedDir)));
  return games.filter(g => !unfinished.has(pathKey(g.path)));
}

/** What a game keeps about one store it is in. */
function storeEntry(store, item) {
  return {
    store: store.id,
    label: store.label,
    ref: item.ref,
    access: item.access,           // 'own', 'family' (borrowed), or 'none' (installed, but no license any more)
    installed: item.installed,     // the store says its copy is installed
    installDir: item.installDir,
    canUninstall: store.canUninstall,
    size: item.size || null,         // on disk, in bytes; an estimate: what the store says it needs
    sizeIsEstimate: Boolean(item.sizeIsEstimate),
  };
}

/** A library entry for a game that is owned but not in any scanned folder. */
function ownedGame(id, item, stores) {
  const elsewhere = stores.find(s => s.installed);
  const steam = stores.find(s => s.store === 'steam');
  return {
    id,
    name: item.name,
    folderName: item.name,
    path: elsewhere && elsewhere.installDir ? elsewhere.installDir : '',
    source: 'store',
    appid: steam ? steam.ref : null,
    executables: [],
    coverImage: null,
    heroImage: null,
    folderSize: null,
    lastPlayed: null,
    genres: item.genres,
    hasUninstaller: false,
    uninstallerPath: null,
    library: null,
    libraryLabel: '',
    launchTarget: null,
    installed: false,
    // 'not-scanned': the store has it installed, in a folder the app doesn't look in.
    missingReason: elsewhere ? 'not-scanned' : 'not-installed',
    lastSeen: null,
    firstSeen: null,
    stores,
  };
}

/**
 * @param {object[]} installed  scanned games (gets .stores)
 * @param {object[]} missing    remembered games that aren't installed (gets .stores)
 * @param {{ id, label, canUninstall, games: object[] }[]} stores
 * @returns {{ owned: object[], moves: { from: string[], to: string }[] }} the extra library
 *   entries, and for each library game the ids it may have had while it was only owned
 */
/**
 * The folder to add to the library so a game installed in `dir` shows as installed: the one
 * it's in, or null when that holds much more than games (every subfolder counts as a game).
 */
function libraryFolderFor(dir, env = process.env) {
  if (typeof dir !== 'string' || !path.win32.isAbsolute(dir)) return null;
  const parent = path.win32.dirname(path.win32.resolve(dir));
  if (parent === path.win32.parse(parent).root) return null;
  const home = env.USERPROFILE;
  const broad = [env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432, env.ProgramData, env.SystemRoot, env.APPDATA, env.LOCALAPPDATA,
    home, ...(home ? ['Desktop', 'Documents', 'Downloads'].map(n => path.win32.join(home, n)) : [])];
  return broad.some(b => b && path.win32.resolve(b).toLowerCase() === parent.toLowerCase()) ? null : parent;
}

function mergeOwned(installed, missing, stores) {
  const library = [...installed, ...missing];
  for (const game of library) game.stores = [];
  const byAppid = new Map();
  const byPath = new Map();
  const byName = new Map();
  for (const game of library) { // installed ones first, so they win
    if (game.appid && !byAppid.has(String(game.appid))) byAppid.set(String(game.appid), game);
    if (!byPath.has(pathKey(game.path))) byPath.set(pathKey(game.path), game);
    const key = nameKey(game.name);
    if (key && !byName.has(key)) byName.set(key, game);
  }

  const moves = new Map();
  const attach = (game, store, item) => {
    game.stores.push(storeEntry(store, item));
    if (!moves.has(game.id)) moves.set(game.id, new Set());
    const from = moves.get(game.id);
    from.add(refId(store.id, item.ref));
    if (nameKey(item.name)) from.add(OWNED_PREFIX + nameKey(item.name));
  };
  const hasStore = (game, store) => game.stores.some(s => s.store === store.id);

  // The store's own copies first: the same app id or the same folder is certain.
  const rest = [];
  for (const store of stores) {
    for (const item of store.games) {
      const game = (store.id === 'steam' && byAppid.get(item.ref)) || (item.installDir && byPath.get(pathKey(item.installDir))) || null;
      if (game && !hasStore(game, store)) attach(game, store, item);
      else rest.push([store, item]);
    }
  }

  // Then by name, one copy per store: a second game with the same name in one store is another game.
  const groups = new Map();
  const single = [];
  for (const [store, item] of rest) {
    const key = nameKey(item.name);
    const game = key && byName.get(key);
    if (game && !hasStore(game, store)) {
      attach(game, store, item);
      continue;
    }
    const group = key && groups.get(key);
    if (!key || game || (group && group.stores.some(s => s.store === store.id))) {
      single.push(ownedGame(refId(store.id, item.ref), item, [storeEntry(store, item)]));
    } else if (group) {
      group.stores.push(storeEntry(store, item));
      if (group.item.genres.length === 0) group.item = { ...group.item, genres: item.genres };
    } else {
      groups.set(key, { item, stores: [storeEntry(store, item)] });
    }
  }
  const owned = [...groups].map(([key, g]) => ownedGame(OWNED_PREFIX + key, g.item, g.stores)).concat(single);
  owned.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  return { owned, moves: [...moves].map(([to, from]) => ({ to, from: [...from] })) };
}

/**
 * Moves what the user saved for an owned game (favorite, hidden, collections, own
 * name and genres, cover) to the installed game it became. What the installed game already
 * has wins. Returns the moves that had something, [{ from, to }].
 */
function moveSavedData(store, moves) {
  const LISTS = ['favorites', 'hiddenGames'];
  const MAPS = ['gamesMetadata', 'customCovers'];
  const lists = Object.fromEntries(LISTS.map(k => [k, store.get(k, [])]).filter(([, v]) => Array.isArray(v)));
  const maps = Object.fromEntries(MAPS.map(k => [k, store.get(k, {})]).filter(([, v]) => v && typeof v === 'object'));
  const collections = Array.isArray(store.get('collections', [])) ? store.get('collections', []) : [];
  const saved = new Set([
    ...Object.values(lists).flat(),
    ...Object.values(maps).flatMap(m => Object.keys(m)),
    ...collections.flatMap(c => (c && Array.isArray(c.gameIds) ? c.gameIds : [])),
  ].filter(isOwnedId));

  const done = [];
  const changed = new Set();
  for (const { from, to } of moves) {
    for (const id of from) {
      if (!saved.has(id)) continue;
      const swap = ids => [...new Set(ids.map(g => (g === id ? to : g)))];
      for (const [key, list] of Object.entries(lists)) {
        if (list.includes(id)) { lists[key] = swap(list); changed.add(key); }
      }
      for (const [key, map] of Object.entries(maps)) {
        if (!(id in map)) continue;
        if (!(to in map)) map[to] = map[id];
        delete map[id];
        changed.add(key);
      }
      for (const c of collections) {
        if (c && Array.isArray(c.gameIds) && c.gameIds.includes(id)) { c.gameIds = swap(c.gameIds); changed.add('collections'); }
      }
      done.push({ from: id, to });
    }
  }
  for (const key of changed) store.set(key, key === 'collections' ? collections : lists[key] || maps[key]);
  return done;
}

module.exports = { withoutUnfinished, libraryFolderFor, mergeOwned, moveSavedData, nameKey, isOwnedId, OWNED_PREFIX };
