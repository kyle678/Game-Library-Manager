/** Sizes of games that aren't installed, from what stores write about them. */
const UNITS = { MB: 1024 ** 2, GB: 1024 ** 3, TB: 1024 ** 4 };

/** The first size in a text ('At least 25 GB of free space') in bytes, or null. */
function sizeIn(text) {
  const m = /(\d+(?:[.,]\d+)?)\s*([MGT]B)\b/i.exec(String(text || ''));
  const bytes = m && Math.round(Number(m[1].replace(',', '.')) * UNITS[m[2].toUpperCase()]);
  return bytes > 0 ? bytes : null;
}

/** The disk space named in a text of system requirements, one per line: bytes, or null. */
function diskSpaceIn(text) {
  for (const line of String(text || '').replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').split('\n')) {
    const m = /\b(?:hard|disk|disc|storage)\b(.*)/i.exec(line);
    const size = m && sizeIn(m[1]);
    if (size) return size;
  }
  return null;
}

module.exports = { sizeIn, diskSpaceIn };
