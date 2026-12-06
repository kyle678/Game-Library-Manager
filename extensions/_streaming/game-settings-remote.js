/**
 * Per-game settings for streaming clients (host side), shared by Game
 * Streaming (link.js channel requests) and Phone Streaming (HTTPS API).
 *
 * A paired client may see and change only what extensions declared with
 * ctx.gameSettings.register: booleans, enums with fixed options and numbers
 * in a range. The extension host checks the game (installed, in the scan, not
 * hidden), that the group's extension is running, and every key and value
 * against the schema before the extension's set() runs. Here: the client is
 * a paired device (the caller passes its id), and its writes are rate-limited.
 *
 * Also reads Stream Settings' host-side choices for a game (streamPrefsFor),
 * which the host applies itself when it starts that game's stream.
 */

const WRITE_WINDOW_MS = 10 * 1000;
const WRITES_PER_WINDOW = 20;       // per paired device
const MAX_TRACKED_DEVICES = 200;
const STREAM_SETTINGS = 'stream-settings';

const INPUT_MODES = new Set(['all', 'pad']);
const PAD_TYPES = new Set(['match', 'xbox', 'ds4']);

/**
 * @param {object} ctx the streaming extension's ctx
 * @returns {{ list(gameId): Promise<object>, set(deviceId, gameId, group, values): Promise<object> }}
 */
function createRemoteGameSettings(ctx) {
  const writes = new Map(); // deviceId -> [timestamps]

  function allowWrite(deviceId) {
    const now = Date.now();
    const recent = (writes.get(deviceId) || []).filter(t => now - t < WRITE_WINDOW_MS);
    if (recent.length >= WRITES_PER_WINDOW) {
      writes.set(deviceId, recent);
      return false;
    }
    recent.push(now);
    writes.delete(deviceId);
    writes.set(deviceId, recent);
    while (writes.size > MAX_TRACKED_DEVICES) writes.delete(writes.keys().next().value);
    return true;
  }

  const hidden = gameId => ctx.library.hidden().includes(gameId);

  return {
    /** All groups for a game, in one answer: { groups: [...] }. */
    async list(gameId) {
      if (typeof gameId !== 'string' || hidden(gameId) || !ctx.games.get(gameId)) throw new Error('That game is not installed on this PC');
      return { groups: await ctx.gameSettings.list(gameId) };
    },
    /** Change one group's values: { values, error? }. Throws when refused. */
    async set(deviceId, gameId, group, values) {
      if (typeof deviceId !== 'string' || !deviceId) throw new Error('Not a paired device');
      if (typeof gameId !== 'string' || hidden(gameId) || !ctx.games.get(gameId)) throw new Error('That game is not installed on this PC');
      if (typeof group !== 'string') throw new Error('Choose the settings to change');
      if (!allowWrite(deviceId)) throw new Error('Too many changes at once. Wait a few seconds and try again.');
      return ctx.gameSettings.set(gameId, group, values);
    },
  };
}

/**
 * Stream Settings' host-side choices for a game, as the host applies them:
 * { input: 'all' | 'pad', padAs: 'match' | 'xbox' | 'ds4' | null, fullscreenKey: boolean }.
 * Defaults (nothing changed) when Stream Settings is off or fails.
 */
async function streamPrefsFor(ctx, gameId) {
  const none = { input: 'all', padAs: null, fullscreenKey: false };
  if (!ctx.extensions.has(STREAM_SETTINGS, 'host-prefs')) return none;
  try {
    const p = await ctx.extensions.call(STREAM_SETTINGS, 'host-prefs', gameId);
    return {
      input: p && INPUT_MODES.has(p.input) ? p.input : 'all',
      padAs: p && PAD_TYPES.has(p.padAs) ? p.padAs : null,
      fullscreenKey: Boolean(p && p.fullscreenKey === true),
    };
  } catch (err) {
    ctx.log.warn(`Stream Settings for ${gameId} could not be read: ${err.message}`);
    return none;
  }
}

module.exports = { createRemoteGameSettings, streamPrefsFor, STREAM_SETTINGS };
