// ===================================
// Controller extension, page side: the Settings section, the per-game
// "Use controller as keyboard & mouse" checkbox in the game panel, and
// the layout editor. Uses only window.glm (see extensions/README.md).
// ===================================
(() => {
  const EXT = 'controller';
  const glm = window.glm;
  const { escapeHtml } = glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);

  let padInfo = null;     // { enabled, defaultProfile, builtInProfile, buttons, actions }
  let padStatus = null;   // { enabled, running, device, activeGameId, elevated, error, mappedGames }
  const padGameSettings = new Map(); // game id -> { enabled, layout, profile }
  let padEditor = null;   // { profile (working copy), resetProfile, onSave, overlay }
  let padPressed = new Set();
  let padActionOptions = '';
  let settingsBody = null;

  const PAD_STICKS = [['leftStick', 'Left stick', 'ls'], ['rightStick', 'Right stick', 'rs']];
  const PAD_DIRS = [['up', 'Up'], ['down', 'Down'], ['left', 'Left'], ['right', 'Right']];
  const PAD_STICK_MODES = [['keys', 'Keys (move)'], ['mouse', 'Mouse (look / aim)'], ['none', 'Nothing']];
  const PAD_GAME_LAYOUTS = [
    ['default', 'Default layout'],
    ['custom', 'Custom layout for this game'],
  ];

  function cloneProfile(profile) {
    return JSON.parse(JSON.stringify(profile));
  }

  async function loadPadInfo() {
    try {
      padInfo = await call('get');
      padStatus = padInfo.status;
      padActionOptions = buildActionOptions(padInfo.actions);
    } catch (err) {
      console.error('Error loading controller settings:', err);
    }
    return padInfo;
  }

  function buildActionOptions(actions) {
    const groups = [
      ['Mouse', a => /^(Mouse|Wheel) /.test(a)],
      ['Letters', a => /^[A-Z]$/.test(a)],
      ['Numbers', a => /^\d$/.test(a)],
      ['Function keys', a => /^F\d+$/.test(a)],
      ['Numpad', a => a.startsWith('Numpad')],
      ['Other keys', () => true],
    ];
    const used = new Set();
    let html = '<option value="">— Nothing —</option>';
    for (const [label, test] of groups) {
      const items = actions.filter(a => !used.has(a) && test(a));
      items.forEach(a => used.add(a));
      if (items.length === 0) continue;
      html += `<optgroup label="${escapeHtml(label)}">${items.map(a => `<option value="${escapeHtml(a)}">${escapeHtml(a)}</option>`).join('')}</optgroup>`;
    }
    return html;
  }

  function padStatusText(status = padStatus) {
    if (!status) return '';
    if (status.error) return `Controller support couldn't start: ${status.error}`;
    if (!status.enabled) return 'Off.';
    if (!status.running) {
      return status.mappedGames > 0
        ? 'Starting…'
        : 'Ready. Tick "Use controller as keyboard & mouse" in a game’s Controller section to use it there.';
    }
    const device = {
      'ds4-usb': 'PS4 controller connected (USB).',
      'ds4-bt': 'PS4 controller connected (Bluetooth).',
      xinput: 'Controller connected (XInput).',
    }[status.device] || 'No controller found. Connect your PS4 controller with a USB cable or Bluetooth.';
    let text = device;
    if (status.activeGameId) {
      const game = glm.getGame(status.activeGameId);
      text += ` Mapping for ${game ? glm.displayName(game) : 'a game'}.`;
    }
    if (status.elevated) {
      text += ' This game is running as administrator, so Windows blocks the controller\'s input to it — run Game Library Manager as administrator too.';
    }
    return text;
  }

  function updatePadStatusViews() {
    const settingsLine = document.getElementById('controllerStatus');
    if (settingsLine) {
      settingsLine.textContent = padStatusText();
      settingsLine.classList.toggle('warning', Boolean(padStatus && (padStatus.elevated || padStatus.error)));
    }
    const live = document.getElementById('padLive');
    if (live && padEditor) live.textContent = padEditorLiveText();
    refreshModalController();
  }

  // ===================================
  // Settings
  // ===================================

  function renderSettingsSection(el) {
    settingsBody = el;
    el.innerHTML = `
      <label class="toggle-row">
        <input type="checkbox" id="controllerEnabled">
        <span>Play keyboard &amp; mouse games with a PS4 controller</span>
      </label>
      <p class="setting-hint" id="controllerStatus"></p>
      <div class="backup-row">
        <button class="secondary-btn" id="controllerEditDefault" type="button">✎ Edit default layout</button>
      </div>
      <p class="setting-hint">Off for every game until you tick "Use controller as keyboard &amp; mouse" in its Controller section, so games with their own controller support aren't affected. Ticked games use this layout unless you give them their own, and only while the game is the window in front.</p>`;
    el.querySelector('#controllerEnabled').addEventListener('change', (e) => setControllerEnabled(e.target.checked));
    el.querySelector('#controllerEditDefault').addEventListener('click', editDefaultLayout);
    if (padInfo) el.querySelector('#controllerEnabled').checked = padInfo.enabled;
    updatePadStatusViews();
  }

  async function loadControllerSettingsForm() {
    await loadPadInfo();
    if (!padInfo || !settingsBody) return;
    settingsBody.querySelector('#controllerEnabled').checked = padInfo.enabled;
    updatePadStatusViews();
  }

  async function setControllerEnabled(enabled) {
    try {
      const result = await call('save', { enabled });
      if (!result.success) throw new Error(result.error);
      if (padInfo) padInfo.enabled = result.enabled;
      glm.notify(enabled ? 'Controller support turned on' : 'Controller support turned off', 'success');
    } catch (err) {
      console.error('Error saving controller setting:', err);
      glm.notify('Could not save the controller setting', 'error');
    }
  }

  async function editDefaultLayout() {
    if (!padInfo) await loadPadInfo();
    if (!padInfo) return;
    openPadEditor({
      title: 'Default Controller Layout',
      profile: padInfo.defaultProfile,
      resetProfile: padInfo.builtInProfile,
      resetLabel: '↺ Reset to built-in layout',
      onSave: async (profile) => {
        const result = await call('save', { defaultProfile: profile });
        if (!result.success) throw new Error(result.error);
        padInfo.defaultProfile = result.defaultProfile;
        // Games on the default layout show it, so refresh what we know about them.
        padGameSettings.clear();
        const game = glm.getGame(glm.currentGameId());
        if (game) loadModalController(game);
        glm.notify('Default controller layout saved', 'success');
      },
    });
  }

  // ===================================
  // Game detail panel
  // ===================================

  function controllerSectionHTML(game) {
    const setting = padGameSettings.get(game.id);
    if (!setting || !padInfo) return '';

    const active = padStatus && padStatus.activeGameId === game.id;
    const toggle = `
      <label class="pad-toggle" title="Turn your controller's buttons into keyboard and mouse input in this game. Leave this off for games that support controllers themselves.">
        <input type="checkbox" data-controller-enabled${setting.enabled ? ' checked' : ''}>
        <span>Use controller as keyboard &amp; mouse</span>
        ${active && setting.enabled ? '<span class="pad-active">● Active</span>' : ''}
      </label>`;
    if (!setting.enabled) return toggle;

    const options = PAD_GAME_LAYOUTS.map(([value, text]) =>
      `<option value="${value}"${setting.layout === value ? ' selected' : ''}>${escapeHtml(text)}</option>`).join('');
    const action = setting.layout === 'custom'
      ? '<button class="action-btn secondary small" data-pad-action="edit">✎ Edit layout</button>'
      : '<button class="link-btn" data-pad-action="customize">✎ Customize for this game</button>';
    let hint = '';
    if (!padInfo.enabled) {
      hint = '<p class="saves-hint warning">Controller support is turned off in Settings, so this has no effect.</p>';
    } else if (active && padStatus.elevated) {
      hint = '<p class="saves-hint warning">This game runs as administrator, so Windows blocks the controller\'s input. Run Game Library Manager as administrator too.</p>';
    }
    return `
      ${toggle}
      <div class="pad-mode-row">
        <select class="pad-mode-select" data-controller-layout aria-label="Controller layout for this game">${options}</select>
        ${action}
      </div>
      ${hint}`;
  }

  function refreshModalController(game) {
    if (game && glm.currentGameId() !== game.id) return;
    if (glm.currentGameId()) glm.refreshGameDetail();
  }

  async function loadModalController(game) {
    try {
      if (!padInfo) await loadPadInfo();
      const result = await call('game-get', game.id);
      if (!result.success) throw new Error(result.error);
      padGameSettings.set(game.id, { enabled: result.enabled, layout: result.layout, profile: result.profile });
      if (padInfo && result.defaultProfile) padInfo.defaultProfile = result.defaultProfile;
    } catch (err) {
      console.error('Error loading controller layout:', err);
      padGameSettings.set(game.id, { enabled: false, layout: 'default', profile: null });
    }
    refreshModalController(game);
  }

  async function saveGameController(game, setting, message) {
    try {
      const result = await call('game-save', game.id, setting);
      if (!result.success) throw new Error(result.error);
      padGameSettings.set(game.id, { enabled: result.enabled, layout: result.layout, profile: result.profile });
      refreshModalController(game);
      if (message) glm.notify(message, 'success');
      return true;
    } catch (err) {
      console.error('Error saving controller layout:', err);
      glm.notify('Could not save the controller layout', 'error');
      return false;
    }
  }

  function currentGameController(game) {
    return padGameSettings.get(game.id) || { enabled: false, layout: 'default', profile: null };
  }

  function setGameControllerEnabled(game, enabled) {
    const current = currentGameController(game);
    const message = enabled
      ? `Your controller will act as keyboard & mouse in ${glm.displayName(game)}`
      : `Controller mapping turned off for ${glm.displayName(game)}`;
    saveGameController(game, { ...current, enabled }, message);
  }

  function setGameControllerLayout(game, layout, openEditor = false) {
    const current = currentGameController(game);
    const profile = current.profile || (layout === 'custom' ? cloneProfile(padInfo.defaultProfile) : null);
    const message = layout === 'custom'
      ? `${glm.displayName(game)} uses its own controller layout`
      : `${glm.displayName(game)} uses the default controller layout`;
    saveGameController(game, { ...current, layout, profile }, message).then((saved) => {
      if (saved && layout === 'custom' && (openEditor || !current.profile)) editGameLayout(game);
    });
  }

  function editGameLayout(game) {
    const setting = padGameSettings.get(game.id);
    if (!setting || !padInfo) return;
    openPadEditor({
      title: `${glm.displayName(game)} — Controller Layout`,
      profile: setting.profile || padInfo.defaultProfile,
      resetProfile: padInfo.defaultProfile,
      resetLabel: '↺ Copy the default layout',
      onSave: async (profile) => {
        const saved = await saveGameController(game, { ...currentGameController(game), layout: 'custom', profile });
        if (!saved) throw new Error('not saved');
        glm.notify(`Controller layout saved for ${glm.displayName(game)}`, 'success');
      },
    });
  }

  // ===================================
  // Layout editor
  // ===================================

  const EDITOR_HTML = `
    <h2 id="padTitle">Controller Layout</h2>
    <p class="setting-hint pad-live" id="padLive"></p>
    <div class="pad-section-title">Buttons</div>
    <div class="pad-grid" id="padButtons"></div>
    <div class="pad-sticks" id="padSticks"></div>
    <div class="pad-section-title">Feel</div>
    <div class="pad-feel">
      <label class="pad-slider">Mouse speed <span id="padSensValue"></span>
        <input type="range" id="padSens" min="1" max="60" step="1">
      </label>
      <label class="pad-slider">Stick deadzone <span id="padDeadValue"></span>
        <input type="range" id="padDead" min="0" max="0.6" step="0.01">
      </label>
      <label class="pad-check"><input type="checkbox" id="padInvert"> Invert vertical look</label>
    </div>
    <div class="pad-actions">
      <button class="link-btn" id="padReset" type="button">↺ Reset</button>
      <span class="pad-actions-spacer"></span>
      <button class="secondary-btn" id="padCancel" type="button">Cancel</button>
      <button class="primary-btn" id="padSave" type="button">Save Layout</button>
    </div>`;

  function padSelect(attrs, value) {
    return `<select ${attrs}>${padActionOptions}</select>`.replace(
      `<option value="${escapeHtml(value)}">`, `<option value="${escapeHtml(value)}" selected>`);
  }

  function renderPadEditor() {
    const p = padEditor.profile;
    const root = padEditor.overlay.body;
    root.querySelector('#padButtons').innerHTML = padInfo.buttons.map(([id, label]) => `
      <div class="pad-row" data-input="${id}">
        <span class="pad-input">${escapeHtml(label)}</span>
        ${padSelect(`data-pad-button="${id}" aria-label="${escapeHtml(label)}"`, p.buttons[id] || '')}
      </div>`).join('');

    root.querySelector('#padSticks').innerHTML = PAD_STICKS.map(([key, label, prefix]) => {
      const stick = p[key];
      const modes = PAD_STICK_MODES.map(([value, text]) =>
        `<option value="${value}"${stick.mode === value ? ' selected' : ''}>${escapeHtml(text)}</option>`).join('');
      const dirs = stick.mode === 'keys' ? PAD_DIRS.map(([dir, dirLabel]) => `
        <div class="pad-row" data-input="${prefix}_${dir}">
          <span class="pad-input">${escapeHtml(dirLabel)}</span>
          ${padSelect(`data-pad-stick="${key}" data-dir="${dir}" aria-label="${escapeHtml(`${label} ${dirLabel}`)}"`, stick[dir] || '')}
        </div>`).join('') : '';
      return `
        <div class="pad-stick">
          <div class="pad-section-title">${escapeHtml(label)}</div>
          <div class="pad-row" data-input="${prefix}">
            <span class="pad-input">Acts as</span>
            <select data-pad-stick-mode="${key}" aria-label="${escapeHtml(label)}">${modes}</select>
          </div>
          <div class="pad-grid">${dirs}</div>
        </div>`;
    }).join('');

    root.querySelector('#padSens').value = p.sensitivity;
    root.querySelector('#padSensValue').textContent = p.sensitivity;
    root.querySelector('#padDead').value = p.deadzone;
    root.querySelector('#padDeadValue').textContent = `${Math.round(p.deadzone * 100)}%`;
    root.querySelector('#padInvert').checked = p.invertY;
    highlightPressed();
  }

  function padEditorLiveText() {
    if (!padStatus) return '';
    if (padStatus.error) return padStatusText();
    if (!padStatus.running) return 'Starting controller support…';
    if (padStatus.device === 'none') return 'No controller found. Connect it to see which button is which.';
    return 'Press a button on your controller to find it in the list.';
  }

  function openPadEditor({ title, profile, resetProfile, resetLabel, onSave }) {
    if (padEditor) padEditor.overlay.close();
    const overlay = glm.openOverlay({
      className: 'pad-modal',
      html: EDITOR_HTML,
      onClose: () => {
        if (!padEditor || padEditor.overlay !== overlay) return;
        padEditor = null;
        call('preview', false).catch(() => {});
      },
    });
    padEditor = { profile: cloneProfile(profile), resetProfile, onSave, overlay };
    padPressed = new Set();
    const root = overlay.body;
    root.querySelector('#padTitle').textContent = title;
    root.querySelector('#padReset').textContent = resetLabel;
    root.querySelector('#padLive').textContent = padEditorLiveText();
    setupPadEditor(overlay);
    renderPadEditor();
    call('preview', true).catch(() => {});
  }

  function closePadEditor() {
    if (padEditor) padEditor.overlay.close();
  }

  async function savePadEditor() {
    if (!padEditor) return;
    const { profile, onSave, overlay } = padEditor;
    const button = overlay.body.querySelector('#padSave');
    button.disabled = true;
    try {
      await onSave(profile);
      closePadEditor();
    } catch (err) {
      console.error('Error saving controller layout:', err);
      glm.notify('Could not save the controller layout', 'error');
    } finally {
      button.disabled = false;
    }
  }

  function highlightPressed() {
    if (!padEditor) return;
    for (const row of padEditor.overlay.body.querySelectorAll('.pad-row')) {
      row.classList.toggle('pressed', padPressed.has(row.dataset.input));
    }
  }

  function onPadState(state) {
    if (!padEditor) return;
    const pressed = new Set(state.pressed);
    const dir = (prefix, x, y) => {
      if (Math.abs(x) > 0.5 || Math.abs(y) > 0.5) pressed.add(prefix);
      if (y > 0.5) pressed.add(`${prefix}_up`);
      if (y < -0.5) pressed.add(`${prefix}_down`);
      if (x < -0.5) pressed.add(`${prefix}_left`);
      if (x > 0.5) pressed.add(`${prefix}_right`);
    };
    dir('ls', state.lx, state.ly);
    dir('rs', state.rx, state.ry);
    const newlyPressed = [...pressed].find(id => !padPressed.has(id) && !/^[lr]s$/.test(id));
    padPressed = pressed;
    highlightPressed();
    if (newlyPressed) {
      const row = padEditor.overlay.body.querySelector(`.pad-row[data-input="${newlyPressed}"]`);
      if (row) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }

  function setupPadEditor(overlay) {
    const root = overlay.body;
    root.addEventListener('change', (e) => {
      if (!padEditor) return;
      const t = e.target;
      const p = padEditor.profile;
      if (t.dataset.padButton) p.buttons[t.dataset.padButton] = t.value;
      else if (t.dataset.padStick) p[t.dataset.padStick][t.dataset.dir] = t.value;
      else if (t.dataset.padStickMode) {
        p[t.dataset.padStickMode].mode = t.value;
        renderPadEditor();
      } else if (t.id === 'padInvert') p.invertY = t.checked;
    });
    root.addEventListener('input', (e) => {
      if (!padEditor) return;
      if (e.target.id === 'padSens') {
        padEditor.profile.sensitivity = Number(e.target.value);
        root.querySelector('#padSensValue').textContent = e.target.value;
      } else if (e.target.id === 'padDead') {
        padEditor.profile.deadzone = Number(e.target.value);
        root.querySelector('#padDeadValue').textContent = `${Math.round(Number(e.target.value) * 100)}%`;
      }
    });
    root.querySelector('#padCancel').addEventListener('click', closePadEditor);
    root.querySelector('#padSave').addEventListener('click', savePadEditor);
    root.querySelector('#padReset').addEventListener('click', () => {
      if (!padEditor) return;
      padEditor.profile = cloneProfile(padEditor.resetProfile);
      renderPadEditor();
    });
  }

  // ===================================
  // Registration
  // ===================================

  glm.registerSettingsSection({
    id: 'controller',
    title: 'Controller',
    render: renderSettingsSection,
    onOpen: loadControllerSettingsForm,
  });

  glm.registerGameDetailSection({
    id: 'controller',
    title: 'Controller',
    summary: (game) => {
      const setting = padGameSettings.get(game.id);
      return setting && setting.enabled ? 'On' : 'Off';
    },
    render: controllerSectionHTML,
    onChange(e, game) {
      if (!padInfo) return;
      if (e.target.matches('[data-controller-enabled]')) setGameControllerEnabled(game, e.target.checked);
      if (e.target.matches('[data-controller-layout]')) setGameControllerLayout(game, e.target.value);
    },
    onClick(e, game) {
      const target = e.target.closest('[data-pad-action]');
      if (!target) return;
      if (target.dataset.padAction === 'edit') editGameLayout(game);
      if (target.dataset.padAction === 'customize') setGameControllerLayout(game, 'custom', true);
    },
  });

  glm.onGameDetailOpen(loadModalController);

  glm.on(EXT, 'status', (status) => {
    padStatus = status;
    if (padInfo) padInfo.enabled = status.enabled;
    updatePadStatusViews();
  });
  glm.on(EXT, 'state', onPadState);

  // Turned on while a game panel is open: show its checkbox right away.
  loadPadInfo().then(() => {
    const game = glm.getGame(glm.currentGameId());
    if (game) loadModalController(game);
  });
})();
