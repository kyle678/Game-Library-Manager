// ===================================
// Frame Mode, page side: "Play in frame mode" in the game panel and the right-click
// menu, and a Settings section.
// ===================================
(() => {
  const EXT = 'frame-mode';
  const glm = window.glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);

  let info = { settings: { percent: 96, strip: 'below', inputs: true, cover: true, border: 'tint', color: '#101820' }, percents: [96], playing: [] };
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
    settingsEl.querySelector('#fmStrip').value = info.settings.strip;
    settingsEl.querySelector('#fmInputs').checked = info.settings.inputs;
    settingsEl.querySelector('#fmCover').checked = info.settings.cover;
    settingsEl.querySelector('#fmBorder').value = info.settings.border;
    settingsEl.querySelector('#fmColor').value = info.settings.color;
    settingsEl.querySelector('#fmColorRow').hidden = info.settings.border !== 'color';
    settingsEl.querySelector('#fmFadeHint').hidden = info.settings.border !== 'fade';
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
      <label class="fm-field">
        <span>Position</span>
        <select id="fmStrip" aria-label="Position">
          <option value="below">Game at the top, stats below it</option>
          <option value="above">Game at the bottom, stats above it</option>
        </select>
      </label>
      <label class="fm-field">
        <span>Border</span>
        <select id="fmBorder" aria-label="Border">
          <option value="tint">Dark, with the app's color</option>
          <option value="black">Pure black</option>
          <option value="color">A color you pick</option>
          <option value="fade">Black, with the game's edges fading out (experimental)</option>
        </select>
      </label>
      <label class="fm-field" id="fmColorRow">
        <span>Border color</span>
        <input type="color" id="fmColor" aria-label="Border color">
      </label>
      <p class="setting-hint" id="fmFadeHint">The cover isn't shown with this one.</p>
      <label class="toggle-row">
        <input type="checkbox" id="fmCover">
        <span>Show the game's cover on the left</span>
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
      <p class="setting-hint">Changes show right away on a game that's already framed.</p>
      <p class="setting-hint">The input display looks only at the keys it draws, only while a framed game is on screen, and saves nothing.</p>`;
    el.querySelector('#fmPercent').addEventListener('change', e => save({ percent: Number(e.target.value) }));
    el.querySelector('#fmStrip').addEventListener('change', e => save({ strip: e.target.value }));
    el.querySelector('#fmBorder').addEventListener('change', e => save({ border: e.target.value }));
    el.querySelector('#fmColor').addEventListener('change', e => save({ color: e.target.value }));
    el.querySelector('#fmCover').addEventListener('change', e => save({ cover: e.target.checked }));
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
