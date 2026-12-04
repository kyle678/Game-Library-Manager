// ===================================
// AI genre detection, page side: the Settings section and the "✦ Ask AI"
// button in a game's genres row. The suggested genres themselves are shown by
// the app (ctx.genres in main.js). Uses only window.glm (see extensions/README.md).
// ===================================
(() => {
  const EXT = 'ai-genres';
  const glm = window.glm;
  const { escapeHtml } = glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);

  let settings = { enabled: false, endpoint: '', model: '' };
  let body = null;          // the Settings section
  const asking = new Set(); // game ids with an "Ask AI" request in flight

  async function loadSettings() {
    const info = await call('get');
    settings = info.settings;
    return info;
  }

  // ===================================
  // Settings
  // ===================================

  function renderSettingsSection(el) {
    body = el;
    el.innerHTML = `
      <label class="toggle-row">
        <input type="checkbox" id="aiEnabled">
        <span>Fill in missing genres with a local AI model (Ollama)</span>
      </label>
      <div class="ai-fields" id="aiFields">
        <input type="text" id="aiEndpoint" spellcheck="false" aria-label="Ollama address">
        <div class="ai-model-row">
          <select id="aiModel" aria-label="Model"></select>
          <button class="secondary-btn field-btn" id="aiRefresh" type="button">↻ Check</button>
        </div>
        <p class="setting-hint" id="aiStatus"></p>
        <p class="setting-hint">Only asked about games Steam has no genres for. Requests only go to this PC or your local network.</p>
      </div>`;
    el.querySelector('#aiEnabled').addEventListener('change', () => {
      updateFieldsState();
      saveSettings(true);
    });
    el.querySelector('#aiEndpoint').addEventListener('change', () => saveSettings(false));
    el.querySelector('#aiModel').addEventListener('change', () => saveSettings(false));
    el.querySelector('#aiRefresh').addEventListener('click', refreshModels);
  }

  function fillModelSelect(select, options, selected) {
    select.innerHTML = options
      .map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`)
      .join('');
    select.value = selected;
  }

  async function loadSettingsForm() {
    if (!body) return;
    try {
      const { defaultEndpoint } = await loadSettings();
      body.querySelector('#aiEnabled').checked = settings.enabled;
      const endpointInput = body.querySelector('#aiEndpoint');
      endpointInput.value = settings.endpoint;
      endpointInput.placeholder = `Ollama address (default: ${defaultEndpoint})`;
      fillModelSelect(body.querySelector('#aiModel'), [[settings.model, settings.model]], settings.model);
      updateFieldsState();
      refreshModels();
    } catch (err) {
      console.error('Error loading AI settings:', err);
    }
  }

  function updateFieldsState() {
    body.querySelector('#aiFields').classList.toggle('disabled', !body.querySelector('#aiEnabled').checked);
  }

  async function refreshModels() {
    const status = body.querySelector('#aiStatus');
    const select = body.querySelector('#aiModel');
    const selected = select.value || settings.model;
    status.className = 'setting-hint';
    status.textContent = 'Checking Ollama...';

    let result;
    try {
      result = await call('models', body.querySelector('#aiEndpoint').value);
    } catch (err) {
      result = { error: err.message };
    }
    if (result.error) {
      status.className = 'setting-hint error';
      status.textContent = result.error;
      return;
    }

    const options = result.models.map(m => [m, m]);
    if (selected && !result.models.includes(selected)) options.unshift([selected, `${selected} (not installed)`]);
    fillModelSelect(select, options, selected || (result.models[0] || ''));
    status.className = 'setting-hint ok';
    status.textContent = `Connected to ${result.endpoint} — ${result.models.length} model${result.models.length === 1 ? '' : 's'} available`;
  }

  /** Settings are saved as soon as they change. */
  async function saveSettings(toggled) {
    const enabledBox = body.querySelector('#aiEnabled');
    let result;
    try {
      result = await call('save', {
        enabled: enabledBox.checked,
        endpoint: body.querySelector('#aiEndpoint').value,
        model: body.querySelector('#aiModel').value,
      });
    } catch (err) {
      console.error('Error saving AI settings:', err);
      result = { success: false };
    }
    if (!result.success) {
      glm.notify(result.error || 'Could not save AI settings', 'error');
      if (toggled) {
        enabledBox.checked = settings.enabled;
        updateFieldsState();
      }
      return;
    }
    settings = result.settings;
    if (toggled) glm.notify(settings.enabled ? 'AI genre detection turned on' : 'AI genre detection turned off', 'success');
    glm.refreshGameDetail(); // show or hide the "Ask AI" button
  }

  // ===================================
  // "✦ Ask AI" in the genres row
  // ===================================

  function askButtonHTML(game) {
    if (!settings.enabled) return '';
    if (game.customGenres || (game.genres && game.genres.length > 0)) return '';
    if (asking.has(game.id)) return '<button class="link-btn" type="button" disabled>Asking AI...</button>';
    const answered = game.genreSuggestion && game.genreSuggestion.extensionId === EXT;
    return `<button class="link-btn" type="button">✦ ${answered ? 'Ask AI again' : 'Ask AI'}</button>`;
  }

  async function askForGenres(game) {
    if (asking.has(game.id)) return;
    asking.add(game.id);
    glm.refreshGameDetail();
    let result;
    try {
      result = await call('classify', game.id);
    } catch (err) {
      console.error('AI genre error:', err);
      result = { success: false };
    }
    asking.delete(game.id);
    glm.refreshGameDetail();
    if (!result.success) {
      glm.notify(result.error || 'AI genre detection failed', 'error');
      return;
    }
    // The suggested genres themselves reach the app through ctx.genres.
    glm.notify(result.isGame === false
      ? `${result.model} thinks ${glm.displayName(game)} isn't a game`
      : `Genres suggested by ${result.model}`, 'success');
  }

  // ===================================
  // Registration
  // ===================================

  glm.registerSettingsSection({
    id: 'ai-genres',
    title: 'AI Genre Detection',
    render: renderSettingsSection,
    onOpen: loadSettingsForm,
  });

  glm.registerGenreAction({
    id: 'ai-genres',
    render: askButtonHTML,
    onClick(e, game) {
      if (e.target.closest('button:not([disabled])')) askForGenres(game);
    },
  });

  glm.on(EXT, 'status', (status) => {
    if (status.error) {
      glm.notify(`AI genre detection stopped: ${status.error}`, 'error');
    } else if (status.running) {
      glm.notify(`Detecting genres for ${status.total} game${status.total === 1 ? '' : 's'} with ${status.model}...`, 'info');
    } else if (status.done > 0) {
      glm.notify(`AI added genres for ${status.done} game${status.done === 1 ? '' : 's'}`, 'success');
    }
  });

  loadSettings()
    .then(() => glm.refreshGameDetail())
    .catch(err => console.error('Error loading AI settings:', err));
})();
