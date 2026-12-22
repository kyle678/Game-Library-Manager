// ===================================
// Frame Mode, page side: "Play in frame mode" in the game panel and the right-click
// menu, and a Settings section.
// ===================================
(() => {
  const EXT = 'frame-mode';
  const glm = window.glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);

  let info = { settings: { percent: 96, inputs: true }, percents: [96], playing: [] };
  let settingsEl = null;
  const isPlaying = game => info.playing.includes(game.id);

  async function load() {
    try {
      info = await call('get');
      fillSettings();
      glm.refreshGameDetail();
    } catch (err) {
      console.error(`[ext:${EXT}] Could not load:`, err);
    }
  }

  async function playOrLeave(game) {
    if (isPlaying(game)) {
      await call('leave', game.id);
      return;
    }
    const result = await call('play', game.id);
    if (!result.success) glm.notify(`Could not start in frame mode: ${result.error}`, 'error');
  }

  const label = game => (isPlaying(game) ? 'Leave frame mode' : 'Play in frame mode');

  function fillSettings() {
    if (!settingsEl) return;
    const size = settingsEl.querySelector('#fmPercent');
    size.innerHTML = info.percents.map(p => `<option value="${p}">${p}% of the screen</option>`).join('');
    size.value = String(info.settings.percent);
    settingsEl.querySelector('#fmInputs').checked = info.settings.inputs;
  }

  async function save(patch) {
    try {
      info.settings = await call('set', patch);
    } catch {
      glm.notify('Could not save the setting', 'error');
    }
    fillSettings();
  }

  function renderSettings(el) {
    settingsEl = el;
    el.innerHTML = `
      <label class="fm-field">
        <span>Game size</span>
        <select id="fmPercent" aria-label="Game size"></select>
      </label>
      <label class="toggle-row">
        <input type="checkbox" id="fmInputs">
        <span>Show your inputs (keyboard and mouse, or a controller)</span>
      </label>
      <p class="setting-hint">
        Start a game with <strong>Play in frame mode</strong> in its panel or right-click menu. Set the game to
        <strong>windowed</strong> in its own display settings: in borderless or fullscreen most games would be cut off instead
        of scaled. The PC Spider-Man games are switched for you, and back afterwards.
      </p>
      <p class="setting-hint">The input display looks only at the keys it draws, only while a framed game is on screen, and saves nothing.</p>`;
    el.querySelector('#fmPercent').addEventListener('change', e => save({ percent: Number(e.target.value) }));
    el.querySelector('#fmInputs').addEventListener('change', e => save({ inputs: e.target.checked }));
    fillSettings();
  }

  glm.registerSettingsSection({ id: EXT, title: 'Frame Mode', render: renderSettings, onOpen: load });
  glm.registerLaunchAction({
    id: `${EXT}:play`,
    label,
    title: 'Slightly smaller than the screen, with PC figures and your inputs in the space left over',
    onClick: playOrLeave,
  });
  glm.registerGameMenuItem({ id: `${EXT}:menu`, label, onClick: playOrLeave });
  glm.on(EXT, 'changed', load);
  load();
})();
