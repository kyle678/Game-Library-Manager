// ===================================
// Steam Library, main side: adds Steam as a store (ctx.stores), so owned games
// that aren't installed show in the library.
//
// The list comes from Steam's own files (steam-files.js): no sign-in, nothing
// sent anywhere. The only network use is downloading covers from Steam's image
// server for games Steam has no cover of on this PC.
//
// Storage:
//   settings: { family, tests }  (also show the family's games; test servers and betas)
// ===================================
const fs = require('fs');
const path = require('path');
const { readSteam, waitingUpdates, begunUpdates, unfinishedInstalls } = require('./steam-files');
const { SteamDownloads } = require('./downloads');
const { ownedGames, artworkUrls } = require('./owned');
const { ImageStore } = require('../_stores/images');

const LOCAL_ART = { cover: ['library_600x900.jpg', 'library_capsule.jpg'], hero: ['library_hero.jpg'] };

let ctx = null;
let images = null;
let downloads = null;
let steam = null; // the last read
let status = null; // what the settings section shows

function readSettings() {
  const s = ctx.storage.get('settings', {}) || {};
  return { family: s.family === true, tests: s.tests === true };
}

async function games() {
  try {
    steam = await readSteam();
    if (!steam) throw new Error("Steam isn't installed on this PC.");
    const result = ownedGames(steam, readSettings());
    status = {
      error: null,
      own: result.games.filter(g => g.access === 'own').length,
      family: result.games.filter(g => g.access === 'family').length,
      leftOut: result.leftOut,
    };
    return result.games;
  } catch (err) {
    status = { error: err.message };
    throw err;
  } finally {
    if (ctx) ctx.ipc.send('status', status);
  }
}

/** Artwork Steam already has on this PC: librarycache/<app>/[<hash>/]<file>. */
async function localImage(ref, kind) {
  const dir = path.join(steam.steamDir, 'appcache', 'librarycache', ref);
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
  const dirs = [dir, ...entries.filter(e => e.isDirectory()).map(e => path.join(dir, e.name))];
  for (const name of LOCAL_ART[kind]) {
    for (const d of dirs) if (fs.existsSync(path.join(d, name))) return path.join(d, name);
  }
  return null;
}

async function image(ref, kind) {
  if (!steam || !/^\d+$/.test(ref)) return null;
  const local = await localImage(ref, kind);
  if (local) return local;
  for (const url of artworkUrls(ref, steam.apps.get(Number(ref)), kind)) {
    const file = await images.get(url);
    if (file) return file;
  }
  return null;
}

const link = action => ref => (/^\d+$/.test(ref) ? `steam://${action}/${ref}` : null);

function activate(context) {
  ctx = context;
  images = new ImageStore(() => path.join(ctx.dataPath, 'images'), host => host === 'shared.steamstatic.com');
  ctx.ipc.handle('get', () => ({ settings: readSettings(), status }));
  ctx.ipc.handle('set-settings', (patch) => {
    const settings = readSettings();
    for (const key of Object.keys(settings)) if (patch && typeof patch[key] === 'boolean') settings[key] = patch[key];
    ctx.storage.set('settings', settings);
    ctx.stores.refresh();
    return settings;
  });
  downloads = new SteamDownloads();
  ctx.stores.register({
    id: 'steam', label: 'Steam', games, image, installUrl: link('install'), uninstallUrl: link('uninstall'),
    // Steam has no link that starts an update; this is the game's own page, with its Update button.
    updateUrl: link('nav/games/details'),
    updates: async () => (steam ? waitingUpdates(steam.steamDir) : []),
    downloading: async () => (steam ? [...await unfinishedInstalls(steam.steamDir), ...await begunUpdates(steam.steamDir)] : []),
    progress: async (ref, since, resumed) => (steam ? downloads.progress(steam.steamDir, ref, since, resumed) : null),
    app: { program: 'steam.exe', quitUrl: 'steam://exit' },
    busy: async () => Boolean(steam) && downloads.busy(steam.steamDir),
    // The game has an agreement, which Steam shows in its big window after the small one.
    asks: ref => Boolean(steam && steam.apps.get(Number(ref)) && steam.apps.get(Number(ref)).eulas),
    // Steam asks in a small window of its own. Closing the big one leaves Steam running in the tray.
    window: { process: 'steamwebhelper', title: 'Steam', dialogs: true },
  });
}

function deactivate() {
  images.cancelAll();
  if (downloads) downloads.stop();
  downloads = null;
  ctx = null;
  steam = null;
  status = null;
}

module.exports = { activate, deactivate };
