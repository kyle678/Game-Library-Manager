/**
 * What the EA app leaves readable on this PC. Its own list of games is encrypted and left
 * alone; its log names the games of the signed-in account each time the app starts:
 *
 *   InstallStore::updateInfos() called with [14] infos.
 *   IS update: set installInfo for softwareId=[…] baseSlug=[battlefield-1] installedStatus=[NotInstalled]
 *   offerId=[Origin.OFR.50.…] slug=[battlefield-1]          (also for add-ons)
 *
 * baseSlug is the game itself, also for its add-ons. A full list names as many as it says; later
 * ones, when something changes, say the same number but name only what changed.
 *
 * Installed games are in the registry, some under their publisher's name, but all among
 * Windows' installed programs, with EA's own uninstaller.
 */
const fs = require('fs');
const path = require('path');
const readline = require('readline');
const { execFile } = require('child_process');

const fsp = fs.promises;
const LOG = () => path.join(process.env.LOCALAPPDATA || '', 'Electronic Arts', 'EA Desktop', 'Logs', 'EADesktopVerbose.log');
const SLUG = /^[a-z0-9][a-z0-9-]{0,99}$/;
const OFFER = /^[\w.:-]{3,64}$/;
const PROGRAMS = ['HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall', 'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'];
const KEYS = ['HKLM\\SOFTWARE\\EA Games', 'HKLM\\SOFTWARE\\WOW6432Node\\EA Games', 'HKLM\\SOFTWARE\\WOW6432Node\\Origin Games'];

/** Follows the log's lines. games(): the last full list in them, [{ slug, offerId }], or null. */
class LogReader {
  constructor() {
    this.offers = new Map(); // slug -> offer id
    this.slugs = null;
    this.batch = { size: 0, named: 0, slugs: new Set() };
  }

  line(text) {
    const batch = /InstallStore::updateInfos\(\) called with \[(\d+)\] infos/.exec(text);
    if (batch) {
      this.batch = { size: Number(batch[1]), named: 0, slugs: new Set() };
      return;
    }
    const base = /\bbaseSlug=\[([^\]]*)\]/.exec(text);
    if (base) {
      this.batch.named++;
      if (SLUG.test(base[1])) this.batch.slugs.add(base[1]);
      if (this.batch.named === this.batch.size) this.slugs = this.batch.slugs;
      else if (this.slugs && SLUG.test(base[1]) && this.batch.named < this.batch.size) this.slugs.add(base[1]); // a change, or a full list under way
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

/** `reg query <installed programs> /s` as [{ name, dir }], those the EA app installed. */
function parsePrograms(text) {
  const games = [];
  for (const block of String(text).split(/\r?\n(?=HKEY_)/)) {
    const value = name => (new RegExp(`^\\s+${name}\\s+REG_(?:EXPAND_)?SZ\\s+(.+?)\\s*$`, 'mi').exec(block) || [])[1];
    const [name, dir] = [value('DisplayName'), value('InstallLocation')];
    if (name && dir && /\\EAInstaller\\/i.test(value('UninstallString') || '')) games.push({ name, dir: dir.replace(/\\$/, '') });
  }
  return games;
}

async function installedGames() {
  const query = (key, parse) => new Promise((resolve) => {
    execFile('reg.exe', ['query', key, '/s'], { windowsHide: true, timeout: 5000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout) => resolve(err ? [] : parse(stdout)));
  });
  const found = await Promise.all([...KEYS.map(key => query(key, parseRegistry)), ...PROGRAMS.map(key => query(key, parsePrograms))]);
  return found.flat().filter(g => path.isAbsolute(g.dir) && fs.existsSync(g.dir));
}

/** 'star-wars-squadrons' as a name, until EA's catalog was asked. */
const nameOf = slug => slug.split('-').map(w => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');

module.exports = { LogReader, readLog, parseRegistry, parsePrograms, installedGames, nameOf, SLUG, OFFER };
