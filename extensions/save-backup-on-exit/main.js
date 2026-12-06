// ===================================
// Back Up Saves After Playing, main side.
//
// When a game started from the app closes (ctx.onAfterExit), back up its save
// folders with the app's own save backups (ctx.saves), but only if a save file
// changed since the newest backup. Keeps the newest `keep` backups this
// extension made for each game and deletes older ones; the user's own backups
// and "before restore" backups are never touched (ctx.saves only lets an
// extension delete backups it made).
//
// Storage:
//   settings: { keep, onlyChosen, notify }
//   skipped:  game ids the user turned this off for
//   last:     gameId -> { at, result, message, name? } (what happened last time)
// ===================================
const fs = require('fs');
const path = require('path');

const DEFAULTS = { keep: 5, onlyChosen: false, notify: true };
const MAX_KEEP = 50;
const MAX_ENTRIES = 50000; // files looked at when checking for changes; past this, assume changed

let ctx = null;
let generation = 0; // bumped on deactivate, so late async work stops

function readSettings() {
  const saved = ctx.storage.get('settings', {});
  const s = saved && typeof saved === 'object' ? saved : {};
  const keep = Number.isInteger(s.keep) ? Math.min(MAX_KEEP, Math.max(1, s.keep)) : DEFAULTS.keep;
  return {
    keep,
    onlyChosen: typeof s.onlyChosen === 'boolean' ? s.onlyChosen : DEFAULTS.onlyChosen,
    notify: typeof s.notify === 'boolean' ? s.notify : DEFAULTS.notify,
  };
}

function readSkipped() {
  const list = ctx.storage.get('skipped', []);
  return new Set(Array.isArray(list) ? list.filter(id => typeof id === 'string') : []);
}

function readLast() {
  const last = ctx.storage.get('last', {});
  return last && typeof last === 'object' && !Array.isArray(last) ? last : {};
}

function recordLast(gameId, entry) {
  const last = readLast();
  last[gameId] = { at: Date.now(), ...entry };
  // Forget games no longer in the library, so this doesn't grow forever.
  const known = new Set(ctx.games.list().map(g => g.id));
  for (const id of Object.keys(last)) if (!known.has(id) && id !== gameId) delete last[id];
  ctx.storage.set('last', last);
  ctx.ipc.send('result', { gameId, ...last[gameId] });
}

/**
 * Newest modification time (ms) of any file or folder under `dirs`, or
 * Infinity when there are too many entries to check.
 */
async function newestChange(dirs, gen) {
  let newest = 0;
  let seen = 0;
  const stack = [...dirs];
  while (stack.length > 0) {
    if (gen !== generation) return Infinity;
    const dir = stack.pop();
    let entries;
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
      newest = Math.max(newest, (await fs.promises.stat(dir)).mtimeMs);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (++seen > MAX_ENTRIES) return Infinity;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.isFile()) {
        try {
          newest = Math.max(newest, (await fs.promises.stat(full)).mtimeMs);
        } catch {
          // deleted meanwhile
        }
      }
    }
  }
  return newest;
}

/** Delete this extension's backups of a game beyond the newest `keep`. */
async function prune(gameId, keep, gen) {
  const backups = await ctx.saves.backups(gameId);
  if (!backups || gen !== generation) return;
  const mine = backups.filter(b => b.madeBy === ctx.id); // newest first
  for (const old of mine.slice(keep)) {
    if (gen !== generation) return;
    const result = await ctx.saves.deleteBackup(gameId, old.name);
    if (!result.success) ctx.log.warn(`Could not delete old backup ${old.name}:`, result.error);
  }
}

async function backUpAfterPlaying(game) {
  const gen = generation;
  const settings = readSettings();
  const name = game.customName || game.name;

  const info = await ctx.saves.folders(game.id);
  if (!info || gen !== generation) return;
  if (settings.onlyChosen && !info.manual) {
    recordLast(game.id, { result: 'skipped', message: 'Not backed up: you haven\'t chosen this game\'s save folder.' });
    return;
  }
  const dirs = info.folders.filter(f => f.exists).map(f => f.path);
  if (dirs.length === 0) {
    recordLast(game.id, { result: 'no-folder', message: 'Not backed up: no save folder found.' });
    return;
  }

  const backups = (await ctx.saves.backups(game.id)) || [];
  if (gen !== generation) return;
  const newestBackup = backups.reduce((max, b) => Math.max(max, Date.parse(b.createdAt) || 0), 0);
  const changed = await newestChange(dirs, gen);
  if (gen !== generation) return;
  if (newestBackup > 0 && changed <= newestBackup) {
    recordLast(game.id, { result: 'unchanged', message: 'Saves hadn\'t changed since the last backup.' });
    return;
  }

  const result = await ctx.saves.backUp(game.id);
  if (gen !== generation) return;
  if (!result.success) {
    const message = `Not backed up: ${result.error || 'the backup failed'}`;
    recordLast(game.id, { result: result.busy ? 'busy' : 'failed', message });
    if (settings.notify && !result.busy) ctx.notify(`${name}: ${message}`, 'error');
    return;
  }
  recordLast(game.id, { result: 'backed-up', message: 'Backed up after playing.', name: result.name, bytes: result.bytes });
  // ctx.notify is held while the window loads, so a game that closes during a reload still gets its toast.
  if (settings.notify) ctx.notify(`Backed up ${name} saves`, 'success');
  await prune(game.id, settings.keep, gen);
}

function activate(context) {
  ctx = context;

  ctx.onAfterExit(async (game) => {
    // Only when the game actually ran; a launch that failed or never started changed nothing.
    if (game.outcome !== 'played' && game.outcome !== 'short') return;
    if (readSkipped().has(game.id)) return;
    await backUpAfterPlaying(game);
  });

  ctx.ipc.handle('get', () => ({
    settings: readSettings(),
    skipped: [...readSkipped()],
    last: readLast(),
  }));

  ctx.ipc.handle('set-settings', (patch) => {
    const current = readSettings();
    const next = { ...current };
    if (patch && Number.isInteger(patch.keep)) next.keep = Math.min(MAX_KEEP, Math.max(1, patch.keep));
    if (patch && typeof patch.onlyChosen === 'boolean') next.onlyChosen = patch.onlyChosen;
    if (patch && typeof patch.notify === 'boolean') next.notify = patch.notify;
    ctx.storage.set('settings', next);
    return next;
  });

  ctx.gameSettings.register({
    id: 'game',
    title: 'Save backup after playing',
    fields: [{ key: 'on', label: 'Back up this game\'s saves after playing', type: 'boolean' }],
    get: gameId => ({ on: !readSkipped().has(gameId) }),
    set(gameId, { on }) {
      const skipped = readSkipped();
      if (on) skipped.delete(gameId);
      else skipped.add(gameId);
      ctx.storage.set('skipped', [...skipped]);
    },
  });

  ctx.ipc.handle('set-enabled-for-game', (gameId, on) => {
    if (!ctx.games.get(gameId)) throw new Error('Unknown game');
    const skipped = readSkipped();
    if (on) skipped.delete(gameId);
    else skipped.add(gameId);
    ctx.storage.set('skipped', [...skipped]);
    return [...skipped];
  });
}

function deactivate() {
  generation++;
  ctx = null;
}

module.exports = { activate, deactivate };
