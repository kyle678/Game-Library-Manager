// A game's full screen shortcut: the key combination that switches the game
// between a window and full screen (F11 in most emulators, Alt+Enter in many
// PC games). Game Streaming's "Toggle full screen" menu item presses it on the
// host, so the game changes its own window (see extensions/_streaming).
//
// Store key 'fullscreenKeys': gameId -> a checked label ('F11', 'Alt+Enter') or
// '' (none). No entry means the default: F11 when the game's Launch button
// runs a custom command (an emulator), none otherwise.
//
// A shortcut is one to three of Ctrl, Alt and Shift plus a key, or an F-key
// alone. Combinations that would leave or close the game are refused, and the
// Windows keys can't be written at all. The stream helper checks again on its
// side (extensions/_streaming/fullscreen-key.js, input-helper.cs FullscreenKey).

const DEFAULT_FULLSCREEN_KEY = 'F11';

const MODIFIER_NAMES = ['Ctrl', 'Alt', 'Shift'];
const MODIFIER_ALIASES = new Map([['ctrl', 'Ctrl'], ['control', 'Ctrl'], ['alt', 'Alt'], ['shift', 'Shift']]);
// Key name (lower case) -> how it's written. Only keys the stream helper can press.
const KEY_NAMES = new Map([
  ...'abcdefghijklmnopqrstuvwxyz'.split('').map(c => [c, c.toUpperCase()]),
  ...'0123456789'.split('').map(c => [c, c]),
  ...Array.from({ length: 15 }, (_, i) => [`f${i + 1}`, `F${i + 1}`]),
  ['enter', 'Enter'], ['return', 'Enter'], ['space', 'Space'], ['backspace', 'Backspace'], ['tab', 'Tab'],
  ['escape', 'Escape'], ['esc', 'Escape'], ['insert', 'Insert'], ['ins', 'Insert'], ['delete', 'Delete'], ['del', 'Delete'],
  ['home', 'Home'], ['end', 'End'], ['pageup', 'PageUp'], ['pgup', 'PageUp'], ['pagedown', 'PageDown'], ['pgdn', 'PageDown'],
  ['up', 'Up'], ['down', 'Down'], ['left', 'Left'], ['right', 'Right'],
  ['arrowup', 'Up'], ['arrowdown', 'Down'], ['arrowleft', 'Left'], ['arrowright', 'Right'],
]);
const WINDOWS_KEY = /^(win|windows|meta|super|cmd|start)$/i;
// Would switch away from the game, close it, or open a Windows menu.
const REFUSED = new Map([
  ['Alt+Tab', 'switches away from the game'], ['Alt+Shift+Tab', 'switches away from the game'],
  ['Ctrl+Alt+Tab', 'switches away from the game'], ['Alt+Escape', 'switches away from the game'],
  ['Alt+Shift+Escape', 'switches away from the game'], ['Ctrl+Escape', 'opens the Start menu'],
  ['Ctrl+Shift+Escape', 'opens Task Manager'], ['Ctrl+Alt+Escape', 'opens the Start menu'],
  ['Alt+F4', 'closes the game'], ['Ctrl+Alt+F4', 'closes the game'], ['Alt+Shift+F4', 'closes the game'],
  ['Alt+Space', 'opens the window menu'], ['Ctrl+Alt+Delete', 'is reserved by Windows'],
]);

/**
 * Check a shortcut such as "f11" or "alt + enter". Returns its label ('F11',
 * 'Alt+Enter'), or throws an Error saying what's wrong.
 */
function parseFullscreenKey(text) {
  const raw = String(text == null ? '' : text);
  if (raw.length > 40) throw new Error('That shortcut is too long');
  const parts = raw.split('+').map(p => p.trim()).filter(Boolean);
  if (raw.trim().endsWith('+') && parts.length) parts.push('+'); // "Ctrl++": not a key we know
  if (parts.length === 0) throw new Error('Type a shortcut such as F11 or Alt+Enter');
  const mods = new Set();
  for (const part of parts.slice(0, -1)) {
    const mod = MODIFIER_ALIASES.get(part.toLowerCase());
    if (!mod && WINDOWS_KEY.test(part)) throw new Error("The Windows key can't be part of the shortcut");
    if (!mod) throw new Error(`"${part}" isn't Ctrl, Alt or Shift`);
    if (mods.has(mod)) throw new Error(`${mod} is in the shortcut twice`);
    mods.add(mod);
  }
  const last = parts[parts.length - 1];
  const key = KEY_NAMES.get(last.toLowerCase());
  if (!key) {
    if (WINDOWS_KEY.test(last)) throw new Error('The Windows key can\'t be part of the shortcut');
    if (MODIFIER_ALIASES.has(last.toLowerCase())) throw new Error('Ctrl, Alt or Shift needs a key after it, e.g. Alt+Enter');
    throw new Error(`"${last}" isn't a key the stream can press`);
  }
  if (mods.size === 0 && !/^F\d+$/.test(key)) throw new Error(`Add Ctrl, Alt or Shift to ${key} (only an F-key works alone)`);
  const label = [...MODIFIER_NAMES.filter(m => mods.has(m)), key].join('+');
  if (REFUSED.has(label)) throw new Error(`${label} ${REFUSED.get(label)}, so it can't be used`);
  return label;
}

/**
 * The shortcut a game uses: its saved one ('' = none), or the default when
 * nothing (or something no longer valid) is saved.
 * @param {string|undefined} saved the 'fullscreenKeys' entry
 * @param {boolean} custom the Launch button runs a custom command
 * @returns {string} a label, or '' for none
 */
function effectiveFullscreenKey(saved, custom) {
  if (saved === '') return '';
  if (typeof saved === 'string') {
    try {
      return parseFullscreenKey(saved);
    } catch { /* a bad saved value counts as the default */ }
  }
  return custom ? DEFAULT_FULLSCREEN_KEY : '';
}

module.exports = { DEFAULT_FULLSCREEN_KEY, parseFullscreenKey, effectiveFullscreenKey };
