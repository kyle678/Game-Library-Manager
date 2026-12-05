// ===================================
// Backlog Status, page side: the status buttons in the game panel, a
// "Status…" item in the right-click menu, a tile badge, a Status filter, a
// sort option and a small Settings section. The statuses are saved by main.js.
// Works for games that aren't installed any more too (includeUninstalled).
// ===================================
(() => {
  const EXT = 'backlog-status';
  const glm = window.glm;
  const { escapeHtml } = glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);
  const has = name => Boolean(glm.has && glm.has(name));

  // In the order they're offered and sorted.
  const STATUSES = [
    { id: 'playing', label: 'Playing', tone: 'info', hint: 'You are playing it now' },
    { id: 'backlog', label: 'Backlog', tone: 'warning', hint: 'You want to play it' },
    { id: 'beaten', label: 'Beaten', tone: 'success', hint: 'You finished it' },
    { id: 'dropped', label: 'Dropped', tone: 'muted', hint: 'You stopped playing it' },
  ];
  const byId = new Map(STATUSES.map(s => [s.id, s]));
  const NONE = 'none';

  let statuses = new Map(); // game id -> { status, at }
  let settings = null;
  let settingsEl = null;

  function applyStatuses(all) {
    statuses = new Map(Object.entries(all || {}));
    glm.refreshLibrary && glm.refreshLibrary();
    glm.refreshGameDetail();
    fillSettings();
  }

  async function load() {
    const info = await call('get');
    settings = info.settings;
    applyStatuses(info.statuses);
  }

  async function setStatus(game, status) {
    try {
      applyStatuses(await call('set', game.id, status));
    } catch (err) {
      console.error(`[ext:${EXT}] Could not save the status:`, err);
      glm.notify('Could not save the status', 'error');
    }
  }

  function statusOf(game) {
    const entry = statuses.get(game.id);
    return entry ? byId.get(entry.status) || null : null;
  }

  function sinceText(at) {
    if (!at) return '';
    const date = new Date(at);
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString();
  }

  // ===================================
  // Game panel
  // ===================================

  function buttonsHTML(current) {
    const button = (id, label, title) => `
      <button type="button" class="bls-btn${current === id ? ' active' : ''}" data-bls-status="${id}"
        aria-pressed="${current === id}" title="${escapeHtml(title)}">${escapeHtml(label)}</button>`;
    return STATUSES.map(s => button(s.id, s.label, s.hint)).join('') + button(NONE, 'None', 'No status');
  }

  function sectionHTML(game) {
    if (!settings) return '';
    const status = statusOf(game);
    const since = status ? sinceText(statuses.get(game.id).at) : '';
    return `
      <div class="bls-section">
        <div class="bls-buttons" role="group" aria-label="Backlog status">${buttonsHTML(status ? status.id : NONE)}</div>
        ${since ? `<span class="bls-since">since ${escapeHtml(since)}</span>` : ''}
      </div>`;
  }

  function onSectionClick(e, game) {
    const button = e.target.closest('[data-bls-status]');
    if (!button) return;
    const status = button.dataset.blsStatus;
    setStatus(game, status === NONE ? null : status);
  }

  // ===================================
  // Right-click menu: a small picker in an overlay
  // ===================================

  function openPicker(game) {
    const status = statusOf(game);
    const overlay = glm.openOverlay({
      className: 'bls-picker',
      html: `
        <h2>Status</h2>
        <p class="setting-hint">${escapeHtml(game.displayName)}</p>
        <div class="bls-buttons bls-picker-buttons">${buttonsHTML(status ? status.id : NONE)}</div>`,
    });
    overlay.body.addEventListener('click', (e) => {
      const button = e.target.closest('[data-bls-status]');
      if (!button) return;
      overlay.close();
      const picked = button.dataset.blsStatus;
      setStatus(game, picked === NONE ? null : picked);
    });
    const first = overlay.body.querySelector('.bls-btn.active') || overlay.body.querySelector('.bls-btn');
    if (first) first.focus();
  }

  // ===================================
  // Settings
  // ===================================

  function renderSettings(el) {
    settingsEl = el;
    el.innerHTML = `
      <label class="toggle-row">
        <input type="checkbox" id="blsAutoPlaying">
        <span>Mark a Backlog game as Playing when I launch it</span>
      </label>
      <p class="setting-hint bls-counts" id="blsCounts"></p>
      <p class="setting-hint">Set a game's status in its panel or from the right-click menu on its tile. Filter and sort by status in the library.</p>`;
    el.querySelector('#blsAutoPlaying').addEventListener('change', async (e) => {
      try {
        settings = await call('set-settings', { autoPlaying: e.target.checked });
      } catch (err) {
        glm.notify('Could not save the setting', 'error');
      }
      fillSettings();
    });
    fillSettings();
  }

  function fillSettings() {
    if (!settingsEl || !settings) return;
    settingsEl.querySelector('#blsAutoPlaying').checked = settings.autoPlaying;
    const counts = STATUSES.map((s) => {
      let n = 0;
      for (const entry of statuses.values()) if (entry.status === s.id) n++;
      return `${s.label}: ${n}`;
    });
    settingsEl.querySelector('#blsCounts').textContent = counts.join(' · ');
  }

  // ===================================
  // Registration
  // ===================================

  glm.registerSettingsSection({ id: EXT, title: 'Backlog Status', render: renderSettings, onOpen: () => load().catch(() => {}) });

  glm.registerGameDetailSection({
    id: EXT,
    title: 'Status',
    summary: (game) => { const status = statusOf(game); return status ? status.label : 'None'; },
    render: sectionHTML,
    onClick: onSectionClick,
    includeUninstalled: true,
  });

  if (has('registerTileBadge')) {
    glm.registerTileBadge({
      id: `${EXT}:status`,
      render(game) {
        const status = statusOf(game);
        return status ? { text: status.label, tone: status.tone, title: `Status: ${status.label}` } : '';
      },
    });
  }

  if (has('registerFilter')) {
    glm.registerFilter({
      id: `${EXT}:status`,
      label: 'Status',
      allLabel: 'All statuses',
      options(games) {
        const counts = new Map();
        for (const game of games) {
          const status = statusOf(game);
          const key = status ? status.id : NONE;
          counts.set(key, (counts.get(key) || 0) + 1);
        }
        return [
          ...STATUSES.map(s => ({ value: s.id, label: `${s.label} (${counts.get(s.id) || 0})` })),
          { value: NONE, label: `No status (${counts.get(NONE) || 0})` },
        ];
      },
      test(game, value) {
        const status = statusOf(game);
        return value === NONE ? !status : Boolean(status) && status.id === value;
      },
    });
  }

  if (has('registerSortOption')) {
    const rank = new Map(STATUSES.map((s, i) => [s.id, i]));
    glm.registerSortOption({
      id: `${EXT}:status`,
      label: 'Status',
      compare(a, b) {
        const sa = statusOf(a);
        const sb = statusOf(b);
        return (sa ? rank.get(sa.id) : STATUSES.length) - (sb ? rank.get(sb.id) : STATUSES.length);
      },
    });
  }

  if (has('registerGameMenuItem')) {
    glm.registerGameMenuItem({
      id: `${EXT}:pick`,
      label: (game) => {
        const status = statusOf(game);
        return status ? `Status: ${status.label}…` : 'Set status…';
      },
      when: () => settings !== null,
      onClick: openPicker,
      includeUninstalled: true,
    });
  }

  // Changed in main.js (a Backlog game was launched, a game was removed).
  glm.on(EXT, 'changed', applyStatuses);

  load().catch(err => console.error(`[ext:${EXT}] Could not load statuses:`, err));
})();
