// ===================================
// Store, main side: popular games on Steam and Epic with their prices. The page only gets
// what it shows; which address a game opens is decided here, from the list itself.
//
// Nothing about the user or their library is sent: games they own are marked on this PC.
// Storage: none. Kept in ctx.dataPath: list.json (the last answers) and images\ (covers).
// ===================================
const fs = require('fs');
const path = require('path');
const { app, shell } = require('electron');
const { Catalog, markOwned } = require('./catalog');
const { storePage } = require('./sources');
const { ImageStore } = require('../_stores/images');

const MAX_COVERS = 400;

let ctx = null;
let catalog = null;
let images = null;

function countryCode() {
  const code = app.getLocaleCountryCode();
  return /^[A-Z]{2}$/.test(code) ? code : 'US';
}

function view() {
  const { games, problems, updatedAt } = catalog.list();
  const marked = markOwned(games, ctx.games.list({ includeUninstalled: true }));
  return {
    problems,
    updatedAt,
    stale: catalog.stale,
    dollarsAreForeign: catalog.country !== 'US',
    games: marked.map(({ key, name, owned, freeUntil, cover, offers }) => ({
      key, name, owned, freeUntil, hasCover: Boolean(cover),
      offers: offers.map(({ store, free, price, amount, was, discount }) => ({ store, free, price, amount, was, discount })),
    })),
  };
}

const find = key => catalog.list().games.find(g => g.key === key);

async function cover(key) {
  const game = find(key);
  const file = game && game.cover ? await images.get(game.cover) : null;
  if (!file) return null;
  const type = { '.jpg': 'jpeg', '.png': 'png', '.webp': 'webp' }[path.extname(file)];
  return `data:image/${type};base64,${(await fs.promises.readFile(file)).toString('base64')}`;
}

async function open(key, store) {
  const game = find(key);
  const offer = game && game.offers.find(o => o.store === store);
  if (!offer) throw new Error('That game is no longer in the list.');
  await shell.openExternal(storePage(game, offer, Boolean(app.getApplicationNameForProtocol('steam://'))));
}

/** Covers of games that left the list: only the newest are kept. */
async function pruneCovers(dir) {
  const files = await fs.promises.readdir(dir).catch(() => []);
  if (files.length <= MAX_COVERS) return;
  const aged = await Promise.all(files.map(async (name) => {
    const file = path.join(dir, name);
    return { file, at: (await fs.promises.stat(file)).mtimeMs };
  }));
  aged.sort((a, b) => b.at - a.at);
  await Promise.all(aged.slice(MAX_COVERS / 2).map(f => fs.promises.unlink(f.file)));
}

function activate(context) {
  ctx = context;
  const dir = path.join(ctx.dataPath, 'images');
  catalog = new Catalog({ file: () => path.join(context.dataPath, 'list.json'), country: countryCode() });
  images = new ImageStore(() => dir, host => host.endsWith('.steamstatic.com') || host.endsWith('.epicgames.com'));
  ctx.ipc.handle('list', view);
  ctx.ipc.handle('refresh', async (byHand) => {
    const mine = catalog;
    await mine.refresh(byHand === true);
    if (mine !== catalog) throw new Error('Turned off');
    for (const p of catalog.list().problems) ctx.log.warn(`${p.label}: ${p.message}`);
    return view();
  });
  ctx.ipc.handle('cover', cover);
  ctx.ipc.handle('open', open);
  pruneCovers(dir).catch(err => context.log.warn('Could not clear old covers:', err.message));
}

function deactivate() {
  if (catalog) catalog.cancelAll();
  if (images) images.cancelAll();
  catalog = null;
  images = null;
  ctx = null;
}

module.exports = { activate, deactivate };
