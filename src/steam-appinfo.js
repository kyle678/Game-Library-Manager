const fs = require('fs');
const fsp = fs.promises;
const path = require('path');

// Steam store genre ids, as stored in appinfo.vdf (common.genres)
const STEAM_GENRES = {
  1: 'Action',
  2: 'Strategy',
  3: 'RPG',
  4: 'Casual',
  9: 'Racing',
  18: 'Sports',
  23: 'Indie',
  25: 'Adventure',
  28: 'Simulation',
  29: 'Massively Multiplayer',
  37: 'Free to Play',
  70: 'Early Access',
};

// Steam's details of every app it knows, in <Steam>\appcache. Magic numbers by format version.
// The one file appinfo.vdf until December 2026, when a Steam update split it into appinfo\appinfo_00.vdf to _ff.vdf.
const V27 = 0x07564427;
const V28 = 0x07564428;
const V29 = 0x07564429;
const SHARD = 0x0756442a;

const cache = new Map(); // appcache folder -> { version, genres: Map<appid, string[]> }

/**
 * Binary KeyValues reader. Keys are inline C strings (v27/v28) or int32
 * indexes into the file's string table (v29).
 */
function readKV(buf, offset, end, strings) {
  const obj = {};
  let o = offset;
  while (o < end) {
    const type = buf[o++];
    if (type === 0x08) return [obj, o];

    let key;
    if (strings) {
      key = strings[buf.readInt32LE(o)];
      o += 4;
    } else {
      const zero = buf.indexOf(0, o);
      key = buf.toString('utf8', o, zero);
      o = zero + 1;
    }

    switch (type) {
      case 0x00: {
        const [child, next] = readKV(buf, o, end, strings);
        obj[key] = child;
        o = next;
        break;
      }
      case 0x01: {
        const zero = buf.indexOf(0, o);
        obj[key] = buf.toString('utf8', o, zero);
        o = zero + 1;
        break;
      }
      case 0x02: obj[key] = buf.readInt32LE(o); o += 4; break;
      case 0x03: obj[key] = buf.readFloatLE(o); o += 4; break;
      case 0x04: obj[key] = buf.readInt32LE(o); o += 4; break; // pointer
      case 0x06: obj[key] = buf.readUInt32LE(o); o += 4; break; // color
      case 0x07: obj[key] = buf.readBigUInt64LE(o).toString(); o += 8; break;
      case 0x0a: obj[key] = buf.readBigInt64LE(o).toString(); o += 8; break;
      default:
        throw new Error(`Unsupported KV type 0x${type.toString(16)} at ${o - 1}`);
    }
  }
  return [obj, o];
}

/** One appinfo.vdf (v27 to v29): adds the wanted apps' "common" sections to `apps`. */
function parseSingle(buf, wanted, apps) {
  const magic = buf.length > 16 ? buf.readUInt32LE(0) : 0;
  if (magic !== V27 && magic !== V28 && magic !== V29) throw new Error(`Unknown appinfo.vdf version 0x${magic.toString(16)}`);

  let offset = 8;
  let dataEnd = buf.length;
  let strings = null;

  if (magic === V29) {
    const tableOffset = Number(buf.readBigInt64LE(8));
    offset = 16;
    dataEnd = tableOffset;
    let p = tableOffset;
    const count = buf.readUInt32LE(p);
    p += 4;
    strings = new Array(count);
    for (let i = 0; i < count; i++) {
      const zero = buf.indexOf(0, p);
      strings[i] = buf.toString('utf8', p, zero);
      p = zero + 1;
    }
  }

  // Bytes between the size field and the KV data
  const headerSize = magic === V27 ? 40 : 60;

  while (offset + 8 <= dataEnd) {
    const appid = buf.readUInt32LE(offset);
    if (appid === 0) break;
    const entryEnd = offset + 8 + buf.readUInt32LE(offset + 4);
    if (wanted.has(String(appid))) addApp(apps, appid, buf, offset + 8 + headerSize, entryEnd, strings);
    offset = entryEnd;
  }
}

/**
 * One of the appinfo_XX.vdf files. Header (44 bytes): magic, universe, this file's number, number
 * of files, app count, then the sizes of the app table, key names (with their count before) and data.
 * App table entry: appid, offset and length of its data, length of the rest of the entry, the rest.
 * An app's data is a 20-byte checksum, then KeyValues whose keys are indexes into the key names.
 */
function parseShard(buf, wanted, apps) {
  const u32 = o => buf.readUInt32LE(o);
  if (buf.length < 44 || u32(0) !== SHARD) throw new Error('Unknown appinfo file version');
  const [count, tableSize, nameCount, namesSize, dataSize] = [16, 20, 24, 28, 32].map(u32);
  const names = 44 + tableSize;
  const data = names + namesSize;
  if (data + dataSize !== buf.length) throw new Error('Unexpected appinfo file layout');

  let strings = null; // read only when this file has a wanted app
  let o = 44;
  for (let i = 0; i < count; i++) {
    if (o + 16 > names) throw new Error('Unexpected appinfo file layout');
    const appid = u32(o);
    const start = data + u32(o + 4);
    const end = start + u32(o + 8);
    if (end > buf.length) throw new Error('Unexpected appinfo file layout');
    if (wanted.has(String(appid))) {
      if (!strings) {
        strings = buf.toString('utf8', names, data).split('\0');
        if (strings.length !== nameCount + 1) throw new Error('Unexpected appinfo file layout');
      }
      addApp(apps, appid, buf, start + 20, end, strings);
    }
    o += 16 + u32(o + 12);
  }
  if (o !== names) throw new Error('Unexpected appinfo file layout');
}

/**
 * What an app takes on disk when it's installed on Windows in English, without DLC: its depots'
 * sizes added up, or null. Within a few percent of what Steam installs.
 */
function installSizeOf(depots) {
  let total = 0;
  for (const [id, depot] of Object.entries(depots || {})) {
    if (!/^\d+$/.test(id) || !depot || typeof depot !== 'object') continue;
    if (depot.dlcappid || depot.depotfromapp || depot.sharedinstall) continue;
    const config = depot.config || {};
    if (config.oslist && !/windows/.test(config.oslist)) continue;
    if (config.language && config.language !== 'english') continue;
    if (String(config.osarch) === '32' || String(config.lowviolence) === '1') continue;
    const main = depot.manifests && depot.manifests.public;
    total += Number(main && typeof main === 'object' ? main.size : depot.maxsize) || 0;
  }
  return total > 0 ? total : null;
}

/** Read one app's KeyValues. An app that can't be read is left out. */
function addApp(apps, appid, buf, start, end, strings) {
  try {
    const [kv] = readKV(buf, start, end, strings);
    const info = kv.appinfo || {};
    const installSize = installSizeOf(info.depots);
    apps.set(String(appid), { ...info.common, ...(installSize ? { installSize } : {}) });
  } catch (err) {
    console.warn(`Could not read appinfo for ${appid}:`, err.message);
  }
}

/** Where Steam keeps its app details: { files, version }, or null when there are none. The newer layout first. */
async function findAppInfo(appcacheDir) {
  const dir = path.join(appcacheDir, 'appinfo');
  const shards = (await fsp.readdir(dir).catch(() => [])).filter(f => /^appinfo_[0-9a-f]{2}\.vdf$/i.test(f)).sort();
  const files = shards.length > 0 ? shards.map(f => path.join(dir, f)) : [path.join(appcacheDir, 'appinfo.vdf')];
  const times = await Promise.all(files.map(f => fsp.stat(f).then(s => s.mtimeMs, () => null)));
  if (times.every(t => t === null)) return null;
  return { files, sharded: shards.length > 0, version: `${files.length}:${Math.max(...times)}` };
}

/**
 * The "common" section (name, type, genres, artwork…) of the wanted apps, from Steam's
 * local cache, with installSize added when known: Map<appid as text, object>, or null when Steam keeps none here.
 * Throws when the files are in a layout this doesn't know.
 */
async function readAppInfo(appcacheDir, appIds, found = null) {
  const info = found || await findAppInfo(appcacheDir);
  if (!info) return null;
  const wanted = new Set([...appIds].map(String));
  const apps = new Map();
  for (const file of info.files) {
    const buf = await fsp.readFile(file);
    if (info.sharded) parseShard(buf, wanted, apps);
    else parseSingle(buf, wanted, apps);
  }
  return apps;
}

/** Genre names of an app's "common" section. */
function genresOf(common) {
  const ids = common && common.genres && typeof common.genres === 'object' ? Object.values(common.genres) : [];
  return [...new Set(ids.map(id => STEAM_GENRES[Number(id)]).filter(Boolean))];
}

/**
 * Returns Map<appid, genreNames[]> for the requested apps, read from Steam's
 * local app cache. Returns an empty map if it is missing or unreadable.
 */
async function loadSteamGenres(appcacheDir, appIds) {
  try {
    const info = await findAppInfo(appcacheDir);
    if (!info) return new Map();
    let entry = cache.get(appcacheDir);
    if (!entry || entry.version !== info.version) {
      entry = { version: info.version, genres: new Map() };
      cache.set(appcacheDir, entry);
    }
    const wanted = [...new Set(appIds.map(String))];
    const missing = wanted.filter(id => !entry.genres.has(id));
    if (missing.length > 0) {
      const apps = await readAppInfo(appcacheDir, missing, info);
      for (const id of missing) entry.genres.set(id, genresOf(apps.get(id)));
    }
    return new Map(wanted.map(id => [id, entry.genres.get(id) || []]));
  } catch (err) {
    console.warn('Could not read Steam\'s app details:', err.message);
    return new Map();
  }
}

module.exports = { loadSteamGenres, readAppInfo, installSizeOf, genresOf, readKV, parseShard, STEAM_GENRES };
