/**
 * Phone Streaming: the "PC stats overlay" shortcut. The user sets one key
 * combination at this PC (Settings, default Alt+K: whatever toggles their
 * stats overlay, such as the NVIDIA App's or RivaTuner's). The phone's menu can
 * only ask the PC to press that combination; it never names keys itself.
 *
 * A combination is one to three modifiers (Ctrl, Alt, Shift) plus one key from
 * the stream helper's key table (../_streaming/input.js KEYS). Combinations that
 * would leave or close the game are refused (the helper blocks most of them too).
 */
const { KEYS } = require('../_streaming/input');

const DEFAULT_OVERLAY_KEY = 'Alt+K';

const MODIFIERS = [['Ctrl', 'ControlLeft'], ['Alt', 'AltLeft'], ['Shift', 'ShiftLeft']];
const MODIFIER_ALIASES = new Map([['ctrl', 'Ctrl'], ['control', 'Ctrl'], ['alt', 'Alt'], ['shift', 'Shift']]);
// Keys that can't be the key of a combination: modifiers and the Windows keys.
const NOT_A_KEY = new Set(['ControlLeft', 'ControlRight', 'AltLeft', 'AltRight', 'ShiftLeft', 'ShiftRight', 'MetaLeft', 'MetaRight']);
const KEY_ALIASES = new Map([
  ['esc', 'Escape'], ['up', 'ArrowUp'], ['down', 'ArrowDown'], ['left', 'ArrowLeft'], ['right', 'ArrowRight'],
  ['pgup', 'PageUp'], ['pgdn', 'PageDown'], ['ins', 'Insert'], ['del', 'Delete'], ['`', 'Backquote'],
  ['-', 'Minus'], ['=', 'Equal'], ['[', 'BracketLeft'], [']', 'BracketRight'], [';', 'Semicolon'],
  ["'", 'Quote'], [',', 'Comma'], ['.', 'Period'], ['/', 'Slash'], ['\\', 'Backslash'],
]);
// Would switch away from the game, close it, or open a window menu.
const REFUSED = new Map([
  ['Alt+Tab', 'switches away from the game'], ['Alt+Escape', 'switches away from the game'],
  ['Ctrl+Escape', 'opens the Start menu'], ['Ctrl+Shift+Escape', 'opens Task Manager'],
  ['Alt+F4', 'closes the game'], ['Alt+Space', 'opens the window menu'], ['Ctrl+Alt+Delete', 'is reserved by Windows'],
]);

const lowerCodes = new Map([...KEYS.keys()].map(code => [code.toLowerCase(), code]));

/** KeyboardEvent.code for a key name such as "K", "5", "F10", "Insert" or "Numpad5"; null if unknown. */
function keyCode(name) {
  const n = name.toLowerCase();
  let code = null;
  if (/^[a-z]$/.test(n)) code = `Key${n.toUpperCase()}`;
  else if (/^[0-9]$/.test(n)) code = `Digit${n}`;
  else if (KEY_ALIASES.has(n)) code = KEY_ALIASES.get(n);
  else code = lowerCodes.get(n) || lowerCodes.get(`key${n}`) || null;
  return code && KEYS.has(code) && !NOT_A_KEY.has(code) ? code : null;
}

/** How a key code is written in a combination: "K", "5", "F10", "Insert". */
function keyLabel(code) {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3);
  if (/^Digit[0-9]$/.test(code)) return code.slice(5);
  return code;
}

/**
 * Check a combination such as "alt + k". Returns { label: 'Alt+K', codes: [...] }
 * (modifiers first, the key last), or throws an Error saying what's wrong.
 */
function parseOverlayKey(text) {
  const parts = String(text || '').split('+').map(p => p.trim()).filter(Boolean);
  if (String(text || '').trim().endsWith('+')) parts.push('+'); // "Ctrl++" is not a key we know: refused below
  if (parts.length < 2) throw new Error('Use one or more of Ctrl, Alt and Shift, then a key, e.g. Alt+K');
  const mods = new Set();
  for (const part of parts.slice(0, -1)) {
    const mod = MODIFIER_ALIASES.get(part.toLowerCase());
    if (!mod) throw new Error(`"${part}" isn't Ctrl, Alt or Shift`);
    if (mods.has(mod)) throw new Error(`${mod} is in the shortcut twice`);
    mods.add(mod);
  }
  const last = parts[parts.length - 1];
  const code = keyCode(last);
  if (!code) throw new Error(`"${last}" isn't a key the stream can press (Windows keys and modifiers alone can't be used)`);
  const used = MODIFIERS.filter(([name]) => mods.has(name));
  const label = [...used.map(([name]) => name), keyLabel(code)].join('+');
  if (REFUSED.has(label)) throw new Error(`${label} ${REFUSED.get(label)}, so it can't be used`);
  return { label, codes: [...used.map(([, c]) => c), code] };
}

/** The saved setting as it's used: a checked label, '' for off. A bad saved value counts as the default. */
function cleanOverlayKey(value) {
  if (value === '') return '';
  if (typeof value !== 'string') return DEFAULT_OVERLAY_KEY;
  try {
    return parseOverlayKey(value).label;
  } catch {
    return DEFAULT_OVERLAY_KEY;
  }
}

module.exports = { DEFAULT_OVERLAY_KEY, parseOverlayKey, cleanOverlayKey };
