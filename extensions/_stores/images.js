// ===================================
// Shared by the store extensions (Steam, Epic, EA, Battle.net, GOG and itch.io Library): downloads a
// game's cover or banner from the store's image server and keeps it in the
// extension's own data folder. Only https, only the given hosts, at most 3 MB,
// and only files that really are JPEG, PNG or WebP.
// ===================================
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const MAX_BYTES = 3 * 1024 * 1024;
const TIMEOUT_MS = 20000;

function imageExt(buf) {
  if (buf.length < 12) return null;
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
  if (buf.readUInt32BE(0) === 0x89504e47) return '.png';
  if (buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') return '.webp';
  return null;
}

class ImageStore {
  /** @param {() => string} dir where images are kept  @param {(host: string) => boolean} allowHost */
  constructor(dir, allowHost) {
    this.dir = dir;
    this.allowHost = allowHost;
    this.failed = new Set(); // not tried again until the extension or app restarts
    this.pending = new Map();
    this.controller = new AbortController();
  }

  cancelAll() {
    this.controller.abort();
  }

  /** The image's file, downloaded the first time, or null when there is none. */
  get(url) {
    if (typeof url !== 'string' || this.failed.has(url)) return Promise.resolve(null);
    if (!this.pending.has(url)) this.pending.set(url, this._get(url).finally(() => this.pending.delete(url)));
    return this.pending.get(url);
  }

  async _get(url) {
    const { protocol, hostname } = new URL(url);
    if (protocol !== 'https:' || !this.allowHost(hostname)) return null;
    const base = crypto.createHash('sha1').update(url).digest('hex').slice(0, 24);
    for (const ext of ['.jpg', '.png', '.webp']) {
      const file = path.join(this.dir(), base + ext);
      if (fs.existsSync(file)) return file;
    }
    let buffer;
    try {
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(TIMEOUT_MS)]);
      const res = await fetch(url, { signal, redirect: 'error' });
      if (res.status === 404 || res.status === 403) this.failed.add(url);
      if (!res.ok) return null;
      if (Number(res.headers.get('content-length')) > MAX_BYTES) return null;
      const chunks = [];
      let size = 0;
      for await (const chunk of res.body) {
        size += chunk.length;
        if (size > MAX_BYTES) return null;
        chunks.push(chunk);
      }
      buffer = Buffer.concat(chunks);
    } catch {
      return null; // offline, slow or turned off: tried again next time
    }
    const ext = imageExt(buffer);
    if (!ext) {
      this.failed.add(url);
      return null;
    }
    const file = path.join(this.dir(), base + ext);
    await fs.promises.mkdir(this.dir(), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    await fs.promises.writeFile(temp, buffer);
    await fs.promises.rename(temp, file);
    return file;
  }
}

module.exports = { ImageStore, imageExt };
