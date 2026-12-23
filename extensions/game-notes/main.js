// ===================================
// Game Notes, main side.
//
// Each game's notes are a text file in ctx.dataPath\notes\ (named by a hash of
// the game id, since ids are folder paths), so long notes don't bloat the app's
// store. Storage keeps a small index for the tile badge and filter:
//   index:    gameId -> { file, updatedAt, chars, preview }
//   settings: { badge }  (show a "Notes" badge on tiles)
// Notes are kept for games that aren't installed, and deleted when the user
// removes a game from the library ('game-removed').
// ===================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_CHARS = 200000;
const PREVIEW_CHARS = 120;
const DEFAULTS = { badge: true };

let ctx = null;

function notesDir() {
  return path.join(ctx.dataPath, 'notes');
}

function fileName(gameId) {
  return `${crypto.createHash('sha1').update(gameId.toLowerCase()).digest('hex').slice(0, 20)}.txt`;
}

function readIndex() {
  const saved = ctx.storage.get('index', {});
  const clean = {};
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return clean;
  for (const [id, entry] of Object.entries(saved)) {
    if (entry && typeof entry.file === 'string' && /^[0-9a-f]{20}\.txt$/.test(entry.file)) {
      clean[id] = {
        file: entry.file,
        updatedAt: Number.isFinite(entry.updatedAt) ? entry.updatedAt : 0,
        chars: Number.isFinite(entry.chars) ? entry.chars : 0,
        preview: typeof entry.preview === 'string' ? entry.preview.slice(0, PREVIEW_CHARS) : '',
      };
    }
  }
  return clean;
}

function readSettings() {
  const saved = ctx.storage.get('settings', {});
  const s = saved && typeof saved === 'object' ? saved : {};
  return { badge: typeof s.badge === 'boolean' ? s.badge : DEFAULTS.badge };
}

/** What the page gets: which games have notes, without the notes themselves. */
function pageIndex(index = readIndex()) {
  const result = {};
  for (const [id, { updatedAt, chars, preview }] of Object.entries(index)) result[id] = { updatedAt, chars, preview };
  return result;
}

function checkGame(gameId) {
  if (typeof gameId !== 'string' || !ctx.games.get(gameId, { includeUninstalled: true })) throw new Error('Unknown game');
}

async function readNote(gameId) {
  checkGame(gameId);
  const entry = readIndex()[gameId];
  if (!entry) return '';
  try {
    return await fs.promises.readFile(path.join(notesDir(), entry.file), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return '';
    throw err;
  }
}

/**
 * Save a game's notes (empty text deletes them). Returns the page index.
 * `removed`: the game was just removed from the library, so it isn't known any more.
 */
async function writeNote(gameId, text, { removed = false } = {}) {
  if (!removed) checkGame(gameId);
  if (typeof text !== 'string') throw new Error('Notes must be text');
  if (text.length > MAX_CHARS) throw new Error(`Notes are limited to ${MAX_CHARS.toLocaleString()} characters`);
  const file = fileName(gameId);
  const full = path.join(notesDir(), file);
  const index = readIndex();
  if (text.trim() === '') {
    await fs.promises.rm(full, { force: true });
    delete index[gameId];
  } else {
    ctx.ensureDataPath();
    await fs.promises.mkdir(notesDir(), { recursive: true });
    // Write a temporary file, then replace: a crash mid-write can't leave half a note.
    const temp = `${full}.${process.pid}.tmp`;
    await fs.promises.writeFile(temp, text, 'utf8');
    await fs.promises.rename(temp, full);
    index[gameId] = {
      file,
      updatedAt: Date.now(),
      chars: text.length,
      preview: text.trim().replace(/\s+/g, ' ').slice(0, PREVIEW_CHARS),
    };
  }
  if (!ctx) return {}; // turned off while writing
  ctx.storage.set('index', index);
  return pageIndex(index);
}

// Saves of one game run one after another, so an older text can't land last.
const queues = new Map();
function queued(gameId, task) {
  const next = (queues.get(gameId) || Promise.resolve()).catch(() => {}).then(task);
  queues.set(gameId, next);
  next.finally(() => { if (queues.get(gameId) === next) queues.delete(gameId); }).catch(() => {});
  return next;
}

function activate(context) {
  ctx = context;
  ctx.ipc.handle('get', () => ({ index: pageIndex(), settings: readSettings(), maxChars: MAX_CHARS }));
  ctx.ipc.handle('read', gameId => readNote(gameId));
  ctx.ipc.handle('write', (gameId, text) => queued(gameId, () => writeNote(gameId, text)));
  ctx.ipc.handle('set-settings', (patch) => {
    const settings = readSettings();
    if (patch && typeof patch.badge === 'boolean') settings.badge = patch.badge;
    ctx.storage.set('settings', settings);
    return settings;
  });
  ctx.ipc.handle('open-folder', async () => {
    const dir = path.join(ctx.ensureDataPath(), 'notes');
    await fs.promises.mkdir(dir, { recursive: true });
    const error = await require('electron').shell.openPath(dir);
    if (error) throw new Error(error);
  });

  // An owned game was installed and has a new id: its notes go with it.
  ctx.on('game-moved', ({ from, to }) => queued(from, () => queued(to, async () => {
    const entry = ctx && readIndex()[from];
    if (!entry || readIndex()[to]) return; // notes on the installed game win; the old ones stay on disk
    const file = fileName(to);
    await fs.promises.rename(path.join(notesDir(), entry.file), path.join(notesDir(), file));
    if (!ctx) return;
    const index = readIndex();
    index[to] = { ...entry, file };
    delete index[from];
    ctx.storage.set('index', index);
    ctx.ipc.send('changed', pageIndex(index));
  })).catch(err => ctx && ctx.log.error('Could not move notes:', err)));

  ctx.on('game-removed', ({ id }) => {
    const index = readIndex();
    if (!index[id]) return;
    queued(id, () => writeNote(id, '', { removed: true }))
      .then(result => ctx && ctx.ipc.send('changed', result))
      .catch(err => ctx && ctx.log.error('Could not delete notes:', err));
  });
}

async function deactivate() {
  // Let saves in progress finish (the host waits up to 5 seconds).
  await Promise.allSettled([...queues.values()]);
  ctx = null;
}

module.exports = { activate, deactivate };
