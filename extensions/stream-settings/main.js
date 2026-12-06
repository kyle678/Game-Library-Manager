/**
 * Stream Settings: per-game choices for streams of this PC's games, shown
 * first in the streaming clients' pre-launch panel (ctx.gameSettings, order 0).
 *
 * Where each choice lives, and why:
 *   On this PC (the host), here: what the host itself enforces or does.
 *     input          'all' | 'pad': controller only drops the client's keyboard and mouse here,
 *                    in HostSession, so a client can't get around it
 *     padAs          'default' | 'match' | 'xbox' | 'ds4': what a client's controller becomes on
 *                    this PC (the virtual controller is made here); 'default' leaves Phone
 *                    Streaming's own setting (or "match") in charge
 *     fullscreenKey  press the game's own full screen shortcut here once the game this stream
 *                    started is in front (HostSession, the key set in the app or F11; never a key
 *                    from the client)
 *   On the client, per host and game (Game Streaming's storage on a PC, the phone's browser
 *   storage): the picture quality, frame rate cap and priority, and whether the stream window
 *   opens in full screen. Those are about the screen and connection the stream is watched on: a
 *   laptop and a phone streaming the same game want different ones. The clients show them in
 *   this same "Stream Settings" section (theirs show even when this extension is off here).
 *
 * Other extensions read a game's host choices with
 * ctx.extensions.call('stream-settings', 'host-prefs', gameId)
 *   -> { input, padAs (null for default), fullscreenKey }.
 *
 * Storage: games: { gameId: { input, padAs, fullscreenKey } } (only games with a change).
 */

const FIELDS = Object.freeze([
  {
    key: 'input',
    label: 'Input',
    type: 'enum',
    options: [
      { value: 'all', label: 'Keyboard, mouse and controller' },
      { value: 'pad', label: 'Controller only' },
    ],
    help: 'Controller only: the host ignores the streaming PC\'s keyboard and mouse. A phone always sends only its controller.',
  },
  {
    key: 'padAs',
    label: 'Controller type on the host',
    type: 'enum',
    options: [
      { value: 'default', label: 'Default (Phone Streaming\'s setting, or match)' },
      { value: 'match', label: 'Match the controller' },
      { value: 'xbox', label: 'Xbox 360 controller' },
      { value: 'ds4', label: 'DualShock 4' },
    ],
    help: 'What a streamed controller becomes for this game. Match: a DualShock 4 stays one, anything else is an Xbox 360 controller.',
  },
  {
    key: 'fullscreenKey',
    label: 'Press the game\'s full screen shortcut when it starts',
    type: 'boolean',
    help: 'Once the game a stream starts is in front, the host presses its full screen shortcut (set in the game\'s launch options on the host, F11 if none). Not when you resume a running game.',
  },
]);
const DEFAULTS = Object.freeze({ input: 'all', padAs: 'default', fullscreenKey: false });

let ctx = null;

function all() {
  const saved = ctx.storage.get('games', {});
  return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
}

const allows = (field, value) => (field.type === 'boolean' ? typeof value === 'boolean' : field.options.some(o => o.value === value));

function read(gameId) {
  const saved = all()[gameId] || {};
  const out = {};
  for (const f of FIELDS) out[f.key] = allows(f, saved[f.key]) ? saved[f.key] : DEFAULTS[f.key];
  return out;
}

/** values: already checked against FIELDS by the app (ctx.gameSettings). */
function write(gameId, values) {
  const next = { ...read(gameId), ...values };
  const games = all();
  if (FIELDS.every(f => next[f.key] === DEFAULTS[f.key])) delete games[gameId];
  else games[gameId] = next;
  ctx.storage.set('games', games);
}

function activate(context) {
  ctx = context;
  ctx.gameSettings.register({
    id: 'stream',
    title: 'Stream Settings',
    order: 0, // first in the pre-launch panel
    fields: FIELDS,
    get: gameId => read(gameId),
    set: (gameId, values) => write(gameId, values),
  });
  ctx.extensions.provide('host-prefs', (gameId) => {
    if (typeof gameId !== 'string' || !ctx.games.get(gameId)) return { ...DEFAULTS, padAs: null };
    const p = read(gameId);
    return { input: p.input, padAs: p.padAs === 'default' ? null : p.padAs, fullscreenKey: p.fullscreenKey };
  });
  ctx.on('game-removed', ({ id }) => {
    const games = all();
    if (!games[id]) return;
    delete games[id];
    ctx.storage.set('games', games);
  });
}

function deactivate() {
  ctx = null;
}

module.exports = { activate, deactivate, FIELDS };
