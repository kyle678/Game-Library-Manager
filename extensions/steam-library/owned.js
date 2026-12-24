// ===================================
// Steam Library: from Steam's files to the list of games to show, and what was
// left out and why.
// ===================================
const { DEAD_LICENSE } = require('./steam-files');
const { genresOf } = require('../../src/steam-appinfo');
const { isTestName } = require('../_stores/tests');

/**
 * @param {object} steam  readSteam()'s result
 * @param {{ family: boolean, tests: boolean }} settings what else to show
 * @returns {{ games: object[], leftOut: { family: string[], tests: string[], software: string[] } }}
 */
function ownedGames(steam, settings) {
  const own = new Set();
  const family = new Set();
  for (const { packageId, ownerId, flags } of steam.licenses) {
    if (flags & DEAD_LICENSE) continue;
    const to = ownerId === steam.accountId ? own : family;
    for (const app of steam.packages.get(packageId) || []) to.add(app);
  }

  const games = [];
  const leftOut = { family: [], tests: [], software: [] };
  for (const id of new Set([...own, ...family, ...steam.installed.keys()])) {
    const app = steam.apps.get(id);
    const copy = steam.installed.get(id);
    const name = (app && app.name) || (copy && copy.name);
    if (!name) continue;
    const access = own.has(id) ? 'own' : family.has(id) ? 'family' : 'none';
    const type = String((app && app.type) || '').toLowerCase();
    if (type === 'application') {
      if (access === 'own') leftOut.software.push(name);
      continue;
    }
    // What is installed is always listed: the scan has it too, and it says whose it is.
    if (!copy) {
      if (type !== 'game' && type !== 'beta') continue; // DLC, tools, soundtracks, demos…
      if (access === 'family' && !settings.family) {
        leftOut.family.push(name);
        continue;
      }
      if ((type === 'beta' || isTestName(name)) && !settings.tests) {
        leftOut.tests.push(name);
        continue;
      }
    } else if (type && type !== 'game' && type !== 'beta' && type !== 'demo') {
      continue; // Steam's own shared files
    }
    games.push({ ref: String(id), name, genres: genresOf(app), access, installed: Boolean(copy), installDir: copy ? copy.dir : null, size: (app && app.installSize) || null });
  }
  games.sort((a, b) => Number(a.ref) - Number(b.ref));
  for (const list of Object.values(leftOut)) list.sort((a, b) => a.localeCompare(b));
  return { games, leftOut };
}

/** The addresses of an app's artwork on Steam's image server, best first. */
function artworkUrls(id, app, kind) {
  const base = `https://shared.steamstatic.com/store_item_assets/steam/apps/${id}/`;
  const assets = (app && app.library_assets_full) || {};
  const english = (part) => {
    const image = assets[part] && assets[part].image;
    return image && (image.english || Object.values(image)[0]);
  };
  const files = kind === 'hero'
    ? [english('library_hero'), 'library_hero.jpg']
    : [english('library_capsule'), 'library_600x900.jpg'];
  const header = app && app.header_image;
  files.push(header && (typeof header === 'string' ? header : header.english || Object.values(header)[0]), 'header.jpg');
  return [...new Set(files.filter(f => typeof f === 'string' && /^[\w./-]+$/.test(f) && !f.includes('..')))].map(f => base + f);
}

module.exports = { ownedGames, artworkUrls };
