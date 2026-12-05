// ===================================
// My Extension, main side (Node.js, Electron's main process).
//
// A starter: copy this folder, rename it and the manifest "id" to your own id
// (they must match), and change what you need. extensions/README.md explains
// every part of ctx.
//
// Storage:
//   notes: gameId -> short text the user typed
// ===================================

let ctx = null;

function readNotes() {
  const notes = ctx.storage.get('notes', {});
  return notes && typeof notes === 'object' ? notes : {}; // storage may be old or edited by hand
}

function activate(context) {
  ctx = context;

  ctx.ipc.handle('get-notes', () => readNotes());

  ctx.ipc.handle('set-note', (gameId, text) => {
    if (!ctx.games.get(gameId)) throw new Error('Unknown game'); // only trust ids the app scanned
    const notes = readNotes();
    const clean = typeof text === 'string' ? text.trim().slice(0, 40) : '';
    if (clean) notes[gameId] = clean;
    else delete notes[gameId];
    ctx.storage.set('notes', notes);
    return notes;
  });

  ctx.on('games-scanned', (games) => ctx.log.info(`${games.length} games scanned`));
}

function deactivate() {
  // Stop timers, child processes, sockets and watchers you started here.
  ctx = null;
}

module.exports = { activate, deactivate };
