// ===================================
// itch.io Library, main side: adds itch.io as a store (ctx.stores), so owned
// games that aren't installed show in the library.
//
// The list comes from the itch app's own database (itch-files.js), read
// read-only: no sign-in. Covers come from itch's image server (img.itch.zone),
// kept in the extension's own data folder.
//
// Storage:
//   known: [{ ref, cover }]   the last list, for image() when the database
//                             can't be read
// ===================================
const path = require('path');
const { readItch, ID } = require('./itch-files');
const { ImageStore } = require('../_stores/images');

let ctx = null;
let images = null;
let status = null; // what the settings section shows

function known() {
  const list = ctx.storage.get('known', []);
  return Array.isArray(list) ? list.filter(g => g && ID.test(String(g.ref))) : [];
}

async function games() {
  const mine = ctx;
  try {
    const list = readItch();
    if (ctx !== mine) return [];
    ctx.storage.set('known', list.map(({ ref, cover }) => ({ ref, cover })));
    status = { error: null, own: list.length }; // an empty list is not an error
    return list;
  } catch (err) {
    status = { error: err.message };
    if (err.detail) ctx.log.warn('itch:', err.detail);
    throw err;
  } finally {
    if (ctx) ctx.ipc.send('status', status);
  }
}

async function image(ref, kind) {
  if (kind !== 'cover') return null; // itch has no hero
  const game = known().find(g => g.ref === ref);
  return game && game.cover ? images.get(game.cover) : null;
}

function activate(context) {
  ctx = context;
  images = new ImageStore(() => path.join(context.dataPath, 'images'), host => host === 'img.itch.zone');
  ctx.ipc.handle('get', () => ({ status }));
  ctx.stores.register({
    id: 'itch', label: 'itch.io', games, image,
    // The game's install page in the itch app. There's no link for uninstalling.
    installUrl: ref => `itch://install?game_id=${encodeURIComponent(ref)}`,
    // No busy: the itch app is left open, however the user leaves it. Nothing
    // about its downloads can be tested yet, so there's no progress, downloading,
    // updates or window handling either.
    app: { program: 'itch.exe' },
  });
}

function deactivate() {
  images.cancelAll();
  images = null;
  ctx = null;
  status = null;
}

module.exports = { activate, deactivate };
