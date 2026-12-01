// Finds where a game keeps its save files. There is no standard, so this
// checks the usual places (Documents, Saved Games, AppData, Steam Cloud) for a
// folder named after the game or its executable. The results are suggestions:
// the user can pick the folder themselves when the guess is wrong.

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');

const MAX_RESULTS = 5;
const LISTING_TTL_MS = 60 * 1000;
const MIN_NAME_LENGTH = 4;

// Executable names that say nothing about the game
const GENERIC_EXE_NAMES = new Set([
  'game', 'launcher', 'start', 'play', 'setup', 'client', 'main', 'app', 'run',
  'unitycrashhandler64', 'unitycrashhandler32', 'crashreportclient', 'crashhandler',
  'ue4prereqsetupx64', 'dxsetup', 'vcredistx64', 'vcredistx86', 'unins000',
  // runtimes and emulators that many games share
  'python', 'pythonw', 'java', 'javaw', 'node', 'electron', 'nwjs', 'love', 'dosbox',
  'retroarch', 'ryujinx', 'yuzu', 'suyu', 'sudachi', 'citron', 'cemu', 'dolphin',
  'pcsx2', 'rpcs3', 'ppsspp', 'duckstation', 'xemu', 'xenia', 'skidrow', 'codex',
]);

// Top-level AppData folders that never hold game saves; skipped to keep the search fast.
const SKIPPED_APPDATA_DIRS = new Set([
  'microsoft', 'packages', 'temp', 'google', 'mozilla', 'npm', 'npm-cache', 'pip',
  'programs', 'd3dscache', 'nvidia', 'nvidia corporation', 'amd', 'intel', 'crashdumps',
  'microsoft help', 'connecteddevicesplatform', 'comms', 'publishers', 'virtualstore',
  'squirreltemp', 'electron', 'code', 'discord', 'slack', 'spotify', 'zoom', 'jetbrains',
  'vortex', 'python', 'uv', 'r2modmanplus-local', 'thunderstore mod manager',
]);

function normalize(name) {
  return String(name).toLowerCase().replace(/[^a-z0-9]/g, '');
}

/** A game's executable names, normalized, without engine suffixes like -Win64-Shipping. */
function exeNames(game) {
  const names = new Set();
  for (const exe of game.executables || []) {
    const base = path.basename(exe, path.extname(exe))
      .replace(/-(win64|win32|wingdk)-shipping$/i, '')
      .replace(/[_-]?(x64|x86|win64|win32|dx11|dx12|vulkan)$/i, '');
    const n = normalize(base);
    if (n.length >= MIN_NAME_LENGTH && !GENERIC_EXE_NAMES.has(n)) names.add(n);
  }
  return [...names];
}

/**
 * Names a save folder could be called, normalized: the game's names and its
 * exe names. Exe names found in several games (an emulator, a runtime) are left
 * out via `sharedExeNames`.
 */
function gameNames(game, customName, sharedExeNames) {
  const names = new Set();
  for (const n of [game.name, game.folderName, customName]) {
    if (n) names.add(normalize(n));
  }
  for (const n of exeNames(game)) {
    if (!sharedExeNames.has(n)) names.add(n);
  }
  return [...names].filter(n => n.length >= MIN_NAME_LENGTH);
}

/**
 * Lowercase display names a folder could start with followed by a separator,
 * e.g. "The Witcher 3" for "The Witcher 3 - Complete Edition".
 */
function namePrefixes(game, customName) {
  const result = [];
  for (const n of [game.name, game.folderName, customName]) {
    if (!n) continue;
    // Only drop edition suffixes: "Subnautica - Below Zero" is a different game from "Subnautica".
    const match = /^(.+?)\s*(?:[-:–—(]\s*)?(?:(?:the\s+)?(?:goty|game of the year|definitive|complete|remastered|enhanced|deluxe|ultimate|anniversary|director'?s cut|dc)\b.*)$/i.exec(String(n));
    const head = match ? normalize(match[1]) : '';
    if (head.length >= 6 && head !== normalize(n)) result.push(head);
  }
  return result;
}

// Directory listings are cached briefly: opening several games in a row
// shouldn't re-read all of AppData each time.
const listingCache = new Map(); // dir -> { at, entries: [{ name, full }] }

async function listDirs(dir) {
  const cached = listingCache.get(dir);
  if (cached && Date.now() - cached.at < LISTING_TTL_MS) return cached.entries;
  let entries = [];
  try {
    const dirents = await fsp.readdir(dir, { withFileTypes: true });
    entries = dirents
      .filter(d => d.isDirectory())
      .map(d => ({ name: d.name, full: path.join(dir, d.name) }));
  } catch {
    // missing or unreadable: no candidates here
  }
  listingCache.set(dir, { at: Date.now(), entries });
  return entries;
}

async function isDir(p) {
  try {
    return (await fsp.stat(p)).isDirectory();
  } catch {
    return false;
  }
}

/** Unreal games keep saves in <Project>\Saved\SaveGames; point at that instead of the whole folder. */
async function narrowToSaveDir(dir) {
  for (const sub of [['Saved', 'SaveGames'], ['Saved', 'SaveGame'], ['SaveGames'], ['Saves'], ['Save']]) {
    const candidate = path.join(dir, ...sub);
    if (await isDir(candidate)) return candidate;
  }
  return dir;
}

let steamRootsPromise = null;

/** Steam install folders (where userdata lives): from the registry, plus the default paths. */
function steamRoots() {
  if (!steamRootsPromise) {
    steamRootsPromise = new Promise((resolve) => {
      const defaults = ['C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam'];
      if (process.platform !== 'win32') {
        resolve(defaults);
        return;
      }
      execFile('reg', ['query', 'HKCU\\Software\\Valve\\Steam', '/v', 'SteamPath'], { windowsHide: true, timeout: 5000 },
        (err, stdout) => {
          const match = !err && /SteamPath\s+REG_SZ\s+(.+)/i.exec(stdout || '');
          const fromRegistry = match ? [path.normalize(match[1].trim())] : [];
          const unique = new Map(); // compare case-insensitively, keep the original spelling
          for (const p of [...defaults, ...fromRegistry]) { // defaults first: the registry spells it in lowercase
            if (!unique.has(p.toLowerCase())) unique.set(p.toLowerCase(), p);
          }
          resolve([...unique.values()]);
        });
    });
  }
  return steamRootsPromise;
}

/** Steam Cloud folders for an app: <Steam>\userdata\<account>\<appid>\remote */
async function steamCloudDirs(appid) {
  if (!appid) return [];
  const found = [];
  for (const root of await steamRoots()) {
    for (const account of await listDirs(path.join(root, 'userdata'))) {
      const remote = path.join(account.full, String(appid), 'remote');
      if (await isDir(remote)) found.push(remote);
    }
  }
  return found;
}

/**
 * Where save folders are looked for. `depth` 2 also checks one level down,
 * for the common <Company>\<Game> layout.
 */
function searchRoots(documentsDir) {
  const home = os.homedir();
  const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  return [
    { dir: path.join(documentsDir, 'My Games'), depth: 1, label: 'Documents\\My Games' },
    { dir: documentsDir, depth: 1, label: 'Documents' },
    { dir: path.join(home, 'Saved Games'), depth: 2, label: 'Saved Games' },
    { dir: appData, depth: 2, label: 'AppData\\Roaming' },
    { dir: localAppData, depth: 2, label: 'AppData\\Local' },
    { dir: path.join(home, 'AppData', 'LocalLow'), depth: 2, label: 'AppData\\LocalLow' },
  ];
}

function isInside(child, parent) {
  const rel = path.relative(parent.toLowerCase(), child.toLowerCase());
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Likely save folders for a game, best first.
 * @param {object} game a scanned game
 * @param {{ documentsDir: string, customName?: string, excludeDirs?: string[], sharedExeNames?: Set<string> }} options
 *   excludeDirs: folders never to suggest (the game library folders)
 *   sharedExeNames: exe names (from exeNames) used by more than one game
 * @returns {Promise<{ path: string, source: string }[]>}
 */
async function findSaveFolders(game, { documentsDir, customName, excludeDirs = [], sharedExeNames = new Set() }) {
  const names = new Set(gameNames(game, customName, sharedExeNames));
  const prefixes = namePrefixes(game, customName);
  const exact = [];
  const partial = [];

  const consider = (entry, label) => {
    const n = normalize(entry.name);
    if (names.has(n)) exact.push({ path: entry.full, source: label });
    else if (prefixes.includes(n)) partial.push({ path: entry.full, source: label });
  };

  for (const root of searchRoots(documentsDir)) {
    const children = await listDirs(root.dir);
    for (const child of children) {
      consider(child, root.label);
      if (root.depth < 2 || SKIPPED_APPDATA_DIRS.has(child.name.toLowerCase())) continue;
      for (const grandchild of await listDirs(child.full)) consider(grandchild, root.label);
    }
  }

  const results = [];
  for (const dir of await steamCloudDirs(game.appid)) results.push({ path: dir, source: 'Steam Cloud' });
  for (const match of [...exact, ...(exact.length === 0 ? partial : [])]) {
    results.push({ path: await narrowToSaveDir(match.path), source: match.source });
  }

  // Drop duplicates, anything inside the game install or library folders, and nested repeats.
  const excluded = [game.path, ...excludeDirs].filter(Boolean);
  const unique = [];
  for (const r of results) {
    if (excluded.some(dir => isInside(r.path, dir))) continue;
    if (unique.some(u => isInside(r.path, u.path) || isInside(u.path, r.path))) continue;
    unique.push(r);
  }
  return unique.slice(0, MAX_RESULTS);
}

/** Total size in bytes of the files under a folder (stops early once over `limit`). */
async function folderSize(dir, limit = Infinity) {
  let total = 0;
  const walk = async (current) => {
    let entries;
    try {
      entries = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (total > limit) return;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        try {
          total += (await fsp.stat(full)).size;
        } catch {
          // file vanished; ignore
        }
      }
    }
  };
  await walk(dir);
  return total;
}

module.exports = { findSaveFolders, folderSize, isInside, normalize, exeNames };
