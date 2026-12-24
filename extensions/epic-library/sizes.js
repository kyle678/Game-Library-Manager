/**
 * Sizes of games that aren't installed. The launcher keeps the real size only of games whose
 * install page was opened. For the others: the disk space in the requirements on the game's
 * public store page. No sign-in: only the page's name is sent, once per game.
 */
const fs = require('fs');
const path = require('path');
const { sizeIn } = require('../_stores/sizes');

const PAGES = 'https://store-content-ipv4.ak.epicgames.com/api/en-US/content/products/';
const AT_ONCE = 4;
const TIMEOUT_MS = 10000;
const MAX_PAGE = 3 * 1024 * 1024;
const PAGE = /^[a-z0-9][a-z0-9-]{0,150}$/i;

const readJson = file => fs.promises.readFile(file, 'utf8').then(JSON.parse).catch(() => null);

/** { exact: Map of ref -> bytes, pages: Map of namespace -> store page } from the launcher's cache. */
async function readSizes(launcherDir) {
  const dir = path.join(launcherDir, 'cache', 'prod');
  const [builds, mapping] = await Promise.all([readJson(path.join(dir, 'whole-build-size-cache.json')), readJson(path.join(dir, 'product-mapping-cache.json'))]);
  const exact = Object.entries((builds && builds.entries) || {}).filter(([, b]) => b && b.platform === 'Windows' && b.installSize > 0).map(([ref, b]) => [ref, b.installSize]);
  const pages = Object.entries((mapping && mapping.mapping) || {}).filter(([, page]) => typeof page === 'string' && PAGE.test(page));
  return { exact: new Map(exact), pages: new Map(pages) };
}

/** The disk space a store page asks for on Windows, or null. */
function pageSize(content) {
  const systems = [];
  const walk = (o) => {
    if (!o || typeof o !== 'object') return;
    if (Array.isArray(o.systems)) systems.push(...o.systems);
    for (const value of Object.values(o)) walk(value);
  };
  walk(content);
  const windows = systems.filter(s => s && /windows/i.test(s.systemType || ''));
  for (const system of windows.length > 0 ? windows : systems) {
    for (const d of (system && Array.isArray(system.details) ? system.details : [])) {
      if (!d || !/storage|disk|disc|hard|space/i.test(d.title || '')) continue;
      const size = sizeIn(d.minimum) || sizeIn(d.recommended);
      if (size) return size;
    }
  }
  return null;
}

/** Asks for store pages: { page: bytes, or 0 when it names none }. A page that couldn't be read is left out. */
async function askPages(pages, signal, get = fetch) {
  const sizes = {};
  const queue = [...pages];
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (queue.length > 0 && !signal.aborted) {
      const page = queue.shift();
      try {
        const res = await get(PAGES + encodeURIComponent(page), { redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) });
        if (res.status === 404) sizes[page] = 0;
        if (!res.ok) continue;
        const text = await res.text();
        if (text.length <= MAX_PAGE) sizes[page] = pageSize(JSON.parse(text)) || 0;
      } catch { /* asked again another time */ }
    }
  }));
  return sizes;
}

module.exports = { readSizes, pageSize, askPages };
