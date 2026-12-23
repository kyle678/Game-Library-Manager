// ===================================
// Epic Library: reads the Epic Games Launcher's own files on this PC. No
// network, no sign-in, nothing is written there, and its sign-in files (auth\)
// are never opened.
//
// Epic's rewritten launcher (late 2026) keeps in %LOCALAPPDATA%\com.epicgames.eglv2:
//   cache/prod/account/<account>/library-cache.json  what the account owns
//   cache/prod/catalog-cache.json                    each item's kind and pictures
//   installations.jsonl                              what is installed, as a log
//
// The formats aren't documented; what doesn't fit throws an EpicFilesError with a plain message.
// ===================================
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { isTestName } = require('../_stores/tests');

class EpicFilesError extends Error {}

const ID = /^[A-Za-z0-9._-]{1,120}$/;

function launcherDir() {
  return path.join(process.env.LOCALAPPDATA || '', 'com.epicgames.eglv2');
}

async function readJson(file) {
  let text;
  try {
    text = await fsp.readFile(file, 'utf8');
  } catch {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new EpicFilesError("Epic's list of games could not be read. Open the Epic Games Launcher, then rescan.");
  }
}

/** The library of the account used last (several people may sign in to one launcher). */
async function readLibrary(dir) {
  const accounts = path.join(dir, 'cache', 'prod', 'account');
  let newest = null;
  for (const name of await fsp.readdir(accounts).catch(() => [])) {
    const file = path.join(accounts, name, 'library-cache.json');
    const stat = await fsp.stat(file).catch(() => null);
    if (stat && (!newest || stat.mtimeMs > newest.at)) newest = { file, at: stat.mtimeMs };
  }
  const library = newest && await readJson(newest.file);
  if (!library) throw new EpicFilesError("Epic's list of your games isn't on this PC yet. Open the Epic Games Launcher (the version from late 2026 or newer), sign in, and rescan.");
  if (!Array.isArray(library.items)) throw new EpicFilesError('Epic changed how it stores your games');
  return library.items;
}

/** Installed copies: Map of artifact id -> folder. The log's last line about an installation counts. */
function parseInstallations(text) {
  const byId = new Map();
  for (const line of text.split('\n')) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue; // an empty or half-written line
    }
    if (entry && entry.installationId) byId.set(entry.installationId, entry);
  }
  const installed = new Map();
  for (const e of byId.values()) {
    if (!e.deleted && e.complete === true && !e.parentInstallationId && e.artifactId && typeof e.dir === 'string') installed.set(e.artifactId, path.resolve(e.dir));
  }
  return installed;
}

/** { items, catalog: Map item id -> catalog item, installed }, or null when the launcher isn't there. */
async function readEpic(dir = launcherDir()) {
  if (!fs.existsSync(dir)) return null;
  const items = await readLibrary(dir);
  const cache = await readJson(path.join(dir, 'cache', 'prod', 'catalog-cache.json'));
  const catalog = new Map();
  for (const entry of Object.values((cache && cache.items) || {})) if (entry && entry.item && entry.item.id) catalog.set(entry.item.id, entry.item);
  const installed = parseInstallations(await fsp.readFile(path.join(dir, 'installations.jsonl'), 'utf8').catch(() => ''));
  return { items, catalog, installed };
}

/**
 * The games to show, and what was left out and why.
 * A game's ref is Epic's "<namespace>:<item>:<artifact>", as its launcher links take.
 */
function ownedGames({ items, catalog, installed }, settings) {
  const games = [];
  const leftOut = { tests: [], software: [], unknown: [] };
  const seen = new Set();
  for (const item of items) {
    const { namespaceId, itemId, appName } = item.appId || {};
    if (item.owned === false || ![namespaceId, itemId, appName].every(v => typeof v === 'string' && ID.test(v)) || seen.has(appName)) continue;
    seen.add(appName);
    const details = catalog.get(itemId);
    const name = String(item.title || (details && details.title) || '').trim();
    if (!name) continue;
    const dir = installed.get(appName) || null;
    if (!details && !dir) {
      leftOut.unknown.push(name); // Epic hasn't said yet whether it is a game
      continue;
    }
    const kinds = details ? (details.categories || []).map(c => c && c.path) : ['games'];
    if ((details && details.mainGameItem) || kinds.some(k => /^(addons|digitalextras)\b/.test(k))) continue; // add-ons
    if (!kinds.includes('games')) {
      leftOut.software.push(name);
      continue;
    }
    if (!dir && !settings.tests && isTestName(name)) {
      leftOut.tests.push(name);
      continue;
    }
    const genres = (item.tags || []).filter(t => t && t.groupName === 'genre' && typeof t.name === 'string').map(t => t.name);
    games.push({ ref: `${namespaceId}:${itemId}:${appName}`, name, genres, access: 'own', installed: Boolean(dir), installDir: dir });
  }
  for (const list of Object.values(leftOut)) list.sort((a, b) => a.localeCompare(b));
  return { games, leftOut };
}

const PICTURES = { cover: ['DieselGameBoxTall', 'OfferImageTall'], hero: ['DieselGameBox', 'OfferImageWide'] };

/** The address of a game's cover or banner on Epic's image server, or null. */
function pictureUrl(details, kind) {
  for (const type of PICTURES[kind]) {
    const picture = ((details && details.keyImages) || []).find(i => i && i.type === type && typeof i.url === 'string');
    if (!picture) continue;
    try {
      const url = new URL(picture.url);
      url.search = kind === 'cover' ? '?h=900&w=600&resize=1' : '?h=720&w=1280&resize=1';
      return url.href;
    } catch {
      // not an address
    }
  }
  return null;
}

module.exports = { EpicFilesError, readEpic, parseInstallations, ownedGames, pictureUrl };
