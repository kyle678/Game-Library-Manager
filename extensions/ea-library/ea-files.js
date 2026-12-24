/**
 * What the EA app leaves readable on this PC. Its own list of games is encrypted and left
 * alone; its log names the games of the signed-in account each time the app starts:
 *
 *   InstallStore::updateInfos() called with [14] infos.
 *   IS update: set installInfo for softwareId=[…] baseSlug=[battlefield-1] installedStatus=[NotInstalled]
 *   offerId=[Origin.OFR.50.…] slug=[battlefield-1]          (also for add-ons)
 *
 * baseSlug is the game itself, also for its add-ons. Installed games are in the registry.
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { execFile } = require('child_process');

const fsp = fs.promises;
const LOG = () => path.join(process.env.LOCALAPPDATA || '', 'Electronic Arts', 'EA Desktop', 'Logs', 'EADesktopVerbose.log');
const SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;
const OFFER = /^[\w.:-]{3,64}$/;
const KEYS = ['HKLM\\SOFTWARE\\EA Games', 'HKLM\\SOFTWARE\\WOW6432Node\\EA Games', 'HKLM\\SOFTWARE\\WOW6432Node\\Origin Games'];

/** Follows the log's lines. games(): the last list in them, [{ slug, offerId }], or null. */
class LogReader {
  constructor() {
    this.offers = new Map(); // slug -> offer id
    this.slugs = null;
  }

  line(text) {
    const batch = /InstallStore::updateInfos\(\) called with \[(\d+)\] infos/.exec(text);
    if (batch) {
      if (Number(batch[1]) > 0) this.slugs = new Set(); // a new list; an empty one comes before sign-in
      return;
    }
    const base = /\bbaseSlug=\[([^\]]*)\]/.exec(text);
    if (base) {
      if (this.slugs && SLUG.test(base[1])) this.slugs.add(base[1]);
      return;
    }
    const offer = /\bofferId=\[([^\]]+)\] slug=\[([^\]]+)\]/.exec(text);
    if (offer && OFFER.test(offer[1]) && SLUG.test(offer[2])) this.offers.set(offer[2], offer[1]);
  }

  /** Without its offer id a game can't be opened in the EA app, so it's left out. */
  games() {
    return this.slugs && [...this.slugs].filter(s => this.offers.has(s)).map(slug => ({ slug, offerId: this.offers.get(slug) }));
  }
}

/** The games in the EA app's log, or null when there's no log or no list in it. */
async function readLog(file = LOG()) {
  if (!await fsp.stat(file).catch(() => null)) return null;
  const reader = new LogReader();
  const stream = fs.createReadStream(file, 'utf8');
  try {
    for await (const line of readline.createInterface({ input: stream, crlfDelay: Infinity })) reader.line(line);
  } finally {
    stream.destroy();
  }
  return reader.games();
}

/** `reg query <key> /s` as [{ name, dir }]. */
function parseRegistry(text) {
  const games = [];
  let name = null;
  for (const line of String(text).split(/\r?\n/)) {
    if (/^HKEY_/.test(line)) name = line.slice(line.lastIndexOf('\\') + 1);
    const dir = /^\s+(?:Install Dir|InstallDir)\s+REG_SZ\s+(.+?)\\?\s*$/i.exec(line);
    if (dir && name) games.push({ name, dir: dir[1] });
  }
  return games;
}

async function installedGames() {
  const found = await Promise.all(KEYS.map(key => new Promise((resolve) => {
    execFile('reg.exe', ['query', key, '/s'], { windowsHide: true, timeout: 5000 }, (err, stdout) => resolve(err ? [] : parseRegistry(stdout)));
  })));
  return found.flat().filter(g => path.isAbsolute(g.dir) && fs.existsSync(g.dir));
}

/** 'star-wars-squadrons' as a name, until EA's catalog was asked. */
const nameOf = slug => slug.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

module.exports = { LogReader, readLog, parseRegistry, installedGames, nameOf, SLUG, OFFER };
