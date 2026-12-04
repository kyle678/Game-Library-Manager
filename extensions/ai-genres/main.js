/**
 * AI genre detection, main process side.
 *
 * Asks a local Ollama model for the genres of games that have neither Steam
 * genres nor genres the user set by hand, and shows the answers through
 * ctx.genres (see extensions/README.md). Uses only the extension context.
 *
 * Saved in the extension's storage (moved over from the app's old store keys):
 *   'aiGenreSettings': { enabled, endpoint, model }
 *   'aiGenreCache':    gameId -> { genres, isGame, model, at }
 */
const ollama = require('./ollama');

const DEFAULTS = { enabled: false, endpoint: '', model: 'qwen3.6-coder:latest' };

let ctx = null;
let running = false;        // background classification in progress
let scanGeneration = 0;     // bumped on every scan, so a batch from an older scan stops
let stopper = null;         // AbortController for requests in flight; aborted when turned off

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function settings() {
  const saved = ctx.storage.get('aiGenreSettings', {});
  const s = isObject(saved) ? saved : {};
  return {
    enabled: s.enabled === true,
    endpoint: typeof s.endpoint === 'string' ? s.endpoint : DEFAULTS.endpoint,
    model: typeof s.model === 'string' && s.model ? s.model : DEFAULTS.model,
  };
}

function cache() {
  const saved = ctx.storage.get('aiGenreCache', {});
  return isObject(saved) ? saved : {};
}

/** Show a saved answer as the game's suggested genres. */
function showAnswer(gameId, entry) {
  if (!isObject(entry)) return;
  ctx.genres.suggest(gameId, {
    genres: Array.isArray(entry.genres) ? entry.genres : [],
    source: typeof entry.model === 'string' && entry.model ? entry.model : 'AI',
    notAGame: entry.isGame === false,
  });
}

function saveAnswer(game, result, model) {
  const entry = { genres: result.genres, isGame: result.isGame, model, at: Date.now() };
  const all = cache();
  all[game.id] = entry;
  ctx.storage.set('aiGenreCache', all);
  showAnswer(game.id, entry);
  return { id: game.id, genres: entry.genres, isGame: entry.isGame, model };
}

/** Games with no Steam genres, no hand-edited genres and no earlier answer. */
function gamesNeedingAnswer() {
  const answered = cache();
  return ctx.games.list().filter(g =>
    (!g.genres || g.genres.length === 0) &&
    !g.customGenres &&
    !Object.prototype.hasOwnProperty.call(answered, g.id));
}

/**
 * Runs in the background after a scan (and after the settings change): asks the
 * model about each game that needs it, one at a time; each answer shows as it arrives.
 */
async function classifyMissing() {
  if (!ctx) return;
  const current = settings();
  if (!current.enabled || running) return;
  const pending = gamesNeedingAnswer();
  if (pending.length === 0) return;

  const me = ctx;
  const { signal } = stopper;
  const generation = scanGeneration;
  running = true;
  let done = 0;
  me.ipc.send('status', { running: true, total: pending.length, done, model: current.model });
  try {
    for (const game of pending) {
      if (ctx !== me || generation !== scanGeneration) break;
      const result = await ollama.classifyGame(current.endpoint, current.model, game, me.genres.steam, signal);
      if (ctx !== me) return;
      saveAnswer(game, result, current.model);
      done++;
    }
    me.ipc.send('status', { running: false, total: pending.length, done, model: current.model });
  } catch (err) {
    if (ctx !== me) return; // turned off mid-request
    me.log.error('AI genre detection failed:', err.message);
    me.ipc.send('status', { running: false, total: pending.length, done, error: err.message });
  } finally {
    running = false;
  }
  // A rescan happened while this batch ran; classify the new results.
  if (ctx === me && generation !== scanGeneration) classifyMissing();
}

function startClassifying() {
  classifyMissing().catch(err => { if (ctx) ctx.log.error('AI genre detection failed:', err); });
}

function activate(context) {
  ctx = context;
  running = false;
  stopper = new AbortController();

  // Saved answers show right away, without asking the model.
  for (const [gameId, entry] of Object.entries(cache())) showAnswer(gameId, entry);

  ctx.ipc.handle('get', () => {
    const current = settings();
    let resolvedEndpoint = null;
    try {
      resolvedEndpoint = ollama.resolveEndpoint(current.endpoint);
    } catch {
      // invalid saved endpoint; the page shows the raw value
    }
    return { settings: current, resolvedEndpoint, defaultEndpoint: ollama.resolveEndpoint('') };
  });

  ctx.ipc.handle('save', (input) => {
    if (!isObject(input)) return { success: false, error: 'Invalid settings' };
    const endpoint = typeof input.endpoint === 'string' ? input.endpoint.trim().slice(0, 200) : '';
    const model = typeof input.model === 'string' ? input.model.trim().slice(0, 200) : '';
    if (endpoint) {
      try {
        ollama.resolveEndpoint(endpoint);
      } catch {
        return { success: false, error: 'The Ollama address is not a valid URL' };
      }
    }
    const enabled = input.enabled === true;
    if (enabled && !model) return { success: false, error: 'Choose a model for AI genre detection' };

    const next = { enabled, endpoint, model: model || DEFAULTS.model };
    ctx.storage.set('aiGenreSettings', next);
    if (enabled) startClassifying();
    return { success: true, settings: next };
  });

  ctx.ipc.handle('models', async (endpoint) => {
    try {
      return await ollama.listModels(typeof endpoint === 'string' ? endpoint.trim() : '');
    } catch (err) {
      return { error: err.message };
    }
  });

  ctx.ipc.handle('classify', async (gameId) => {
    const game = ctx.games.get(gameId);
    if (!game) return { success: false, error: 'Game not found. Try rescanning.' };
    const current = settings();
    if (!current.enabled) return { success: false, error: 'AI genre detection is turned off in Settings' };
    const me = ctx;
    try {
      const result = await ollama.classifyGame(current.endpoint, current.model, game, me.genres.steam, stopper.signal);
      if (ctx !== me) return { success: false, error: 'AI Genre Detection was turned off' };
      return { success: true, ...saveAnswer(game, result, current.model) };
    } catch (err) {
      return { success: false, error: err.message };
    }
  });

  ctx.on('games-scanned', () => {
    scanGeneration++;
    startClassifying();
  });

  // Turned on while the app runs: the games are already scanned.
  if (ctx.games.list().length > 0) startClassifying();
}

function deactivate() {
  if (stopper) stopper.abort();
  stopper = null;
  ctx = null;
  running = false;
}

module.exports = { activate, deactivate };
