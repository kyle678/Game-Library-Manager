// ===================================
// NVIDIA Frame Generation & Upscaling extension, page side: the Settings
// section (GPU status, overlay shortcut) and the per-game section in the
// game panel. Uses only window.glm (see extensions/README.md).
// ===================================
(() => {
  const EXT = 'nvidia-graphics';
  const glm = window.glm;
  const { escapeHtml } = glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);

  let defs = null;                 // { features, profilePrefix }
  let status = null;               // see statusForPage() in main.js
  const gameStates = new Map();    // game id -> state from main.js gameState()
  const loading = new Set();       // game ids being read
  const errors = new Map();        // game id -> last error message
  let settingsBody = null;

  const GROUPS = [
    ['framegen', 'Frame generation'],
    ['upscaling', 'Upscaling'],
    ['other', 'Other'],
  ];

  async function loadDefs() {
    if (!defs) defs = await call('definitions');
    return defs;
  }

  // ===================================
  // Settings
  // ===================================

  function gpuText() {
    if (!status || !status.gpu) return 'Checking the graphics driver…';
    if (status.gpu.error) return `NVIDIA driver not available: ${status.gpu.error}`;
    const gpus = status.gpu.gpus && status.gpu.gpus.length ? status.gpu.gpus.join(', ') : 'No NVIDIA GPU found';
    return `${gpus} · driver ${status.gpu.driver}`;
  }

  function shortcutText() {
    if (!status) return '';
    if (!status.overlay) return 'The in-game overlay is off.';
    if (status.shortcutError) return status.shortcutError;
    if (status.shortcutActive) {
      const game = status.playing ? glm.getGame(status.playing) : null;
      return `Active now${game ? ` for ${glm.displayName(game)}` : ''}: press ${status.shortcut} in the game.`;
    }
    return `${status.shortcut} works while a game you started from the library is running.`;
  }

  function updateSettingsView() {
    if (!settingsBody || !status) return;
    const gpu = settingsBody.querySelector('#nvgGpu');
    gpu.textContent = gpuText();
    gpu.classList.toggle('error', Boolean(status.gpu && status.gpu.error));
    settingsBody.querySelector('#nvgOverlay').checked = status.overlay;
    settingsBody.querySelector('#nvgShortcut').value = status.shortcut;
    const line = settingsBody.querySelector('#nvgShortcutStatus');
    line.textContent = shortcutText();
    line.classList.toggle('error', Boolean(status.shortcutError));
  }

  function renderSettingsSection(el) {
    settingsBody = el;
    el.innerHTML = `
      <p class="setting-hint" id="nvgGpu">Checking the graphics driver…</p>
      <label class="toggle-row">
        <input type="checkbox" id="nvgOverlay">
        <span>In-game overlay</span>
      </label>
      <div class="nvg-shortcut-row">
        <label for="nvgShortcut">Shortcut</label>
        <input type="text" id="nvgShortcut" readonly title="Click, then press the keys you want (with Ctrl, Alt or Shift)">
        <button class="secondary-btn field-btn" id="nvgShortcutReset" type="button">Default</button>
      </div>
      <p class="setting-hint" id="nvgShortcutStatus"></p>
      <details class="setting-fold">
        <summary>How it works</summary>
      <p class="setting-hint">Choose frame generation and upscaling per game, in its NVIDIA graphics section. They're saved in the NVIDIA driver profile for the game's exe (the one NVIDIA Profile Inspector and the NVIDIA App use), never in the global profile, and the driver reads them when the game starts. Unticking a game puts its profile back as it was. Turning this extension off puts every game's profile back; your choices are kept and written again when you turn it back on. Quitting the launcher leaves them in place.</p>
      <p class="setting-hint">The DLSS overrides only work in games that have DLSS built in; 3x and higher frame generation needs an RTX 50 series GPU. NVIDIA Smooth Motion (frame generation for games without DLSS) isn't here: this driver doesn't accept the per-game setting for it from other programs, so turn it on in the NVIDIA App.</p>
      <p class="setting-hint">The overlay opens over windowed and borderless games. Games in exclusive full screen may hide it or minimize when it opens.</p>
      </details>`;
    el.querySelector('#nvgOverlay').addEventListener('change', (e) => saveSettings({ overlay: e.target.checked }));
    const input = el.querySelector('#nvgShortcut');
    input.addEventListener('keydown', onShortcutKey);
    input.addEventListener('focus', () => { input.value = 'Press keys…'; });
    input.addEventListener('blur', () => updateSettingsView());
    el.querySelector('#nvgShortcutReset').addEventListener('click', () => {
      if (status) setShortcut(input, status.defaultShortcut);
    });
    input.addEventListener('change', () => saveSettings({ shortcut: input.value }));
    updateSettingsView();
  }

  /** As if it was typed: Settings holds it until Save. */
  function setShortcut(input, value) {
    input.value = value;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function onSettingsOpen() {
    try {
      status = await call('status', true);
      updateSettingsView();
    } catch (err) {
      console.error('[ext:nvidia-graphics] status failed:', err);
    }
  }

  async function saveSettings(patch) {
    try {
      status = await call('set-settings', patch);
      updateSettingsView();
    } catch (err) {
      glm.notify(err.message.replace(/^Error invoking remote method[^:]*:\s*(Error:\s*)?/, ''), 'error');
      updateSettingsView();
    }
  }

  const KEY_NAMES = {
    ' ': 'Space', ArrowUp: 'Up', ArrowDown: 'Down', ArrowLeft: 'Left', ArrowRight: 'Right',
    Insert: 'Insert', Delete: 'Delete', Home: 'Home', End: 'End', PageUp: 'PageUp', PageDown: 'PageDown',
  };

  /** Turn a key press into an Electron accelerator such as "Alt+Shift+G". */
  function onShortcutKey(event) {
    event.preventDefault();
    if (event.key === 'Escape' || event.key === 'Tab') {
      event.target.blur();
      return;
    }
    let key = null;
    if (/^Key[A-Z]$/.test(event.code)) key = event.code.slice(3);
    else if (/^Digit\d$/.test(event.code)) key = event.code.slice(5);
    else if (/^F\d{1,2}$/.test(event.key)) key = event.key;
    else if (KEY_NAMES[event.key]) key = KEY_NAMES[event.key];
    const mods = [];
    if (event.ctrlKey) mods.push('Ctrl');
    if (event.altKey) mods.push('Alt');
    if (event.shiftKey) mods.push('Shift');
    if (!key) {
      event.target.value = mods.length ? `${mods.join('+')}+…` : 'Press keys…';
      return;
    }
    if (mods.length === 0) {
      event.target.value = 'Add Ctrl, Alt or Shift';
      return;
    }
    const accelerator = [...mods, key].join('+');
    setShortcut(event.target, accelerator);
    event.target.blur();
  }

  // ===================================
  // Game panel
  // ===================================

  function featureControl(f, choices) {
    // "Needs a game restart" is said once for the section (see restartNote) unless only some settings need it.
    const allRestart = defs.features.every(x => x.restart);
    const badges = (f.dlssOnly ? '<span class="nvg-badge">DLSS games</span>' : '') +
      (f.restart && !allRestart ? '<span class="nvg-badge restart">needs game restart</span>' : '');
    let control;
    if (f.number) {
      control = `<input type="number" class="nvg-input" data-nvg-choice="${escapeHtml(f.key)}" min="${f.number.min}" max="${f.number.max}" step="1" value="${escapeHtml(choices[f.key])}">`;
    } else {
      control = `<select class="nvg-input" data-nvg-choice="${escapeHtml(f.key)}">${f.options.map(o =>
        `<option value="${escapeHtml(o.value)}"${o.value === choices[f.key] ? ' selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}</select>`;
    }
    return `<label class="nvg-field" title="${escapeHtml(f.help)}"><span class="nvg-label">${escapeHtml(f.label)}${badges}</span>${control}</label>`;
  }

  function sectionHTML(game) {
    const state = gameStates.get(game.id);
    if (!defs) return '';
    if (!state) {
      return loading.has(game.id) ? '<p class="saves-hint">NVIDIA settings: reading the driver profile…</p>' : '';
    }
    const s = state.setting;
    const toggle = `
      <label class="nvg-toggle" title="Set NVIDIA frame generation and upscaling for this game in its driver profile">
        <input type="checkbox" data-nvg-enabled${s.enabled ? ' checked' : ''}${s.exe ? '' : ' disabled'}>
        <span>NVIDIA frame generation &amp; upscaling</span>
        ${s.enabled && state.inSync === true ? '<span class="nvg-ok">● In driver profile</span>' : ''}
      </label>`;
    if (!s.exe) return `${toggle}<p class="saves-hint">This game has no exe to set driver settings for.</p>`;
    if (!s.enabled) return toggle;

    let html = toggle;
    for (const [group, title] of GROUPS) {
      const features = defs.features.filter(f => f.group === group);
      if (features.length === 0) continue;
      html += `<div class="nvg-group"><div class="nvg-group-title">${escapeHtml(title)}</div><div class="nvg-grid">${features.map(f => featureControl(f, s.choices)).join('')}</div></div>`;
    }
    if (state.exeOptions.length > 1) {
      html += `<label class="nvg-field nvg-exe"><span class="nvg-label">Driver profile for</span><select class="nvg-input" data-nvg-exe>${state.exeOptions.map(e =>
        `<option value="${escapeHtml(e)}"${e === s.exe ? ' selected' : ''}>${escapeHtml(e.split(/[\\/]/).pop())}</option>`).join('')}</select></label>`;
    }
    html += `
      <label class="nvg-toggle small">
        <input type="checkbox" data-nvg-launch${s.applyOnLaunch ? ' checked' : ''}>
        <span>Apply again each time I launch it from here (in case the NVIDIA App or a driver update changed them)</span>
      </label>`;
    const exeName = s.exe.split(/[\\/]/).pop();
    const profile = state.profile
      ? `Driver profile: ${escapeHtml(state.profile.name)}${state.createdProfile ? ' (made by the launcher)' : state.profile.predefined ? ' (NVIDIA)' : ''}.`
      : 'No driver profile yet: one is made when you choose a setting.';
    const restartNote = defs.features.every(f => f.restart)
      ? 'The driver reads these when the game starts: changes made while it runs apply after a restart.'
      : 'Settings marked "needs game restart" apply the next time the game starts.';
    html += `<p class="saves-hint">${profile} ${restartNote} Settings marked "DLSS games" do nothing in games without DLSS built in. They apply to every program named ${escapeHtml(exeName)}.</p>`;
    const error = errors.get(game.id) || state.error;
    if (error) html += `<p class="saves-hint warning">${escapeHtml(error)}</p>`;
    else if (state.inSync === false) html += '<p class="saves-hint warning">The driver profile doesn\'t match these choices (another program may have changed it). Change a choice, or launch the game from here with "Apply again" ticked, to write them again.</p>';
    return html;
  }

  function refresh(gameId) {
    if (glm.currentGameId() === gameId) glm.refreshGameDetail();
  }

  async function loadGame(game) {
    if (!game) return;
    loading.add(game.id);
    refresh(game.id);
    try {
      await loadDefs();
      const state = await call('game', game.id);
      if (state) gameStates.set(game.id, state);
    } catch (err) {
      console.error('[ext:nvidia-graphics] could not read game settings:', err);
    } finally {
      loading.delete(game.id);
      refresh(game.id);
    }
  }

  async function update(game, patch) {
    try {
      const state = await call('set-game', game.id, patch);
      if (state) gameStates.set(game.id, state);
      errors.delete(game.id);
      if (state && state.error) glm.notify(`NVIDIA settings: ${state.error}`, 'error');
    } catch (err) {
      errors.set(game.id, err.message);
      glm.notify('Could not save the NVIDIA settings', 'error');
    }
    refresh(game.id);
  }

  glm.registerSettingsSection({
    id: EXT,
    title: 'NVIDIA Frame Generation & Upscaling',
    render: renderSettingsSection,
    onOpen: onSettingsOpen,
  });

  glm.registerGameDetailSection({
    id: EXT,
    title: 'NVIDIA graphics',
    summary: (game) => {
      const state = gameStates.get(game.id);
      return state ? (state.setting.enabled ? 'On' : 'Off') : '';
    },
    render: sectionHTML,
    onChange(event, game) {
      const t = event.target;
      if (t.matches('[data-nvg-enabled]')) update(game, { enabled: t.checked });
      else if (t.matches('[data-nvg-launch]')) update(game, { applyOnLaunch: t.checked });
      else if (t.matches('[data-nvg-exe]')) update(game, { exe: t.value });
      else if (t.matches('[data-nvg-choice]')) {
        const key = t.dataset.nvgChoice;
        update(game, { choices: { [key]: t.type === 'number' ? Number(t.value) || 0 : t.value } });
      }
    },
  });

  glm.onGameDetailOpen(loadGame);

  glm.on(EXT, 'status', (next) => {
    status = { ...(status || {}), ...next };
    updateSettingsView();
  });
  // Changed from the in-game overlay: re-read if that game's panel is open.
  glm.on(EXT, 'game-changed', ({ id }) => {
    if (glm.currentGameId() === id) loadGame(glm.getGame(id));
    else gameStates.delete(id);
  });

  // Turned on while a game panel is open: show its section right away.
  loadDefs().then(() => {
    const game = glm.getGame(glm.currentGameId());
    if (game) loadGame(game);
  }).catch(err => console.error('[ext:nvidia-graphics]', err));
})();
