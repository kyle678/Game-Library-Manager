// ===================================
// Battle.net Library, main side: adds Battle.net as a store (ctx.stores), so
// owned games that aren't installed show in the library.
//
// Everything comes from Battle.net's own files (battlenet-files.js), artwork
// included: no sign-in and no network use.
//
// Storage:
//   settings: { free }   also show free games
//   known: the last list, for when Battle.net's logs were cleared
//   sizes: { uid: bytes }   what games need, as far as Battle.net worked it out
// ===================================
const fs = require('fs');
const path = require('path');
const { readBattleNet, readProducts, cacheFile, appDir, HASH } = require('./battlenet-files');
const { BattleNetDownloads, closesToTray, neededSpace, busy } = require('./downloads');
const { imageExt } = require('../_stores/images');

let ctx = null;
let downloads = null;
let status = null; // what the settings section shows

function readSettings() {
  const s = ctx.storage.get('settings', {}) || {};
  return { free: s.free !== false };
}

function known() {
  const list = ctx.storage.get('known', []);
  return Array.isArray(list) ? list.filter(g => g && typeof g.ref === 'string' && typeof g.name === 'string' && Array.isArray(g.uids)) : [];
}

async function games() {
  const mine = ctx;
  try {
    const [read, products, space] = await Promise.all([readBattleNet(), readProducts(), neededSpace()]);
    if (ctx !== mine) return [];
    const sizes = { ...ctx.storage.get('sizes', {}), ...Object.fromEntries(space) };
    if (space.size > 0) ctx.storage.set('sizes', sizes);
    if (read && read.length > 0) ctx.storage.set('known', read);
    const list = read && read.length > 0 ? read : known();
    if (list.length === 0) throw new Error("Battle.net hasn't listed your games on this PC yet. Open it, sign in, and rescan.");
    const result = list.map((g) => {
      const copies = g.uids.map(uid => products.get(uid)).filter(Boolean);
      const copy = copies.find(p => p.installed);
      const unfinished = !copy && copies.find(p => p.dir);
      return { ref: g.ref, name: g.name, genres: g.genres, installed: Boolean(copy), installDir: copy ? copy.dir : null, unfinishedDir: unfinished ? unfinished.dir : null, size: g.uids.map(uid => sizes[uid]).find(Boolean) || null, sizeIsEstimate: true, free: g.free };
    });
    const shown = result.filter(g => !g.free || g.installed || readSettings().free);
    status = { error: null, own: shown.length, free: result.filter(g => g.free).map(g => g.name) };
    return shown;
  } catch (err) {
    status = { error: err.message };
    throw err;
  } finally {
    if (ctx) ctx.ipc.send('status', status);
  }
}

/** Battle.net keeps its artwork in files without an extension: a copy with one is kept here. */
async function image(ref, kind) {
  const game = known().find(g => g.ref === ref);
  const hash = game && (kind === 'cover' ? game.cover : game.hero);
  if (!hash || !HASH.test(hash)) return null;
  const dir = path.join(ctx.dataPath, 'images');
  for (const ext of ['.jpg', '.png', '.webp']) if (fs.existsSync(path.join(dir, hash + ext))) return path.join(dir, hash + ext);
  const buf = await fs.promises.readFile(cacheFile(appDir(), hash)).catch(() => null);
  const ext = buf && imageExt(buf);
  if (!ext) return null;
  await fs.promises.mkdir(dir, { recursive: true });
  await fs.promises.writeFile(path.join(dir, hash + ext), buf);
  return path.join(dir, hash + ext);
}

/** Battle.net lists a product when its install starts, and marks it when it's done. */
async function progress(ref, since, resumed) {
  const game = known().find(g => g.ref === ref);
  const products = game && await readProducts().catch(() => null); // null: being written just now
  if (!products || !downloads) return null;
  const uid = game.uids.find(id => products.has(id));
  if (uid && products.get(uid).installed) return { state: 'installed', done: null, total: null };
  const noted = resumed ? null : await downloads.progress(uid || game.uids[0], since);
  if (uid && !noted) {
    // Already going when the user asked: only known as far as product.db has it.
    const { total, remaining } = products.get(uid);
    const earlier = await downloads.earlier(uid, since);
    if (resumed && earlier && (earlier.state === 'cancelled' || earlier.done !== null)) return earlier;
    const state = earlier && earlier.state !== 'cancelled' ? earlier.state : 'queued'; // cancelled: an earlier try
    return total > 0 && remaining <= total ? { state, done: total - remaining, total } : { state, done: null, total: earlier ? earlier.total : null };
  }
  if (uid) return noted;
  // The log is a few seconds ahead of the list: only what it says itself is a cancel.
  return noted && noted.state === 'cancelled' ? noted : null;
}

/** The games Battle.net has begun installing and not finished. */
async function downloading() {
  const products = await readProducts();
  return known().filter(g => g.uids.some(uid => products.has(uid)) && !g.uids.some(uid => products.has(uid) && products.get(uid).installed)).map(g => g.ref);
}

function activate(context) {
  ctx = context;
  downloads = new BattleNetDownloads();
  ctx.ipc.handle('get', () => ({ settings: readSettings(), status }));
  ctx.ipc.handle('set-settings', (patch) => {
    const settings = readSettings();
    if (patch && typeof patch.free === 'boolean') settings.free = patch.free;
    ctx.storage.set('settings', settings);
    ctx.stores.refresh();
    return settings;
  });
  ctx.stores.register({
    id: 'battlenet', label: 'Battle.net', games, image, progress, downloading,
    installUrl: ref => `battlenet://${encodeURIComponent(ref)}`, // the game's page, with its Install button
    app: { program: 'Battle.net.exe' },
    busy: () => busy(),
    window: async () => ({ process: 'Battle.net', title: 'Battle.net', closes: await closesToTray() || 'minimize' }),
  });
}

function deactivate() {
  downloads.stop();
  downloads = null;
  ctx = null;
  status = null;
}

module.exports = { activate, deactivate };
