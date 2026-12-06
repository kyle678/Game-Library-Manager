// ===================================
// Mod Manager, main side.
//
// Every mod is a copy of the user's files, kept in the mod store:
//   ctx.dataPath\mods\<game>\<mod id>\...        the mod's files
//   ctx.dataPath\backups\<game>\<path in game>   game files a mod replaced
//   ctx.dataPath\backups\<game>\_kept\<date>\... backups set aside (see below)
//   ctx.dataPath\state\<game>.json               what is in the game folder now
// (<game> is a hash of the game id, since ids are folder paths.)
//
// Storage keeps the mod list of each game, in order:
//   games: gameId -> { mods: [{ id, name, target, enabled, addedAt, bytes, files, source }] }
//
// The game folder is brought in line with the list by sync(): for every file,
// the last enabled mod in the list that has it wins. A file the game had
// before is copied to backups first and copied back when no enabled mod has it
// any more. A modded file that changed since it was copied in (a game update,
// the user) is left alone: it's no longer the mod's, so its backup is moved to
// _kept and the user is told.
// ===================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile } = require('child_process');

const SAVE_EVERY = 50;           // write the state file after this many file changes
const MAX_NAME = 80;
const MAX_TARGET = 200;

let ctx = null;
const busy = new Map();          // game id -> promise of the operation running on it

// ===================================
// Paths and saved data
// ===================================

function gameKey(gameId) {
  return crypto.createHash('sha1').update(gameId.toLowerCase()).digest('hex').slice(0, 20);
}

const modsDir = gameId => path.join(ctx.dataPath, 'mods', gameKey(gameId));
const modDir = (gameId, modId) => path.join(modsDir(gameId), modId);
const backupsDir = gameId => path.join(ctx.dataPath, 'backups', gameKey(gameId));
const stateFile = gameId => path.join(ctx.dataPath, 'state', `${gameKey(gameId)}.json`);

/** A path inside the game folder, as a key: backslashes, lower case (Windows ignores case). */
const keyOf = rel => rel.replace(/\//g, '\\').toLowerCase();

function cleanMod(m) {
  if (!m || typeof m !== 'object' || typeof m.id !== 'string' || !/^[a-z0-9]{6,32}$/.test(m.id)) return null;
  return {
    id: m.id,
    name: typeof m.name === 'string' && m.name.trim() ? m.name.trim().slice(0, MAX_NAME) : 'Mod',
    target: typeof m.target === 'string' ? cleanTarget(m.target) || '' : '',
    enabled: m.enabled === true,
    addedAt: Number.isFinite(m.addedAt) ? m.addedAt : 0,
    bytes: Number.isFinite(m.bytes) ? m.bytes : 0,
    files: Number.isFinite(m.files) ? m.files : 0,
    source: ['folder', 'files', 'zip'].includes(m.source) ? m.source : 'folder',
  };
}

function readAll() {
  const saved = ctx.storage.get('games', {});
  const all = {};
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return all;
  for (const [id, entry] of Object.entries(saved)) {
    const mods = (entry && Array.isArray(entry.mods) ? entry.mods : []).map(cleanMod).filter(Boolean);
    if (mods.length) all[id] = { mods };
  }
  return all;
}

function readMods(gameId) {
  return (readAll()[gameId] || { mods: [] }).mods;
}

function writeMods(gameId, mods) {
  const all = readAll();
  if (mods.length) all[gameId] = { mods };
  else delete all[gameId];
  ctx.storage.set('games', all);
}

/** State of the game folder: files: key -> { rel, mod, size, mtime, backup }, dirs: folders we made. */
function readState(gameId) {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(gameId), 'utf8'));
    return {
      files: s && s.files && typeof s.files === 'object' ? s.files : {},
      dirs: Array.isArray(s && s.dirs) ? s.dirs.filter(d => typeof d === 'string') : [],
    };
  } catch {
    return { files: {}, dirs: [] };
  }
}

function writeState(gameId, state) {
  const file = stateFile(gameId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (!Object.keys(state.files).length && !state.dirs.length) {
    fs.rmSync(file, { force: true });
    return;
  }
  const temp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(state));
  fs.renameSync(temp, file);
}

/** A target subfolder inside the game folder, cleaned up, or null when it would leave it. */
function cleanTarget(value) {
  const t = String(value || '').trim().replace(/\//g, '\\').replace(/^\\+|\\+$/g, '');
  if (!t) return '';
  if (t.length > MAX_TARGET || /^[a-z]:/i.test(t) || /[<>:"|?*\x00-\x1f]/.test(t)) return null;
  const parts = t.split('\\').filter(Boolean);
  if (parts.some(p => p === '.' || p === '..' || /[. ]$/.test(p))) return null;
  return parts.join('\\');
}

/** The full path of `rel` in the game folder; throws if it would be outside it. */
function inGame(game, rel) {
  const root = path.resolve(game.path);
  const full = path.resolve(root, rel);
  if (!full.toLowerCase().startsWith(root.toLowerCase() + path.sep)) throw new Error(`Outside the game folder: ${rel}`);
  return full;
}

// ===================================
// Files
// ===================================

/** Every regular file under `dir`, as paths relative to it. Links are skipped. */
async function walk(dir, base = dir, out = []) {
  let entries;
  try {
    entries = await fs.promises.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err.code === 'ENOENT') return out;
    throw err;
  }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) await walk(full, base, out);
    else if (e.isFile()) out.push(path.relative(base, full));
  }
  return out;
}

async function sizeOf(dir) {
  let bytes = 0;
  const files = await walk(dir);
  for (const rel of files) {
    try { bytes += (await fs.promises.stat(path.join(dir, rel))).size; } catch { /* gone */ }
  }
  return { bytes, files: files.length };
}

async function copyTree(from, to) {
  for (const rel of await walk(from)) {
    const dest = path.join(to, rel);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.copyFile(path.join(from, rel), dest);
  }
}

function unzip(zipFile, dest) {
  const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
  return new Promise((resolve, reject) => {
    // Windows' bsdtar reads .zip; it refuses entries with ".." or absolute paths.
    execFile(tar, ['-xf', zipFile, '-C', dest], { windowsHide: true, timeout: 10 * 60 * 1000 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`Could not unpack the .zip: ${(stderr || err.message).trim().split('\n')[0]}`));
      else resolve();
    });
  });
}

const stamp = st => ({ size: st.size, mtime: Math.round(st.mtimeMs) });
const sameStamp = (st, rec) => st.size === rec.size && Math.abs(Math.round(st.mtimeMs) - rec.mtime) <= 2;

// ===================================
// Bringing the game folder in line with the list
// ===================================

/** Which mod should own each file: key -> { rel, mod, src }. The last enabled mod wins. */
async function wanted(gameId, mods) {
  const want = {};
  for (const mod of mods) {
    if (!mod.enabled) continue;
    const dir = modDir(gameId, mod.id);
    for (const fileRel of await walk(dir)) {
      const rel = mod.target ? path.join(mod.target, fileRel) : fileRel;
      want[keyOf(rel)] = { rel, mod: mod.id, src: path.join(dir, fileRel) };
    }
  }
  return want;
}

/**
 * Make the game folder match the enabled mods. Returns { problems: [text], kept: [rel] }:
 * files that couldn't be changed, and modded files left alone because they changed.
 */
async function sync(game) {
  const gameId = game.id;
  ctx.ensureDataPath();
  const mods = readMods(gameId);
  const want = await wanted(gameId, mods);
  const state = readState(gameId);
  const backups = backupsDir(gameId);
  const problems = [];
  const kept = [];
  const keptDir = path.join(backups, '_kept', new Date().toISOString().replace(/[:.]/g, '-'));
  let changes = 0;
  const changed = () => { if (++changes % SAVE_EVERY === 0) writeState(gameId, state); };

  /** Set a backup aside (into _kept) when the file it belongs to is no longer the mod's. */
  async function keepBackup(rec) {
    const from = path.join(backups, rec.rel);
    const to = path.join(keptDir, rec.rel);
    await fs.promises.mkdir(path.dirname(to), { recursive: true });
    await fs.promises.rename(from, to);
  }

  // 1. Take out what no enabled mod (or another mod) should have there.
  for (const [key, rec] of Object.entries(state.files)) {
    const next = want[key];
    if (next && next.mod === rec.mod) continue;
    try {
      const dest = inGame(game, rec.rel);
      let st = null;
      try { st = await fs.promises.stat(dest); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      // (size -1: a copy that was cut short, so not changed by anyone else.)
      if (st && rec.size !== -1 && !sameStamp(st, rec)) {
        // Changed since we put it there: it's not the mod's file any more. Leave it.
        if (rec.backup) await keepBackup(rec);
        kept.push(rec.rel);
        delete state.files[key];
        changed();
        continue;
      }
      if (next) {
        // Another mod takes the file over; the backup of the original stays.
        await fs.promises.mkdir(path.dirname(dest), { recursive: true });
        await fs.promises.copyFile(next.src, dest);
        state.files[key] = { rel: next.rel, mod: next.mod, ...stamp(await fs.promises.stat(dest)), backup: rec.backup };
      } else if (rec.backup) {
        await fs.promises.copyFile(path.join(backups, rec.rel), dest);
        await fs.promises.rm(path.join(backups, rec.rel), { force: true });
        delete state.files[key];
      } else {
        await fs.promises.rm(dest, { force: true });
        delete state.files[key];
      }
      changed();
    } catch (err) {
      problems.push(`${rec.rel}: ${err.code === 'EBUSY' || err.code === 'EPERM' ? 'in use or read-only' : err.message}`);
    }
  }

  // 2. Put in what's missing.
  for (const [key, next] of Object.entries(want)) {
    if (state.files[key]) continue; // ours already (or taken over above)
    try {
      const dest = inGame(game, next.rel);
      let st = null;
      try { st = await fs.promises.stat(dest); } catch (err) { if (err.code !== 'ENOENT') throw err; }
      if (st && !st.isFile()) throw new Error('a folder of that name is in the way');
      let backup = false;
      if (st) {
        // Back up the game's own file first, so turning the mod off can put it back.
        const to = path.join(backups, next.rel);
        await fs.promises.mkdir(path.dirname(to), { recursive: true });
        await fs.promises.copyFile(dest, to);
        backup = true;
      } else {
        // Remember the folders we make, to remove them again when they're empty.
        const missing = [];
        for (let dir = path.dirname(dest); dir.length > path.resolve(game.path).length && !fs.existsSync(dir); dir = path.dirname(dir)) {
          missing.push(path.relative(game.path, dir));
        }
        await fs.promises.mkdir(path.dirname(dest), { recursive: true });
        for (const d of missing) if (!state.dirs.some(x => keyOf(x) === keyOf(d))) state.dirs.push(d);
      }
      // Record before copying: if the copy fails half-way, the next sync still knows the backup.
      state.files[key] = { rel: next.rel, mod: next.mod, size: -1, mtime: 0, backup };
      await fs.promises.copyFile(next.src, dest);
      state.files[key] = { rel: next.rel, mod: next.mod, ...stamp(await fs.promises.stat(dest)), backup };
      changed();
    } catch (err) {
      // A failed copy: put the original back if we got that far.
      const rec = state.files[key];
      if (rec && rec.size === -1) {
        try {
          if (rec.backup) {
            await fs.promises.copyFile(path.join(backups, rec.rel), inGame(game, rec.rel));
            await fs.promises.rm(path.join(backups, rec.rel), { force: true });
          }
          delete state.files[key];
        } catch { /* keep the record, so the backup isn't lost */ }
      }
      problems.push(`${next.rel}: ${err.code === 'EBUSY' || err.code === 'EPERM' ? 'in use or read-only' : err.message}`);
    }
  }

  // 3. Remove the folders we made that are empty now, deepest first.
  const used = Object.values(state.files).map(r => keyOf(path.dirname(r.rel)));
  const inUse = d => used.some(u => u === keyOf(d) || u.startsWith(keyOf(d) + path.sep));
  for (const d of [...state.dirs].sort((a, b) => b.length - a.length)) {
    if (inUse(d)) continue;
    try {
      await fs.promises.rmdir(inGame(game, d));
      state.dirs = state.dirs.filter(x => x !== d);
    } catch (err) {
      // ENOENT: gone already. ENOTEMPTY: something else was put there; leave it, and forget it.
      if (err.code === 'ENOENT' || err.code === 'ENOTEMPTY') state.dirs = state.dirs.filter(x => x !== d);
    }
  }

  writeState(gameId, state);
  return { problems, kept };
}

// ===================================
// Operations (one at a time per game)
// ===================================

function installedGame(gameId) {
  const game = typeof gameId === 'string' ? ctx.games.get(gameId) : null;
  if (!game) throw new Error('This game is not installed');
  return game;
}

function checkNotPlaying(game) {
  if (ctx.games.playing().includes(game.id)) throw new Error('Close the game first: mods can\'t be changed while it is running');
}

function exclusive(gameId, task) {
  if (busy.has(gameId)) return Promise.reject(new Error('Still working on this game\'s mods'));
  const run = Promise.resolve().then(task);
  busy.set(gameId, run);
  run.finally(() => busy.delete(gameId)).catch(() => {});
  return run;
}

/** What the page gets for a game. */
async function view(gameId, extra = {}) {
  const state = ctx ? readState(gameId) : { files: {} };
  const owned = {};
  for (const rec of Object.values(state.files)) owned[rec.mod] = (owned[rec.mod] || 0) + 1;
  const mods = readMods(gameId);
  const game = ctx.games.get(gameId);
  // The top of each mod, so the user can see where its files will go.
  const tops = await Promise.all(mods.map(async (m) => {
    try {
      const entries = await fs.promises.readdir(modDir(gameId, m.id), { withFileTypes: true });
      return entries.map(e => (e.isDirectory() ? `${e.name}\\` : e.name)).sort((a, b) => a.localeCompare(b));
    } catch { return []; }
  }));
  const target = game ? playTarget(game) : null;
  return {
    gameId,
    // Play modded: what it starts, whether the user chose it, and what it could start.
    play: target ? target.exe : null,
    playChosen: Boolean(game && Object.prototype.hasOwnProperty.call(readPlayChoices(), gameId)),
    playSuggested: game ? suggestedExe(game) : null,
    executables: game ? [...game.executables] : [],
    gamePath: game ? game.path : '',
    mods: mods.map((m, i) => {
      // Offer to unwrap a single top folder, unless the game has a folder of that name there
      // (a mod made of "Data\..." should stay that way).
      const only = tops[i].length === 1 && tops[i][0].endsWith('\\') ? tops[i][0].slice(0, -1) : null;
      const unwrap = Boolean(only && !m.enabled && game && !fs.existsSync(path.join(game.path, m.target, only)));
      return { ...m, deployed: owned[m.id] || 0, top: tops[i].slice(0, 8), topCount: tops[i].length, unwrap };
    }),
    playing: ctx.games.playing().includes(gameId),
    ...extra,
  };
}

async function pick(kind) {
  const { dialog, BrowserWindow } = require('electron');
  const win = BrowserWindow.getFocusedWindow() || undefined;
  const options = {
    folder: { title: 'Choose the mod\'s folder', properties: ['openDirectory'] },
    files: { title: 'Choose the mod\'s files', properties: ['openFile', 'multiSelections'] },
    zip: { title: 'Choose the mod\'s .zip', properties: ['openFile'], filters: [{ name: 'Zip archives', extensions: ['zip'] }] },
  }[kind];
  if (!options) throw new Error('Unknown kind of mod');
  const result = win ? await dialog.showOpenDialog(win, options) : await dialog.showOpenDialog(options);
  return result.canceled ? [] : result.filePaths;
}

async function addMod(gameId, kind) {
  const game = installedGame(gameId);
  const paths = await pick(kind);
  if (!ctx) return null;
  if (!paths.length) return view(gameId);
  return exclusive(gameId, async () => {
    ctx.ensureDataPath();
    const id = Date.now().toString(36) + crypto.randomBytes(4).toString('hex');
    const dir = modDir(gameId, id);
    await fs.promises.mkdir(dir, { recursive: true });
    let name;
    try {
      if (kind === 'folder') {
        if (path.resolve(paths[0]).toLowerCase() === path.resolve(game.path).toLowerCase()) throw new Error('That is the game\'s own folder');
        await copyTree(paths[0], dir);
        name = path.basename(paths[0]);
      } else if (kind === 'files') {
        for (const file of paths) await fs.promises.copyFile(file, path.join(dir, path.basename(file)));
        name = paths.length === 1 ? path.parse(paths[0]).name : `${path.parse(paths[0]).name} (+${paths.length - 1})`;
      } else {
        await unzip(paths[0], dir);
        name = path.parse(paths[0]).name;
      }
      const { bytes, files } = await sizeOf(dir);
      if (!files) throw new Error('There are no files in it');
      const mods = readMods(gameId);
      mods.push(cleanMod({ id, name, target: '', enabled: false, addedAt: Date.now(), bytes, files, source: kind }));
      writeMods(gameId, mods);
      return view(gameId, { added: id });
    } catch (err) {
      await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
      throw err;
    }
  });
}

/** Change the list (toggle, order, target...) and sync the game folder when that matters. */
function change(gameId, fn) {
  const game = installedGame(gameId);
  return exclusive(gameId, async () => {
    const mods = readMods(gameId);
    const needsSync = fn(mods);
    if (needsSync) checkNotPlaying(game);
    writeMods(gameId, mods);
    const result = needsSync ? await sync(game) : { problems: [], kept: [] };
    return view(gameId, result);
  });
}

function findMod(mods, modId) {
  const i = mods.findIndex(m => m.id === modId);
  if (i < 0) throw new Error('That mod is not in the list any more');
  return i;
}

async function removeMod(gameId, modId) {
  const game = installedGame(gameId);
  return exclusive(gameId, async () => {
    const mods = readMods(gameId);
    const i = findMod(mods, modId);
    let result = { problems: [], kept: [] };
    const inGameFolder = () => Object.values(readState(gameId).files).some(r => r.mod === modId);
    if (mods[i].enabled || inGameFolder()) {
      checkNotPlaying(game);
      mods[i].enabled = false;
      writeMods(gameId, mods);
      result = await sync(game);
      if (inGameFolder()) {
        throw new Error(`Some of its files could not be taken out of the game folder, so it was turned off but kept. ${result.problems.slice(0, 3).join('; ')}`);
      }
    }
    mods.splice(i, 1);
    writeMods(gameId, mods);
    await fs.promises.rm(modDir(gameId, modId), { recursive: true, force: true });
    return view(gameId, result);
  });
}

/** Move the contents of a mod's only top folder up one level (a .zip that wraps everything in a folder). */
async function unwrap(gameId, modId) {
  installedGame(gameId);
  return exclusive(gameId, async () => {
    const mods = readMods(gameId);
    const mod = mods[findMod(mods, modId)];
    if (mod.enabled) throw new Error('Turn the mod off first');
    const dir = modDir(gameId, modId);
    const entries = await fs.promises.readdir(dir, { withFileTypes: true });
    if (entries.length !== 1 || !entries[0].isDirectory()) throw new Error('The mod has more than one thing at its top');
    const inner = path.join(dir, entries[0].name);
    const temp = path.join(modsDir(gameId), `${modId}.unwrap`);
    await fs.promises.rename(inner, temp);
    await fs.promises.rm(dir, { recursive: true, force: true });
    await fs.promises.rename(temp, dir);
    return view(gameId);
  });
}

async function turnAllOff() {
  const results = { games: 0, skipped: [], problems: [] };
  for (const [gameId, { mods }] of Object.entries(readAll())) {
    const state = readState(gameId);
    if (!mods.some(m => m.enabled) && !Object.keys(state.files).length) continue;
    const game = ctx.games.get(gameId);
    if (!game) { results.skipped.push(`${path.basename(gameId)} (not installed)`); continue; }
    if (ctx.games.playing().includes(gameId)) { results.skipped.push(`${game.name} (running)`); continue; }
    try {
      const r = await change(gameId, (list) => { list.forEach((m) => { m.enabled = false; }); return true; });
      results.games++;
      results.problems.push(...r.problems.map(p => `${game.name}: ${p}`));
    } catch (err) {
      results.problems.push(`${game.name}: ${err.message}`);
    }
  }
  return results;
}

async function summary() {
  const all = readAll();
  let mods = 0;
  let enabled = 0;
  let bytes = 0;
  for (const entry of Object.values(all)) {
    for (const m of entry.mods) { mods++; bytes += m.bytes; if (m.enabled) enabled++; }
  }
  let backupBytes = 0;
  if (ctx.dataPath && fs.existsSync(path.join(ctx.dataPath, 'backups'))) {
    backupBytes = (await sizeOf(path.join(ctx.dataPath, 'backups'))).bytes;
  }
  return { games: Object.keys(all).length, mods, enabled, bytes, backupBytes, dataPath: ctx.dataPath };
}

// ===================================
// Play modded: a second way to start a game (its mod loader), beside the app's Launch button
// ===================================

// Mod loaders that are started instead of the game (SMAPI for Stardew Valley, script extenders, ...).
const LOADER_PATTERNS = [
  /moddingapi/i, /^smapi/i, /mod.?loader/i, /mod.?launcher/i,
  /^skse\d*_loader/i, /^f4se_loader/i, /^sfse_loader/i, /^nvse_loader/i, /^fose_loader/i, /^obse_loader/i,
];

/** The game's exe that looks like a mod loader, or null. */
function suggestedExe(game) {
  return (game.executables || []).find(exe => LOADER_PATTERNS.some(re => re.test(path.basename(exe)))) || null;
}

/** Chosen exes: gameId -> exe path, or '' for "no Play modded button". Unset: the suggestion. */
function readPlayChoices() {
  const saved = ctx.storage.get('play', {});
  return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
}

/** What Play modded starts for a game: { exe, chosen }, or null for no button. */
function playTarget(game) {
  const choices = readPlayChoices();
  if (Object.prototype.hasOwnProperty.call(choices, game.id)) {
    const exe = choices[game.id];
    return exe && game.executables.includes(exe) ? { exe, chosen: true } : null;
  }
  const exe = suggestedExe(game);
  return exe ? { exe, chosen: false } : null;
}

function setPlayExe(gameId, exe) {
  const game = installedGame(gameId);
  const choices = readPlayChoices();
  if (exe === null || exe === undefined) delete choices[gameId]; // back to the suggestion
  else if (exe === '') choices[gameId] = '';
  else if (game.executables.includes(exe)) choices[gameId] = exe;
  else throw new Error('That program is not one of the game\'s executables');
  ctx.storage.set('play', choices);
  return view(gameId);
}

async function playModded(gameId) {
  const game = installedGame(gameId);
  if (busy.has(gameId)) throw new Error('Still changing this game\'s mods; try again in a moment');
  const target = playTarget(game);
  if (!target) throw new Error('Choose what Play modded starts in the game\'s Mods section');
  const result = await ctx.games.launch(gameId, { exe: target.exe });
  if (!result.success) throw new Error(result.error || 'Could not start the game');
  return { success: true, exe: target.exe };
}

// ===================================
// Activation
// ===================================

function activate(context) {
  ctx = context;
  ctx.ipc.handle('list', gameId => view(gameId));
  // Per installed game: how many mods, how many on, and what Play modded starts (or null).
  ctx.ipc.handle('counts', () => {
    const all = readAll();
    const counts = {};
    for (const game of ctx.games.list()) {
      const mods = (all[game.id] || { mods: [] }).mods;
      const target = playTarget(game);
      if (!mods.length && !target) continue;
      counts[game.id] = { mods: mods.length, enabled: mods.filter(m => m.enabled).length, play: target ? target.exe : null };
    }
    return counts;
  });
  // Streaming clients' pre-launch panel: turn the game's existing mods on or off, one
  // checkbox per mod (keys are mod ids). Nothing else: no adding, removing or moving files.
  // Each change syncs the game folder as the page's toggle does (game not running, one
  // operation at a time); its error goes back to the client.
  ctx.gameSettings.register({
    id: 'mods',
    title: 'Mods',
    fields: game => readMods(game.id).slice(0, 100).map(m => ({ key: m.id, label: m.name, type: 'boolean' })), // the app's limit per group
    get: gameId => Object.fromEntries(readMods(gameId).map(m => [m.id, m.enabled])),
    async set(gameId, values) {
      const problems = [];
      try {
        for (const [modId, on] of Object.entries(values)) {
          const result = await change(gameId, (mods) => {
            const mod = mods[findMod(mods, modId)];
            if (mod.enabled === on) return false;
            mod.enabled = on;
            return true;
          });
          if (result && Array.isArray(result.problems)) problems.push(...result.problems);
        }
      } finally {
        if (ctx) ctx.ipc.send('counts-changed');
      }
      if (problems.length) throw new Error(`Some files couldn't be changed: ${problems.slice(0, 3).join('; ')}${problems.length > 3 ? ' …' : ''}`);
    },
  });
  ctx.ipc.handle('set-play-exe', (gameId, exe) => setPlayExe(gameId, exe));
  ctx.ipc.handle('play', gameId => playModded(gameId));
  ctx.on('games-scanned', () => ctx && ctx.ipc.send('counts-changed'));
  ctx.ipc.handle('add', (gameId, kind) => addMod(gameId, kind));
  ctx.ipc.handle('set-enabled', (gameId, modId, on) => change(gameId, (mods) => {
    const mod = mods[findMod(mods, modId)];
    if (mod.enabled === Boolean(on)) return false;
    mod.enabled = Boolean(on);
    return true;
  }));
  ctx.ipc.handle('move', (gameId, modId, delta) => change(gameId, (mods) => {
    const i = findMod(mods, modId);
    const j = i + (delta < 0 ? -1 : 1);
    if (j < 0 || j >= mods.length) return false;
    [mods[i], mods[j]] = [mods[j], mods[i]];
    return mods[i].enabled && mods[j].enabled; // order only matters between two mods that are on
  }));
  ctx.ipc.handle('rename', (gameId, modId, name) => change(gameId, (mods) => {
    const clean = String(name || '').trim().slice(0, MAX_NAME);
    if (!clean) throw new Error('Give the mod a name');
    mods[findMod(mods, modId)].name = clean;
    return false;
  }));
  ctx.ipc.handle('set-target', (gameId, modId, target) => change(gameId, (mods) => {
    const clean = cleanTarget(target);
    if (clean === null) throw new Error('The subfolder must be a folder inside the game folder, like BepInEx\\plugins');
    const mod = mods[findMod(mods, modId)];
    if (mod.target === clean) return false;
    mod.target = clean;
    return mod.enabled;
  }));
  ctx.ipc.handle('unwrap', (gameId, modId) => unwrap(gameId, modId));
  ctx.ipc.handle('remove', (gameId, modId) => removeMod(gameId, modId));
  ctx.ipc.handle('open-mod', async (gameId, modId) => {
    installedGame(gameId);
    const error = await require('electron').shell.openPath(modDir(gameId, modId));
    if (error) throw new Error(error);
  });
  ctx.ipc.handle('summary', () => summary());
  ctx.ipc.handle('turn-all-off', () => turnAllOff());
  ctx.ipc.handle('open-store', async () => {
    const dir = ctx.ensureDataPath();
    const error = await require('electron').shell.openPath(dir);
    if (error) throw new Error(error);
  });

  // A game removed from the library for good: its folder is gone, so drop its mods and backups.
  ctx.on('game-removed', async ({ id }) => {
    const choices = readPlayChoices();
    if (Object.prototype.hasOwnProperty.call(choices, id)) {
      delete choices[id];
      ctx.storage.set('play', choices);
    }
    if (!readAll()[id] && !fs.existsSync(stateFile(id))) return;
    try {
      writeMods(id, []);
      for (const dir of [modsDir(id), backupsDir(id)]) await fs.promises.rm(dir, { recursive: true, force: true });
      await fs.promises.rm(stateFile(id), { force: true });
    } catch (err) {
      if (ctx) ctx.log.error('Could not delete the mods of a removed game:', err);
    }
  });
}

async function deactivate() {
  // Let file copies in progress finish (the host waits up to 5 seconds), so state files stay right.
  await Promise.allSettled([...busy.values()]);
  ctx = null;
}

module.exports = { activate, deactivate };
