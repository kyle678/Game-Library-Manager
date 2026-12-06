/**
 * Controller extension, main process side.
 *
 * Runs the controller helper (see mapper.js) and tells it which game folders use
 * which layout. Uses only the extension context (ctx); see extensions/README.md.
 *
 * Saved in the extension's storage (moved over from the app's old store keys):
 *   'controller':      { enabled, defaultProfile }
 *   'controllerGames': gameId -> { enabled, layout, profile }
 */
const path = require('path');
const pad = require('./mapper');

let ctx = null;
let mapper = null;
let previewOpen = false;  // the layout editor is open
let mappedGames = 0;      // games ticked for controller mapping

function settings() {
  const saved = ctx.storage.get('controller', {}) || {};
  return {
    enabled: saved.enabled !== false,
    defaultProfile: pad.normalizeProfile(saved.defaultProfile),
  };
}

function gameSettings() {
  return ctx.storage.get('controllerGames', {}) || {};
}

/** Tell the helper which game folders get which layout. */
function pushConfig() {
  if (!mapper) return;
  const { defaultProfile } = settings();
  const saved = gameSettings();
  const games = [];
  for (const game of ctx.games.list()) {
    const setting = pad.normalizeGameSetting(saved[game.id], defaultProfile);
    if (!setting.enabled) continue;
    games.push({ dir: game.path, profile: setting.layout === 'custom' ? setting.profile : defaultProfile });
  }
  mappedGames = games.length;
  mapper.configure(games);
  updateRunning();
}

/**
 * Run the helper while at least one game is ticked for mapping (and mapping is on
 * in Settings), or while the layout editor shows the live preview.
 */
function updateRunning() {
  if (!mapper) return;
  if ((settings().enabled && mappedGames > 0) || previewOpen) mapper.start();
  else mapper.stop();
}

function statusForRenderer(status = mapper.status) {
  let activeGameId = null;
  if (status.activeDir) {
    const dir = status.activeDir.toLowerCase();
    for (const game of ctx.games.list()) {
      if (dir === path.resolve(game.path).toLowerCase().replace(/[\\/]+$/, '') + path.sep) {
        activeGameId = game.id;
        break;
      }
    }
  }
  return {
    enabled: settings().enabled,
    mappedGames,
    running: status.running,
    device: status.device,
    activeGameId,
    elevated: status.elevated,
    error: status.error,
  };
}

function sendStatus() {
  if (mapper) ctx.ipc.send('status', statusForRenderer());
}

function activate(context) {
  ctx = context;
  previewOpen = false;
  mappedGames = 0;
  mapper = new pad.ControllerMapper(
    ctx.dataPath,
    // ctx is null once turned off; a helper build still finishing may report after that.
    (status) => { if (ctx) ctx.ipc.send('status', statusForRenderer(status)); },
    (state) => { if (ctx) ctx.ipc.send('state', state); },
    ctx.log,
  );

  ctx.ipc.handle('get', () => ({
    ...settings(),
    builtInProfile: pad.normalizeProfile(pad.DEFAULT_PROFILE),
    buttons: pad.BUTTONS,
    actions: [...pad.ACTIONS.keys()],
    status: statusForRenderer(),
  }));

  ctx.ipc.handle('save', (input) => {
    if (!input || typeof input !== 'object') return { success: false, error: 'Invalid settings' };
    const current = settings();
    const next = {
      enabled: typeof input.enabled === 'boolean' ? input.enabled : current.enabled,
      defaultProfile: 'defaultProfile' in input ? pad.normalizeProfile(input.defaultProfile) : current.defaultProfile,
    };
    ctx.storage.set('controller', next);
    pushConfig();
    sendStatus();
    return { success: true, ...next };
  });

  ctx.ipc.handle('game-get', (gameId) => {
    const game = ctx.games.get(gameId);
    if (!game) return { success: false, error: 'Game not found' };
    const { defaultProfile } = settings();
    return { success: true, ...pad.normalizeGameSetting(gameSettings()[game.id], defaultProfile), defaultProfile };
  });

  ctx.ipc.handle('game-save', (gameId, input) => {
    const game = ctx.games.get(gameId);
    if (!game) return { success: false, error: 'Game not found' };
    const setting = pad.normalizeGameSetting(input, settings().defaultProfile);
    const all = gameSettings();
    if (!setting.enabled && setting.layout === 'default' && !setting.profile) delete all[game.id];
    else all[game.id] = setting;
    ctx.storage.set('controllerGames', all);
    pushConfig();
    sendStatus();
    return { success: true, ...setting };
  });

  // For streaming clients' pre-launch panel: mapping on/off and which layout (the layouts
  // themselves are edited on this PC only).
  ctx.gameSettings.register({
    id: 'game',
    title: 'Controller as keyboard & mouse',
    fields: [
      { key: 'enabled', label: 'Map the controller to keyboard and mouse in this game', type: 'boolean' },
      { key: 'layout', label: 'Layout', type: 'enum', options: [{ value: 'default', label: 'Default layout' }, { value: 'custom', label: 'This game\'s own layout' }] },
    ],
    get(gameId) {
      const s = pad.normalizeGameSetting(gameSettings()[gameId], settings().defaultProfile);
      return { enabled: s.enabled, layout: s.layout };
    },
    set(gameId, values) {
      const all = gameSettings();
      const current = pad.normalizeGameSetting(all[gameId], settings().defaultProfile);
      const setting = pad.normalizeGameSetting({ ...current, ...values }, settings().defaultProfile);
      if (!setting.enabled && setting.layout === 'default' && !setting.profile) delete all[gameId];
      else all[gameId] = setting;
      ctx.storage.set('controllerGames', all);
      pushConfig();
      sendStatus();
    },
  });

  ctx.ipc.handle('preview', (on) => {
    previewOpen = Boolean(on);
    mapper.setMonitoring(previewOpen);
    updateRunning();
    return { success: true };
  });

  ctx.on('games-scanned', pushConfig);
  pushConfig();
}

function deactivate() {
  if (mapper) mapper.stop();
  mapper = null;
  ctx = null;
}

module.exports = { activate, deactivate };
