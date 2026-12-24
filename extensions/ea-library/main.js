// ===================================
// EA Library, main side: adds the EA app as a store (ctx.stores), so owned
// games that aren't installed show in the library.
//
// The list comes from the EA app's own log (ea-files.js): no sign-in. EA's
// public catalog is asked for names, genres and covers (catalog.js).
//
// Storage:
//   known: [{ slug, offerId }]   the last list, for when the log was cleared
//   details: { slug: { name, genres, cover, hero, size } }   size: the disk space it asks for
//   sizes: { offerId: bytes }   as downloaded
// ===================================
const path = require('path');
const { readLog, installedGames, nameOf, SLUG, OFFER } = require('./ea-files');
const { askCatalog } = require('./catalog');
const { EaDownloads } = require('./downloads');
const { nameKey } = require('../_stores/names');
const { ImageStore } = require('../_stores/images');

let ctx = null;
let images = null;
let downloads = null;
let stopping = null;
let status = null; // what the settings section shows

function known() {
  const list = ctx.storage.get('known', []);
  return Array.isArray(list) ? list.filter(g => g && SLUG.test(g.slug) && OFFER.test(g.offerId)) : [];
}

const details = () => { const d = ctx.storage.get('details', {}); return d && typeof d === 'object' ? d : {}; };

async function games() {
  const mine = ctx;
  try {
    const [read, installed] = await Promise.all([readLog(), installedGames()]);
    if (ctx !== mine) return [];
    if (read && read.length > 0) ctx.storage.set('known', read);
    const list = read && read.length > 0 ? read : known();
    if (list.length === 0) throw new Error("The EA app hasn't listed your games on this PC yet. Open it, sign in, and rescan.");

    let have = details();
    const missing = list.map(g => g.slug).filter(s => !Object.hasOwn(have, s) || have[s].size === undefined);
    if (missing.length > 0) {
      const found = await askCatalog(missing, stopping.signal).catch((err) => { mine.log.warn('EA catalog:', err.message); return {}; });
      if (ctx !== mine) return [];
      have = { ...have, ...found };
      ctx.storage.set('details', have);
    }
    // By folder name too: signs like ™ don't always survive in the registry's names.
    const folders = new Map(installed.flatMap(g => [[nameKey(path.basename(g.dir)), g.dir], [nameKey(g.name), g.dir]]));
    const sizes = ctx.storage.get('sizes', {});
    const result = list.map(({ slug, offerId }) => {
      const d = Object.hasOwn(have, slug) ? have[slug] : { name: nameOf(slug), genres: [] };
      const installDir = folders.get(nameKey(d.name)) || folders.get(nameKey(nameOf(slug))) || null;
      return { ref: offerId, name: d.name, genres: d.genres, installed: Boolean(installDir), installDir, size: sizes[offerId] || d.size || null, sizeIsEstimate: !sizes[offerId] };
    });
    status = { error: null, own: result.length };
    return result;
  } catch (err) {
    status = { error: err.message };
    throw err;
  } finally {
    if (ctx) ctx.ipc.send('status', status);
  }
}

async function image(ref, kind) {
  const game = known().find(g => g.offerId === ref);
  const d = game && details()[game.slug];
  return d && d[kind] ? images.get(d[kind]) : null;
}

function activate(context) {
  ctx = context;
  stopping = new AbortController();
  images = new ImageStore(() => path.join(context.dataPath, 'images'), host => host === 'app-images.ea.com');
  downloads = new EaDownloads();
  ctx.ipc.handle('get', () => ({ status }));
  ctx.stores.register({
    id: 'ea', label: 'EA', games, image,
    // The game's own page. A game/launch link only says that it isn't installed.
    installUrl: ref => `origin2://store/open?contextType=OFFER&id=${encodeURIComponent(ref)}`,
    downloading: async () => {
      const going = new Set(await downloads.going());
      return known().filter(g => going.has(g.slug)).map(g => g.offerId);
    },
    progress: async (ref, since) => {
      const game = known().find(g => g.offerId === ref);
      if (!game) return null;
      const now = await downloads.progress(game, since);
      // The real size, better than the disk space it asks for.
      const sizes = ctx && now && now.total ? ctx.storage.get('sizes', {}) : null;
      if (sizes && !(Math.abs((sizes[ref] || 0) - now.total) < now.total / 100)) ctx.storage.set('sizes', { ...sizes, [ref]: now.total });
      return now;
    },
    app: { program: 'EADesktop.exe' },
    busy: () => downloads.busy(),
    window: { process: 'EADesktop', title: 'EA', closes: 'minimize' },
  });
}

function deactivate() {
  stopping.abort();
  images.cancelAll();
  downloads.stop();
  ctx = null;
  status = null;
}

module.exports = { activate, deactivate };
