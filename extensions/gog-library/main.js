// ===================================
// GOG Library, main side: adds GOG as a store (ctx.stores), so owned games
// that aren't installed show in the library.
//
// The list comes from GOG Galaxy's own database (gog-files.js), read
// read-only: no sign-in. Covers come from GOG's image server (images.gog.com),
// kept in the extension's own data folder.
//
// Storage:
//   known: [{ ref, cover, hero }]   the last list, for image() when the database
//                             can't be read
// ===================================
const path = require('path');
const { readGog, ID } = require('./gog-files');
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
    const list = readGog();
    if (ctx !== mine) return [];
    ctx.storage.set('known', list.map(({ ref, cover, hero }) => ({ ref, cover, hero })));
    // An empty list is not an error. Games Galaxy has installed that aren't
    // owned (access 'none') aren't counted as the user's.
    status = { error: null, own: list.filter(g => g.access !== 'none').length };
    return list;
  } catch (err) {
    status = { error: err.message };
    if (err.detail) ctx.log.warn('gog:', err.detail);
    throw err;
  } finally {
    if (ctx) ctx.ipc.send('status', status);
  }
}

async function image(ref, kind) {
  const game = known().find(g => g.ref === ref);
  if (!game) return null;
  const url = kind === 'hero' ? game.hero : kind === 'cover' ? game.cover : null;
  return url ? images.get(url) : null;
}

function activate(context) {
  ctx = context;
  images = new ImageStore(() => path.join(context.dataPath, 'images'), host => host === 'images.gog.com');
  ctx.ipc.handle('get', () => ({ status }));
  ctx.stores.register({
    id: 'gog', label: 'GOG', games, image,
    // GOG Galaxy's install window, to choose the folder, language and so on: the
    // link gog.com itself uses. There's no link for uninstalling.
    installUrl: ref => `goggalaxy://installationscreen/${ref}`,
    // No busy: GOG Galaxy is left open, however the user leaves it. Nothing
    // about its downloads can be tested yet, so there's no progress,
    // downloading, updates or window handling either.
    app: { program: 'GalaxyClient.exe' },
  });
}

function deactivate() {
  images.cancelAll();
  images = null;
  ctx = null;
  status = null;
}

module.exports = { activate, deactivate };
