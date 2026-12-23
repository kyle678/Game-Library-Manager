// ===================================
// Backlog Status, main side: keeps each game's status in storage.
//
// Storage:
//   statuses: gameId -> { status: 'backlog' | 'playing' | 'beaten' | 'dropped', at (ms) }
//   settings: { autoPlaying }  (launching a Backlog game marks it Playing)
//
// Statuses are kept for games that aren't installed any more, and deleted
// when the user removes a game from the library ('game-removed').
// ===================================

const STATUSES = ['backlog', 'playing', 'beaten', 'dropped'];
const DEFAULTS = { autoPlaying: true };

let ctx = null;

function readStatuses() {
  const saved = ctx.storage.get('statuses', {});
  const clean = {};
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return clean;
  for (const [id, entry] of Object.entries(saved)) {
    if (entry && STATUSES.includes(entry.status)) {
      clean[id] = { status: entry.status, at: Number.isFinite(entry.at) ? entry.at : 0 };
    }
  }
  return clean;
}

function readSettings() {
  const saved = ctx.storage.get('settings', {});
  const s = saved && typeof saved === 'object' ? saved : {};
  return { autoPlaying: typeof s.autoPlaying === 'boolean' ? s.autoPlaying : DEFAULTS.autoPlaying };
}

/** Set (or with status null, clear) a game's status. Returns all statuses. */
function setStatus(gameId, status) {
  if (status !== null && !STATUSES.includes(status)) throw new Error('Unknown status');
  // Any game the app knows, installed or not; never a made-up id.
  if (!ctx.games.get(gameId, { includeUninstalled: true })) throw new Error('Unknown game');
  const statuses = readStatuses();
  if (status === null) delete statuses[gameId];
  else statuses[gameId] = { status, at: Date.now() };
  ctx.storage.set('statuses', statuses);
  return statuses;
}

function activate(context) {
  ctx = context;

  ctx.ipc.handle('get', () => ({ statuses: readStatuses(), settings: readSettings() }));
  ctx.ipc.handle('set', (gameId, status) => setStatus(gameId, status === undefined ? null : status));
  ctx.ipc.handle('set-settings', (patch) => {
    const settings = readSettings();
    if (patch && typeof patch.autoPlaying === 'boolean') settings.autoPlaying = patch.autoPlaying;
    ctx.storage.set('settings', settings);
    return settings;
  });

  ctx.gameSettings.register({
    id: 'status',
    title: 'Backlog Status',
    fields: [{
      key: 'status',
      label: 'Status',
      type: 'enum',
      options: [{ value: 'none', label: 'None' }, { value: 'backlog', label: 'Backlog' }, { value: 'playing', label: 'Playing' },
        { value: 'beaten', label: 'Beaten' }, { value: 'dropped', label: 'Dropped' }],
    }],
    get: gameId => ({ status: (readStatuses()[gameId] || { status: 'none' }).status }),
    set(gameId, { status }) {
      ctx.ipc.send('changed', setStatus(gameId, status === 'none' ? null : status));
    },
  });

  // Starting a game from the backlog: it's being played now.
  ctx.on('game-launched', (game) => {
    if (!readSettings().autoPlaying) return;
    const statuses = readStatuses();
    if (!statuses[game.id] || statuses[game.id].status !== 'backlog') return;
    ctx.ipc.send('changed', setStatus(game.id, 'playing'));
  });

  // An owned game was installed and has a new id.
  ctx.on('game-moved', ({ from, to }) => {
    const statuses = readStatuses();
    if (!statuses[from]) return;
    if (!statuses[to]) statuses[to] = statuses[from];
    delete statuses[from];
    ctx.storage.set('statuses', statuses);
    ctx.ipc.send('changed', statuses);
  });

  ctx.on('game-removed', ({ id }) => {
    const statuses = readStatuses();
    if (!statuses[id]) return;
    delete statuses[id];
    ctx.storage.set('statuses', statuses);
    ctx.ipc.send('changed', statuses);
  });
}

function deactivate() {
  ctx = null;
}

module.exports = { activate, deactivate, STATUSES };
