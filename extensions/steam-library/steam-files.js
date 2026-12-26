// ===================================
// Steam Library: reads Steam's own files on this PC. No network, no sign-in,
// and nothing is ever written to Steam's folder.
//
//   config/loginusers.vdf                     which account signed in last
//   userdata/<account>/config/licensecache    its licenses, each with its owner: the
//                                             account itself, or a Steam family member
//   appcache/packageinfo.vdf                  license (package) -> apps
//   appcache/appinfo/ (or appinfo.vdf)        app -> name, type, genres, artwork
//                                             (read by the app's src/steam-appinfo.js)
//   steamapps/libraryfolders.vdf, *.acf       what is installed, and where
//
// None of these formats is documented by Valve. Every reader checks what it
// finds and throws a SteamFilesError with a plain message when it doesn't fit,
// so a Steam update shows an explanation, never a wrong list.
// ===================================
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const { execFile } = require('child_process');
const { readAppInfo, readKV } = require('../../src/steam-appinfo');

class SteamFilesError extends Error {}

const PACKAGEINFO_V27 = 0x06565527;
const PACKAGEINFO_V28 = 0x06565528;

// License flags (Steam's ELicenseFlags) that mean the license can't be used:
// pending, expired, cancelled by the user, by Steam, or locked.
const DEAD_LICENSE = 4 | 8 | 16 | 32 | 1024 | 2048;

// -----------------------------------------------------------------
// Text and package files
// -----------------------------------------------------------------

/** Parse a text .vdf/.acf file into nested objects. Keys are lowercased. */
function parseVdf(text) {
  const root = {};
  const stack = [root];
  let key = null;
  const re = /"((?:[^"\\]|\\.)*)"|([{}])/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const top = stack[stack.length - 1];
    if (m[2] === '{') {
      if (key === null) throw new SteamFilesError('A Steam settings file could not be read');
      const child = {};
      top[key] = child;
      stack.push(child);
      key = null;
    } else if (m[2] === '}') {
      if (stack.length > 1) stack.pop();
      key = null;
    } else {
      const value = m[1].replace(/\\(.)/g, '$1');
      if (key === null) key = value.toLowerCase();
      else {
        top[key] = value;
        key = null;
      }
    }
  }
  return root;
}

/** appcache/packageinfo.vdf: Map of package id -> app ids. */
function parsePackages(buf) {
  const magic = buf.length > 8 ? buf.readUInt32LE(0) : 0;
  if (magic !== PACKAGEINFO_V27 && magic !== PACKAGEINFO_V28) throw new SteamFilesError('Steam changed how it stores its package list');
  // id, 20-byte hash, change number, and from v28 an access token.
  const header = magic === PACKAGEINFO_V28 ? 36 : 28;
  const packages = new Map();
  let o = 8;
  while (o + 4 <= buf.length) {
    const id = buf.readUInt32LE(o);
    if (id === 0xffffffff) break;
    const [kv, next] = readKV(buf, o + header, buf.length, null);
    const body = Object.values(kv)[0];
    packages.set(id, body && body.appids ? Object.values(body.appids).filter(Number.isInteger) : []);
    o = next;
  }
  return packages;
}

// -----------------------------------------------------------------
// licensecache
// -----------------------------------------------------------------

/** Valve's UniformRandomStream (Source SDK), which Steam uses to scramble the file. */
class UniformRandomStream {
  constructor(seed) {
    this.idum = seed < 0 ? seed : -seed;
    this.iy = 0;
    this.iv = [];
  }

  _step() {
    const k = Math.trunc(this.idum / 127773);
    this.idum = 16807 * (this.idum - k * 127773) - 2836 * k;
    if (this.idum < 0) this.idum += 2147483647;
  }

  _next() {
    if (this.idum <= 0 || !this.iy) {
      this.idum = -this.idum < 1 ? 1 : -this.idum;
      for (let j = 39; j >= 0; j--) {
        this._step();
        if (j < 32) this.iv[j] = this.idum;
      }
      this.iy = this.iv[0];
    }
    this._step();
    const j = Math.trunc(this.iy / 67108864);
    this.iy = this.iv[j];
    this.iv[j] = this.idum;
    return this.iy;
  }

  int(low, high) {
    const range = high - low + 1;
    const max = 0x7fffffff - (0x80000000 % range);
    let n;
    do n = this._next(); while (n > max);
    return low + (n % range);
  }
}

/** Protobuf fields of a message: [[number, value]] (BigInt, Buffer or number). */
function protobufFields(buf) {
  const bad = () => new SteamFilesError('Steam changed how it stores your licenses');
  const fields = [];
  let o = 0;
  const varint = () => {
    let result = 0n;
    for (let shift = 0n; shift < 70n; shift += 7n) {
      if (o >= buf.length) throw bad();
      const byte = buf[o++];
      result |= BigInt(byte & 127) << shift;
      if (byte < 128) return result;
    }
    throw bad();
  };
  while (o < buf.length) {
    const tag = Number(varint());
    const wire = tag & 7;
    let value;
    if (wire === 0) value = varint();
    else {
      const size = wire === 1 ? 8 : wire === 5 ? 4 : wire === 2 ? Number(varint()) : -1;
      if (size < 0 || o + size > buf.length) throw bad();
      value = buf.subarray(o, o + size);
      o += size;
    }
    fields.push([tag >> 3, value]);
  }
  return fields;
}

/**
 * userdata/<account>/config/licensecache: Steam's license list message
 * (CMsgClientLicenseList) scrambled with a stream seeded by the account id,
 * then a 4-byte checksum. Returns [{ packageId, created, flags, ownerId }].
 */
function parseLicenses(raw, accountId) {
  const stream = new UniformRandomStream(accountId | 0);
  const buf = Buffer.alloc(raw.length);
  for (let i = 0; i < raw.length; i++) buf[i] = raw[i] ^ stream.int(32, 126);
  const licenses = [];
  for (const [number, value] of protobufFields(buf.subarray(0, Math.max(0, buf.length - 4)))) {
    if (number !== 2 || !Buffer.isBuffer(value)) continue;
    const f = new Map(protobufFields(value));
    const num = (n) => (typeof f.get(n) === 'bigint' ? Number(f.get(n)) : 0);
    const created = f.get(2);
    licenses.push({ packageId: num(1), created: Buffer.isBuffer(created) && created.length === 4 ? created.readUInt32LE(0) : 0, flags: num(7), ownerId: num(12) });
  }
  // The account's own licenses always include some (package 0 at least): none means the file isn't what we think.
  if (!licenses.some(l => l.ownerId === accountId)) throw new SteamFilesError('Steam changed how it stores your licenses');
  return licenses;
}

// -----------------------------------------------------------------
// Finding and reading the files
// -----------------------------------------------------------------

function registryValue(key, name) {
  return new Promise((resolve) => {
    execFile('reg', ['query', key, '/v', name], { windowsHide: true }, (err, stdout) => {
      const m = err ? null : /REG_SZ\s+(.+?)\s*$/m.exec(stdout);
      resolve(m ? m[1] : null);
    });
  });
}

/** Steam's own folder, or null when Steam isn't installed. */
async function findSteam() {
  const found = await registryValue('HKCU\\Software\\Valve\\Steam', 'SteamPath');
  for (const dir of [found, 'C:\\Program Files (x86)\\Steam', 'C:\\Program Files\\Steam']) {
    if (dir && fs.existsSync(path.join(dir, 'appcache'))) return path.resolve(dir);
  }
  return null;
}

/** The account that signed in to Steam last (its 32-bit id), or null. */
async function currentAccount(steamDir) {
  const text = await fsp.readFile(path.join(steamDir, 'config', 'loginusers.vdf'), 'utf8').catch(() => '');
  const users = Object.entries(parseVdf(text).users || {}).filter(([id]) => /^7656\d{13}$/.test(id));
  if (users.length === 0) return null;
  const [id] = users.find(([, u]) => u.mostrecent === '1') || users.sort((a, b) => Number(b[1].timestamp || 0) - Number(a[1].timestamp || 0))[0];
  return Number(BigInt(id) & 0xffffffffn);
}

/** Steam's library folders, its own first. */
async function libraryDirs(steamDir) {
  const text = await fsp.readFile(path.join(steamDir, 'steamapps', 'libraryfolders.vdf'), 'utf8').catch(() => '');
  const dirs = new Set([steamDir]);
  for (const entry of Object.values(parseVdf(text).libraryfolders || {})) if (entry && entry.path) dirs.add(path.resolve(entry.path));
  return dirs;
}

const UPDATE_STARTED = 1024; // stays until it has finished, also while it is paused

/** Installed (4), with an update to get (2), and not being uninstalled (2048). Steam may wait days with it. */
function needsUpdate(app) {
  return (Number(app.stateflags) & (2 | 4 | 2048)) === (2 | 4);
}

/**
 * What the manifest Steam keeps of an app says of its download: { state, total } (bytes to
 * download), or null when Steam has no manifest of it. How far it is isn't kept up to date there.
 */
function downloadOf(manifestText) {
  const app = parseVdf(manifestText).appstate;
  if (!app || !app.appid) return null;
  const flags = Number(app.stateflags) || 0;
  if (flags === 4) return { state: 'installed' };
  const total = Number(app.bytestodownload) || 0;
  // Also while the update downloads: the log tells how it is doing.
  if (needsUpdate(app)) return { state: 'outdated', ...(flags & UPDATE_STARTED ? { begun: true, total } : {}) };
  if (flags & 0x200) return { state: 'paused', total }; // 512: update paused
  if (total === 0) return { state: 'queued' };
  return { state: 'downloading', total };
}

async function downloadProgress(steamDir, appId) {
  for (const dir of await libraryDirs(steamDir)) {
    const text = await fsp.readFile(path.join(dir, 'steamapps', `appmanifest_${appId}.acf`), 'utf8').catch(() => null);
    const progress = text && downloadOf(text);
    if (progress) return progress;
  }
  return null;
}

/** What Steam's manifests say of every app on this PC: [{ app, steamapps }]. */
async function readManifests(steamDir) {
  const manifests = [];
  for (const dir of await libraryDirs(steamDir)) {
    const steamapps = path.join(dir, 'steamapps');
    for (const file of await fsp.readdir(steamapps).catch(() => [])) {
      if (!/^appmanifest_\d+\.acf$/i.test(file)) continue;
      const app = parseVdf(await fsp.readFile(path.join(steamapps, file), 'utf8').catch(() => '')).appstate;
      if (app) manifests.push({ app, steamapps });
    }
  }
  return manifests;
}

/** Installed apps: Map of app id -> { dir, name }. */
async function installedApps(steamDir) {
  const apps = new Map();
  for (const { app, steamapps } of await readManifests(steamDir)) {
    // StateFlags 4: fully installed. Anything else is still downloading or being removed.
    if (!app.installdir || !(Number(app.stateflags) & 4)) continue;
    apps.set(Number(app.appid), { dir: path.join(steamapps, 'common', app.installdir), name: app.name || '' });
  }
  return apps;
}

/** The ids of installed apps whose update has been begun, paused ones too. */
async function begunUpdates(steamDir) {
  return (await readManifests(steamDir)).filter(({ app }) => app.appid && needsUpdate(app) && Number(app.stateflags) & UPDATE_STARTED).map(({ app }) => String(app.appid));
}

/** The ids of installed apps with an update waiting. */
async function waitingUpdates(steamDir) {
  return (await readManifests(steamDir)).filter(({ app }) => app.appid && needsUpdate(app)).map(({ app }) => String(app.appid));
}

/** The ids of apps being installed: downloading, paused or waiting, not being uninstalled. */
async function unfinishedInstalls(steamDir) {
  return (await readManifests(steamDir)).filter(({ app }) => app.appid && !(Number(app.stateflags) & (4 | 2048))).map(({ app }) => String(app.appid));
}

async function readCache(file, what) {
  try {
    return await fsp.readFile(file);
  } catch {
    throw new SteamFilesError(`${what} isn't on this PC yet. Open Steam, sign in, and rescan.`);
  }
}

/** App id -> name, type, genres, artwork. Tried twice: Steam may be replacing the files right now. */
async function appDetails(steamDir, wanted, retry = true) {
  let apps = null;
  let error = null;
  try {
    apps = await readAppInfo(path.join(steamDir, 'appcache'), wanted);
  } catch (err) {
    error = err;
  }
  if (apps && apps.size > 0) return new Map([...apps].map(([id, common]) => [Number(id), common]));
  if (retry) {
    await new Promise(resolve => setTimeout(resolve, 1500));
    return appDetails(steamDir, wanted, false);
  }
  if (error) throw new SteamFilesError(`Steam changed how it stores its game details (${error.message})`);
  throw new SteamFilesError("Steam's list of games isn't on this PC yet. Open Steam, sign in, and rescan.");
}

/**
 * Everything the extension needs, in one read:
 * { steamDir, accountId, licenses, packages, apps, installed }, or null when Steam isn't installed.
 */
async function readSteam(steamDir) {
  const dir = steamDir || await findSteam();
  if (!dir) return null;
  const accountId = await currentAccount(dir);
  if (!accountId) throw new SteamFilesError('Nobody is signed in to Steam on this PC. Open Steam, sign in, and rescan.');
  const licenses = parseLicenses(await readCache(path.join(dir, 'userdata', String(accountId), 'config', 'licensecache'), 'Your Steam license list'), accountId);
  const packages = parsePackages(await readCache(path.join(dir, 'appcache', 'packageinfo.vdf'), 'Steam\'s package list'));
  const wanted = new Set();
  for (const { packageId } of licenses) for (const app of packages.get(packageId) || []) wanted.add(app);
  const apps = await appDetails(dir, wanted);
  return { steamDir: dir, accountId, licenses, packages, apps, installed: await installedApps(dir) };
}

module.exports = { SteamFilesError, DEAD_LICENSE, parseVdf, parsePackages, parseLicenses, protobufFields, UniformRandomStream, installedApps, waitingUpdates, begunUpdates, unfinishedInstalls, downloadOf, downloadProgress, currentAccount, readSteam };
