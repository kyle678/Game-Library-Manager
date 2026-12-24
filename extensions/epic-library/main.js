// ===================================
// Epic Library, main side: adds the Epic Games Store as a store (ctx.stores),
// so owned games that aren't installed show in the library.
//
// The list comes from the Epic Games Launcher's own files (epic-files.js): no
// sign-in, nothing sent anywhere. The only network use is downloading covers
// from Epic's image servers.
//
// Storage:
//   settings: { tests }  (also show test servers and betas)
// ===================================
const path = require('path');
const { readEpic, waitingUpdates, ownedGames, pictureUrl } = require('./epic-files');
const { EpicDownloads, closesToTray } = require('./downloads');
const { ImageStore } = require('../_stores/images');

let ctx = null;
let images = null;
let downloads = null;
let epic = null; // the last read
let status = null; // what the settings section shows

function readSettings() {
  const s = ctx.storage.get('settings', {}) || {};
  return { tests: s.tests === true };
}

async function games() {
  try {
    epic = await readEpic();
    if (!epic) throw new Error("The Epic Games Launcher (the version from late 2026 or newer) isn't on this PC, or hasn't been opened yet.");
    const result = ownedGames(epic, readSettings());
    status = { error: null, own: result.games.length, leftOut: result.leftOut };
    return result.games;
  } catch (err) {
    status = { error: err.message };
    throw err;
  } finally {
    if (ctx) ctx.ipc.send('status', status);
  }
}

async function image(ref, kind) {
  const url = epic && pictureUrl(epic.catalog.get(ref.split(':')[1]), kind);
  return url ? images.get(url) : null;
}

const link = action => ref => `com.epicgames.launcher://apps/${encodeURIComponent(ref)}?action=${action}`;

/**
 * The game in the launcher's library, with its Update button: Epic has no link that starts an
 * update. Not an apps/ link: without an action it understands, the launcher starts the game.
 */
function updateUrl(ref) {
  const [namespace, item] = ref.split(':').map(encodeURIComponent);
  return `com.epicgames.launcher://library?sandboxId=${namespace}&catalogItemId=${item}`;
}

function activate(context) {
  ctx = context;
  images = new ImageStore(() => path.join(ctx.dataPath, 'images'), host => host.endsWith('.epicgames.com'));
  ctx.ipc.handle('get', () => ({ settings: readSettings(), status }));
  ctx.ipc.handle('set-settings', (patch) => {
    const settings = readSettings();
    if (patch && typeof patch.tests === 'boolean') settings.tests = patch.tests;
    ctx.storage.set('settings', settings);
    ctx.stores.refresh();
    return settings;
  });
  downloads = new EpicDownloads();
  ctx.stores.register({
    id: 'epic', label: 'Epic', games, image, installUrl: link('install'), uninstallUrl: link('uninstall'), updateUrl, updates: () => waitingUpdates(),
    downloading: () => downloads.going(),
    progress: (ref, since, resumed) => downloads.progress(ref, since, resumed),
    // Epic asks in its main window. Closed once the install is accepted, if closing only hides it.
    window: async () => ({ process: 'EpicGamesLauncher', title: 'Epic Games Launcher', closes: await closesToTray() }),
  });
}

function deactivate() {
  images.cancelAll();
  if (downloads) downloads.stop();
  downloads = null;
  ctx = null;
  epic = null;
  status = null;
}

module.exports = { activate, deactivate };
