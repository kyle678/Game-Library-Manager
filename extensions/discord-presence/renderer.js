// ===================================
// Discord Rich Presence, page side: the Settings section and the
// "Show on Discord" checkbox in a game's panel. The presence itself is set by
// main.js. Uses only window.glm (see extensions/README.md).
// ===================================
(() => {
  const EXT = 'discord-presence';
  const glm = window.glm;
  const { escapeHtml } = glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);

  let settings = null;
  let status = { state: 'idle' };
  let hidden = new Set();
  let names = {};  // gameId -> name shown on Discord instead of the app's
  let body = null; // the Settings section

  async function load() {
    const [info, hiddenIds, savedNames] = await Promise.all([call('get'), call('hidden-get'), call('names-get')]);
    settings = info.settings;
    status = info.status;
    hidden = new Set(hiddenIds);
    names = savedNames || {};
  }

  // ===================================
  // Settings
  // ===================================

  const OPTIONS = [
    ['nameInStatus', 'Show the game\'s name (or your message) in the member list ("Playing <game>")'],
    ['showElapsed', 'Show how long you\'ve been playing'],
    ['showCover', 'Show cover art (Steam games)'],
    ['showPlaytime', 'Show your total playtime for the game'],
  ];

  function renderSettingsSection(el) {
    body = el;
    el.innerHTML = `
      <div class="dp-fields">
        <div class="dp-id-row">
          <input type="text" id="dpClientId" spellcheck="false" inputmode="numeric"
            placeholder="Discord application ID" aria-label="Discord application ID">
          <button class="secondary-btn field-btn" id="dpRetry" type="button">↻ Connect</button>
        </div>
        <p class="setting-hint" id="dpStatus"></p>
        <details class="setting-fold">
          <summary>What Discord shows</summary>
          ${OPTIONS.map(([key, label]) => `
            <label class="toggle-row">
              <input type="checkbox" data-dp-option="${key}">
              <span>${escapeHtml(label)}</span>
            </label>`).join('')}
        </details>
        <details class="setting-fold">
          <summary>My own message</summary>
          <label class="toggle-row">
            <input type="checkbox" id="dpGlobal">
            <span>Show my own message while the app is open</span>
          </label>
          <div class="dp-global-fields" id="dpGlobalFields">
            <input type="text" id="dpGlobalText" maxlength="128" spellcheck="false"
              placeholder="Message, e.g. Playing something good" aria-label="Discord message">
            <input type="text" id="dpGlobalState" maxlength="128" spellcheck="false"
              placeholder="Second line (optional)" aria-label="Discord message, second line">
            <select id="dpGlobalDuring" aria-label="While a game is running">
              <option value="message">While a game is running: keep showing this message</option>
              <option value="game">While a game is running: show the game instead</option>
            </select>
          </div>
        </details>
        <details id="dpHelp">
          <summary class="setting-hint">How to get an application ID</summary>
          <ol class="setting-hint dp-steps">
            <li><button class="link-btn" id="dpPortal" type="button">Open the Discord Developer Portal</button> and sign in.</li>
            <li>Click <b>New Application</b>. Its name is what your profile says you're playing, so call it something like <code>a game</code> or <code>Game Library Manager</code>.</li>
            <li>Copy the <b>Application ID</b> from its General Information page and paste it above.</li>
          </ol>
        </details>
        <p class="setting-hint">Uses the Discord desktop app on this PC. Turn it off for a single game in its panel, under Discord.</p>
      </div>`;
    el.querySelector('#dpClientId').addEventListener('change', () => save({ clientId: el.querySelector('#dpClientId').value }));
    el.querySelector('#dpRetry').addEventListener('click', retry);
    el.querySelector('#dpPortal').addEventListener('click', () => call('open-portal'));
    el.querySelectorAll('[data-dp-option]').forEach((box) => {
      box.addEventListener('change', () => save({ [box.dataset.dpOption]: box.checked }));
    });
    el.querySelector('#dpGlobal').addEventListener('input', (e) => {
      updateGlobalFields();
      if (e.target.checked && !el.querySelector('#dpGlobalText').value.trim()) el.querySelector('#dpGlobalText').focus();
    });
    el.querySelector('#dpGlobal').addEventListener('change', (e) => save({ globalEnabled: e.target.checked }));
    el.querySelector('#dpGlobalText').addEventListener('change', (e) => save({ globalText: e.target.value }));
    el.querySelector('#dpGlobalState').addEventListener('change', (e) => save({ globalState: e.target.value }));
    el.querySelector('#dpGlobalDuring').addEventListener('change', (e) => save({ globalDuringGames: e.target.value }));
  }

  function updateGlobalFields() {
    body.querySelector('#dpGlobalFields').classList.toggle('disabled', !body.querySelector('#dpGlobal').checked);
  }

  async function fillSettings() {
    if (!body) return;
    try {
      await load();
    } catch (err) {
      console.error('Error loading Discord settings:', err);
      return;
    }
    body.querySelector('#dpClientId').value = settings.clientId;
    body.querySelectorAll('[data-dp-option]').forEach((box) => { box.checked = settings[box.dataset.dpOption]; });
    body.querySelector('#dpGlobal').checked = settings.globalEnabled;
    body.querySelector('#dpGlobalText').value = settings.globalText;
    body.querySelector('#dpGlobalState').value = settings.globalState;
    body.querySelector('#dpGlobalDuring').value = settings.globalDuringGames;
    updateGlobalFields();
    body.querySelector('#dpHelp').open = !settings.clientId;
    updateStatusView();
  }

  function statusText() {
    switch (status.state) {
      case 'setup': return ['', 'Paste an application ID to turn it on.'];
      case 'connecting': return ['', 'Connecting to Discord...'];
      case 'connected': {
        const who = status.user ? ` as ${status.user}` : '';
        return ['ok', status.game ? `Showing ${status.game} on Discord${who}` : `Connected to Discord${who}`];
      }
      case 'error': return ['error', status.error || 'Couldn\'t reach Discord'];
      default:
        if (settings && settings.globalEnabled && !settings.globalText) return ['', 'Type a message to show it on Discord.'];
        return ['', 'Ready. Your game shows on Discord while it runs.'];
    }
  }

  function updateStatusView() {
    if (!body) return;
    const [kind, text] = statusText();
    const el = body.querySelector('#dpStatus');
    el.className = `setting-hint${kind ? ` ${kind}` : ''}`;
    el.textContent = text;
  }

  async function save(patch) {
    let result;
    try {
      result = await call('save', patch);
    } catch (err) {
      result = { success: false, error: err.message };
    }
    if (!result.success) {
      glm.notify(result.error || 'Could not save Discord settings', 'error');
      fillSettings(); // put the form back to what's saved
      return;
    }
    const hadId = settings && settings.clientId;
    settings = result.settings;
    if ('clientId' in patch && !hadId && settings.clientId) glm.notify('Discord Rich Presence is set up', 'success');
    updateStatusView();
    glm.refreshGameDetail();
  }

  async function retry() {
    try {
      status = await call('retry');
      updateStatusView();
    } catch (err) {
      console.error('Discord retry failed:', err);
    }
  }

  // ===================================
  // Game panel: "Show on Discord" and the name to show
  // ===================================

  function isLive(game) {
    return !hidden.has(game.id) && status.state === 'connected' && status.gameId === game.id;
  }

  function sectionHTML(game) {
    if (!settings || !settings.clientId) return '';
    if (settings.globalEnabled && settings.globalText && settings.globalDuringGames === 'message') {
      return `<p class="setting-hint dp-global-note">Discord shows your message "${escapeHtml(settings.globalText)}" for every game. Change it in Settings → Extensions → Discord Rich Presence.</p>`;
    }
    const show = !hidden.has(game.id);
    const toggle = `
      <label class="dp-toggle" title="Show this game as your Discord activity while it runs.">
        <input type="checkbox" data-dp-show${show ? ' checked' : ''}>
        <span>Show on Discord</span>
        ${isLive(game) ? '<span class="dp-live">● Showing now</span>' : ''}
      </label>`;
    if (!show) return toggle;
    return `
      ${toggle}
      <div class="dp-name-row">
        <input type="text" data-dp-name maxlength="128" spellcheck="false"
          value="${escapeHtml(names[game.id] || '')}"
          placeholder="${escapeHtml(glm.displayName(game))}"
          aria-label="Name shown on Discord"
          title="The name Discord shows for this game. Leave it empty to use the game's name in the app.">
      </div>`;
  }

  async function setName(game, input) {
    const before = names[game.id] || '';
    let result;
    try {
      result = await call('name-set', game.id, input.value);
    } catch (err) {
      result = { success: false };
    }
    if (!result.success) {
      glm.notify('Could not save the Discord name', 'error');
      input.value = before;
      return;
    }
    if (result.name) names[game.id] = result.name;
    else delete names[game.id];
    input.value = result.name;
  }

  async function setShown(game, show) {
    if (show) hidden.delete(game.id);
    else hidden.add(game.id);
    try {
      await call('hidden-set', game.id, !show);
    } catch (err) {
      glm.notify('Could not save the Discord setting', 'error');
      if (show) hidden.add(game.id);
      else hidden.delete(game.id);
    }
    glm.refreshGameDetail();
  }

  // ===================================
  // Registration
  // ===================================

  glm.registerSettingsSection({
    id: EXT,
    title: 'Discord Rich Presence',
    render: renderSettingsSection,
    onOpen: fillSettings,
  });

  glm.registerGameDetailSection({
    id: EXT,
    title: 'Discord',
    summary: game => (hidden.has(game.id) ? 'Hidden' : (isLive(game) ? 'Showing now' : 'Shown')),
    render: sectionHTML,
    onChange(e, game) {
      if (e.target.matches('[data-dp-show]')) setShown(game, e.target.checked);
      if (e.target.matches('[data-dp-name]')) setName(game, e.target);
    },
  });

  glm.on(EXT, 'status', (next) => {
    const id = glm.currentGameId();
    const game = id && glm.getGame(id);
    const wasLive = game ? isLive(game) : false;
    status = next;
    updateStatusView();
    // Re-render only when "Showing now" changes, so typing in the name field isn't interrupted.
    if (game && isLive(game) !== wasLive) glm.refreshGameDetail();
  });

  load()
    .then(() => glm.refreshGameDetail())
    .catch(err => console.error('Error loading Discord settings:', err));
})();
