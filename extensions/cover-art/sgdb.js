// ===================================
// Cover Art: the SteamGridDB client (main process only).
//
// API calls go one at a time with a gap between them, and every request (API
// or image download) can be cancelled with cancelAll() when the extension is
// turned off. Images only come from steamgriddb.com over https.
// ===================================
const API = 'https://www.steamgriddb.com/api/v2';
const MIN_GAP_MS = 1100;          // at most about one API call a second
const BUSY_WAIT_MS = 30 * 1000;   // after a 429
const TIMEOUT_MS = 20 * 1000;
const MAX_IMAGE_BYTES = 2 * 1024 * 1024; // the app's limit for suggested images
const IMAGE_TYPES = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp' };
const COVER_SIZES = '600x900,342x482,660x930'; // 2:3 portrait, like Steam's library art

class SgdbError extends Error {
  constructor(message, code) {
    super(message);
    this.code = code; // 'no-key' | 'bad-key' | 'busy' | 'not-found' | 'cancelled' | 'failed'
  }
}

class SteamGridDB {
  constructor() {
    this.key = null;
    this.controller = new AbortController();
    this.chain = Promise.resolve();
    this.nextAt = 0;
  }

  setKey(key) {
    this.key = key || null;
  }

  /** Stop every request in flight or waiting; later calls work again. */
  cancelAll() {
    this.controller.abort();
    this.controller = new AbortController();
    this.chain = Promise.resolve();
  }

  _request(url, options = {}, cancel = this.controller.signal, maxBytes = Infinity) {
    return request(url, options, cancel, maxBytes, 'SteamGridDB');
  }

  /** One API call, queued behind the others with MIN_GAP_MS between them. Resolves to `data`. */
  api(pathname, key = this.key) {
    const signal = this.controller.signal; // taken now: cancelAll() also cancels calls still waiting their turn
    const run = async () => {
      if (!key) throw new SgdbError('No API key', 'no-key');
      if (signal.aborted) throw new SgdbError('Cancelled', 'cancelled');
      const wait = this.nextAt - Date.now();
      if (wait > 0) await sleep(wait, signal);
      if (signal.aborted) throw new SgdbError('Cancelled', 'cancelled');
      this.nextAt = Date.now() + MIN_GAP_MS;
      const res = await this._request(API + pathname, { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' } }, signal, 5 * 1024 * 1024);
      if (res.status === 401 || res.status === 403) throw new SgdbError("SteamGridDB didn't accept the API key", 'bad-key');
      if (res.status === 404) throw new SgdbError('Not found', 'not-found');
      if (res.status === 429) {
        this.nextAt = Date.now() + BUSY_WAIT_MS;
        throw new SgdbError('SteamGridDB asked to slow down', 'busy');
      }
      let body = null;
      try {
        body = res.buffer ? JSON.parse(res.buffer.toString('utf8')) : null;
      } catch {
        // not JSON
      }
      if (!res.ok || !body || body.success !== true) {
        const why = body && Array.isArray(body.errors) && body.errors.length ? String(body.errors[0]).slice(0, 120) : `HTTP ${res.status}`;
        throw new SgdbError(`SteamGridDB error: ${why}`, 'failed');
      }
      return body.data;
    };
    const result = this.chain.then(run, run);
    this.chain = result.catch(() => {});
    return result;
  }

  /** SteamGridDB's game for a Steam app id, or null. */
  async gameBySteamId(appid) {
    try {
      return await this.api(`/games/steam/${encodeURIComponent(String(appid))}`);
    } catch (err) {
      if (err.code === 'not-found') return null;
      throw err;
    }
  }

  /** Games matching a name: [{ id, name, year }]. */
  async search(term) {
    const text = String(term || '').replace(/[\\/?#%]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!text) return [];
    let data;
    try {
      data = await this.api(`/search/autocomplete/${encodeURIComponent(text)}`);
    } catch (err) {
      if (err.code === 'not-found') return [];
      throw err;
    }
    return (Array.isArray(data) ? data : [])
      .filter(g => g && Number.isInteger(g.id) && typeof g.name === 'string')
      .map(g => ({ id: g.id, name: g.name, year: g.release_date ? new Date(g.release_date * 1000).getUTCFullYear() : null }));
  }

  /** Portrait covers for a SteamGridDB game, best first: [{ id, url, thumb, width, height, mime, style, author }]. */
  async grids(gameId, page = 0) {
    if (!Number.isInteger(gameId)) throw new SgdbError('Not a SteamGridDB game id', 'failed');
    let data;
    try {
      data = await this.api(`/grids/game/${gameId}?dimensions=${COVER_SIZES}&types=static&nsfw=false&humor=false&page=${Number(page) || 0}`);
    } catch (err) {
      if (err.code === 'not-found') return [];
      throw err;
    }
    return (Array.isArray(data) ? data : [])
      .filter(g => g && Number.isInteger(g.id) && isImageUrl(g.url) && IMAGE_TYPES[g.mime])
      .map(g => ({
        id: g.id,
        url: g.url,
        thumb: isImageUrl(g.thumb) ? g.thumb : g.url,
        width: g.width,
        height: g.height,
        mime: g.mime,
        style: typeof g.style === 'string' ? g.style : '',
        author: g.author && typeof g.author.name === 'string' ? g.author.name : '',
      }));
  }

  /** Download an image from SteamGridDB: { buffer, ext }. At most MAX_IMAGE_BYTES. */
  async image(url, maxBytes = MAX_IMAGE_BYTES) {
    if (!isImageUrl(url)) throw new SgdbError('Not a SteamGridDB image', 'failed');
    const res = await this._request(url, {}, this.controller.signal, maxBytes);
    if (!res.ok) throw new SgdbError(`Image download failed (HTTP ${res.status})`, 'failed');
    const ext = IMAGE_TYPES[res.type];
    if (!ext) throw new SgdbError(`Not an image SteamGridDB sent (${res.type || 'no type'})`, 'failed');
    const { buffer } = res;
    if (!buffer || buffer.length > maxBytes) throw new SgdbError('Image too large', 'failed');
    if (!looksLike(buffer, ext)) throw new SgdbError('Not a valid image', 'failed');
    return { buffer, ext };
  }
}

/**
 * fetch, body included, cancelled by `cancel` or after TIMEOUT_MS:
 * { status, ok, type, length, buffer }. Refuses bodies over maxBytes when the
 * server says how long they are. `site` names the server in errors.
 */
async function request(url, options, cancel, maxBytes, site) {
  if (cancel.aborted) throw new SgdbError('Cancelled', 'cancelled');
  const local = new AbortController(); // (AbortSignal.any needs a newer Node than Electron 28's)
  const onCancel = () => local.abort();
  cancel.addEventListener('abort', onCancel, { once: true });
  const timer = setTimeout(() => local.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(url, { ...options, signal: local.signal, redirect: 'follow' });
    const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const length = Number(res.headers.get('content-length')) || null;
    if (length && length > maxBytes) {
      local.abort();
      return { status: res.status, ok: res.ok, type, length, buffer: null };
    }
    const buffer = Buffer.from(await res.arrayBuffer());
    return { status: res.status, ok: res.ok, type, length: buffer.length, buffer };
  } catch (err) {
    if (cancel.aborted) throw new SgdbError('Cancelled', 'cancelled');
    if (local.signal.aborted) throw new SgdbError(`${site} took too long to answer`, 'failed');
    throw new SgdbError(`${site} can't be reached (${err.cause ? err.cause.code || err.cause.message : err.message})`, 'failed');
  } finally {
    clearTimeout(timer);
    cancel.removeEventListener('abort', onCancel);
  }
}

/** https URLs on steamgriddb.com (its CDN is cdn2.steamgriddb.com). */
function isImageUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'steamgriddb.com' || u.hostname.endsWith('.steamgriddb.com'));
  } catch {
    return false;
  }
}

function looksLike(buffer, ext) {
  if (ext === '.png') return buffer.length > 8 && buffer.readUInt32BE(0) === 0x89504e47;
  if (ext === '.jpg') return buffer.length > 3 && buffer[0] === 0xff && buffer[1] === 0xd8;
  if (ext === '.webp') return buffer.length > 12 && buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP';
  return false;
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });
}

module.exports = { SteamGridDB, SgdbError, isImageUrl, MAX_IMAGE_BYTES, IMAGE_TYPES, request, looksLike, sleep };
