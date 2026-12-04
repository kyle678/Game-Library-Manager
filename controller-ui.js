// ===================================
// Controller compatibility layer - settings, per-game layouts, layout editor
// (loaded after renderer.js and uses its helpers: escapeHtml, showNotification, displayName ...)
// ===================================

let padInfo = null;     // { enabled, defaultProfile, builtInProfile, buttons, actions }
let padStatus = null;   // { enabled, running, device, activeGameId, elevated, error }
const padGameSettings = new Map(); // game id -> { mode, profile }
let padEditor = null;   // { profile (working copy), resetProfile, onSave }
let padPressed = new Set();
let padActionOptions = '';

const PAD_STICKS = [['leftStick', 'Left stick', 'ls'], ['rightStick', 'Right stick', 'rs']];
const PAD_DIRS = [['up', 'Up'], ['down', 'Down'], ['left', 'Left'], ['right', 'Right']];
const PAD_STICK_MODES = [['keys', 'Keys (move)'], ['mouse', 'Mouse (look / aim)'], ['none', 'Nothing']];
const PAD_GAME_MODES = [
  ['default', 'Default layout'],
  ['custom', 'Custom layout for this game'],
  ['off', 'Off (game has its own controller support)'],
];

function cloneProfile(profile) {
  return JSON.parse(JSON.stringify(profile));
}

async function loadPadInfo() {
  try {
    padInfo = await window.api.controllerGet();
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
  if (!status.running) return 'Starting…';
  const device = {
    'ds4-usb': 'PS4 controller connected (USB).',
    'ds4-bt': 'PS4 controller connected (Bluetooth).',
    xinput: 'Controller connected (XInput).',
  }[status.device] || 'No controller found. Connect your PS4 controller with a USB cable or Bluetooth.';
  let text = device;
  if (status.activeGameId) {
    const game = allGames.find(g => g.id === status.activeGameId);
    text += ` Mapping for ${game ? displayName(game) : 'a game'}.`;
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
  if (modalGameId) {
    const game = allGames.find(g => g.id === modalGameId);
    if (game) refreshModalController(game);
  }
}

// ===================================
// Settings
// ===================================

async function loadControllerSettingsForm() {
  await loadPadInfo();
  if (!padInfo) return;
  document.getElementById('controllerEnabled').checked = padInfo.enabled;
  updatePadStatusViews();
}

async function setControllerEnabled(enabled) {
  try {
    const result = await window.api.controllerSave({ enabled });
    if (!result.success) throw new Error(result.error);
    if (padInfo) padInfo.enabled = result.enabled;
    showNotification(enabled ? 'Controller support turned on' : 'Controller support turned off', 'success');
  } catch (err) {
    console.error('Error saving controller setting:', err);
    showNotification('Could not save the controller setting', 'error');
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
      const result = await window.api.controllerSave({ defaultProfile: profile });
      if (!result.success) throw new Error(result.error);
      padInfo.defaultProfile = result.defaultProfile;
      // Games on the default layout show it, so refresh what we know about them.
      padGameSettings.clear();
      if (modalGameId) {
        const game = allGames.find(g => g.id === modalGameId);
        if (game) loadModalController(game);
      }
      showNotification('Default controller layout saved', 'success');
    },
  });
}

// ===================================
// Game detail panel
// ===================================

function controllerSectionHTML(game) {
  const label = '<span class="saves-label">Controller</span>';
  const setting = padGameSettings.get(game.id);
  if (!setting || !padInfo) return `<div class="saves-header">${label}<span class="saves-meta">Loading…</span></div>`;

  const options = PAD_GAME_MODES.map(([value, text]) =>
    `<option value="${value}"${setting.mode === value ? ' selected' : ''}>${escapeHtml(text)}</option>`).join('');
  let meta = '';
  if (padStatus && padStatus.activeGameId === game.id) meta = 'Active now';
  let hint = '';
  if (!padInfo.enabled) {
    hint = '<p class="saves-hint">Controller support is turned off in Settings.</p>';
  } else if (setting.mode === 'off') {
    hint = '<p class="saves-hint">Your controller won\'t press any keys in this game.</p>';
  } else if (padStatus && padStatus.activeGameId === game.id && padStatus.elevated) {
    hint = '<p class="saves-hint warning">This game runs as administrator, so Windows blocks the controller\'s input. Run Game Library Manager as administrator too.</p>';
  }
  const actions = setting.mode === 'custom'
    ? '<button class="action-btn secondary small" data-action="controller-edit">✎ Edit layout</button>'
    : setting.mode === 'default'
      ? '<button class="link-btn" data-action="controller-customize">✎ Customize for this game</button>'
      : '';

  return `
    <div class="saves-header">${label}<span class="saves-meta">${escapeHtml(meta)}</span></div>
    <div class="pad-mode-row">
      <select class="pad-mode-select" data-controller-mode aria-label="Controller layout for this game">${options}</select>
      ${actions}
    </div>
    ${hint}`;
}

function refreshModalController(game) {
  if (modalGameId !== game.id) return;
  const el = document.getElementById('modalController');
  if (el) el.innerHTML = controllerSectionHTML(game);
}

async function loadModalController(game) {
  try {
    if (!padInfo) await loadPadInfo();
    const result = await window.api.controllerGameGet(game.id);
    if (!result.success) throw new Error(result.error);
    padGameSettings.set(game.id, { mode: result.mode, profile: result.profile });
    if (padInfo && result.defaultProfile) padInfo.defaultProfile = result.defaultProfile;
  } catch (err) {
    console.error('Error loading controller layout:', err);
    padGameSettings.set(game.id, { mode: 'default', profile: null });
  }
  refreshModalController(game);
}

async function saveGameController(game, setting, message) {
  try {
    const result = await window.api.controllerGameSave(game.id, setting);
    if (!result.success) throw new Error(result.error);
    padGameSettings.set(game.id, { mode: result.mode, profile: result.profile });
    refreshModalController(game);
    if (message) showNotification(message, 'success');
    return true;
  } catch (err) {
    console.error('Error saving controller layout:', err);
    showNotification('Could not save the controller layout', 'error');
    return false;
  }
}

function setGameControllerMode(game, mode, openEditor = false) {
  const current = padGameSettings.get(game.id) || { mode: 'default', profile: null };
  const profile = current.profile || (mode === 'custom' ? cloneProfile(padInfo.defaultProfile) : null);
  const messages = {
    default: `${displayName(game)} uses the default controller layout`,
    custom: `${displayName(game)} uses its own controller layout`,
    off: `Controller turned off for ${displayName(game)}`,
  };
  saveGameController(game, { mode, profile }, messages[mode]).then((saved) => {
    if (saved && mode === 'custom' && (openEditor || !current.profile)) editGameLayout(game);
  });
}

function editGameLayout(game) {
  const setting = padGameSettings.get(game.id);
  if (!setting || !padInfo) return;
  openPadEditor({
    title: `${displayName(game)} — Controller Layout`,
    profile: setting.profile || padInfo.defaultProfile,
    resetProfile: padInfo.defaultProfile,
    resetLabel: '↺ Copy the default layout',
    onSave: async (profile) => {
      const saved = await saveGameController(game, { mode: 'custom', profile });
      if (!saved) throw new Error('not saved');
      showNotification(`Controller layout saved for ${displayName(game)}`, 'success');
    },
  });
}

// ===================================
// Layout editor
// ===================================

function padSelect(attrs, value) {
  return `<select ${attrs}>${padActionOptions}</select>`.replace(
    `<option value="${escapeHtml(value)}">`, `<option value="${escapeHtml(value)}" selected>`);
}

function renderPadEditor() {
  const p = padEditor.profile;
  document.getElementById('padButtons').innerHTML = padInfo.buttons.map(([id, label]) => `
    <div class="pad-row" data-input="${id}">
      <span class="pad-input">${escapeHtml(label)}</span>
      ${padSelect(`data-pad-button="${id}" aria-label="${escapeHtml(label)}"`, p.buttons[id] || '')}
    </div>`).join('');

  document.getElementById('padSticks').innerHTML = PAD_STICKS.map(([key, label, prefix]) => {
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

  document.getElementById('padSens').value = p.sensitivity;
  document.getElementById('padSensValue').textContent = p.sensitivity;
  document.getElementById('padDead').value = p.deadzone;
  document.getElementById('padDeadValue').textContent = `${Math.round(p.deadzone * 100)}%`;
  document.getElementById('padInvert').checked = p.invertY;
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
  padEditor = { profile: cloneProfile(profile), resetProfile, onSave };
  padPressed = new Set();
  document.getElementById('padTitle').textContent = title;
  document.getElementById('padReset').textContent = resetLabel;
  document.getElementById('padLive').textContent = padEditorLiveText();
  renderPadEditor();
  document.getElementById('padOverlay').style.display = 'flex';
  document.querySelector('#padOverlay .modal').scrollTop = 0;
  window.api.controllerPreview(true).catch(() => {});
}

function closePadEditor() {
  if (!padEditor) return;
  padEditor = null;
  document.getElementById('padOverlay').style.display = 'none';
  window.api.controllerPreview(false).catch(() => {});
}

async function savePadEditor() {
  if (!padEditor) return;
  const { profile, onSave } = padEditor;
  const button = document.getElementById('padSave');
  button.disabled = true;
  try {
    await onSave(profile);
    closePadEditor();
  } catch (err) {
    console.error('Error saving controller layout:', err);
    showNotification('Could not save the controller layout', 'error');
  } finally {
    button.disabled = false;
  }
}

function highlightPressed() {
  for (const row of document.querySelectorAll('#padOverlay .pad-row')) {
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
    const row = document.querySelector(`#padOverlay .pad-row[data-input="${newlyPressed}"]`);
    if (row) row.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }
}

function setupPadEditor() {
  const overlay = document.getElementById('padOverlay');
  overlay.addEventListener('change', (e) => {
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
  overlay.addEventListener('input', (e) => {
    if (!padEditor) return;
    if (e.target.id === 'padSens') {
      padEditor.profile.sensitivity = Number(e.target.value);
      document.getElementById('padSensValue').textContent = e.target.value;
    } else if (e.target.id === 'padDead') {
      padEditor.profile.deadzone = Number(e.target.value);
      document.getElementById('padDeadValue').textContent = `${Math.round(Number(e.target.value) * 100)}%`;
    }
  });
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) closePadEditor();
  });
  document.getElementById('padClose').addEventListener('click', closePadEditor);
  document.getElementById('padCancel').addEventListener('click', closePadEditor);
  document.getElementById('padSave').addEventListener('click', savePadEditor);
  document.getElementById('padReset').addEventListener('click', () => {
    if (!padEditor) return;
    padEditor.profile = cloneProfile(padEditor.resetProfile);
    renderPadEditor();
  });
  // Escape closes only the editor, not the settings or game panel under it.
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && padEditor) {
      e.stopPropagation();
      closePadEditor();
    }
  }, true);
}

document.addEventListener('DOMContentLoaded', () => {
  setupPadEditor();

  document.getElementById('settingsBtn').addEventListener('click', loadControllerSettingsForm);
  document.getElementById('controllerEnabled').addEventListener('change', (e) => setControllerEnabled(e.target.checked));
  document.getElementById('controllerEditDefault').addEventListener('click', editDefaultLayout);

  // The game panel's controller section
  modalContent.addEventListener('change', (e) => {
    if (!e.target.matches('[data-controller-mode]')) return;
    const game = allGames.find(g => g.id === modalGameId);
    if (game && padInfo) setGameControllerMode(game, e.target.value);
  });
  modalContent.addEventListener('click', (e) => {
    const target = e.target.closest('[data-action]');
    if (!target) return;
    const game = allGames.find(g => g.id === modalGameId);
    if (!game) return;
    if (target.dataset.action === 'controller-edit') editGameLayout(game);
    if (target.dataset.action === 'controller-customize') setGameControllerMode(game, 'custom', true);
  });

  window.api.onControllerStatus((status) => {
    padStatus = status;
    if (padInfo) padInfo.enabled = status.enabled;
    updatePadStatusViews();
  });
  window.api.onControllerState(onPadState);

  loadPadInfo();
});
