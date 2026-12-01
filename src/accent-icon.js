// Accent colours and the app's "grid tile" icon.
//
// The icon is drawn here pixel by pixel (no image libraries), so the same
// code makes the preset icons at build time (scripts/make-icons.js) and a
// custom-coloured icon at run time when the accent is changed in Settings.

const zlib = require('zlib');

const ACCENT_PRESETS = [
  { id: 'purple', name: 'Purple', hex: '#c04df0' },
  { id: 'magenta', name: 'Magenta', hex: '#e8409b' },
  { id: 'blue', name: 'Blue', hex: '#4a8cf0' },
  { id: 'teal', name: 'Teal', hex: '#22b8b0' },
  { id: 'green', name: 'Green', hex: '#4cc06a' },
  { id: 'amber', name: 'Amber', hex: '#e8a33d' },
  { id: 'red', name: 'Red', hex: '#e5534b' },
  { id: 'white', name: 'White', hex: '#e6e7ea' },
];
const DEFAULT_ACCENT = ACCENT_PRESETS[0].hex;

// Sizes stored in the .ico; Windows picks the closest one for each place it shows the icon.
const ICO_SIZES = [16, 20, 24, 32, 40, 48, 64, 128, 256];

/** '#ABC', 'abcdef', '#AbCdEf' -> '#abcdef'; anything else -> null. */
function normalizeHex(value) {
  if (typeof value !== 'string') return null;
  let hex = value.trim().replace(/^#/, '').toLowerCase();
  if (/^[0-9a-f]{3}$/.test(hex)) hex = hex.split('').map(c => c + c).join('');
  return /^[0-9a-f]{6}$/.test(hex) ? `#${hex}` : null;
}

function hexToRgb(hex) {
  const n = parseInt(normalizeHex(hex).slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function mix(rgb, toward, amount) {
  return rgb.map((c, i) => Math.round(c + (toward[i] - c) * amount));
}

/** WCAG relative luminance, 0 (black) to 1 (white). */
function luminance(rgb) {
  const [r, g, b] = rgb.map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const WHITE = [255, 255, 255];
const BLACK = [0, 0, 0];
const DARK_TEXT = [17, 18, 20]; // #111214

/** Text colour for labels drawn on top of the accent (e.g. the Launch button). */
function accentTextColor(hex) {
  const rgb = hexToRgb(hex);
  return contrast(rgb, WHITE) >= contrast(rgb, DARK_TEXT) ? '#ffffff' : '#111214';
}

/** The three colours of the icon: tile, the eight dark cells, and the one picked-out cell. */
function iconPalette(hex) {
  const tile = hexToRgb(hex);
  const cell = mix(tile, BLACK, 0.88);
  // White stands out on most accents; on very light ones use a mid tone instead.
  const pick = contrast(tile, WHITE) >= 1.6 ? WHITE : mix(tile, BLACK, 0.5);
  return { tile, cell, pick };
}

/**
 * RGBA pixels of the icon at one size. The 3x3 grid is snapped to whole
 * pixels so the small sizes stay crisp instead of blurring.
 */
function renderIconPixels(size, hex) {
  const { tile, cell, pick } = iconPalette(hex);
  const scale = size / 256;
  const cellSize = Math.max(2, Math.round(40 * scale));
  const gap = Math.max(1, Math.round(16 * scale));
  const span = cellSize * 3 + gap * 2;
  const start = Math.floor((size - span) / 2);

  const pixels = Buffer.alloc(size * size * 4);
  const paint = (x0, y0, w, h, rgb) => {
    for (let y = y0; y < y0 + h; y++) {
      for (let x = x0; x < x0 + w; x++) {
        const i = (y * size + x) * 4;
        pixels[i] = rgb[0];
        pixels[i + 1] = rgb[1];
        pixels[i + 2] = rgb[2];
        pixels[i + 3] = 255;
      }
    }
  };

  paint(0, 0, size, size, tile);
  for (let row = 0; row < 3; row++) {
    for (let col = 0; col < 3; col++) {
      const isPick = row === 2 && col === 2;
      paint(start + col * (cellSize + gap), start + row * (cellSize + gap), cellSize, cellSize, isPick ? pick : cell);
    }
  }
  return pixels;
}

// ---- PNG -----------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (const byte of buf) c = CRC_TABLE[(c ^ byte) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function encodePng(size, rgba) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = 8;  // bit depth
  header[9] = 6;  // colour type: RGBA
  const rows = Buffer.alloc(size * (size * 4 + 1));
  for (let y = 0; y < size; y++) {
    rows[y * (size * 4 + 1)] = 0; // no filter
    rgba.copy(rows, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', zlib.deflateSync(rows)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** The icon as a PNG file's bytes. */
function iconPng(size, hex) {
  return encodePng(size, renderIconPixels(size, hex));
}

// ---- ICO -----------------------------------------------------------

/** Classic BMP entry (32-bit BGRA, bottom-up, empty AND mask): read by every Windows tool, NSIS included. */
function encodeIcoBmp(size, rgba) {
  const info = Buffer.alloc(40);
  info.writeUInt32LE(40, 0);
  info.writeInt32LE(size, 4);
  info.writeInt32LE(size * 2, 8); // colour rows + mask rows
  info.writeUInt16LE(1, 12);
  info.writeUInt16LE(32, 14);
  const pixels = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const src = (y * size + x) * 4;
      const dst = ((size - 1 - y) * size + x) * 4;
      pixels[dst] = rgba[src + 2];
      pixels[dst + 1] = rgba[src + 1];
      pixels[dst + 2] = rgba[src];
      pixels[dst + 3] = rgba[src + 3];
    }
  }
  const maskRow = Math.ceil(size / 32) * 4;
  return Buffer.concat([info, pixels, Buffer.alloc(maskRow * size)]);
}

/** A multi-size .ico file's bytes. The 256px entry is PNG (as Windows expects), the rest BMP. */
function iconIco(hex) {
  const images = ICO_SIZES.map((size) => {
    const rgba = renderIconPixels(size, hex);
    return { size, data: size >= 256 ? encodePng(size, rgba) : encodeIcoBmp(size, rgba) };
  });
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // type: icon
  header.writeUInt16LE(images.length, 4);
  const entries = [];
  let offset = 6 + images.length * 16;
  for (const { size, data } of images) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size; // 0 means 256
    entry[1] = size >= 256 ? 0 : size;
    entry.writeUInt16LE(1, 4);  // colour planes
    entry.writeUInt16LE(32, 6); // bits per pixel
    entry.writeUInt32LE(data.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += data.length;
  }
  return Buffer.concat([header, ...entries, ...images.map(i => i.data)]);
}

module.exports = {
  ACCENT_PRESETS,
  DEFAULT_ACCENT,
  normalizeHex,
  accentTextColor,
  iconPng,
  iconIco,
};
