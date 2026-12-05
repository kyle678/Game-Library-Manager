// ===================================
// Game Notes, page side: a notes box in the game panel, saved a moment after
// you stop typing (and when it loses focus), a "Notes" tile badge, a "Has
// notes" filter and a Settings section. The notes are files kept by main.js.
// ===================================
(() => {
  const EXT = 'game-notes';
  const glm = window.glm;
  const { escapeHtml } = glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);
  const has = name => Boolean(glm.has && glm.has(name));
  const SAVE_DELAY_MS = 700;

  let index = new Map();   // game id -> { updatedAt, chars, preview } for games with notes
  let settings = null;
  let maxChars = 200000;
  const texts = new Map(); // game id -> the text as last loaded or typed
  const pending = new Map(); // game id -> timer of a save not sent yet
  const states = new Map();  // game id -> 'saving' | 'saved' | 'error'
  let settingsEl = null;

  function applyIndex(next) {
    index = new Map(Object.entries(next || {}));
    glm.refreshLibrary && glm.refreshLibrary();
    fillSettings();
  }

  async function load() {
    const info = await call('get');
    settings = info.settings;
    maxChars = info.maxChars || maxChars;
    applyIndex(info.index);
  }

  // ===================================
  // Saving
  // ===================================

  function statusText(gameId) {
    const state = states.get(gameId);
    if (pending.has(gameId) || state === 'saving') return 'Saving…';
    if (state === 'error') return 'Not saved';
    const entry = index.get(gameId);
    if (!entry) return '';
    return `Saved ${new Date(entry.updatedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}`;
  }

  function showStatus(gameId) {
    if (glm.currentGameId() !== gameId) return;
    const el = document.querySelector('[data-notes-status]');
    if (!el) return;
    el.textContent = statusText(gameId);
    el.classList.toggle('error', states.get(gameId) === 'error');
  }

  async function saveNow(gameId) {
    clearTimeout(pending.get(gameId));
    pending.delete(gameId);
    if (!texts.has(gameId)) return;
    states.set(gameId, 'saving');
    showStatus(gameId);
    try {
      applyIndex(await call('write', gameId, texts.get(gameId)));
      states.set(gameId, 'saved');
    } catch (err) {
      states.set(gameId, 'error');
      console.error(`[ext:${EXT}] Could not save notes:`, err);
      glm.notify(`Could not save your notes: ${String(err.message || err).replace(/^Error invoking remote method[^:]*: (Error: )?/, '')}`, 'error');
    }
    showStatus(gameId);
  }

  function saveSoon(gameId) {
    clearTimeout(pending.get(gameId));
    pending.set(gameId, setTimeout(() => saveNow(gameId), SAVE_DELAY_MS));
    showStatus(gameId);
  }

  // Don't lose the last keystrokes when the window closes or reloads.
  window.addEventListener('beforeunload', () => {
    for (const gameId of [...pending.keys()]) saveNow(gameId);
  });

  // ===================================
  // Game panel
  // ===================================

  /**
   * The panel (or this section) is re-rendered whenever the app or another
   * extension refreshes it, which replaces the textarea. If it had the focus,
   * put the focus and caret back on the new one.
   */
  function keepFocus(gameId) {
    const active = document.activeElement;
    if (!active || !active.matches || !active.matches('[data-notes-text]')) return;
    const { selectionStart, selectionEnd, scrollTop } = active;
    queueMicrotask(() => {
      const box = document.querySelector('[data-notes-text]');
      if (!box || box === active || glm.currentGameId() !== gameId) return;
      box.focus();
      box.setSelectionRange(selectionStart, selectionEnd);
      box.scrollTop = scrollTop;
    });
  }

  function sectionHTML(game) {
    if (!settings) return '';
    if (!texts.has(game.id)) {
      return '<div class="notes-section"><p class="setting-hint">Loading…</p></div>';
    }
    keepFocus(game.id);
    const text = texts.get(game.id);
    // The HTML parser drops the newline right after <textarea>, so a note starting with one keeps it.
    return `
      <div class="notes-section">
        <div class="notes-head">
          <span class="notes-status" data-notes-status>${escapeHtml(statusText(game.id))}</span>
        </div>
        <textarea id="notesText" class="notes-text" data-notes-text aria-label="Notes"  maxlength="${maxChars}" spellcheck="true"
          placeholder="Where you left off, codes, mods, settings that worked…"
          rows="${Math.min(14, Math.max(4, text.split('\n').length + 1))}">
${escapeHtml(text)}</textarea>
      </div>`;
  }

  async function loadNote(game) {
    if (texts.has(game.id) || pending.has(game.id)) return;
    try {
      const text = await call('read', game.id);
      if (!texts.has(game.id)) texts.set(game.id, text);
    } catch (err) {
      console.error(`[ext:${EXT}] Could not read notes:`, err);
      texts.set(game.id, '');
      states.set(game.id, 'error');
    }
    if (glm.currentGameId() === game.id) glm.refreshGameDetail();
  }

  // ===================================
  // Settings
  // ===================================

  function renderSettings(el) {
    settingsEl = el;
    el.innerHTML = `
      <label class="toggle-row">
        <input type="checkbox" id="notesBadge">
        <span>Show a "Notes" badge on games that have notes</span>
      </label>
      <p class="setting-hint" id="notesCount"></p>
      <div class="backup-row">
        <button type="button" class="secondary-btn" id="notesOpenFolder">Open notes folder</button>
      </div>
      <p class="setting-hint">Write notes in a game's panel. They're saved as text files, one per game, and kept when a game is uninstalled. Hover a "Notes" badge to see the start of them.</p>`;
    el.querySelector('#notesBadge').addEventListener('change', async (e) => {
      try {
        settings = await call('set-settings', { badge: e.target.checked });
        glm.refreshLibrary && glm.refreshLibrary();
      } catch (err) {
        glm.notify('Could not save the setting', 'error');
      }
      fillSettings();
    });
    el.querySelector('#notesOpenFolder').addEventListener('click', () => {
      call('open-folder').catch(err => glm.notify(`Could not open the folder: ${err.message}`, 'error'));
    });
    fillSettings();
  }

  function fillSettings() {
    if (!settingsEl || !settings) return;
    settingsEl.querySelector('#notesBadge').checked = settings.badge;
    settingsEl.querySelector('#notesCount').textContent = `${index.size} game${index.size === 1 ? ' has' : 's have'} notes.`;
  }

  // ===================================
  // Registration
  // ===================================

  glm.registerSettingsSection({ id: EXT, title: 'Game Notes', render: renderSettings, onOpen: () => load().catch(() => {}) });

  glm.registerGameDetailSection({
    id: EXT,
    title: 'Notes',
    summary: (game) => {
      if (!texts.has(game.id)) return ''; // not loaded yet
      const text = texts.get(game.id).trim();
      return text ? text.split(/\r?\n/)[0] : 'No notes';
    },
    render: sectionHTML,
    includeUninstalled: true,
    onInput(e, game) {
      if (!e.target.matches('[data-notes-text]')) return;
      texts.set(game.id, e.target.value);
      saveSoon(game.id);
    },
    onChange(e, game) { // focus left the box: save right away
      if (e.target.matches('[data-notes-text]') && pending.has(game.id)) saveNow(game.id);
    },
  });

  glm.onGameDetailOpen((game) => {
    // Another game's panel replaces this one: send its unsaved text now.
    for (const gameId of [...pending.keys()]) if (gameId !== game.id) saveNow(gameId);
    loadNote(game);
  }, { includeUninstalled: true });

  if (has('registerTileBadge')) {
    glm.registerTileBadge({
      id: `${EXT}:notes`,
      render(game) {
        if (!settings || !settings.badge) return '';
        const entry = index.get(game.id);
        return entry ? { text: '✎ Notes', tone: 'muted', title: entry.preview || 'Has notes' } : '';
      },
    });
  }

  if (has('registerFilter')) {
    glm.registerFilter({
      id: `${EXT}:has-notes`,
      label: 'Has notes',
      type: 'toggle',
      title: 'Only games you wrote notes for',
      test: game => index.has(game.id),
    });
  }

  // Changed in main.js (notes of a removed game deleted).
  glm.on(EXT, 'changed', applyIndex);

  load()
    .then(() => {
      const open = glm.currentGameId();
      const game = open && glm.getGame(open, { includeUninstalled: true });
      if (game) loadNote(game);
      glm.refreshGameDetail();
    })
    .catch(err => console.error(`[ext:${EXT}] Could not load notes:`, err));
})();
