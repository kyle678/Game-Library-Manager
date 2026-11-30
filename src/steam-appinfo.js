const fs = require('fs');
const fsp = fs.promises;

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

// appinfo.vdf magic numbers by format version
const V27 = 0x07564427;
const V28 = 0x07564428;
const V29 = 0x07564429;

const cache = new Map(); // file path -> { mtimeMs, genres: Map<appid, string[]> }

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

function parseGenres(buf, wantedAppIds) {
  const result = new Map();
  const magic = buf.readUInt32LE(0);
  if (magic !== V27 && magic !== V28 && magic !== V29) {
    console.warn(`Unknown appinfo.vdf version 0x${magic.toString(16)}; skipping genres`);
    return result;
  }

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
    const size = buf.readUInt32LE(offset + 4);
    const entryEnd = offset + 8 + size;

    if (wantedAppIds.has(String(appid))) {
      try {
        const [kv] = readKV(buf, offset + 8 + headerSize, entryEnd, strings);
        const common = (kv.appinfo && kv.appinfo.common) || {};
        const ids = common.genres && typeof common.genres === 'object' ? Object.values(common.genres) : [];
        const names = [...new Set(ids.map(id => STEAM_GENRES[Number(id)]).filter(Boolean))];
        result.set(String(appid), names);
      } catch (err) {
        console.warn(`Could not read appinfo for ${appid}:`, err.message);
      }
    }
    offset = entryEnd;
  }
  return result;
}

/**
 * Returns Map<appid, genreNames[]> for the requested apps, read from Steam's
 * local appinfo cache. Returns an empty map if the file is missing or unreadable.
 */
async function loadSteamGenres(appinfoPath, appIds) {
  try {
    const { mtimeMs } = await fsp.stat(appinfoPath);
    let entry = cache.get(appinfoPath);
    const wanted = new Set(appIds.map(String));
    const missing = entry && entry.mtimeMs === mtimeMs
      ? [...wanted].filter(id => !entry.genres.has(id))
      : [...wanted];

    if (!entry || entry.mtimeMs !== mtimeMs) {
      entry = { mtimeMs, genres: new Map() };
      cache.set(appinfoPath, entry);
    }
    if (missing.length > 0) {
      const buf = await fsp.readFile(appinfoPath);
      const parsed = parseGenres(buf, new Set(missing));
      for (const id of missing) entry.genres.set(id, parsed.get(id) || []);
    }
    return new Map([...wanted].map(id => [id, entry.genres.get(id) || []]));
  } catch (err) {
    if (err.code !== 'ENOENT') console.warn('Could not read Steam appinfo.vdf:', err.message);
    return new Map();
  }
}

module.exports = { loadSteamGenres, STEAM_GENRES };
