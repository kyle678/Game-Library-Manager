// ===================================
// Cover Art: Steam's store, for games SteamGridDB has no cover for (main
// process only). No key: it uses the store's public search and item APIs and
// downloads the game's own library cover (600x900) from Steam's image CDN.
//
// Calls go one at a time with a short gap, and cancelAll() stops them all when
// the extension is turned off. Images only come from *.steamstatic.com over
// https, at most 2 MB, and must really be JPEG or PNG.
// ===================================
const { SgdbError, IMAGE_TYPES, MAX_IMAGE_BYTES, request, looksLike, sleep } = require('./sgdb');

const SEARCH = 'https://store.steampowered.com/api/storesearch/';
const ITEMS = 'https://api.steampowered.com/IStoreBrowseService/GetItems/v1';
const ASSETS = 'https://shared.akamai.steamstatic.com/store_item_assets/';
const MIN_GAP_MS = 400;
const BUSY_WAIT_MS = 60 * 1000;
const GAME = 0; // a store item's type for a game (DLC, soundtracks and so on have others)

class Steam {
  constructor() {
    this.controller = new AbortController();
    this.chain = Promise.resolve();
    this.nextAt = 0;
  }

  cancelAll() {
    this.controller.abort();
    this.controller = new AbortController();
    this.chain = Promise.resolve();
  }

  /** One JSON call, queued behind the others. */
  _json(url) {
    const signal = this.controller.signal;
    const run = async () => {
      if (signal.aborted) throw new SgdbError('Cancelled', 'cancelled');
      const wait = this.nextAt - Date.now();
      if (wait > 0) await sleep(wait, signal);
      if (signal.aborted) throw new SgdbError('Cancelled', 'cancelled');
      this.nextAt = Date.now() + MIN_GAP_MS;
      const res = await request(url, { headers: { Accept: 'application/json' } }, signal, 5 * 1024 * 1024, 'Steam');
      if (res.status === 429) {
        this.nextAt = Date.now() + BUSY_WAIT_MS;
        throw new SgdbError('Steam asked to slow down', 'busy');
      }
      if (!res.ok || !res.buffer) throw new SgdbError(`Steam error: HTTP ${res.status}`, 'failed');
      try {
        return JSON.parse(res.buffer.toString('utf8'));
      } catch {
        throw new SgdbError('Steam sent something unexpected', 'failed');
      }
    };
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => {});
    return result;
  }

  /** Store entries matching a name: [{ appid, name }] (games, DLC, soundtracks…). */
  async search(term) {
    const text = String(term || '').replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!text) return [];
    const body = await this._json(`${SEARCH}?term=${encodeURIComponent(text)}&cc=us&l=english`);
    return (body && Array.isArray(body.items) ? body.items : [])
      .filter(i => i && Number.isInteger(i.id) && typeof i.name === 'string')
      .map(i => ({ appid: i.id, name: i.name }));
  }

  /** The games among these app ids, with their portrait cover's URL: [{ appid, name, cover }]. */
  async games(appids) {
    const ids = [...new Set(appids.map(Number).filter(n => Number.isInteger(n) && n > 0))].slice(0, 20);
    if (ids.length === 0) return [];
    const input = {
      ids: ids.map(appid => ({ appid })),
      context: { language: 'english', country_code: 'US' },
      data_request: { include_assets: true },
    };
    const body = await this._json(`${ITEMS}?input_json=${encodeURIComponent(JSON.stringify(input))}`);
    const items = body && body.response && Array.isArray(body.response.store_items) ? body.response.store_items : [];
    return items
      .filter(i => i && i.success === 1 && i.type === GAME && Number.isInteger(i.appid) && typeof i.name === 'string')
      .map(i => ({ appid: i.appid, name: i.name, cover: coverUrl(i.assets) }))
      .filter(g => g.cover);
  }

  /** Download a cover from Steam's CDN: { buffer, ext }. */
  async image(url) {
    if (!isImageUrl(url)) throw new SgdbError('Not a Steam image', 'failed');
    const res = await request(url, {}, this.controller.signal, MAX_IMAGE_BYTES, 'Steam');
    if (!res.ok) throw new SgdbError(`Image download failed (HTTP ${res.status})`, 'failed');
    const ext = IMAGE_TYPES[res.type];
    if (!ext || ext === '.webp') throw new SgdbError(`Not an image Steam sent (${res.type || 'no type'})`, 'failed');
    const { buffer } = res;
    if (!buffer || buffer.length > MAX_IMAGE_BYTES) throw new SgdbError('Image too large', 'failed');
    if (!looksLike(buffer, ext)) throw new SgdbError('Not a valid image', 'failed');
    return { buffer, ext };
  }
}

/** The library cover (600x900) from a store item's assets, or null. */
function coverUrl(assets) {
  if (!assets || typeof assets !== 'object') return null;
  const file = assets.library_capsule_2x || assets.library_capsule;
  const format = assets.asset_url_format;
  if (typeof file !== 'string' || typeof format !== 'string') return null;
  if (!/^[\w./-]+$/.test(file) || !format.startsWith('steam/apps/') || !format.includes('${FILENAME}')) return null;
  const url = ASSETS + format.replace('${FILENAME}', file);
  return isImageUrl(url) ? url : null;
}

function isImageUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && u.hostname.endsWith('.steamstatic.com');
  } catch {
    return false;
  }
}

module.exports = { Steam };
