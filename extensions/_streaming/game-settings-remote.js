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
 * Stream Settings' own section is in stream-settings.js.
 */

const WRITE_WINDOW_MS = 10 * 1000;
const WRITES_PER_WINDOW = 20;       // per paired device
const MAX_TRACKED_DEVICES = 200;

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

module.exports = { createRemoteGameSettings };
