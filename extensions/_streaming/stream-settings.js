/**
 * Stream Settings, host side: per-game choices for streams of this PC's games,
 * part of Game Streaming and Phone Streaming (not an extension of its own).
 * Shown first in the streaming clients' pre-launch panel and in the game's
 * settings here (ctx.gameSettings group "stream", order 0).
 *
 *   input          'all' | 'pad': controller only drops a client's keyboard and mouse here,
 *                  in HostSession, so a client can't get around it
 *   padAs          'default' | 'match' | 'xbox' | 'ds4': what a client's controller becomes on
 *                  this PC (the virtual controller is made here); 'default' leaves Phone
 *                  Streaming's own setting (or "match") in charge
 *   fullscreenKey  press the game's own full screen shortcut here once the game this stream
 *                  started is in front (the key set in the app or F11; never a key from a client)
 *
 * The picture quality, frame rate cap, priority and full screen window are the client's own
 * (Game Streaming's storage on a PC, the phone's browser storage): a laptop and a phone
 * streaming the same game want different ones.
 *
 * Both streaming extensions load this one module (it's shared: _streaming isn't an extension
 * folder, so turning an extension off doesn't unload it) and attach their ctx. One section is
 * registered, by the first attached extension; when that one is turned off, the next takes it
 * over. The values are saved in every attached extension's storage ("hostStreamSettings":
 * { updatedAt, games: { gameId: { input, padAs, fullscreenKey } } }, only games with a
 * change), and the newest copy wins, so they're the same whichever of the two is on.
 */

const GROUP_ID = 'stream';
const STORAGE_KEY = 'hostStreamSettings';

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

/** Attached streaming extensions, in the order they attached: [{ ctx, off }]. */
const attached = [];

const isObject = v => Boolean(v) && typeof v === 'object' && !Array.isArray(v);

/** The newest saved copy among the attached extensions: { updatedAt, games }. */
function saved() {
  let best = { updatedAt: 0, games: {} };
  for (const { ctx } of attached) {
    const copy = ctx.storage.get(STORAGE_KEY, null);
    if (isObject(copy) && isObject(copy.games) && Number.isFinite(copy.updatedAt) && copy.updatedAt >= best.updatedAt) best = copy;
  }
  return best;
}

function save(games) {
  const copy = { updatedAt: Math.max(Date.now(), saved().updatedAt + 1), games };
  for (const { ctx } of attached) ctx.storage.set(STORAGE_KEY, copy);
}

const allows = (field, value) => (field.type === 'boolean' ? typeof value === 'boolean' : field.options.some(o => o.value === value));

function read(gameId) {
  const one = saved().games[gameId] || {};
  const out = {};
  for (const f of FIELDS) out[f.key] = allows(f, one[f.key]) ? one[f.key] : DEFAULTS[f.key];
  return out;
}

/** values: already checked against FIELDS by the app (ctx.gameSettings). */
function write(gameId, values) {
  const next = { ...read(gameId), ...values };
  const games = { ...saved().games };
  if (FIELDS.every(f => next[f.key] === DEFAULTS[f.key])) delete games[gameId];
  else games[gameId] = next;
  save(games);
}

function forget(gameId) {
  const games = { ...saved().games };
  if (!games[gameId]) return;
  delete games[gameId];
  save(games);
}

/** Register the section with the first attached extension, if none has it. */
function registerSection() {
  if (attached.length === 0 || attached.some(a => a.off)) return;
  const first = attached[0];
  first.off = first.ctx.gameSettings.register({
    id: GROUP_ID,
    title: 'Stream Settings',
    order: 0, // first in the pre-launch panel
    fields: FIELDS,
    get: gameId => read(gameId),
    set: (gameId, values) => write(gameId, values),
  });
}

/**
 * Called from a streaming extension's activate(). Returns detach(), for its deactivate().
 */
function attachStreamSettings(ctx) {
  const entry = { ctx, off: null };
  attached.push(entry);
  // Bring this extension's copy up to date (it may have been off while the other changed them).
  const newest = saved();
  if (newest.updatedAt > 0) ctx.storage.set(STORAGE_KEY, newest);
  registerSection();
  const offRemoved = ctx.on('game-removed', ({ id }) => forget(id));
  let done = false;
  return function detach() {
    if (done) return;
    done = true;
    offRemoved();
    const i = attached.indexOf(entry);
    if (i !== -1) attached.splice(i, 1);
    if (entry.off) {
      try { entry.off(); } catch { /* already removed with the extension */ }
    }
    registerSection(); // the other streaming extension takes the section over
  };
}

/**
 * The host's choices for a game, as the host applies them:
 * { input: 'all' | 'pad', padAs: 'match' | 'xbox' | 'ds4' | null, fullscreenKey: boolean }.
 */
function streamPrefsFor(gameId) {
  if (typeof gameId !== 'string' || attached.length === 0) return { input: 'all', padAs: null, fullscreenKey: false };
  const p = read(gameId);
  return { input: p.input, padAs: p.padAs === 'default' ? null : p.padAs, fullscreenKey: p.fullscreenKey };
}

module.exports = { attachStreamSettings, streamPrefsFor, FIELDS };
