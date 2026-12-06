/**
 * A game's full screen shortcut (the app's per-game setting, read-only to
 * extensions as game.launchCommand.fullscreenKey: 'F11', 'Alt+Enter' or null)
 * turned into the keys the stream helper presses. The app checks the setting
 * when it's saved (src/fullscreen-key.js); this checks it again, with the same
 * rules, so a bad value never reaches the helper, which checks once more
 * (input-helper.cs FullscreenKey).
 *
 * A shortcut is one to three of Ctrl, Alt and Shift plus a key, or an F-key
 * alone. Never the Windows keys, and never a combination that leaves or
 * closes the game (Alt+Tab, Alt+F4, Ctrl+Esc ...).
 */
const { KEYS } = require('./input');

const MODIFIERS = new Map([['Ctrl', 'ControlLeft'], ['Alt', 'AltLeft'], ['Shift', 'ShiftLeft']]);
const NAMED = new Map([
  ['Enter', 'Enter'], ['Space', 'Space'], ['Backspace', 'Backspace'], ['Tab', 'Tab'], ['Escape', 'Escape'],
  ['Insert', 'Insert'], ['Delete', 'Delete'], ['Home', 'Home'], ['End', 'End'], ['PageUp', 'PageUp'],
  ['PageDown', 'PageDown'], ['Up', 'ArrowUp'], ['Down', 'ArrowDown'], ['Left', 'ArrowLeft'], ['Right', 'ArrowRight'],
]);
const REFUSED = /^(?:(?:Ctrl\+)?Alt\+(?:Shift\+)?(?:Tab|Escape|F4|Space)|Ctrl\+(?:Shift\+)?Escape|Ctrl\+Alt\+(?:Shift\+)?(?:Delete|Escape))$/;

/** KeyboardEvent.code of the key part of a label: 'K', '5', 'F11', 'Enter'; null if not allowed. */
function keyCode(name) {
  let code = null;
  if (/^[A-Z]$/.test(name)) code = `Key${name}`;
  else if (/^[0-9]$/.test(name)) code = `Digit${name}`;
  else if (/^F([1-9]|1[0-5])$/.test(name)) code = name;
  else code = NAMED.get(name) || null;
  return code && KEYS.has(code) ? code : null;
}

/**
 * The keys of a full screen shortcut label, modifiers first and the key last
 * (KeyboardEvent.code values), or null when there's none or it isn't allowed.
 * @param {unknown} label
 * @returns {{ label: string, codes: string[] } | null}
 */
function fullscreenKeyCodes(label) {
  if (typeof label !== 'string' || !label || label.length > 40) return null;
  const parts = label.split('+');
  const key = parts.pop();
  const seen = new Set();
  const codes = [];
  for (const mod of ['Ctrl', 'Alt', 'Shift']) {
    if (!parts.includes(mod)) continue;
    seen.add(mod);
    codes.push(MODIFIERS.get(mod));
  }
  if (seen.size !== parts.length) return null; // unknown or repeated modifier, or out of order
  if (parts.join('+') !== [...seen].join('+')) return null;
  const code = keyCode(key);
  if (!code) return null;
  if (!codes.length && !/^F\d+$/.test(key)) return null; // only an F-key works alone
  if (REFUSED.test(label)) return null;
  codes.push(code);
  return { label, codes };
}

/** The game's full screen shortcut as the app has it now ({ label, codes } or null). */
function gameFullscreenKey(ctx, gameId) {
  const game = ctx.games.get(gameId);
  const command = game && game.launchCommand;
  return command ? fullscreenKeyCodes(command.fullscreenKey) : null;
}

module.exports = { fullscreenKeyCodes, gameFullscreenKey };
