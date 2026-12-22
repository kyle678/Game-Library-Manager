// ===================================
// Cover Art, page side: a Settings section (API key with setup steps, on/off,
// progress), a line in the game panel, a right-click menu item, and a picker
// to choose another cover. Every request goes through main.js; this page
// never talks to SteamGridDB itself.
// ===================================
(() => {
  const EXT = 'cover-art';
  const glm = window.glm;
  const { escapeHtml } = glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);
  const has = name => Boolean(glm.has && glm.has(name));
  const errorText = err => String((err && err.message) || err || '').replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

  let status = null;
  let settingsEl = null;

  async function load() {
    try {
      status = await call('status');
    } catch (err) {
      console.error(`[ext:${EXT}] Could not load:`, err);
      return;
    }
    fillSettings();
    glm.refreshGameDetail();
  }

  /** No art from the scan and none the user picked: the games this extension fills in. */
  const lacksArt = game => !game.customCover && !game.foundCoverImage;
  const ours = game => Boolean(status && status.covers[game.id]);

  // ===================================
  // Settings
  // ===================================

  function renderSettings(el) {
    settingsEl = el;
    el.innerHTML = `
      <p class="setting-hint" id="caStatus">Loading…</p>
      <div id="caKeyForm">
        <ol class="ca-steps">
          <li>Sign in at SteamGridDB (with your Steam account, for example).</li>
          <li>Open <button type="button" class="ca-link" id="caKeyPage">Preferences → API</button> and press <b>Generate API Key</b>.</li>
          <li>Copy the key and paste it here.</li>
        </ol>
        <div class="ca-key-row">
          <input type="password" id="caKey" spellcheck="false" autocomplete="off" placeholder="SteamGridDB API key" aria-label="SteamGridDB API key">
          <button type="button" class="action-btn secondary small" id="caSaveKey">Save key</button>
        </div>
      </div>
      <label class="toggle-row">
        <input type="checkbox" id="caAuto">
        <span>Find covers for games that have none</span>
      </label>
      <div class="backup-row">
        <button type="button" id="caRetry">Look again for games without a match</button>
        <button type="button" id="caFolder">Open covers folder</button>
      </div>
      <div class="backup-row" id="caKeyActions">
        <button type="button" id="caClearKey">Remove API key</button>
      </div>
      <p class="setting-hint">
        Only games without Steam art, an image in their folder, or a cover you chose get one. Pick another
        cover, or remove it, from the game's panel. The key is kept on this PC, encrypted, and isn't in
        library exports. Covers are made by the SteamGridDB community; when it has none for a game, the
        game's own cover from Steam's store is used.
      </p>`;
    el.querySelector('#caKeyPage').addEventListener('click', () => call('open-key-page').catch(() => {}));
    el.querySelector('#caSaveKey').addEventListener('click', saveKey);
    el.querySelector('#caKey').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveKey(); });
    el.querySelector('#caAuto').addEventListener('change', e => update('set-settings', { auto: e.target.checked }));
    el.querySelector('#caRetry').addEventListener('click', () => update('retry'));
    el.querySelector('#caFolder').addEventListener('click', () => call('open-folder').catch(() => glm.notify('Could not open the folder', 'error')));
    el.querySelector('#caClearKey').addEventListener('click', () => update('clear-key'));
    fillSettings();
  }

  async function update(channel, ...args) {
    try {
      status = await call(channel, ...args);
    } catch (err) {
      glm.notify(errorText(err) || 'Something went wrong', 'error');
    }
    fillSettings();
    glm.refreshGameDetail();
  }

  async function saveKey() {
    const input = settingsEl.querySelector('#caKey');
    const button = settingsEl.querySelector('#caSaveKey');
    if (!input.value.trim()) return;
    button.disabled = true;
    button.textContent = 'Checking…';
    try {
      status = await call('set-key', input.value);
      input.value = '';
      glm.notify('SteamGridDB key saved', 'success');
    } catch (err) {
      glm.notify(errorText(err) || 'Could not save the key', 'error');
    }
    button.disabled = false;
    button.textContent = 'Save key';
    fillSettings();
    glm.refreshGameDetail();
  }

  function statusText() {
    if (!status.hasKey) return 'Add a SteamGridDB API key to find covers. It is free.';
    if (status.keyProblem) return `${status.keyProblem}. Paste a new key below.`;
    const parts = [`${status.found} cover${status.found === 1 ? '' : 's'} found`];
    if (status.misses) parts.push(`${status.misses} game${status.misses === 1 ? '' : 's'} with no match`);
    if (status.waiting) parts.push(`looking up ${status.waiting}…`);
    return `${parts.join(', ')}.${status.lastError ? ` Last problem: ${status.lastError}` : ''}`;
  }

  function fillSettings() {
    if (!settingsEl || !status) return;
    settingsEl.querySelector('#caStatus').textContent = statusText();
    const needKey = !status.hasKey || Boolean(status.keyProblem);
    settingsEl.querySelector('#caKeyForm').hidden = !needKey;
    settingsEl.querySelector('#caKeyActions').hidden = !status.hasKey;
    settingsEl.querySelector('#caAuto').checked = status.settings.auto;
    settingsEl.querySelector('#caAuto').disabled = needKey;
    settingsEl.querySelector('#caRetry').disabled = needKey || status.misses === 0;
  }

  // ===================================
  // Game panel and menu
  // ===================================

  function sectionHTML(game) {
    if (!status || !status.hasKey || status.keyProblem) return '';
    const cover = status.covers[game.id];
    if (cover) {
      return `
        <div class="ca-line">
          <span>Cover from ${escapeHtml(cover.source)}${cover.name ? ` (${escapeHtml(cover.name)})` : ''}${game.customCover ? ', hidden by your own picture' : ''}</span>
          <button type="button" class="ca-link" data-ca="pick">Pick another…</button>
          <button type="button" class="ca-link" data-ca="remove">Remove</button>
        </div>`;
    }
    const off = status.off.includes(game.id);
    let state = off ? 'Cover removed' : 'No cover found yet';
    if (game.customCover) state = 'Using your own picture';
    else if (!lacksArt(game)) state = game.appid ? 'Using the cover from Steam' : 'Using a picture from the game\'s folder';
    return `
      <div class="ca-line">
        <span>${state}</span>
        <button type="button" class="ca-link" data-ca="pick">Find one on SteamGridDB…</button>
      </div>`;
  }

  function onSectionClick(e, game) {
    const button = e.target.closest('[data-ca]');
    if (!button) return;
    if (button.dataset.ca === 'pick') openPicker(game);
    else if (button.dataset.ca === 'remove') update('remove', game.id);
  }

  // ===================================
  // The picker
  // ===================================

  function openPicker(game) {
    let current = null; // { game, currentGrid }
    const overlay = glm.openOverlay({
      className: 'ca-picker',
      html: `
        <h2>Choose a cover</h2>
        <p class="setting-hint">${escapeHtml(game.displayName || game.name)}</p>
        <form class="ca-search" id="caSearchForm">
          <input type="text" id="caTerm" spellcheck="false" aria-label="Game name to search for">
          <button type="submit" class="action-btn secondary small">Search</button>
        </form>
        <div class="ca-results" id="caResults"></div>
        <p class="setting-hint" id="caPickerStatus">Looking it up…</p>
        <div class="ca-grid" id="caGrid"></div>`,
    });
    const body = overlay.body;
    const $ = sel => body.querySelector(sel);
    const say = text => { $('#caPickerStatus').textContent = text; };

    async function showGrids(sgGame, currentGrid = null) {
      current = { game: sgGame, currentGrid };
      $('#caGrid').innerHTML = '';
      say(`Covers for ${sgGame.name}…`);
      let grids;
      try {
        grids = await call('grids', sgGame.id);
      } catch (err) {
        say(errorText(err));
        return;
      }
      if (!body.isConnected || current.game.id !== sgGame.id) return;
      if (grids.length === 0) {
        say(`SteamGridDB has no portrait covers for ${sgGame.name}. Try another name.`);
        return;
      }
      say(`${grids.length} cover${grids.length === 1 ? '' : 's'} for ${sgGame.name}. Click one to use it.`);
      $('#caGrid').innerHTML = grids.map(g => `
        <button type="button" class="ca-thumb${g.id === currentGrid ? ' current' : ''}" data-grid="${g.id}"
          title="${escapeHtml([g.style, g.author && `by ${g.author}`, `${g.width}×${g.height}`].filter(Boolean).join(' · '))}">
          ${g.thumb ? `<img src="${escapeHtml(g.thumb)}" alt="">` : '<span>No preview</span>'}
        </button>`).join('');
    }

    async function search(term) {
      $('#caResults').innerHTML = '';
      say('Searching…');
      let results;
      try {
        results = await call('search', term);
      } catch (err) {
        say(errorText(err));
        return;
      }
      if (!body.isConnected) return;
      if (results.length === 0) {
        say('No game by that name on SteamGridDB.');
        return;
      }
      say('Pick the right game:');
      $('#caGrid').innerHTML = '';
      $('#caResults').innerHTML = results.map(r => `
        <button type="button" class="action-btn secondary small" data-sg="${r.id}" data-name="${escapeHtml(r.name)}">
          ${escapeHtml(r.name)}${r.year ? ` (${r.year})` : ''}
        </button>`).join('');
    }

    $('#caSearchForm').addEventListener('submit', (e) => {
      e.preventDefault();
      search($('#caTerm').value);
    });
    body.addEventListener('click', async (e) => {
      const result = e.target.closest('[data-sg]');
      if (result) {
        $('#caResults').innerHTML = '';
        showGrids({ id: Number(result.dataset.sg), name: result.dataset.name });
        return;
      }
      const thumb = e.target.closest('[data-grid]');
      if (!thumb || !current) return;
      body.querySelectorAll('.ca-thumb').forEach((b) => { b.disabled = true; });
      say('Downloading…');
      try {
        status = await call('pick', game.id, current.game, Number(thumb.dataset.grid));
        overlay.close();
        glm.notify(game.customCover ? 'Cover saved. To show it instead of your own picture, use More → Reset cover' : 'Cover saved', 'success');
        fillSettings();
        glm.refreshGameDetail();
      } catch (err) {
        say(errorText(err));
        body.querySelectorAll('.ca-thumb').forEach((b) => { b.disabled = false; });
      }
    });

    (async () => {
      try {
        const match = await call('match', game.id);
        if (!body.isConnected) return;
        $('#caTerm').value = match.term;
        if (match.game) showGrids(match.game, match.currentGrid);
        else search(match.term);
      } catch (err) {
        say(errorText(err));
      }
    })();
  }

  // ===================================
  // Registration
  // ===================================

  glm.registerSettingsSection({ id: EXT, title: 'Cover Art (SteamGridDB)', render: renderSettings, onOpen: load });
  glm.registerGameDetailSection({
    id: EXT,
    title: 'Cover art',
    summary: game => (status && status.covers[game.id] ? `From ${status.covers[game.id].source}` : ''),
    render: sectionHTML,
    onClick: onSectionClick,
  });

  if (has('registerGameMenuItem')) {
    glm.registerGameMenuItem({
      id: `${EXT}:pick`,
      label: game => (ours(game) ? 'Pick another cover…' : 'Choose a cover from SteamGridDB…'),
      cover: true, // also beside "Change cover…" in the game panel
      when: () => Boolean(status && status.hasKey && !status.keyProblem),
      onClick: openPicker,
    });
  }

  glm.on(EXT, 'changed', load);
  load();
})();
