// ===================================
// Back Up Saves After Playing, page side: the Settings section, a per-game
// checkbox in the game panel with what happened last time, and the same
// switch in the right-click menu on a game's tile. Toasts come from main.js
// (ctx.notify).
// The backups themselves are made by main.js. Uses only window.glm.
// ===================================
(() => {
  const EXT = 'save-backup-on-exit';
  const glm = window.glm;
  const { escapeHtml } = glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);

  let settings = null;
  let skipped = new Set();
  let last = {}; // gameId -> { at, result, message }
  let body = null;

  async function load() {
    const info = await call('get');
    settings = info.settings;
    skipped = new Set(info.skipped);
    last = info.last || {};
  }

  // ===================================
  // Settings
  // ===================================

  function renderSettingsSection(el) {
    body = el;
    el.innerHTML = `
      <div class="sbe-fields">
        <div class="sbe-keep-row">
          <label for="sbeKeep">Keep the newest</label>
          <input type="number" id="sbeKeep" min="1" max="50" step="1">
          <span>automatic backups per game</span>
        </div>
        <label class="toggle-row">
          <input type="checkbox" id="sbeOnlyChosen">
          <span>Only back up games whose save folder I chose myself</span>
        </label>
        <label class="toggle-row">
          <input type="checkbox" id="sbeNotify">
          <span>Show a message after each backup</span>
        </label>
        <p class="setting-hint">When a game started from the app closes, its saves are backed up if they changed since the last backup. Older automatic backups are deleted; your own backups are never touched. Turn it off for a single game in its panel.</p>
      </div>`;
    el.querySelector('#sbeKeep').addEventListener('change', (e) => {
      const keep = Math.round(Number(e.target.value));
      if (Number.isFinite(keep)) save({ keep });
      else e.target.value = settings.keep;
    });
    el.querySelector('#sbeOnlyChosen').addEventListener('change', (e) => save({ onlyChosen: e.target.checked }));
    el.querySelector('#sbeNotify').addEventListener('change', (e) => save({ notify: e.target.checked }));
  }

  async function fillSettings() {
    if (!body) return;
    try {
      await load();
    } catch (err) {
      console.error(`[ext:${EXT}] Error loading settings:`, err);
      return;
    }
    body.querySelector('#sbeKeep').value = settings.keep;
    body.querySelector('#sbeOnlyChosen').checked = settings.onlyChosen;
    body.querySelector('#sbeNotify').checked = settings.notify;
  }

  async function save(patch) {
    try {
      settings = await call('set-settings', patch);
    } catch (err) {
      glm.notify('Could not save the backup settings', 'error');
    }
    fillSettings(); // shows the value that was actually saved (e.g. a clamped count)
  }

  // ===================================
  // Game panel
  // ===================================

  function whenText(at) {
    const date = new Date(at);
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
  }

  function sectionHTML(game) {
    if (!settings) return '';
    const on = !skipped.has(game.id);
    const entry = on ? last[game.id] : null;
    const status = entry
      ? `<span class="sbe-last${entry.result === 'failed' ? ' error' : ''}">${escapeHtml(whenText(entry.at))}: ${escapeHtml(entry.message || '')}</span>`
      : '';
    return `
      <div class="sbe-section">
        <label class="sbe-toggle" title="When you close this game, back up its saves if they changed.">
          <input type="checkbox" data-sbe-on${on ? ' checked' : ''}>
          <span>Back up saves after playing</span>
        </label>
        ${status}
      </div>`;
  }

  async function setOn(game, on) {
    try {
      skipped = new Set(await call('set-enabled-for-game', game.id, on));
    } catch (err) {
      glm.notify('Could not save the backup setting', 'error');
    }
    glm.refreshGameDetail();
  }

  // ===================================
  // Registration
  // ===================================

  glm.registerSettingsSection({
    id: EXT,
    title: 'Back Up Saves After Playing',
    render: renderSettingsSection,
    onOpen: fillSettings,
  });

  glm.registerGameDetailSection({
    id: EXT,
    title: 'Auto backup',
    summary: game => (skipped.has(game.id) ? 'Off' : 'On'),
    render: sectionHTML,
    onChange(e, game) {
      if (e.target.matches('[data-sbe-on]')) setOn(game, e.target.checked);
    },
  });

  glm.on(EXT, 'result', ({ gameId, ...entry }) => {
    last[gameId] = entry;
    if (glm.currentGameId() === gameId) glm.refreshGameDetail();
  });

  // Turn it on or off for a game from the right-click menu on its tile (app 1.2.0 and later).
  if (glm.has && glm.has('registerGameMenuItem')) {
    glm.registerGameMenuItem({
      id: `${EXT}:toggle`,
      label: game => (skipped.has(game.id) ? 'Back up saves after playing' : 'Stop backing up saves after playing'),
      when: () => settings !== null,
      onClick: game => setOn(game, skipped.has(game.id)),
    });
  }

  load()
    .then(() => glm.refreshGameDetail())
    .catch(err => console.error(`[ext:${EXT}] Error loading settings:`, err));
})();
