// ===================================
// Game Library Manager - Frontend Logic
// ===================================

const DEFAULT_SORT = 'name'; // the sort field used when the chosen one isn't available
const VIEWS = ['all', 'favorites', 'recent'];
const IMAGE_CONCURRENCY = 6;
const TILE_MIN = 140;
const TILE_MAX = 320;
const TILE_DEFAULT = 200;
const UNCATEGORIZED = '__uncategorized__';
const HIDDEN_VIEW = 'hidden';
const PAUSED_VIEW = 'paused';
const SAVED_VIEW = 'saved';
const DOWNLOADS_VIEW = 'downloads'; // what the stores download, and the games with an update
const DOWNLOADS_REFRESH_MS = 10 * 1000;

let allGames = [];
let gameSaves = { supported: [], checkable: {}, states: {}, saves: [] }; // whole games saved to disk, from the main process
let currentView = 'all';
let currentLayout = 'grid';
let currentSort = { field: DEFAULT_SORT, dir: null }; // field: a sort option id, maybe an extension's that isn't registered (yet); dir 'asc' | 'desc' | null (the field's own)
let tileSize = TILE_DEFAULT;
let favorites = new Set();   // game ids (folder paths)
let hiddenGames = new Set(); // game ids left out of every view except Hidden
let collections = [];        // [{ id, name, gameIds }], saved by the main process
let recentlyPlayed = [];     // game ids, most recent first
let gameMetadata = {};       // game id -> { customName, genres }
let configFolders = [];
let foldersChanged = false;
let scanning = false;
let lastScan = { noFolders: false };
let modalGameId = null;
let modalSaves = null; // save info for the open game: { gameId, folders, ... }
let genreRefreshTimer = null;

// game id -> { src, kind: 'cover' | 'icon' } or null when nothing could be loaded
const coverCache = new Map();
const heroCache = new Map();
const cardElements = new Map(); // game id -> card element currently on screen
let shownGames = []; // games that passed the current view, filters and search
const coverQueue = [];
const queuedCovers = new Set();
let activeCoverLoads = 0;

// Parts of the library view the app and extensions both add to (contributions.js).
// The app's own entries are registered below with owner 'app'; extensions add
// theirs through window.glm (extensions-ui.js).
const sortOptions = new ContributionRegistry('sort option');    // fields: app { id, label, defaultDirection, key(game), directions }, extension { id, label, defaultDirection, compare(a, b) }
const libraryFilters = new ContributionRegistry('filter');      // { id, label, type, options(games), test(game, value) }
const tileBadges = new ContributionRegistry('tile badge');      // { id, render(game) }
const toolbarButtons = new ContributionRegistry('toolbar button'); // { id, title, icon, onClick(event), isActive?() }
const gameMenuItems = new ContributionRegistry('game menu item');  // { id, label, when?(game), onClick(game) }
const filterValues = new Map(); // filter id -> its current value ('all' / false when off)
const MAX_BADGES_PER_TILE = 4;

// DOM Elements
const gamesContainer = document.getElementById('gamesContainer');
const searchInput = document.getElementById('searchInput');
const searchClearBtn = document.getElementById('searchClearBtn');
const loadingContainer = document.getElementById('loadingContainer');
const emptyState = document.getElementById('emptyState');
const detailPanel = document.getElementById('detailPanel');
const modalContent = document.getElementById('modalContent');
const settingsOverlay = document.getElementById('settingsOverlay');
const notification = document.getElementById('notification');

// Accent color: presets come from the main process when Settings opens.
let accentPresets = [];
let currentAccent = null;
// Color the page with the saved accent before it first paints.
applyAccent(window.api.initialAccent);

// ===================================
// Initialization
// ===================================

document.addEventListener('DOMContentLoaded', async () => {
  loadSettings();
  updateViewButtons();
  updateSortLabel();
  applyTileSize();

  searchInput.addEventListener('input', () => {
    searchClearBtn.hidden = searchInput.value === '';
    renderGames();
  });
  searchClearBtn.addEventListener('click', () => {
    searchInput.value = '';
    searchClearBtn.hidden = true;
    renderGames();
    searchInput.focus();
  });

  // A desktop shortcut (or an extension, `by`) launched a game through the app.
  window.api.onShortcutLaunch((info) => {
    if (!info.success) return; // the main process already showed the error
    addToRecentlyPlayed(info.id);
    const game = allGames.find(g => g.id === info.id);
    if (game) applyLaunchInfo(game, info);
    const name = game ? displayName(game) : info.name;
    showNotification(info.by ? `Launching ${name} (started by ${info.by})...` : `Launching ${name} from its desktop shortcut...`, 'success');
  });

  document.querySelectorAll('.nav-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      currentView = btn.dataset.view;
      updateViewButtons();
      renderGames();
      refreshDownloads();
    });
  });

  document.querySelectorAll('.view-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('.view-btn').forEach(b => b.classList.remove('active'));
      btn.classList.add('active');
      currentLayout = btn.dataset.layout;
      updateTileSizeControl();
      renderGames();
    });
  });

  setupFilterBar();
  document.getElementById('clearFilters').addEventListener('click', clearFilters);

  const tileSlider = document.getElementById('tileSize');
  tileSlider.value = tileSize;
  tileSlider.addEventListener('input', () => {
    tileSize = Number(tileSlider.value);
    applyTileSize();
  });
  tileSlider.addEventListener('change', () => persistSettings({ tileSize }));

  document.getElementById('sortBtn').addEventListener('click', openSortMenu);
  document.getElementById('sortDirBtn').addEventListener('click', toggleSortDirection);
  sortOptions.onChange(() => {
    updateSortLabel();
    const chosen = sortOptions.get(currentSort.field);
    if (!chosen || chosen.owner !== 'app') scheduleLibraryRefresh();
  });
  setupToolbarButtons();
  setupGameContextMenu();
  tileBadges.onChange(scheduleLibraryRefresh);

  document.getElementById('modalClose').addEventListener('click', closeModal);
  modalContent.addEventListener('click', handleModalAction);
  modalContent.addEventListener('input', (e) => {
    if (!e.target.closest('#launchCommandForm')) return;
    const game = allGames.find(g => g.id === modalGameId);
    if (game) updateLaunchCommandPreview(game, 200);
  });

  document.getElementById('settingsBtn').addEventListener('click', () => openSettings());
  setupAccentSwatches();
  document.getElementById('settingsClose').addEventListener('click', leaveSettings);
  settingsOverlay.addEventListener('click', (e) => {
    if (e.target === settingsOverlay) leaveSettings();
  });
  setupSettingsPages();
  setupUpdates();
  setupBackground();
  document.getElementById('addFolderBtn').addEventListener('click', addFolder);
  document.getElementById('exportLibraryBtn').addEventListener('click', exportLibrary);
  document.getElementById('importLibraryBtn').addEventListener('click', importLibrary);
  document.getElementById('saveBackupDirBtn').addEventListener('click', chooseSaveBackupDir);
  document.getElementById('saveBackupDirReset').addEventListener('click', resetSaveBackupDir);
  setupCollections();
  setupPanelSections();
  document.getElementById('folderList').addEventListener('click', (e) => {
    const btn = e.target.closest('.remove-folder-btn');
    if (btn) removeFolder(configFolders[Number(btn.dataset.index)]);
  });

  document.getElementById('scanBtn').addEventListener('click', () => scanGames(true));
  document.getElementById('scanBtnEmpty').addEventListener('click', () => {
    if (lastScan.noFolders) openSettings('library');
    else if (allGames.length > 0 && filtersActive()) clearFilters();
    else scanGames(true);
  });

  document.addEventListener('keydown', (e) => {
    // In the custom command form, Esc closes the form and Enter saves; the panel stays open.
    const inLaunchForm = e.target.closest && e.target.closest('#launchCommandForm');
    if (inLaunchForm && (e.key === 'Escape' || e.key === 'Enter')) {
      e.preventDefault();
      const game = allGames.find(g => g.id === modalGameId);
      if (game) {
        if (e.key === 'Escape') closeLaunchCommandForm(game);
        else saveLaunchCommand(game);
      }
      return;
    }
    if (e.key === 'Enter' && e.target.id === 'launchArgsInput') {
      e.preventDefault();
      const game = allGames.find(g => g.id === modalGameId);
      if (game) saveLaunchArgs(game);
      return;
    }
    if (e.key === 'Enter' && e.target.id === 'fullscreenKeyInput') {
      e.preventDefault();
      const game = allGames.find(g => g.id === modalGameId);
      if (game) saveFullscreenKey(game);
      return;
    }
    if (e.key === 'Escape') {
      // Settings lies over the game panel: with changes in it, only it answers.
      if (settingsOverlay.style.display === 'none') closeModal();
      else leaveSettings().then((left) => { if (left) closeModal(); });
    }
    if (e.key === 'Enter' && e.target.classList.contains('genre-input')) {
      e.preventDefault();
      saveGenres();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      searchInput.focus();
    }
  });

  // Genres suggested by extensions arrive in batches (e.g. a whole saved cache when one is turned on).
  window.api.onGenreSuggestions((updates) => {
    let changed = false;
    for (const { id, suggestion } of updates) {
      const game = allGames.find(g => g.id === id);
      if (!game) continue;
      game.genreSuggestion = suggestion;
      changed = true;
      if (modalGameId === game.id) refreshModalGenres(game);
    }
    if (changed) {
      scheduleGenreRefresh();
      extensionsOnGamesChanged();
    }
  });

  // Covers, banners and descriptions suggested by extensions (ctx.metadata).
  window.api.onMetadataSuggestions((updates) => {
    const byId = new Map(allGames.map(g => [g.id, g]));
    for (const { id, suggestion } of updates) {
      const game = byId.get(id);
      if (!game) continue;
      game.metadataSuggestion = suggestion;
      coverCache.delete(id);
      heroCache.delete(id);
      const card = cardElements.get(id);
      if (card) {
        card.querySelector('.game-cover').innerHTML = coverPlaceholderHTML(displayName(game));
        requestCover(game);
      }
      if (modalGameId === id) rerenderModal(game);
    }
    extensionsOnGamesChanged();
  });

  // An extension changed favorites, hidden games or collections (ctx.library).
  window.api.onLibraryChanged(applyLibraryState);
  window.api.onStoresChanged(rescanForStores);
  window.api.onStoreInstalls(showStoreInstalls);
  window.api.onStoreUpdates(showStoreUpdates);
  window.api.onStoreInstalled(({ name, label, removed, updated }) => showNotification(removed ? `${name} was uninstalled` : updated && name ? `${name} is up to date` : name ? `${name} is installed` : `${label} finished installing`, 'success'));
  setInterval(refreshDownloads, DOWNLOADS_REFRESH_MS);
  window.api.storeInstalls().then(showStoreInstalls).catch(err => console.error('Store installs error:', err));

  window.api.onGameSize(({ id, size }) => {
    const game = allGames.find(g => g.id === id);
    if (!game) return;
    game.folderSize = size;
    const card = cardElements.get(id);
    const sizeEl = card && card.querySelector('.game-size');
    if (sizeEl) sizeEl.textContent = formatSize(size);
    if (shownGames.includes(game)) updateTotalSize();
    if (modalGameId === id) {
      const modalSize = modalContent.querySelector('.game-detail-size');
      if (modalSize) modalSize.textContent = formatSize(size);
    }
  });

  // An extension made or deleted a save backup: refresh the open panel's saves.
  window.api.onSavesChanged(({ gameId }) => {
    if (modalGameId === gameId) refreshModalSaves(gameId);
  });

  window.api.onGameSaves(applyGameSaves);

  window.api.onPlaytime((update) => {
    const game = allGames.find(g => g.id === update.id);
    if (!game) return;
    const wasPaused = playState(game) === 'paused';
    game.playtime = {
      totalMs: update.totalMs,
      sessions: update.sessions,
      lastPlayed: update.lastPlayed,
      playingSince: update.playingSince,
      pausedSince: update.pausedSince,
      pausedMemory: update.pausedMemory,
    };
    updatePlaytimeDisplay(game);
    const pauseChanged = wasPaused !== (playState(game) === 'paused');
    if (pauseChanged) updatePausedNav();
    if (sortedBy('playtime') || sortedBy('last-played') || (pauseChanged && currentView === PAUSED_VIEW)) renderGames();
    extensionsOnGamesChanged();
  });
  setInterval(refreshPlayingTimers, 30000);

  await loadConfigFolders();
  await loadLists();
  await loadCollections();
  scanGames(false);
});

// ===================================
// Settings Management
// ===================================

function readJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function loadSettings() {
  const settings = readJSON('gameLibrarySettings', {});
  currentView = VIEWS.includes(settings.defaultView) ? settings.defaultView : 'all';
  currentSort = sortFromSettings(settings);
  // Save a migrated old sort id in the new form.
  if (settings.sortOrder !== currentSort.field || (currentSort.dir && settings.sortDirection !== currentSort.dir)) {
    persistSettings({ sortOrder: currentSort.field, sortDirection: currentSort.dir || undefined });
  }
  const savedTile = Number(settings.tileSize);
  tileSize = Number.isFinite(savedTile) && settings.tileSize != null
    ? Math.min(TILE_MAX, Math.max(TILE_MIN, savedTile))
    : TILE_DEFAULT;
}

function persistSettings(partial) {
  const settings = { ...readJSON('gameLibrarySettings', {}), ...partial };
  localStorage.setItem('gameLibrarySettings', JSON.stringify(settings));
}

/**
 * Favorites, recently played and hidden games are saved by the main process so
 * they are included in library backups. Older versions kept favorites and
 * recently played in localStorage; those are moved over the first time.
 */
async function loadLists() {
  try {
    const lists = await window.api.listsGet();
    if (lists.hadLists) {
      favorites = new Set(lists.favorites);
      recentlyPlayed = lists.recentlyPlayed;
      hiddenGames = new Set(lists.hiddenGames);
      return;
    }
    const favs = readJSON('gameLibraryFavorites', []);
    const recent = readJSON('gameLibraryRecent', []);
    favorites = new Set(Array.isArray(favs) ? favs : []);
    recentlyPlayed = Array.isArray(recent) ? recent : [];
    hiddenGames = new Set(lists.hiddenGames);
    const result = await window.api.listsSave({
      favorites: [...favorites], recentlyPlayed, hiddenGames: [...hiddenGames],
    });
    if (result.success) {
      localStorage.removeItem('gameLibraryFavorites');
      localStorage.removeItem('gameLibraryRecent');
    }
  } catch (err) {
    console.error('Error loading favorites and hidden games:', err);
  }
}

function saveLists(lists) {
  window.api.listsSave(lists)
    .then((result) => {
      if (!result.success) throw new Error(result.error);
    })
    .catch((err) => {
      console.error('Error saving lists:', err);
      showNotification('Could not save your changes', 'error');
    });
}

/**
 * Favorites, hidden games and collections as the main process saved them after
 * an extension changed them. The open game panel's buttons are updated in place
 * so a section being edited there isn't wiped.
 */
function applyLibraryState(state) {
  if (!state) return;
  favorites = new Set(state.favorites);
  hiddenGames = new Set(state.hiddenGames);
  collections = state.collections;
  populateFilters();
  renderGames();
  const game = modalGameId && allGames.find(g => g.id === modalGameId);
  if (game) applyLibraryButtons(game);
  extensionsOnGamesChanged();
}

/** Update the open game panel's favorite / hide buttons and collections in place. */
function applyLibraryButtons(game) {
  const fav = modalContent.querySelector('.game-detail-actions [data-action="favorite"]');
  if (fav) fav.textContent = favoriteLabel(game);
  const status = modalContent.querySelector('.game-detail-status');
  if (status) {
    const text = status.textContent.replace(/ · Hidden$/, '');
    status.textContent = hiddenGames.has(game.id) ? `${text} · Hidden` : text;
  }
  refreshModalCollections();
  refreshModalGenres(game); // the "Hide it" link
}

function persistFavorites() {
  saveLists({ favorites: [...favorites] });
}

function persistRecent() {
  saveLists({ recentlyPlayed });
}

function persistHidden() {
  saveLists({ hiddenGames: [...hiddenGames] });
}

/** Display preferences (default view, sort order, tile size) for backups. */
function uiSettingsForBackup() {
  return readJSON('gameLibrarySettings', {});
}

async function exportLibrary() {
  try {
    const result = await window.api.exportLibrary(uiSettingsForBackup());
    if (result.canceled) return;
    if (!result.success) {
      showNotification(result.error || 'Could not export library data', 'error');
      return;
    }
    showNotification(`Library data exported to ${result.filePath}`, 'success');
  } catch (err) {
    console.error('Export error:', err);
    showNotification('Could not export library data', 'error');
  }
}

async function importLibrary() {
  let result;
  try {
    result = await window.api.importLibrary(uiSettingsForBackup());
  } catch (err) {
    console.error('Import error:', err);
    showNotification('Could not import library data', 'error');
    return;
  }
  if (result.canceled) return;
  if (!result.success) {
    showNotification(result.error || 'Could not import library data', 'error');
    return;
  }

  localStorage.setItem('gameLibrarySettings', JSON.stringify(result.uiSettings || {}));
  loadSettings();
  document.getElementById('tileSize').value = tileSize;
  applyTileSize();
  updateViewButtons();
  updateSortLabel();
  closeSettings();

  await loadLists();
  await loadCollections();
  await loadConfigFolders();
  showNotification('Library data imported. Rescanning...', 'success');
  await scanGames(true);
}

async function loadConfigFolders() {
  try {
    const result = await window.api.getConfig();
    configFolders = result.folders || [];
    renderFolderList();
  } catch (err) {
    console.error('Error loading config folders:', err);
  }
}

// Settings has pages (General, Library & Data, Extensions); the last one shown
// is shown again the next time Settings opens.
const SETTINGS_PAGES = ['general', 'library', 'extensions'];
let settingsPage = 'general';

function showSettingsPage(page) {
  settingsPage = SETTINGS_PAGES.includes(page) ? page : 'general';
  for (const tab of document.querySelectorAll('[data-settings-tab]')) {
    const on = tab.dataset.settingsTab === settingsPage;
    tab.classList.toggle('active', on);
    tab.setAttribute('aria-selected', String(on));
  }
  for (const el of document.querySelectorAll('[data-settings-page]')) {
    el.hidden = el.dataset.settingsPage !== settingsPage;
  }
  const content = document.querySelector('.settings-modal .settings-content');
  if (content) content.scrollTop = 0;
}

function setupSettingsPages() {
  document.querySelector('.settings-nav').addEventListener('click', (e) => {
    const tab = e.target.closest('[data-settings-tab]');
    if (tab) showSettingsPage(tab.dataset.settingsTab);
  });
  settingsDraft.setup(settingsOverlay, loadSettingsForms);
  document.getElementById('defaultView').addEventListener('change', (e) => {
    persistSettings({ defaultView: e.target.value });
  });
  // The direction belongs to the field picked above it, also before that is saved.
  document.getElementById('sortOrder').addEventListener('input', (e) => fillSortDirection(sortOptions.get(e.target.value)));
  document.getElementById('sortOrder').addEventListener('change', (e) => setSort(e.target.value));
  document.getElementById('sortDirection').addEventListener('change', (e) => setSort(effectiveSortField().id, e.target.value));
  showSettingsPage(settingsPage);
}

// ===================================
// Updates (Settings → General, and a banner once one is downloaded)
// ===================================

let updateState = null;
let updateBannerDismissed = null; // the version whose banner was closed

function updateStatusText(s) {
  const pct = Math.round((s.progress || 0) * 100);
  switch (s.status) {
    case 'checking': return 'Checking for updates…';
    case 'current': return `You have the latest version${s.lastChecked ? ` (checked ${new Date(s.lastChecked).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })})` : ''}.`;
    case 'available': return `Version ${s.latest} is available.`;
    case 'downloading': return `Downloading version ${s.latest}… ${pct}%`;
    case 'ready': return s.canInstall
      ? `Version ${s.latest} is downloaded and ready to install.`
      : `Version ${s.latest} is downloaded. Updates install only in the installed app.`;
    case 'error': return s.error;
    default: return '';
  }
}

function renderUpdateState(s) {
  updateState = s;
  const status = document.getElementById('updateStatus');
  document.getElementById('updateVersion').textContent = `Version ${s.current}`;
  status.textContent = updateStatusText(s);
  status.classList.toggle('error', s.status === 'error');
  status.classList.toggle('ok', s.status === 'current' || s.status === 'ready');

  const working = s.status === 'checking' || s.status === 'downloading';
  const checkBtn = document.getElementById('updateCheckBtn');
  checkBtn.disabled = working;
  checkBtn.textContent = s.status === 'checking' ? 'Checking…' : 'Check for updates';
  document.getElementById('updateInstallBtn').hidden = !(s.status === 'ready' && s.canInstall);

  const progress = document.getElementById('updateProgress');
  progress.hidden = s.status !== 'downloading';
  document.getElementById('updateProgressBar').style.width = `${Math.round((s.progress || 0) * 100)}%`;

  document.getElementById('updateCheckOnStart').checked = s.checkOnStart;
  settingsDraft.keep();
  document.getElementById('updateTokenClear').hidden = !s.hasToken;
  document.getElementById('updateToken').placeholder = s.hasToken ? 'Token saved. Paste a new one to replace it' : 'GitHub token (optional)';
  document.getElementById('updateTokenHint').textContent = s.hasToken
    ? `Releases come from github.com/${s.repo}. The token is encrypted and kept only on this PC.`
    : `Releases come from github.com/${s.repo}. No token is needed while the repo is public. For a private repo: on GitHub, Settings → Developer settings → Fine-grained tokens, give it read-only Contents access to that repo, then paste it here.`;

  const banner = document.getElementById('updateBanner');
  const showBanner = s.status === 'ready' && s.canInstall && updateBannerDismissed !== s.latest;
  banner.hidden = !showBanner;
  if (showBanner) document.getElementById('updateBannerText').textContent = `Version ${s.latest} is ready to install.`;
}

async function installUpdate() {
  try {
    await window.api.updateInstall();
    showNotification('Installing the update. The app will reopen when it’s done.', 'info');
  } catch (err) {
    showNotification(String(err.message || err).replace(/^Error invoking remote method[^:]*: (Error: )?/, ''), 'error');
  }
}

async function saveUpdateToken(token) {
  try {
    renderUpdateState(await window.api.updateSetToken(token));
    document.getElementById('updateToken').value = '';
    if (token) {
      showNotification('Token saved', 'success');
      renderUpdateState(await window.api.updateCheck());
    }
  } catch (err) {
    showNotification(String(err.message || err).replace(/^Error invoking remote method[^:]*: (Error: )?/, ''), 'error');
  }
}

/** Release notes as HTML: headings, lists, paragraphs, bold and code. Everything else stays text. */
function releaseNotesHtml(text) {
  const inline = (s) => escapeHtml(s)
    .replace(/\[([^\]]+)\]\([^)\s]+\)/g, '$1')
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
  let html = '';
  let inList = false;
  for (const line of String(text || '').split(/\r?\n/)) {
    const item = /^\s*[-*]\s+(.*)/.exec(line);
    if (inList !== Boolean(item)) html += item ? '<ul>' : '</ul>';
    inList = Boolean(item);
    const heading = /^#{1,6}\s+(.*)/.exec(line) || /^\*\*([^*]+)\*\*\s*$/.exec(line);
    if (item) html += `<li>${inline(item[1])}</li>`;
    else if (heading) html += `<h4>${inline(heading[1])}</h4>`;
    else if (line.trim()) html += `<p>${inline(line)}</p>`;
  }
  return inList ? `${html}</ul>` : html;
}

function showUpdateNotes({ version, releases }, updated) {
  const day = (r) => (r.date ? new Date(r.date).toLocaleDateString([], { year: 'numeric', month: 'long', day: 'numeric' }) : '');
  const box = glmOpenOverlay({
    className: 'notes-modal',
    html: `
      <h2>${updated ? `Updated to version ${escapeHtml(version)}` : `What’s new in version ${escapeHtml(version)}`}</h2>
      ${releases.map(r => `
        <section class="release-notes">
          <p class="release-notes-head">${releases.length > 1 ? `<strong>Version ${escapeHtml(r.version)}</strong>` : ''}<span>${escapeHtml(day(r))}</span></p>
          ${releaseNotesHtml(r.notes) || '<p>This version has no notes.</p>'}
        </section>`).join('')}
      <div class="unsaved-buttons"><button type="button" class="primary-btn" data-notes-close>Got it</button></div>`,
  });
  box.body.querySelector('[data-notes-close]').addEventListener('click', () => box.close());
}

async function openUpdateNotes() {
  try {
    const found = await window.api.updateNotes();
    if (found.releases.length) showUpdateNotes(found, false);
    else showNotification('This version has no notes on GitHub', 'info');
  } catch (err) {
    showNotification(String(err.message || err).replace(/^Error invoking remote method[^:]*: (Error: )?/, ''), 'error');
  }
}

function setupUpdates() {
  window.api.onUpdateState(renderUpdateState);
  window.api.updateState().then(renderUpdateState).catch(err => console.error('Update state failed:', err));
  document.getElementById('updateCheckBtn').addEventListener('click', async () => {
    updateBannerDismissed = null;
    renderUpdateState(await window.api.updateCheck());
  });
  document.getElementById('updateInstallBtn').addEventListener('click', installUpdate);
  document.getElementById('updateNotesBtn').addEventListener('click', openUpdateNotes);
  window.api.updateNotesAfter().then(found => { if (found) showUpdateNotes(found, true); }).catch(err => console.error('Update notes failed:', err));
  document.getElementById('updateBannerInstall').addEventListener('click', installUpdate);
  document.getElementById('updateBannerClose').addEventListener('click', () => {
    updateBannerDismissed = updateState && updateState.latest;
    document.getElementById('updateBanner').hidden = true;
  });
  document.getElementById('updateCheckOnStart').addEventListener('change', async (e) => {
    renderUpdateState(await window.api.updateSetCheckOnStart(e.target.checked));
  });
  const tokenInput = document.getElementById('updateToken');
  document.getElementById('updateTokenSave').addEventListener('click', () => {
    if (tokenInput.value.trim()) saveUpdateToken(tokenInput.value);
  });
  tokenInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && tokenInput.value.trim()) saveUpdateToken(tokenInput.value);
  });
  document.getElementById('updateTokenClear').addEventListener('click', () => saveUpdateToken(''));
}

// ===================================
// Running in the background (Settings → General, and a one-off suggestion)
// ===================================

function renderBackgroundState(s) {
  const login = s.startWithWindows;
  const startBox = document.getElementById('startWithWindows');
  startBox.checked = login.on;
  startBox.disabled = !login.available;
  let startHint = 'Starts in the tray when you sign in to Windows, without opening the window, so other devices can reach this PC.';
  if (!login.available) startHint = login.reason;
  else if (login.blocked) startHint = 'Windows has this turned off in Task Manager → Startup apps. Turn it on there for it to start.';
  document.getElementById('startWithWindowsHint').textContent = startHint;

  document.getElementById('closeToTray').checked = s.closeToTray;
  const services = s.hostServices.join(', ');
  let trayHint = 'The app keeps running in the tray (its icon by the clock). Quit from there. While a game is tracked it always does.';
  if (!s.closeToTrayChosen) {
    trayHint += services ? ` On because ${services} is on.` : ' On by default while Game Streaming, Remote Desktop or Phone Streaming hosting is on.';
  }
  document.getElementById('closeToTrayHint').textContent = trayHint;
  settingsDraft.keep();
}

function loadBackgroundState() {
  window.api.backgroundGet().then(renderBackgroundState).catch(err => console.error('Background settings failed:', err));
}

async function setBackground(patch) {
  try {
    renderBackgroundState(await window.api.backgroundSet(patch));
    return true;
  } catch (err) {
    showNotification(String(err.message || err).replace(/^Error invoking remote method[^:]*: (Error: )?/, ''), 'error');
    loadBackgroundState();
    return false;
  }
}

function setupBackground() {
  document.getElementById('startWithWindows').addEventListener('change', e => setBackground({ startWithWindows: e.target.checked }));
  document.getElementById('closeToTray').addEventListener('change', e => setBackground({ closeToTray: e.target.checked }));

  // Shown once, when a host service is (or turns) on: a hint, never in the way.
  const banner = document.getElementById('backgroundBanner');
  let hintAvailable = false;
  window.api.onBackgroundHint((hint) => {
    hintAvailable = hint.available;
    document.getElementById('backgroundBannerText').textContent = 'Turn on Start with Windows so other devices can always reach this PC.';
    document.getElementById('backgroundBannerOn').textContent = hint.available ? 'Turn on' : 'Settings';
    banner.hidden = false;
  });
  document.getElementById('backgroundBannerOn').addEventListener('click', async () => {
    banner.hidden = true;
    if (!hintAvailable) {
      openSettings('general');
      return;
    }
    if (await setBackground({ startWithWindows: true })) {
      showNotification('Game Library Manager will start with Windows, in the tray', 'success');
    }
  });
  document.getElementById('backgroundBannerClose').addEventListener('click', () => { banner.hidden = true; });
}

function openSettings(page = settingsPage) {
  showSettingsPage(page);
  settingsOverlay.style.display = 'flex';
  loadSettingsForms();
}

/** Fill every form in Settings with what's saved. */
function loadSettingsForms() {
  const settings = readJSON('gameLibrarySettings', {});
  document.getElementById('defaultView').value = VIEWS.includes(settings.defaultView) ? settings.defaultView : 'all';
  fillSortSettings();
  renderFolderList();
  loadAccentSwatches();
  loadSaveBackupDir();
  loadBackgroundState();
  if (updateState) renderUpdateState(updateState);
  extensionsOnSettingsOpen();
}

// ===================================
// Accent color
// ===================================

function normalizeHex(value) {
  let hex = String(value || '').trim().replace(/^#/, '').toLowerCase();
  if (/^[0-9a-f]{3}$/.test(hex)) hex = hex.split('').map(c => c + c).join('');
  return /^[0-9a-f]{6}$/.test(hex) ? `#${hex}` : null;
}

function relativeLuminance(hex) {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** White or near-black, whichever reads better on the accent (same rule as src/accent-icon.js). */
function accentTextColor(hex) {
  const lum = relativeLuminance(hex);
  const onWhite = 1.05 / (lum + 0.05);
  const onDark = (lum + 0.05) / (relativeLuminance('#111214') + 0.05);
  return onWhite >= onDark ? '#ffffff' : '#111214';
}

/** Recolors the page. Saving and the icon are handled by setAccent. */
function applyAccent(color) {
  const hex = normalizeHex(color);
  if (!hex) return;
  currentAccent = hex;
  document.documentElement.style.setProperty('--accent', hex);
  document.documentElement.style.setProperty('--accent-text', accentTextColor(hex));
}

async function setAccent(color) {
  applyAccent(color);
  renderAccentSwatches();
  try {
    const result = await window.api.accentSet(currentAccent);
    if (!result.success) showNotification(result.error || 'Could not change the accent color', 'error');
  } catch (err) {
    console.error('Accent error:', err);
    showNotification('Could not change the accent color', 'error');
  }
}

/** Shown at once, kept when Settings is saved. */
function previewAccent(color) {
  applyAccent(color);
  renderAccentSwatches();
  settingsDraft.set('accent', { save: () => setAccent(color), discard: loadAccentSwatches });
}

async function loadAccentSwatches() {
  try {
    const { color, presets } = await window.api.accentGet();
    accentPresets = presets;
    applyAccent(color);
    renderAccentSwatches();
  } catch (err) {
    console.error('Error loading accent color:', err);
  }
}

function renderAccentSwatches() {
  const box = document.getElementById('accentSwatches');
  const isPreset = accentPresets.some(p => p.hex === currentAccent);
  box.innerHTML = accentPresets.map(p => `
    <button type="button" class="accent-swatch${p.hex === currentAccent ? ' selected' : ''}" role="radio"
      aria-checked="${p.hex === currentAccent}" data-color="${p.hex}" title="${escapeHtml(p.name)}" aria-label="${escapeHtml(p.name)}"
      style="background:${p.hex}"></button>`).join('') + `
    <label class="accent-swatch custom${isPreset ? '' : ' selected'}" title="Custom color"
      style="${isPreset ? '' : `background:${currentAccent}`}">
      <span aria-hidden="true">${isPreset ? '+' : ''}</span>
      <input type="color" id="accentCustom" value="${currentAccent || '#c04df0'}" aria-label="Custom color">
    </label>`;
}

function setupAccentSwatches() {
  const box = document.getElementById('accentSwatches');
  box.addEventListener('click', (e) => {
    const swatch = e.target.closest('button.accent-swatch');
    if (swatch) previewAccent(swatch.dataset.color);
  });
  box.addEventListener('input', (e) => {
    if (e.target.id === 'accentCustom') applyAccent(e.target.value);
  });
  box.addEventListener('change', (e) => {
    if (e.target.id === 'accentCustom') previewAccent(e.target.value);
  });
}

/** Close Settings, asking first if something isn't saved. Resolves to whether it closed. */
async function leaveSettings() {
  if (!await settingsDraft.leave()) return false;
  closeSettings();
  return true;
}

function closeSettings() {
  if (settingsOverlay.style.display === 'none') return;
  settingsDraft.forget();
  settingsOverlay.style.display = 'none';
  // Folder changes are saved immediately; rescan once the dialog closes.
  if (foldersChanged) {
    foldersChanged = false;
    scanGames(true);
  }
}

function renderFolderList() {
  const container = document.getElementById('folderList');
  if (!container) return;

  if (configFolders.length === 0) {
    container.innerHTML = '<p style="color: var(--text-muted); font-size: 13px;">No folders added yet. Click "Add Folder" to get started.</p>';
    return;
  }

  container.innerHTML = configFolders.map((folder, i) => `
    <div class="folder-item">
      <span class="folder-path" title="${escapeHtml(folder)}">${escapeHtml(folder)}</span>
      <button class="remove-folder-btn" data-index="${i}" title="Remove folder">✕</button>
    </div>
  `).join('');
}

async function addFolder() {
  try {
    const result = await window.api.addFolder();
    if (result.success) {
      configFolders = result.folders;
      foldersChanged = true;
      renderFolderList();
      showNotification('Folder added — library will rescan when you close Settings', 'success');
    } else if (result.error) {
      showNotification(result.error, 'info');
    }
  } catch (err) {
    console.error('Error adding folder:', err);
    showNotification('Failed to add folder', 'error');
  }
}

async function removeFolder(folderPath) {
  if (typeof folderPath !== 'string') return;
  try {
    const result = await window.api.removeFolder(folderPath);
    if (result.success) {
      configFolders = result.folders;
      foldersChanged = true;
      renderFolderList();
      showNotification('Folder removed', 'info');
    }
  } catch (err) {
    console.error('Error removing folder:', err);
    showNotification('Failed to remove folder', 'error');
  }
}

// ===================================
// Game Scanning
// ===================================

let storesTimer = null;
/** A store extension was turned on or off, or its list changed: scan again, once, when the page is ready. */
function rescanForStores() {
  clearTimeout(storesTimer);
  storesTimer = setTimeout(() => {
    if (scanning) rescanForStores();
    else if (libraryLoaded) scanGames(false, { quiet: true });
  }, 400);
}

async function scanGames(force = false, { quiet = false } = {}) {
  if (scanning) return;
  scanning = true;
  const open = modalGameId === null ? null : allGames.find(g => g.id === modalGameId);
  showLoading();

  try {
    const result = await window.api.scanGames(force);

    if (result.error) {
      allGames = [];
      lastScan = { noFolders: false };
      showNotification(result.error, 'error');
      return;
    }

    lastScan = result;
    allGames = result.games;
    window.api.gameSaves().then(applyGameSaves).catch(err => console.error('Could not list the saved games:', err));

    if (force) {
      coverCache.clear();
      heroCache.clear();
    }

    try {
      const meta = await window.api.getAllMetadata();
      gameMetadata = meta.metadata || {};
    } catch (err) {
      console.error('Error loading metadata:', err);
      gameMetadata = {};
    }
    for (const game of allGames) applyMetadata(game);

    migrateStoredIds();
    populateFilters();

    if (result.missingFolders && result.missingFolders.length > 0) {
      showNotification(`Folder not found: ${result.missingFolders.join(', ')}`, 'error');
    } else if (!result.noFolders && !quiet) {
      const installed = allGames.filter(isInstalled).length;
      showNotification(`Found ${installed} game${installed === 1 ? '' : 's'}`, 'success');
    }
    for (const { label, error } of result.storeErrors || []) showNotification(`${label}: ${error}`, 'error');
  } catch (err) {
    console.error('Scan error:', err);
    showNotification('Error scanning games', 'error');
  } finally {
    scanning = false;
    libraryLoaded = true;
    hideLoading();
    renderGames();
    if (open) refreshOpenGame(open);
    extensionsOnGamesChanged();
  }
}

/** After a scan: the open panel shows the game as it is now. An owned game has a new id once it's installed. */
function refreshOpenGame(before) {
  if (modalGameId !== before.id) return;
  const sameCopy = g => (g.stores || []).some(s => (before.stores || []).some(b => b.store === s.store && b.ref === s.ref));
  const now = allGames.find(g => g.id === before.id) || allGames.find(sameCopy);
  if (!now) closeModal();
  // Left alone when nothing changed, so an edit under way in the panel isn't lost.
  else if (now.id !== before.id || isInstalled(now) !== isInstalled(before) || now.missingReason !== before.missingReason) openGameDetail(now);
  else renderModalUpdate(now);
}

/**
 * Favorites and recently played used to be stored by folder name; they are now
 * stored by folder path so games with the same name in different libraries
 * don't collide. Convert any old entries that match a scanned game.
 */
function migrateStoredIds() {
  const byFolderName = new Map();
  for (const game of allGames) {
    const key = game.folderName.toLowerCase();
    if (!byFolderName.has(key)) byFolderName.set(key, []);
    byFolderName.get(key).push(game.id);
  }
  const isLegacy = (entry) => typeof entry === 'string' && !/[\\/]/.test(entry) && !entry.startsWith('owned:');
  const convert = (entry) => (isLegacy(entry) && byFolderName.get(entry.toLowerCase())) || [entry];

  if ([...favorites].some(isLegacy)) {
    favorites = new Set([...favorites].flatMap(convert));
    persistFavorites();
  }
  if (recentlyPlayed.some(isLegacy)) {
    recentlyPlayed = [...new Set(recentlyPlayed.flatMap(convert))];
    persistRecent();
  }
}

// ===================================
// Game Rendering
// ===================================

function displayName(game) {
  return game.customName || game.name;
}

/** Is the game installed? Remembered games that a scan didn't find have installed: false. */
function isInstalled(game) {
  return game.installed !== false;
}

/** Is it a game owned in a store that was never found on this PC (not one that was uninstalled)? */
function isOwnedOnly(game) {
  return game.source === 'store';
}

/** Does the "Show" filter include games that aren't installed? */
function showingUninstalled() {
  return isFilterOn(libraryFilters.get(UNINSTALLED_FILTER), filterValues.get(UNINSTALLED_FILTER));
}

/** The games the library can show: what the "Show" filter says, installed ones unless it's on. */
function libraryGames() {
  if (!showingUninstalled()) return allGames.filter(isInstalled);
  return filterValues.get(UNINSTALLED_FILTER) === 'both' ? allGames : allGames.filter(g => !isInstalled(g));
}

/** Games shown in the library: everything except hidden games, or only those in the Hidden view.
 * The Paused view has every paused game, hidden or not, so none is forgotten. The Downloads
 * view has every download, installed or not, whatever the "Show" filter says. */
function viewableGames() {
  if (currentView === PAUSED_VIEW) return pausedGames();
  if (currentView === DOWNLOADS_VIEW) return [...downloadingGames(), ...updatableGames()];
  return currentView === HIDDEN_VIEW
    ? libraryGames().filter(g => hiddenGames.has(g.id))
    : libraryGames().filter(g => !hiddenGames.has(g.id));
}

function hiddenCount() {
  return libraryGames().filter(g => hiddenGames.has(g.id)).length;
}

function pausedGames() {
  return allGames.filter(g => playState(g) === 'paused');
}

function updatePausedNav() {
  const count = pausedGames().length;
  const label = document.getElementById('pausedCount');
  label.textContent = count;
  label.hidden = count === 0;
}

function downloadingGames() {
  return allGames.filter(g => storeInstalls.has(g.id));
}

/** Games with an update that isn't being downloaded yet. */
function updatableGames() {
  return allGames.filter(g => !storeInstalls.has(g.id) && !hiddenGames.has(g.id) && updateChoices(g).length > 0);
}

/** Shown once a store extension knows of games: without one there is never anything in it. */
function updateDownloadsNav() {
  const count = downloadingGames().length + updatableGames().length;
  const label = document.getElementById('downloadsCount');
  label.textContent = count;
  label.hidden = count === 0;
  const known = count > 0 || allGames.some(g => (g.stores || []).length > 0);
  document.getElementById('downloadsNavBtn').style.display = known || currentView === DOWNLOADS_VIEW ? '' : 'none';
}

/** Look for new updates and downloads while the user is looking at them. */
function refreshDownloads() {
  if (currentView !== DOWNLOADS_VIEW || document.hidden) return;
  window.api.storeRefresh().catch(err => console.error('Store updates error:', err));
}

function updateHiddenNav() {
  const btn = document.getElementById('hiddenNavBtn');
  const count = hiddenCount();
  btn.style.display = count > 0 || currentView === HIDDEN_VIEW ? '' : 'none';
  document.getElementById('hiddenCount').textContent = count;
}

function toggleHidden(game) {
  const nowHidden = !hiddenGames.has(game.id);
  if (nowHidden) hiddenGames.add(game.id);
  else hiddenGames.delete(game.id);
  persistHidden();
  populateFilters();
  renderGames();
  extensionsOnGamesChanged();
  showNotification(nowHidden
    ? `Hid ${displayName(game)}. Find it under Hidden in the sidebar.`
    : `${displayName(game)} is back in your library`, 'info');
  return nowHidden;
}

function renderGames() {
  const searchTerm = searchInput.value.trim().toLowerCase();
  let filtered = currentView === SAVED_VIEW ? [] : viewableGames(); // that one lists saves, not games
  const poolSize = filtered.length;

  if (currentView === 'favorites') {
    filtered = filtered.filter(g => favorites.has(g.id));
  } else if (currentView === 'recent') {
    filtered = filtered.filter(g => recentlyPlayed.includes(g.id));
  } else if (isCollectionView()) {
    const collection = currentCollection();
    const ids = new Set(collection ? collection.gameIds : []);
    filtered = filtered.filter(g => ids.has(g.id));
  }

  // The genre and folder filters, then extensions' filters (same registry).
  for (const filter of libraryFilters.list()) {
    const value = filterValues.get(filter.id);
    if (!isFilterOn(filter, value)) continue;
    let broken = false; // a test that fails is skipped for the rest of this render
    filtered = filtered.filter((game) => {
      if (broken) return true;
      const result = callContribution(filter, 'test', filter.test, [game, value], v => typeof v === 'boolean');
      if (!result.ok) broken = true;
      return result.ok ? result.value : true;
    });
  }

  if (searchTerm) {
    filtered = filtered.filter(g =>
      displayName(g).toLowerCase().includes(searchTerm) ||
      g.folderName.toLowerCase().includes(searchTerm));
  }

  updateFilterStatus(filtered.length, poolSize);
  shownGames = filtered;
  updateTotalSize();
  renderCollectionsList();
  updateHiddenNav();
  updateDownloadsNav();
  updatePausedNav();
  updateSavedNav();

  // The Recently Played view is always ordered by recency.
  filtered = sortGames(filtered, currentView === 'recent' ? 'recent-view' : currentSort);

  gamesContainer.innerHTML = '';
  cardElements.clear();

  if (scanning) return;

  if (currentView === SAVED_VIEW && renderSaves(searchTerm)) return;

  if (filtered.length === 0) {
    showEmptyState(searchTerm);
    return;
  }

  emptyState.style.display = 'none';

  const badges = tileBadges.list();
  const sections = currentView === DOWNLOADS_VIEW
    ? [['Downloading', filtered.filter(g => storeInstalls.has(g.id))], ['Updates available', filtered.filter(g => !storeInstalls.has(g.id))]]
    : [['', filtered]];
  for (const [title, games] of sections) {
    if (games.length === 0) continue;
    if (title) {
      const heading = document.createElement('h2');
      heading.className = 'games-heading';
      heading.textContent = `${title} (${games.length})`;
      gamesContainer.appendChild(heading);
    }
    const container = document.createElement('div');
    container.className = currentLayout === 'grid' ? 'games-grid' : 'games-list';
    for (const game of games) container.appendChild(createGameCard(game, badges));
    gamesContainer.appendChild(container);
  }

  for (const game of filtered) requestCover(game);
}

function showEmptyState(searchTerm) {
  const title = document.getElementById('emptyTitle');
  const message = document.getElementById('emptyMessage');
  const button = document.getElementById('scanBtnEmpty');
  button.style.display = '';

  if (lastScan.noFolders) {
    title.textContent = 'No Game Folders';
    message.textContent = 'Add the folders where your games are installed to build your library.';
    button.textContent = 'Open Settings';
  } else if (allGames.length === 0 || (!allGames.some(isInstalled) && !filtersActive() && !searchTerm)) {
    const uninstalled = allGames.length;
    title.textContent = 'No Games Found';
    message.textContent = uninstalled > 0
      ? `No installed games were found in your folders. ${uninstalled} game${uninstalled === 1 ? '' : 's'} you have aren't installed: choose "Not installed" under Show above to see ${uninstalled === 1 ? 'it' : 'them'}.`
      : 'No games were found in your folders. Check them in Settings, or scan again.';
    button.textContent = 'Scan Games';
  } else {
    button.style.display = 'none';
    if (filtersActive()) {
      title.textContent = 'No Matches';
      message.textContent = searchTerm
        ? 'No games match your search and filters.'
        : 'No games match the current filters.';
      button.textContent = 'Clear Filters';
      button.style.display = '';
    } else if (searchTerm) {
      title.textContent = 'No Matches';
      message.textContent = 'No games match your search.';
    } else if (isCollectionView()) {
      title.textContent = 'This Collection Is Empty';
      message.textContent = 'Drag games onto the collection in the sidebar, or add them from a game\'s window.';
    } else if (currentView === HIDDEN_VIEW) {
      title.textContent = 'No Hidden Games';
      message.textContent = 'Games you hide from a game\'s window are kept here, out of the rest of your library.';
    } else if (currentView === DOWNLOADS_VIEW) {
      title.textContent = 'Nothing to Download';
      message.textContent = 'No store is downloading a game, and no installed game has an update waiting.';
    } else if (currentView === PAUSED_VIEW) {
      title.textContent = 'No Paused Games';
      message.textContent = 'Pause a running game from its window and it waits here until you resume it.';
    } else if (currentView === SAVED_VIEW) {
      const names = allGames.filter(g => gameSaves.supported.includes(g.id)).map(displayName);
      title.textContent = 'No Saved Games';
      message.textContent = 'Save a whole running game to disk and go on from the same moment later, even after restarting the PC.'
        + (names.length
          ? ` This is experimental and works with ${names.join(', ')}: choose "Launch so it can be saved" in the game's window.`
          : ' This is experimental and doesn\'t work with every game: choose "Check if it can be saved" in a game\'s window.');
    } else if (currentView === 'favorites') {
      title.textContent = 'No Favorites Yet';
      message.textContent = 'Click the ☆ on a game to add it to your favorites.';
    } else {
      title.textContent = 'Nothing Played Yet';
      message.textContent = 'Games you launch from here will show up in this list.';
    }
  }
  emptyState.style.display = 'flex';
}

const BADGE_TONES = ['accent', 'info', 'success', 'warning', 'danger', 'muted'];

// The app's own badge, before extensions' badges: games that aren't installed.
tileBadges.add({
  id: 'uninstalled',
  owner: 'app',
  render: game => (isInstalled(game) ? '' : {
    text: uninstalledLabel(game),
    tone: 'muted',
    title: game.missingReason === 'library-offline'
      ? `Its library folder can't be reached right now (${game.library})`
      : game.missingReason === 'not-scanned'
        ? `Installed in a folder that isn't in Settings → Library & Data (${game.path})`
        : isOwnedOnly(game) ? 'You own it; it isn\'t installed on this PC.' : 'Not installed any more. Its play time and settings are kept.',
  }),
});

tileBadges.add({
  id: 'update',
  owner: 'app',
  render(game) {
    const names = updateChoices(game).map(c => c.name);
    return names.length === 0 ? '' : { text: 'Update available', tone: 'warning', title: `${names.join(' and ')} has an update for this game.` };
  },
});

// Which store a game that isn't installed is in, and on any game whether it's borrowed.
tileBadges.add({
  id: 'store',
  owner: 'app',
  render(game) {
    const stores = game.stores || [];
    if (!isInstalled(game)) {
      return stores.length === 0 ? '' : { text: stores.map(storeName).join(' + '), tone: 'info', title: `In your library on ${stores.map(storeName).join(' and ')}` };
    }
    const copy = stores.find(s => s.installed);
    if (!copy || copy.access === 'own') return '';
    return copy.access === 'family'
      ? { text: storeName(copy), tone: 'info', title: 'Shared by a family member; you don\'t own it yourself.' }
      : { text: `No ${copy.label} license`, tone: 'warning', title: `It's installed, but your ${copy.label} account has no license for it any more, so it may not start.` };
  },
});

/** A store's name on a game: "Steam", or "Steam family" for a borrowed copy. */
function storeName(entry) {
  return entry.access === 'family' ? `${entry.label} family` : entry.label;
}

/**
 * The badges on a tile or list row, from tileBadges. render(game) returns text,
 * { text, title?, tone? }, or nothing. Text only (escaped here), short, at most
 * MAX_BADGES_PER_TILE per tile; a badge whose render fails is left out.
 */
function badgesHTML(game, badges) {
  let html = '';
  let shown = 0;
  for (const badge of badges) {
    if (shown >= MAX_BADGES_PER_TILE) break;
    const result = callContribution(badge, 'render', badge.render, [game], (v) =>
      v === null || v === undefined || v === '' || v === false || typeof v === 'string' ||
      (typeof v === 'object' && typeof v.text === 'string'));
    if (!result.ok || !result.value) continue;
    const value = typeof result.value === 'string' ? { text: result.value } : result.value;
    let text = value.text.trim();
    if (!text) continue;
    if (text.length > 24) text = `${text.slice(0, 23)}…`;
    const tone = BADGE_TONES.includes(value.tone) ? value.tone : 'accent';
    const title = typeof value.title === 'string' ? value.title.slice(0, 200) : text;
    html += `<span class="game-badge tone-${tone}" data-badge="${escapeHtml(badge.id)}" title="${escapeHtml(title)}">${escapeHtml(text)}</span>`;
    shown++;
  }
  return html ? `<div class="game-badges">${html}</div>` : '';
}

function createGameCard(game, badges = tileBadges.list()) {
  const card = document.createElement('div');
  card.className = 'game-card';
  card.dataset.id = game.id;
  card.draggable = true;
  card.addEventListener('dragstart', (e) => {
    e.dataTransfer.setData(GAME_DRAG_TYPE, game.id);
    e.dataTransfer.effectAllowed = 'copy';
    document.body.classList.add('dragging-game');
  });
  card.addEventListener('dragend', () => document.body.classList.remove('dragging-game'));

  const name = displayName(game);
  const isFav = favorites.has(game.id);

  card.innerHTML = `
    <div class="game-cover">${coverPlaceholderHTML(name)}</div>
    <div class="game-info">
      ${installProgressHTML(game.id)}
      <div class="game-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
      ${badgesHTML(game, badges)}
      ${currentView === PAUSED_VIEW ? '<button class="game-resume-btn">▶ Resume</button>' : ''}
      ${currentView === DOWNLOADS_VIEW && !storeInstalls.has(game.id) ? updateChoices(game).map(c => `<button class="game-resume-btn game-update-btn" data-store="${escapeHtml(c.id)}" title="Opens this game in ${escapeHtml(c.name)}: press Update there">⤓ Update in ${escapeHtml(c.name)}</button>`).join('') : ''}
      <div class="game-meta">
        <span class="game-size" title="${escapeHtml(sizeTitle(game))}">${escapeHtml(sizeLabel(game))}</span>
        <span class="game-playtime">${escapeHtml(playtimeLabel(game))}</span>
        <button class="game-fav-btn${isFav ? ' on' : ''}" title="Toggle Favorite">${isFav ? '★' : '☆'}</button>
      </div>
    </div>
  `;

  if (playState(game)) card.classList.add(`is-${playState(game)}`);
  if (!isInstalled(game)) card.classList.add('is-uninstalled');
  if (game.id === modalGameId) card.classList.add('selected');

  const cached = coverCache.get(game.id);
  if (cached) applyCover(card, cached);

  card.addEventListener('click', (e) => {
    if (!e.target.closest('.game-fav-btn, .game-resume-btn')) openGameDetail(game);
  });

  for (const btn of card.querySelectorAll('.game-update-btn')) btn.addEventListener('click', () => storeUpdate(game, btn.dataset.store));

  const resumeBtn = card.querySelector('.game-resume-btn:not(.game-update-btn)');
  if (resumeBtn) resumeBtn.addEventListener('click', () => changePause(game, 'resume', resumeBtn));

  const favBtn = card.querySelector('.game-fav-btn');
  favBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const nowFav = toggleFavorite(game.id);
    favBtn.textContent = nowFav ? '★' : '☆';
    favBtn.classList.toggle('on', nowFav);
    if (currentView === 'favorites' && !nowFav) renderGames();
  });

  cardElements.set(game.id, card);
  return card;
}

function coverPlaceholderHTML(name) {
  return `<div class="cover-placeholder">
    <span class="placeholder-icon">▦</span>
    <span class="placeholder-name">${escapeHtml(name)}</span>
  </div>`;
}

function applyCover(card, cover) {
  const coverEl = card.querySelector('.game-cover');
  if (!coverEl || !cover) return;
  const img = document.createElement('img');
  img.alt = '';
  img.className = cover.kind === 'icon' ? 'cover-icon' : 'cover-img';
  img.addEventListener('error', () => {
    coverCache.set(card.dataset.id, null);
    const nameEl = card.querySelector('.game-name');
    coverEl.innerHTML = coverPlaceholderHTML(nameEl ? nameEl.textContent : '');
  });
  img.src = cover.src;
  if (cover.kind === 'icon') {
    // Keep the name visible under a small program icon.
    coverEl.querySelector('.placeholder-icon')?.replaceWith(img);
  } else {
    coverEl.innerHTML = '';
    coverEl.appendChild(img);
  }
}

// ===================================
// Cover Image Loading
// ===================================

function requestCover(game) {
  if (coverCache.has(game.id) || queuedCovers.has(game.id)) return;
  queuedCovers.add(game.id);
  coverQueue.push(game);
  pumpCoverQueue();
}

function pumpCoverQueue() {
  while (activeCoverLoads < IMAGE_CONCURRENCY && coverQueue.length > 0) {
    const game = coverQueue.shift();
    const rev = suggestionRev(game);
    let stale = false;
    activeCoverLoads++;
    loadCover(game)
      .then((cover) => {
        // An extension suggested a different cover while this one loaded: load again.
        if (suggestionRev(game) !== rev) { stale = true; return; }
        coverCache.set(game.id, cover);
        const card = cardElements.get(game.id);
        if (card && cover) applyCover(card, cover);
        // The open panel's banner falls back to the cover, which wasn't loaded when it rendered.
        if (cover && cover.kind === 'cover' && modalGameId === game.id) loadModalHeader(game);
      })
      .finally(() => {
        queuedCovers.delete(game.id);
        activeCoverLoads--;
        if (stale) requestCover(game);
        pumpCoverQueue();
      });
  }
}

/** Changes whenever an extension suggests different images for the game. */
function suggestionRev(game) {
  return game.metadataSuggestion ? game.metadataSuggestion.rev : 0;
}

/** Does an extension suggest a 'cover' or 'hero' image? (The user's own cover still wins, in main.) */
function hasSuggestedImage(game, kind) {
  return Boolean(game.metadataSuggestion && game.metadataSuggestion[kind]);
}

async function loadCover(game) {
  try {
    if (game.coverImage || isOwnedOnly(game) || hasSuggestedImage(game, 'cover')) {
      const result = await window.api.loadCoverImage(game.id, 'cover');
      if (result.dataUrl) return { src: result.dataUrl, kind: 'cover' };
      if (game.coverImage) console.warn(`Cover failed for ${game.name}:`, result.error);
    }
    if (game.executables.length > 0) {
      const result = await window.api.loadExeIcon(game.id);
      if (result.dataUrl) return { src: result.dataUrl, kind: 'icon' };
    }
  } catch (err) {
    console.error(`Error loading cover for ${game.name}:`, err);
  }
  return null;
}

async function loadHero(game) {
  if (heroCache.has(game.id)) return heroCache.get(game.id);
  let src = null;
  if (game.heroImage || isOwnedOnly(game) || hasSuggestedImage(game, 'hero')) {
    try {
      const result = await window.api.loadCoverImage(game.id, 'hero');
      src = result.dataUrl || null;
    } catch (err) {
      console.error(`Error loading hero image for ${game.name}:`, err);
    }
  }
  heroCache.set(game.id, src);
  return src;
}

// ===================================
// Sorting
// ===================================
//
// A sort is a field plus a direction: { field, dir }, dir 'asc' or 'desc'.
// Every field has a natural direction (Name A→Z; Size, Play time, Last played
// and Date added largest/newest first), used until the user flips it. Games
// with no value for an app field (never played, size unknown) always go last,
// in either direction; ties go by name A→Z.
//
// Extensions' sort options (glm.registerSortOption) are fields too: their
// compare gives their natural order, `defaultDirection` (default 'asc') says
// which way that order runs, and the other direction negates compare.

const nameCollator = new Intl.Collator(undefined, { sensitivity: 'base' });

function compareByName(a, b) {
  return nameCollator.compare(displayName(a), displayName(b));
}

const DIRECTIONS = ['asc', 'desc'];

/** Last played: the newest of the app's play-time record and Steam's, or now while it runs. */
function lastPlayedTime(game) {
  const pt = game.playtime;
  if (pt && pt.playingSince) return Date.now();
  const t = Math.max((pt && pt.lastPlayed) || 0, game.lastPlayed || 0);
  return t > 0 ? t : null;
}

// The app's own fields. key(game) is a number, or null when the game has no
// value (sorted last). Extensions add theirs with glm.registerSortOption; all
// of them show in the sort menu and in Settings → Default Sort.
for (const field of [
  { id: 'name', label: 'Name', defaultDirection: 'asc', key: null,
    directions: { asc: 'A to Z', desc: 'Z to A' } },
  { id: 'size', label: 'Size', defaultDirection: 'desc',
    key: g => (sizeOf(g) > 0 ? sizeOf(g) : null),
    directions: { desc: 'Largest first', asc: 'Smallest first' } },
  { id: 'playtime', label: 'Play time', defaultDirection: 'desc',
    key: g => (g.playtime && g.playtime.totalMs > 0 ? g.playtime.totalMs : null),
    directions: { desc: 'Most played first', asc: 'Least played first' } },
  { id: 'last-played', label: 'Last played', defaultDirection: 'desc', key: lastPlayedTime,
    // Played (launched from the app) but with no time on record yet, e.g. a
    // session too short to count: after the timed ones, in recently-played order.
    fallback: g => {
      const i = recentlyPlayed.indexOf(g.id);
      return i === -1 ? null : -i;
    },
    directions: { desc: 'Most recent first', asc: 'Least recent first' } },
  { id: 'date-added', label: 'Date added', defaultDirection: 'desc',
    key: g => (g.firstSeen > 0 ? g.firstSeen : null),
    directions: { desc: 'Newest first', asc: 'Oldest first' } },
]) {
  sortOptions.add({ ...field, owner: 'app' });
}

// Sort ids saved by app versions before 1.5.6, as { field, dir }.
const LEGACY_SORTS = {
  'name-asc': { field: 'name', dir: 'asc' },
  'name-desc': { field: 'name', dir: 'desc' },
  'size-desc': { field: 'size', dir: 'desc' },
  'size-asc': { field: 'size', dir: 'asc' },
  'playtime': { field: 'playtime', dir: 'desc' },
  'recent': { field: 'last-played', dir: 'desc' },
};

/**
 * The saved sort ({ sortOrder, sortDirection } in settings), with old values
 * migrated. The field is kept even when no such option is registered yet: an
 * extension's sort option registers after its script loads. Until then (or if
 * it's off) games sort by name.
 */
function sortFromSettings(settings) {
  const saved = typeof settings.sortOrder === 'string' && settings.sortOrder ? settings.sortOrder : null;
  if (saved && LEGACY_SORTS[saved]) return { ...LEGACY_SORTS[saved] };
  const field = saved || DEFAULT_SORT;
  const dir = DIRECTIONS.includes(settings.sortDirection) ? settings.sortDirection : null; // null: the field's own
  return { field, dir };
}

/** The field in use: the chosen one if it's registered and working, else by name. */
function effectiveSortField(sort = currentSort) {
  return sortOptions.get(sort.field) || sortOptions.get(DEFAULT_SORT);
}

function fieldDefaultDirection(field) {
  return field && field.defaultDirection === 'desc' ? 'desc' : 'asc';
}

/** The direction in use for a field: the saved one, else the field's natural one. */
function sortDirectionFor(field, sort = currentSort) {
  return field && sort.field === field.id && sort.dir ? sort.dir : fieldDefaultDirection(field);
}

/** "Largest first", "A to Z", "Reversed"... */
function directionText(field, dir) {
  if (field && field.directions && field.directions[dir]) return field.directions[dir];
  return dir === fieldDefaultDirection(field) ? 'Normal order' : 'Reversed';
}

/** "Name A–Z", "Last played ↓". */
function sortLabelText(field, dir) {
  if (!field) return '';
  if (field.id === 'name') return dir === 'asc' ? 'Name A–Z' : 'Name Z–A';
  return `${field.label} ${dir === 'desc' ? '↓' : '↑'}`;
}

/** Numbers first (in `dir`), then nulls; ties by name A→Z. Keys computed once per game. */
function sortByKey(games, field, dir) {
  const sign = dir === 'desc' ? -1 : 1;
  const rows = games.map(game => {
    let tier = 0;
    let key = field.key ? field.key(game) : 0;
    if (key === null && field.fallback) {
      key = field.fallback(game);
      tier = 1;
    }
    if (key === null) tier = 2;
    return { game, tier, key, name: displayName(game) };
  });
  rows.sort((a, b) => {
    if (a.tier !== b.tier) return a.tier - b.tier;
    if (a.tier < 2 && a.key !== b.key) return (a.key - b.key) * sign;
    return nameCollator.compare(a.name, b.name);
  });
  return rows.map(r => r.game);
}

function sortByName(games, dir = 'asc') {
  const sign = dir === 'desc' ? -1 : 1;
  const rows = games.map(game => ({ game, name: displayName(game) }));
  rows.sort((a, b) => nameCollator.compare(a.name, b.name) * sign);
  return rows.map(r => r.game);
}

/**
 * Sort games. sort: { field, dir }, or 'recent-view' for the Recently Played
 * view, which is always in recently-played order. An extension's compare that
 * throws or returns something other than a finite number stops that sort,
 * which falls back to by name (and after a few such failures the option is
 * switched off).
 */
function sortGames(games, sort) {
  if (sort === 'recent-view') {
    const index = new Map(recentlyPlayed.map((id, i) => [id, i]));
    return sortByKey(games, { key: g => (index.has(g.id) ? index.get(g.id) : null) }, 'asc');
  }
  const field = effectiveSortField(sort);
  const dir = sortDirectionFor(field, sort);
  if (field.id === 'name') return sortByName(games, dir);
  if (field.owner === 'app') return sortByKey(games, field, dir);

  const sign = dir === fieldDefaultDirection(field) ? 1 : -1;
  const isNumber = v => typeof v === 'number' && Number.isFinite(v);
  const rows = games.map(game => ({ game, name: displayName(game) }));
  let failed = false;
  rows.sort((a, b) => {
    if (failed) return 0;
    const result = callContribution(field, 'compare', field.compare, [a.game, b.game], isNumber);
    if (!result.ok) {
      failed = true;
      return 0;
    }
    return (result.value * sign) || nameCollator.compare(a.name, b.name);
  });
  return failed ? sortByName(games) : rows.map(r => r.game);
}

/** Change the sort; dir null = the field's natural direction. */
function setSort(fieldId, dir = null) {
  const field = sortOptions.get(fieldId);
  currentSort = { field: fieldId, dir: dir || fieldDefaultDirection(field) };
  persistSettings({ sortOrder: currentSort.field, sortDirection: currentSort.dir });
  updateSortLabel();
  renderGames();
}

/** Flip the direction of the field in use. */
function toggleSortDirection() {
  const field = effectiveSortField();
  setSort(field.id, sortDirectionFor(field) === 'asc' ? 'desc' : 'asc');
}

/** Is the library sorted by this app field right now (so its data changing reorders it)? */
function sortedBy(fieldId) {
  return currentView !== 'recent' && effectiveSortField().id === fieldId;
}

function openSortMenu() {
  const button = document.getElementById('sortBtn');
  const field = effectiveSortField();
  const dir = sortDirectionFor(field);
  const items = sortOptions.list().map((option, i, all) => ({
    label: option.label,
    checked: option.id === field.id,
    separatorBefore: option.owner !== 'app' && all[i - 1] && all[i - 1].owner === 'app',
    onSelect: () => setSort(option.id, option.id === field.id ? dir : null),
  }));
  // The two directions of the field in use, natural one first.
  const natural = fieldDefaultDirection(field);
  for (const d of [natural, natural === 'asc' ? 'desc' : 'asc']) {
    items.push({
      label: `${d === 'desc' ? '↓' : '↑'} ${directionText(field, d)}`,
      checked: d === dir,
      separatorBefore: d === natural,
      title: d === natural ? undefined : 'Reverse order',
      onSelect: () => setSort(field.id, d),
    });
  }
  showPopupMenu({ items, anchor: button, label: 'Sort by', className: 'sort-menu' });
}

function updateSortLabel() {
  const field = effectiveSortField();
  const dir = sortDirectionFor(field);
  // The Recently Played view has its own order; the sort applies to the other views.
  const recentView = currentView === 'recent';
  document.getElementById('sortLabel').textContent = recentView ? 'Last played ↓' : sortLabelText(field, dir);
  const other = dir === 'asc' ? 'desc' : 'asc';
  const toggle = document.getElementById('sortDirBtn');
  if (toggle) {
    toggle.textContent = dir === 'desc' ? '↓' : '↑';
    const now = directionText(field, dir);
    const next = directionText(field, other);
    toggle.disabled = recentView;
    toggle.title = toggle.disabled
      ? 'Recently Played is always most recent first'
      : `${now} — click to reverse (${next})`;
    toggle.setAttribute('aria-label', `Sort direction: ${now}. Reverse to ${next}`);
  }
  if (!settingsOverlay || settingsOverlay.style.display !== 'flex') return;
  fillSortSettings();
}

/** Settings → Default Sort: the field and its direction. */
function fillSortSettings() {
  const field = effectiveSortField();
  const dir = sortDirectionFor(field);
  fillSelect(document.getElementById('sortOrder'), sortOptions.list().map(o => [o.id, o.label]), field.id);
  fillSortDirection(field, dir);
  settingsDraft.keep();
}

function fillSortDirection(field, dir = fieldDefaultDirection(field)) {
  const natural = fieldDefaultDirection(field);
  fillSelect(document.getElementById('sortDirection'),
    [natural, natural === 'asc' ? 'desc' : 'asc'].map(d => [d, directionText(field, d)]), dir);
}

function updateViewButtons() {
  document.querySelectorAll('.nav-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === currentView);
  });
  updateSortLabel();
}

// ===================================
// Game Detail Modal
// ===================================

function openGameDetail(game) {
  modalGameId = game.id;
  if (!modalSaves || modalSaves.gameId !== game.id) modalSaves = null;
  renderGameDetail(game);
  if (isInstalled(game)) loadModalSaves(game);
  extensionsOnGameDetailOpen(game);
  detailPanel.style.display = 'block';
  detailPanel.scrollTop = 0;
  markSelectedCard();
  loadModalHeader(game);
}

/** Outline the card whose details are showing in the side panel. */
function markSelectedCard() {
  for (const [id, card] of cardElements) card.classList.toggle('selected', id === modalGameId);
}

function loadModalHeader(game) {
  loadHero(game).then((src) => {
    if (modalGameId !== game.id) return; // a different game was opened meanwhile
    const header = modalContent.querySelector('.game-detail-header');
    if (!header) return;
    const fallback = coverCache.get(game.id);
    const imageSrc = src || (fallback && fallback.kind === 'cover' ? fallback.src : null);
    if (imageSrc) {
      const img = document.createElement('img');
      img.alt = '';
      img.src = imageSrc;
      header.querySelector('.placeholder-bg')?.replaceWith(img);
    }
  });
}

// ===================================
// Game panel layout: a fixed top (cover, actions, stats, genres, collections)
// and collapsible sections below it (saves, extensions, launch options,
// details). Which sections are open is remembered across games and restarts.
// ===================================

const PANEL_SECTIONS_KEY = 'gamePanelSections';
let panelSectionState = readJSON(PANEL_SECTIONS_KEY, {});
if (!panelSectionState || typeof panelSectionState !== 'object' || Array.isArray(panelSectionState)) panelSectionState = {};

function isPanelSectionOpen(key) {
  return panelSectionState[key] === true; // closed until the user opens it
}

/**
 * A collapsible section of the game panel. `key` identifies it for the
 * remembered open/closed state; `meta` is a short text shown on its header
 * (so a closed section still says something); `bodyAttrs` go on the body.
 */
function panelSectionHTML({ key, title, meta = '', body, bodyClass = '', bodyAttrs = '', metaId = '' }) {
  return `
    <details class="panel-section" data-panel-section="${escapeHtml(key)}"${isPanelSectionOpen(key) ? ' open' : ''}>
      <summary class="panel-section-header">
        <span class="panel-section-title">${escapeHtml(title)}</span>
        <span class="panel-section-meta"${metaId ? ` id="${metaId}"` : ''}>${escapeHtml(meta)}</span>
      </summary>
      <div class="panel-section-body${bodyClass ? ` ${bodyClass}` : ''}"${bodyAttrs}>${body}</div>
    </details>`;
}

function setupPanelSections() {
  // 'toggle' doesn't bubble, so listen in the capture phase.
  modalContent.addEventListener('toggle', (e) => {
    const section = e.target.closest && e.target.closest('details.panel-section');
    if (!section || section !== e.target) return;
    panelSectionState[section.dataset.panelSection] = section.open;
    localStorage.setItem(PANEL_SECTIONS_KEY, JSON.stringify(panelSectionState));
  }, true);
}

function favoriteLabel(game) {
  return favorites.has(game.id) ? '★ Favorited' : '☆ Favorite';
}

/** "More" menu of the game panel: the less used actions. */
function showPanelMoreMenu(game, button) {
  const installed = isInstalled(game);
  const hidden = hiddenGames.has(game.id);
  const coverItems = gameMenuItemsFor(game).filter(item => item.cover);
  const items = [
    installed && game.launchTarget ? { label: 'Create desktop shortcut', onSelect: () => createDesktopShortcut(game) } : null,
    { label: hidden ? 'Unhide' : 'Hide from library views', onSelect: () => { toggleHidden(game); if (modalGameId === game.id) applyLibraryButtons(game); } },
    ...coverItems,
    { label: coverItems.length > 0 ? 'Use a picture from this PC…' : 'Change cover…', onSelect: () => chooseCover(game) },
    game.customCover ? { label: 'Reset cover', onSelect: () => resetCover(game) } : null,
    (installed && game.hasUninstaller) || uninstallableElsewhere(game) ? { label: 'Uninstall…', separatorBefore: true, onSelect: () => runUninstaller(game) } : null,
    !installed && !isOwnedOnly(game) ? { label: 'Remove from library…', separatorBefore: true, onSelect: () => forgetGame(game) } : null,
  ].filter(Boolean);
  showPopupMenu({ items, anchor: button, label: `${displayName(game)}: more actions`, className: 'panel-more-menu' });
}

/** Last part of a Windows path. */
function fileNameOf(p) {
  return String(p || '').split(/[\\/]/).pop();
}

/** Short name of a launch target for buttons and messages. */
function launchTargetName(game, target = game.launchTarget) {
  if (target === 'steam') return 'Steam';
  if (target === 'custom') return game.customCommand ? `${fileNameOf(game.customCommand.program)} (custom command)` : 'Custom command';
  return fileNameOf(target);
}

/** Copies the launch fields the main process sends (launchTarget, customCommand, launchArgs, launchCommand, fullscreenKey, runAsAdmin) onto a game. */
function applyLaunchInfo(game, info) {
  if (!info) return;
  for (const key of ['launchTarget', 'launchCommand', 'customCommand', 'launchArgs', 'fullscreenKey', 'runAsAdmin']) {
    if (info[key] !== undefined) game[key] = info[key];
  }
}

// Game whose custom command form is open in the panel (it stays open across re-renders).
let launchFormGameId = null;

const LAUNCH_PLACEHOLDERS = [
  ['{folder}', "the game's folder"],
  ['{name}', "the game's name"],
  ['{exe}', "the game's own executable (last used, or its main one)"],
];

function launchOptionsSectionHTML(game) {
  const isSteam = game.source === 'steam';
  const defaultBadge = '<span class="exe-default-badge">Launch button</span>';
  // The default gets a badge; every other option a button that makes it the default without starting it.
  const marker = (target, attrs) => game.launchTarget === target
    ? defaultBadge
    : `<button type="button" class="exe-set-default" data-action="set-launch-target" ${attrs}
          title="Use this for the Launch button without starting the game">Set as Launch button</button>`;
  const args = game.launchArgs || {};
  const argsTag = (target) => args[target] ? `<code class="exe-args-tag" title="Launch arguments">${escapeHtml(args[target])}</code>` : '';
  const launchOptions = [
    ...(isSteam ? [`
        <div class="exe-item${game.launchTarget === 'steam' ? ' is-default' : ''}" data-action="launch-steam" title="Start through Steam">
          <span>▶</span>
          <span>Steam</span>
          ${argsTag('steam')}
          ${marker('steam', 'data-steam="1"')}
        </div>`] : []),
    ...game.executables.map((exe, i) => `
        <div class="exe-item${game.launchTarget === exe ? ' is-default' : ''}" data-action="launch-exe" data-index="${i}" title="${escapeHtml(exe)}">
          <span>▶</span>
          <span>${escapeHtml(exe.slice(game.path.length + 1) || exe)}</span>
          ${argsTag(exe)}
          ${marker(exe, `data-index="${i}"`)}
        </div>`),
  ];
  const custom = game.customCommand;
  const customRow = custom ? `
        <div class="exe-item custom-command-item${game.launchTarget === 'custom' ? ' is-default' : ''}" data-action="launch-custom"
             title="${escapeHtml(`${custom.program}${custom.args ? ` ${custom.args}` : ''}`)}">
          <span>▶</span>
          <span class="custom-command-text">
            <span class="custom-command-line"><span class="custom-command-tag">Custom</span>
              <span class="custom-command-program">${escapeHtml(fileNameOf(custom.program))}</span></span>
            ${custom.args ? `<code>${escapeHtml(custom.args)}</code>` : ''}</span>
          ${marker('custom', 'data-custom="1"')}
          <button type="button" class="exe-set-default always" data-action="edit-launch-command" title="Change the custom command">Edit…</button>
        </div>`
    : `
        <button type="button" class="exe-add-custom" data-action="edit-launch-command"
                title="Start this game with a program and arguments of your choice, such as an emulator">＋ Custom command…</button>`;

  // Arguments for the game's own exe or Steam, when that's what the Launch button starts.
  const ownTarget = game.launchTarget && game.launchTarget !== 'custom' ? game.launchTarget : null;
  const argsRow = ownTarget ? `
      <div class="launch-args-row">
        <label for="launchArgsInput">Launch arguments for ${escapeHtml(launchTargetName(game, ownTarget))}</label>
        <div class="lcf-row">
          <input type="text" id="launchArgsInput" class="lcf-input" spellcheck="false" autocomplete="off"
                 data-target-index="${ownTarget === 'steam' ? 'steam' : game.executables.indexOf(ownTarget)}"
                 value="${escapeHtml(args[ownTarget] || '')}" placeholder="${ownTarget === 'steam' ? 'e.g. -windowed' : 'e.g. -dx11 -windowed'}">
          <button type="button" class="action-btn secondary small" data-action="save-launch-args">Save</button>
        </div>
        ${ownTarget === 'steam' ? '<p class="setting-hint">Steam asks you to allow arguments each time a game is started with them, and adds them to the launch options set in Steam.</p>' : ''}
      </div>` : '';

  // The full screen shortcut Game Streaming presses on this PC ("Toggle full screen").
  const fk = game.fullscreenKey || { key: '', saved: null };
  const fullscreenRow = game.launchTarget ? `
      <div class="launch-args-row">
        <label for="fullscreenKeyInput">Full screen shortcut</label>
        <div class="lcf-row">
          <input type="text" id="fullscreenKeyInput" class="lcf-input" spellcheck="false" autocomplete="off"
                 value="${escapeHtml(fk.key || '')}" placeholder="None (e.g. F11 or Alt+Enter)">
          <button type="button" class="action-btn secondary small" data-action="save-fullscreen-key">Save</button>
          ${fk.saved !== null ? '<button type="button" class="action-btn secondary small" data-action="reset-fullscreen-key" title="F11 while a custom command is the Launch button, none otherwise">Default</button>' : ''}
        </div>
        <p class="setting-hint">What switches the game between a window and full screen. Game Streaming's Toggle full screen presses it on this PC${fk.key ? '' : '; with none, Fill the screen makes the game’s window cover the screen instead'}. Ctrl, Alt or Shift plus a key, or an F-key alone.</p>
      </div>` : '';

  // Run as administrator, for the game's exe or custom command (Steam starts the game itself).
  const adminMode = game.runAsAdmin || 'default';
  const adminChoices = [
    ['default', 'Default: only if the game asks'],
    ['yes', 'Always: ask Windows each launch'],
    ['no', 'Never: as you, even if it asks'],
  ];
  const adminRow = game.launchTarget && game.launchTarget !== 'steam' ? `
      <div class="launch-args-row">
        <label for="runAsAdminSelect">Run as administrator</label>
        <div class="lcf-row">
          <select id="runAsAdminSelect" class="lcf-input run-as-admin-select">
            ${adminChoices.map(([value, label]) => `<option value="${value}"${value === adminMode ? ' selected' : ''}>${label}</option>`).join('')}
          </select>
        </div>
        <p class="setting-hint">${adminMode === 'yes'
          ? 'Windows asks you to allow it every time the game starts from this app. Streams never ask: nobody at this PC could answer, so they start it as you.'
          : adminMode === 'no'
            ? 'The game starts without administrator rights even if it asks for them. Some games then can’t save or update; choose Default if it misbehaves.'
            : 'The game starts with administrator rights only if it asks for them, after Windows’ prompt.'}</p>
      </div>` : '';

  const count = launchOptions.length + (custom ? 1 : 0);
  return panelSectionHTML({
    key: 'launch-options',
    title: 'Launch options',
    meta: game.launchTarget === 'custom' ? 'Custom command' : `${count} option${count === 1 ? '' : 's'}`,
    bodyClass: 'game-detail-exe-list',
    body: `<p class="exe-list-title">Click one to play it; it then becomes the Launch button. Or set the Launch button without playing.</p>${launchOptions.join('')}${customRow}
      ${launchFormGameId === game.id ? launchCommandFormHTML(game) : ''}
      ${argsRow}${adminRow}${fullscreenRow}`,
  });
}

function launchCommandFormHTML(game) {
  const saved = Boolean(game.customCommand);
  return `
      <div class="launch-command-form" id="launchCommandForm">
        <div class="lcf-title">${saved ? 'Edit custom command' : 'Custom command'}</div>
        <label for="lcfProgram">Program</label>
        <div class="lcf-row">
          <input type="text" id="lcfProgram" class="lcf-input" spellcheck="false" autocomplete="off" placeholder="C:\\Emulators\\yuzu\\yuzu.exe">
          <button type="button" class="action-btn secondary small" data-action="lcf-browse-program">Browse…</button>
        </div>
        <label for="lcfArgs">Arguments</label>
        <input type="text" id="lcfArgs" class="lcf-input" spellcheck="false" autocomplete="off" placeholder="-f -g &quot;{folder}\\game.nsp&quot;">
        <ul class="lcf-placeholders">
          ${LAUNCH_PLACEHOLDERS.map(([key, text]) => `<li><code>${escapeHtml(key)}</code> ${escapeHtml(text)}</li>`).join('')}
          <li>Put quotes around a path that has spaces, such as <code>"{folder}\\game.nsp"</code>.</li>
        </ul>
        <label for="lcfStartIn">Start in <span class="lcf-optional">(optional)</span></label>
        <div class="lcf-row">
          <input type="text" id="lcfStartIn" class="lcf-input" spellcheck="false" autocomplete="off" placeholder="The program's folder">
          <button type="button" class="action-btn secondary small" data-action="lcf-browse-folder">Browse…</button>
        </div>
        <label>Command line</label>
        <code class="lcf-preview" id="lcfPreview">—</code>
        <p class="setting-hint" id="lcfStatus"></p>
        <div class="lcf-actions">
          <button type="button" class="action-btn small lcf-save" data-action="lcf-save">Save and use</button>
          <button type="button" class="action-btn secondary small" data-action="lcf-cancel">Cancel</button>
          ${saved ? '<button type="button" class="action-btn secondary small lcf-remove" data-action="lcf-remove">Remove</button>' : ''}
        </div>
      </div>`;
}

/** Fills the open custom command form with the saved command (or blanks) and shows its preview. */
function initLaunchCommandForm(game, draft = null) {
  const form = document.getElementById('launchCommandForm');
  if (!form) return;
  const custom = draft || game.customCommand || { program: '', args: '', startIn: '' };
  form.querySelector('#lcfProgram').value = custom.program;
  form.querySelector('#lcfArgs').value = custom.args;
  form.querySelector('#lcfStartIn').value = custom.startIn;
  const section = form.closest('details.panel-section');
  if (section) section.open = true;
  updateLaunchCommandPreview(game);
}

function launchCommandFormValues() {
  return {
    program: document.getElementById('lcfProgram').value,
    args: document.getElementById('lcfArgs').value,
    startIn: document.getElementById('lcfStartIn').value,
  };
}

let launchPreviewTimer = null;
let launchPreviewSeq = 0;

/** Live preview of the command line, worked out (and checked) by the main process. */
function updateLaunchCommandPreview(game, delay = 0) {
  clearTimeout(launchPreviewTimer);
  launchPreviewTimer = setTimeout(async () => {
    const preview = document.getElementById('lcfPreview');
    const status = document.getElementById('lcfStatus');
    if (!preview || !status) return;
    const values = launchCommandFormValues();
    if (!values.program.trim()) {
      preview.textContent = '—';
      status.textContent = 'Choose the program to run, such as an emulator.';
      status.className = 'setting-hint';
      return;
    }
    const seq = ++launchPreviewSeq;
    let result;
    try {
      result = await window.api.previewLaunchCommand(game.id, values);
    } catch (err) {
      result = { success: false, error: 'Could not check the command' };
    }
    if (seq !== launchPreviewSeq || !document.getElementById('lcfPreview')) return;
    if (result.success) {
      preview.textContent = result.commandLine;
      status.textContent = `Starts in ${result.cwd}`;
      status.className = 'setting-hint ok';
    } else {
      status.textContent = result.error;
      status.className = 'setting-hint error';
    }
  }, delay);
}

function openLaunchCommandForm(game) {
  launchFormGameId = game.id;
  renderGameDetail(game);
  loadModalHeader(game);
  const program = document.getElementById('lcfProgram');
  if (program) program.focus();
}

function closeLaunchCommandForm(game) {
  launchFormGameId = null;
  clearTimeout(launchPreviewTimer);
  if (game && modalGameId === game.id) {
    renderGameDetail(game);
    loadModalHeader(game);
  }
}

async function browseLaunchPath(game, kind) {
  const input = document.getElementById(kind === 'folder' ? 'lcfStartIn' : 'lcfProgram');
  if (!input) return;
  const current = kind === 'folder' ? (input.value || document.getElementById('lcfProgram').value) : input.value;
  const result = await window.api.browseLaunchPath(kind, current);
  if (!result || !result.path || !document.body.contains(input)) return;
  input.value = result.path;
  updateLaunchCommandPreview(game);
}

async function saveLaunchCommand(game) {
  const result = await window.api.saveLaunchCommand(game.id, launchCommandFormValues());
  if (!result.success) {
    const status = document.getElementById('lcfStatus');
    if (status) {
      status.textContent = result.error;
      status.className = 'setting-hint error';
    }
    showNotification(result.error || 'Could not save the command', 'error');
    return;
  }
  applyLaunchInfo(game, result);
  closeLaunchCommandForm(game);
  showNotification(`Launch button now runs the custom command (${fileNameOf(game.customCommand.program)})`, 'success');
}

async function removeLaunchCommand(game) {
  const result = await window.api.removeLaunchCommand(game.id);
  if (!result.success) {
    showNotification(result.error || 'Could not remove the command', 'error');
    return;
  }
  applyLaunchInfo(game, result);
  closeLaunchCommandForm(game);
  showNotification(`Custom command removed. Launch button starts ${launchTargetName(game)}`, 'info');
}

async function saveLaunchArgs(game) {
  const input = document.getElementById('launchArgsInput');
  if (!input) return;
  const index = input.dataset.targetIndex;
  const target = index === 'steam' ? 'steam' : game.executables[Number(index)];
  const result = await window.api.setLaunchArgs(game.id, target, input.value);
  if (!result.success) {
    showNotification(result.error || 'Could not save the arguments', 'error');
    return;
  }
  applyLaunchInfo(game, result);
  if (modalGameId === game.id) {
    renderGameDetail(game);
    loadModalHeader(game);
  }
  const text = (game.launchArgs || {})[target];
  showNotification(text ? `${launchTargetName(game, target)} starts with: ${text}` : `Arguments for ${launchTargetName(game, target)} cleared`, 'success');
}

/** Save the full screen shortcut typed in the panel (empty: none), or go back to the default (reset). */
async function saveFullscreenKey(game, reset = false) {
  const input = document.getElementById('fullscreenKeyInput');
  if (!input && !reset) return;
  const result = await window.api.setFullscreenKey(game.id, reset ? null : input.value);
  if (!result.success) {
    showNotification(result.error || 'Could not save the shortcut', 'error');
    return;
  }
  applyLaunchInfo(game, result);
  if (modalGameId === game.id) {
    renderGameDetail(game);
    loadModalHeader(game);
  }
  const key = game.fullscreenKey && game.fullscreenKey.key;
  showNotification(key ? `Full screen shortcut: ${key}` : 'No full screen shortcut: streams use Fill the screen', 'success');
}

/** Save the Run as administrator choice: 'default', 'yes' or 'no'. */
async function saveRunAsAdmin(game, mode) {
  const result = await window.api.setRunAsAdmin(game.id, mode);
  if (!result.success) {
    showNotification(result.error || 'Could not save the choice', 'error');
    if (modalGameId === game.id) renderGameDetail(game); // back to the saved choice
    return;
  }
  applyLaunchInfo(game, result);
  if (modalGameId === game.id) renderGameDetail(game);
  const name = game.customName || game.name;
  showNotification(mode === 'yes' ? `${name} starts as administrator`
    : mode === 'no' ? `${name} starts without administrator rights`
      : `${name} asks for administrator rights only if it needs them`, 'success');
}

function detailsSectionHTML(game, extraRows = '') {
  const installed = isInstalled(game);
  const rows = [
    ['Folder', game.path],
    ['Library', game.libraryLabel || game.library || ''],
    isOwnedOnly(game) ? null : ['Source', game.source === 'steam' ? `Steam${game.appid ? ` (app ${game.appid})` : ''}` : 'Game folder'],
    (game.stores || []).length > 0 ? ['Stores', game.stores.map(s => storeName(s) + (s.installed ? ' (installed)' : '')).join(', ')] : null,
    installed ? ['Executables', String(game.executables.length)] : null,
  ].filter(r => r && r[1]);
  return panelSectionHTML({
    key: 'details',
    title: 'Details',
    body: `
      <dl class="detail-rows">
        ${rows.map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd title="${escapeHtml(v)}">${escapeHtml(v)}</dd>`).join('')}
      </dl>${extraRows}`,
  });
}

function statsHTML(cards) {
  return `<div class="game-detail-stats">${cards.map(([value, label, cls]) => `
        <div class="stat-card">
          <div class="stat-value${cls ? ` ${cls}` : ''}">${escapeHtml(value)}</div>
          <div class="stat-label">${escapeHtml(label)}</div>
        </div>`).join('')}
      </div>`;
}

/** Whether a game started from the app runs: '' (no), 'playing' or 'paused'. */
function playState(game) {
  const pt = game.playtime;
  return !pt || !pt.playingSince ? '' : pt.pausedSince ? 'paused' : 'playing';
}

/** What became of a paused game's video memory. It takes some seconds, and doesn't always work. */
function pausedMemoryText(memory) {
  if (!memory) return '';
  if (memory.kept) return memory.kept === 'little' ? '' : ' It keeps its video memory.';
  const freed = Math.max(0, memory.before - memory.after);
  return freed < 100 ? ' It keeps its video memory.' : ` It gave back ${freed >= 1000 ? `${(freed / 1024).toFixed(1)} GB` : `${freed} MB`} of video memory.`;
}

/** What a game's whole-game save is doing: '', 'starting', 'running' (can be saved now), 'saving' or 'checking'. */
function saveState(game) {
  return gameSaves.states[game.id] || '';
}

/** What the panel's main buttons depend on. */
function playKey(game) {
  return [playState(game), saveState(game), gameSaves.supported.includes(game.id), gameSaves.checkable[game.id]].join('|');
}

function applyGameSaves(info) {
  const savesBefore = JSON.stringify([gameSaves.saves, gameSaves.states]);
  gameSaves = info;
  updateSavedNav();
  const open = allGames.find(g => g.id === modalGameId);
  if (open) updatePlaytimeDisplay(open);
  if (currentView === SAVED_VIEW && savesBefore !== JSON.stringify([info.saves, info.states])) renderGames();
}

function updateSavedNav() {
  const count = gameSaves.saves.length;
  const label = document.getElementById('savedCount');
  label.textContent = count;
  label.hidden = count === 0;
  document.getElementById('savedNavBtn').style.display = count > 0 || gameSaves.supported.length > 0 || Object.keys(gameSaves.checkable).length > 0 || currentView === SAVED_VIEW ? '' : 'none';
}

/** The Saved view. Returns false when there is nothing to show. */
function renderSaves(searchTerm) {
  const nameOf = (save) => {
    const game = allGames.find(g => g.id === save.gameId);
    return game ? displayName(game) : save.name;
  };
  const saves = gameSaves.saves.filter(s => !searchTerm || nameOf(s).toLowerCase().includes(searchTerm));
  if (saves.length === 0) return false;
  emptyState.style.display = 'none';
  document.getElementById('totalSize').innerHTML = `<span class="total-size-label">Total</span>${formatSize(saves.reduce((sum, s) => sum + s.size, 0))}`;
  const grid = document.createElement('div');
  grid.className = 'saves-grid';
  for (const save of saves) {
    const state = gameSaves.states[save.gameId];
    const card = document.createElement('div');
    card.className = 'save-card';
    card.innerHTML = `
      <div class="save-picture">${coverPlaceholderHTML(nameOf(save))}</div>
      <div class="save-info">
        <div class="game-name">${escapeHtml(nameOf(save))}</div>
        <div class="save-when">${escapeHtml(new Date(save.savedAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }))} · ${formatSize(save.size)}</div>
        <div class="save-actions">
          <button class="save-back-btn"${state ? ' disabled title="The game is running"' : ''}>${state === 'starting' ? 'Starting…' : '▶ Bring back'}</button>
          <button class="save-delete-btn">Delete</button>
        </div>
      </div>`;
    const back = card.querySelector('.save-back-btn');
    const remove = card.querySelector('.save-delete-btn');
    back.addEventListener('click', () => gameSaveAction(back, () => window.api.gameSaveBack(save.id), `${nameOf(save)} is back. Save inside the game soon, then close it and start it the normal way.`, 'Could not bring the game back'));
    remove.addEventListener('click', () => gameSaveAction(remove, () => window.api.gameSaveDelete(save.id), 'Save deleted', 'Could not delete the save'));
    window.api.gameSavePicture(save.id).then((src) => {
      if (!src) return;
      const img = document.createElement('img');
      img.alt = '';
      img.src = src;
      card.querySelector('.save-picture').replaceChildren(img);
    }).catch(() => { /* the name is shown instead */ });
    grid.appendChild(card);
  }
  gamesContainer.appendChild(grid);
  return true;
}

/** Runs one of the whole-game save actions from a button and says how it went. */
async function gameSaveAction(button, call, done, failed) {
  button.disabled = true;
  try {
    const result = await call();
    if (result.success) showNotification(done, 'success');
    else if (!result.canceled) showNotification(result.error || failed, 'error');
  } catch (err) {
    console.error(`${failed}:`, err);
    showNotification(failed, 'error');
  } finally {
    button.disabled = false;
  }
}

function pauseNote(game) {
  return `Paused.${pausedMemoryText(game.playtime.pausedMemory)} It resumes by itself when Game Library Manager closes. Restarting the PC loses what you haven't saved.`;
}

/** The panel's main button: Launch, Pause while the game runs, Resume and Force close while it's paused. */
function playActionsHTML(game) {
  const state = playState(game);
  if (state === 'paused') {
    return `<button class="action-btn launch" data-action="resume-game">▶ Resume</button>
      <p class="pause-note">${pauseNote(game)}</p>
      <button class="action-btn danger" data-action="close-paused-game">✕ Force close</button>`;
  }
  const saving = saveState(game);
  if (saving === 'starting') return '<button class="action-btn launch" disabled>Starting…</button>';
  if (saving === 'checking') {
    return '<button class="action-btn launch" disabled>Checking…</button><p class="pause-note">This takes about two minutes. The game opens a few times: leave it alone meanwhile.</p>';
  }
  if (saving === 'saving') {
    return '<button class="action-btn launch" disabled>Saving…</button><p class="pause-note">This can take a minute. The game closes when it\'s saved.</p>';
  }
  if (state === 'playing' || saving === 'running') {
    const pause = state === 'playing' ? '<button class="action-btn launch" data-action="pause-game" title="Freezes the game until you resume it. Save first.">❚❚ Pause</button>' : '';
    return pause + (saving === 'running'
      ? '<button class="action-btn secondary" data-action="save-whole-game" title="Saves the game exactly as it is now, to go on from later, even after restarting the PC">Save and close</button>'
      : gameSaves.supported.includes(game.id)
        ? '<p class="pause-note">This run can\'t be saved to disk. Close the game and start it with "Launch so it can be saved" to get a Save and close button.</p>' : '');
  }
  if (!game.launchTarget) return '';
  const custom = game.launchTarget === 'custom' && game.customCommand;
  const label = game.launchTarget === 'steam'
    ? 'Play via Steam'
    : custom
      ? `Launch with ${escapeHtml(fileNameOf(custom.program))} <span class="launch-custom-tag">Custom</span>`
      : `Launch ${escapeHtml(fileNameOf(game.launchTarget))}`;
  const title = custom ? `Custom command: ${custom.program}${custom.args ? ` ${custom.args}` : ''}` : '';
  const savable = gameSaves.supported.includes(game.id)
    ? '<button class="action-btn secondary" data-action="launch-savable" title="Experimental: while it runs, you can save the whole game to disk and go on from the same moment later, even after restarting the PC">Launch so it can be saved (experimental)</button><p class="pause-note">Barely tested: use saved games at your own discretion, and only for a short while. They break when the game, Windows, the graphics driver or your hardware changes. After bringing one back, save inside the game and start it the normal way as soon as you can.</p>'
    : checkHTML(gameSaves.checkable[game.id]);
  return `<button class="action-btn launch" data-action="launch"${title ? ` title="${escapeHtml(title)}"` : ''}>▶ ${label}</button>${savable}`;
}

/** For a game that didn't pass the check for being saved to disk (failed: why, '' when it was never checked). */
function checkHTML(failed) {
  if (failed === undefined) return '';
  const button = `<button class="action-btn secondary" data-action="check-savable" title="Tries whether the whole running game can be saved to disk and brought back later. Takes about two minutes.">${failed ? 'Check again' : 'Check if it can be saved (experimental)'}</button>`;
  return failed ? `${button}<p class="pause-note">It can't be saved to disk: ${escapeHtml(failed)}</p>` : button;
}

/** Pause, resume or force close (the main process asks what has to be asked). */
async function changePause(game, change, button) {
  const { call, done, failed } = {
    pause: { call: window.api.pauseGame, done: `Paused ${displayName(game)}`, failed: 'Could not pause the game' },
    resume: { call: window.api.resumeGame, done: `Resumed ${displayName(game)}`, failed: 'Could not resume the game' },
    close: { call: window.api.closePausedGame, done: `Closed ${displayName(game)}`, failed: 'Could not close the game' },
  }[change];
  button.disabled = true;
  try {
    const result = await call(game.id);
    if (result.success) showNotification(done, 'success');
    else if (!result.canceled) showNotification(result.error || failed, 'error');
  } catch (err) {
    console.error(`${failed}:`, err);
    showNotification(failed, 'error');
  } finally {
    button.disabled = false;
  }
}

function renderGameDetail(game) {
  if (!isInstalled(game)) {
    renderUninstalledGameDetail(game);
    return;
  }
  const name = displayName(game);
  const isSteam = game.source === 'steam';
  // What's typed in an open custom command form survives the panel being drawn again.
  const formDraft = launchFormGameId === game.id && document.getElementById('launchCommandForm')
    ? launchCommandFormValues() : null;

  modalContent.innerHTML = `
    <div class="game-detail-header">
      <div class="placeholder-bg"><span>▦</span></div>
      <div class="game-detail-overlay">
        <h2 class="game-detail-title">${escapeHtml(name)}</h2>
        <span class="game-detail-status">✓ Installed${isSteam ? ' · Steam' : ''}${hiddenGames.has(game.id) ? ' · Hidden' : ''}</span>
      </div>
    </div>

    <div class="game-detail-body">
      <div class="game-detail-actions">
        <div class="play-actions" id="modalPlay" data-state="${playKey(game)}">${playActionsHTML(game)}</div>
        ${(() => { const extra = extensionLaunchActionsHTML(game); return `<div class="ext-launch-actions" id="modalLaunchActions"${extra ? '' : ' hidden'}>${extra}</div>`; })()}
        <div class="update-actions" id="modalUpdate">${updateActionsHTML(game)}</div>
        <button class="action-btn secondary" data-action="favorite">${favoriteLabel(game)}</button>
        <button class="action-btn secondary" data-action="open-folder">↗ Open Folder</button>
        <button class="action-btn secondary icon-only" data-action="more" title="More actions" aria-label="More actions">⋯</button>
      </div>

      <div id="modalInstall">${installProgressHTML(game.id)}</div>

      ${statsHTML([
        [game.folderSize ? formatSize(game.folderSize) : '—', 'Size', 'game-detail-size'],
        [playtimeLabel(game) || '\u2014', 'Play Time', 'game-detail-playtime'],
        [lastPlayedLabel(game), 'Last Played', 'game-detail-lastplayed'],
      ])}

      ${descriptionHTML(game)}

      <div class="game-detail-genres" id="modalGenres">${genresRowHTML(game)}</div>

      <div class="game-detail-collections" id="modalCollections">${collectionsRowHTML(game)}</div>

      <div class="panel-sections">
        ${panelSectionHTML({
          key: 'saves',
          title: 'Saves',
          meta: savesMetaText(game),
          metaId: 'modalSavesMeta',
          bodyClass: 'game-detail-saves',
          bodyAttrs: ' id="modalSaves"',
          body: savesHTML(game),
        })}
        <div class="game-detail-ext" id="modalExtensions">${extensionDetailSlotHTML(game)}</div>
        ${launchOptionsSectionHTML(game)}
        ${detailsSectionHTML(game)}
      </div>
    </div>
  `;
  if (launchFormGameId === game.id) initLaunchCommandForm(game, formDraft);
}

/** Why a remembered game isn't installed, for its tile badge and panel. */
function uninstalledLabel(game) {
  return { 'library-offline': 'Offline', 'not-installed': 'Not installed', 'not-scanned': 'Installed elsewhere' }[game.missingReason] || 'Uninstalled';
}

/** The stores a game that isn't installed can be installed from: [{ id, name }]. */
function installChoices(game) {
  if (isInstalled(game) || game.missingReason === 'library-offline' || game.missingReason === 'not-scanned') return [];
  const choices = (game.stores || []).filter(s => !s.installed && s.access !== 'none').map(s => ({ id: s.store, name: storeName(s) }));
  // A remembered Steam game can be installed without the Steam Library extension too.
  if (choices.length === 0 && game.appid && !isOwnedOnly(game)) choices.push({ id: 'steam', name: 'Steam' });
  return choices;
}

/** What a game that isn't installed takes when it is: { bytes, estimate }, or null when no store says. */
function sizeToInstall(game) {
  if (isInstalled(game)) return null;
  const sizes = (game.stores || []).filter(s => s.size > 0);
  const best = sizes.find(s => !s.sizeIsEstimate) || sizes[0];
  return best ? { bytes: best.size, estimate: best.sizeIsEstimate } : null;
}

const sizeOf = game => (sizeToInstall(game) || { bytes: game.folderSize }).bytes;

function sizeLabel(game) {
  const needed = sizeToInstall(game);
  if (needed) return `${needed.estimate ? '~' : ''}${formatSize(needed.bytes)}`;
  return game.folderSize ? formatSize(game.folderSize) : '';
}

function sizeTitle(game) {
  const needed = sizeToInstall(game);
  if (!needed) return '';
  return needed.estimate ? 'About what it needs when installed, going by the store. The real size can differ a lot.' : 'Size when installed, from the store';
}

/** The stores that have an update waiting for this game: [{ id, name }]. */
function updateChoices(game) {
  return (game.stores || []).filter(s => s.installed && s.update).map(s => ({ id: s.store, name: s.label }));
}

function updateActionsHTML(game) {
  return updateChoices(game).map(c => `<button class="action-btn secondary" data-action="store-update" data-store="${escapeHtml(c.id)}" title="Opens this game in ${escapeHtml(c.name)}: press Update there">⤓ Update in ${escapeHtml(c.name)}</button>`).join('');
}

function renderModalUpdate(game) {
  const box = modalGameId === game.id && modalContent.querySelector('#modalUpdate');
  if (box) box.innerHTML = updateActionsHTML(game);
}

/** The app looked again which games have an update waiting: [{ id, store }]. */
function showStoreUpdates(list) {
  const waiting = new Set(list.map(u => `${u.store}\n${u.id}`));
  let changed = false;
  for (const game of allGames) {
    let own = false;
    for (const s of game.stores || []) {
      const update = waiting.has(`${s.store}\n${game.id}`);
      if (Boolean(s.update) !== update) own = true;
      s.update = update;
    }
    if (own) renderModalUpdate(game);
    changed = changed || own;
  }
  if (changed) renderGames();
}

/** Can a store's app uninstall this game though it isn't in a scanned folder? */
function uninstallableElsewhere(game) {
  return game.missingReason === 'not-scanned' && game.stores.some(s => s.installed && s.canUninstall);
}

/**
 * The panel of a game that isn't installed: no launch, folder, saves or
 * uninstaller (the main process refuses those anyway), but its play time,
 * favorites, collections, genres and extension sections that ask for it.
 */
function renderUninstalledGameDetail(game) {
  const name = displayName(game);
  const stores = (game.stores || []).map(storeName);
  if (stores.length === 0 && game.source === 'steam') stores.push('Steam');
  const elsewhere = game.missingReason === 'not-scanned';
  const offline = game.missingReason === 'library-offline';
  const lastSeen = game.lastSeen ? new Date(game.lastSeen).toLocaleDateString() : null;
  const note = offline
    ? `Its library folder can't be reached right now: ${game.library}. Connect the drive and rescan, and it's back.`
    : elsewhere ? `It's installed in ${game.path}, which isn't in one of your library folders. ${game.folderToAdd ? `Add ${game.folderToAdd} to play it from here. Everything in that folder will show as a game.` : 'Add the folder it\'s in under Settings → Library & Data to play it from here.'}`
    : isOwnedOnly(game) ? 'You own this game. The store\'s own app installs it, and it shows here once that has finished. To play it from here, its folder must be one of your library folders.'
    : `It wasn't found in ${game.libraryLabel || game.library} at the last scan${lastSeen ? ` (last seen installed on ${lastSeen})` : ''}. Install it again to the same folder and it becomes installed again, with its play time and settings.`;

  modalContent.innerHTML = `
    <div class="game-detail-header is-uninstalled">
      <div class="placeholder-bg"><span>▦</span></div>
      <div class="game-detail-overlay">
        <h2 class="game-detail-title">${escapeHtml(name)}</h2>
        <span class="game-detail-status not-installed">${offline ? '○ Library offline' : elsewhere ? '○ Installed elsewhere' : '○ Not installed'}${stores.map(s => ` · ${escapeHtml(s)}`).join('')}${hiddenGames.has(game.id) ? ' · Hidden' : ''}</span>
      </div>
    </div>

    <div class="game-detail-body">
      <div class="game-detail-actions">
        ${installChoices(game).map((c, i) => `<button class="action-btn ${i === 0 ? 'launch' : 'secondary'}" data-action="store-install" data-store="${escapeHtml(c.id)}" title="Opens ${escapeHtml(c.name)}'s own app to install this game">⤓ Install via ${escapeHtml(c.name)}</button>`).join('')}
        ${elsewhere && game.folderToAdd ? `<button class="action-btn launch" data-action="add-game-folder" title="${escapeHtml(game.folderToAdd)}">+ Add its folder to the library</button>` : ''}
        <div class="update-actions" id="modalUpdate">${updateActionsHTML(game)}</div>
        <button class="action-btn secondary" data-action="favorite">${favoriteLabel(game)}</button>
        <button class="action-btn secondary icon-only" data-action="more" title="More actions" aria-label="More actions">⋯</button>
      </div>

      <div id="modalInstall">${installProgressHTML(game.id)}</div>

      <p class="setting-hint uninstalled-note">${escapeHtml(note)}</p>

      ${isOwnedOnly(game) ? (sizeToInstall(game) ? statsHTML([[sizeLabel(game), 'Install Size', 'game-detail-size']]) : '') : statsHTML([
        [sizeLabel(game) || '—', sizeToInstall(game) ? 'Install Size' : 'Last Size', 'game-detail-size'],
        [playtimeLabel(game) || '\u2014', 'Play Time', 'game-detail-playtime'],
        [lastPlayedLabel(game), 'Last Played', 'game-detail-lastplayed'],
      ])}

      ${descriptionHTML(game)}

      <div class="game-detail-genres" id="modalGenres">${genresRowHTML(game)}</div>

      <div class="game-detail-collections" id="modalCollections">${collectionsRowHTML(game)}</div>

      <div class="panel-sections">
        <div class="game-detail-ext" id="modalExtensions">${extensionDetailSlotHTML(game)}</div>
        ${detailsSectionHTML(game, lastSeen ? `<p class="setting-hint">Last seen installed on ${escapeHtml(lastSeen)}.</p>` : '')}
      </div>
    </div>
  `;
}

// Installs under way in the stores' own apps: game id -> { store, label, state, done, total, speed }.
const storeInstalls = new Map();

/** The progress line of a game being installed, or ''. */
function installProgressHTML(gameId) {
  const install = storeInstalls.get(gameId);
  if (!install) return '';
  const known = install.total !== null && install.done !== null;
  const percent = known ? Math.floor(install.done / install.total * 100) : null;
  const what = { asking: `${install.label} needs your answer`, queued: `Waiting in ${install.label}`, downloading: 'Downloading', paused: 'Paused', finishing: 'Finishing', installed: install.update ? 'Updated' : 'Installed' }[install.state];
  const amount = known && install.state !== 'finishing' ? ` ${percent}%` : '';
  let numbers = '';
  if (install.total !== null && (install.state === 'downloading' || install.state === 'paused')) {
    // One decimal always, so the text doesn't change width all the time.
    const short = bytes => formatSize(bytes).replace(/^[\d.]+/, n => Number(n).toFixed(1));
    numbers = known ? `${short(install.done)} of ${short(install.total)}` : short(install.total);
    if (typeof install.speed === 'number') numbers += ` · ${short(install.speed)}/s`;
  }
  const title = numbers ? `${numbers} from ${install.label}` : install.label;
  return `<div class="install-progress${known ? '' : ' is-unknown'}" title="${escapeHtml(title)}">
    <span>${escapeHtml(what + amount)}</span>
    <progress max="100" ${known ? `value="${percent}"` : ''} aria-label="${escapeHtml(what)}"></progress>
    ${numbers ? `<span class="install-numbers">${escapeHtml(numbers)}</span>` : ''}
  </div>`;
}

/** Show the installs under way, on their tiles and in the open panel, without drawing the library again. */
function showStoreInstalls(list) {
  const before = new Set(storeInstalls.keys());
  const changed = new Set([...before, ...list.map(i => i.id)]);
  storeInstalls.clear();
  for (const install of list) storeInstalls.set(install.id, install);
  if (changed.size !== before.size || changed.size !== storeInstalls.size) { // one began or ended
    updateDownloadsNav();
    if (currentView === DOWNLOADS_VIEW) renderGames();
  }
  for (const id of changed) {
    const html = installProgressHTML(id);
    const info = cardElements.has(id) && cardElements.get(id).querySelector('.game-info');
    if (info) {
      const old = info.querySelector('.install-progress');
      if (old) old.remove();
      info.insertAdjacentHTML('afterbegin', html);
    }
    const panel = modalGameId === id && modalContent.querySelector('#modalInstall');
    if (panel) panel.innerHTML = html;
  }
}

/** Make the folder a store installed this game in a library folder, and scan it. */
async function addGameFolder(game) {
  try {
    const result = await window.api.addGameFolder(game.id);
    if (!result.success) { showNotification(result.error, 'error'); return; }
    showNotification(`Added ${result.folder}`, 'success');
    rescanForStores();
  } catch (err) {
    console.error('Add folder error:', err);
    showNotification('Could not add the folder', 'error');
  }
}

/** Open a store's own app at installing the game. */
async function storeInstall(game, storeId) {
  const choice = installChoices(game).find(c => c.id === storeId);
  if (!choice) return;
  try {
    const known = (game.stores || []).some(s => s.store === storeId);
    const result = known ? await window.api.storeInstall(game.id, storeId) : await window.api.steamInstall(game.id);
    if (!result.success) showNotification(result.error || `Could not open ${choice.name}`, 'error');
    else showNotification(`Opened ${choice.name} to install ${displayName(game)}`, 'info');
  } catch (err) {
    console.error('Store install error:', err);
    showNotification(`Could not open ${choice.name}`, 'error');
  }
}

/** Open a store's own app at an installed game that has an update; the user starts it there. */
async function storeUpdate(game, storeId) {
  const choice = updateChoices(game).find(c => c.id === storeId);
  if (!choice) return;
  try {
    const result = await window.api.storeUpdate(game.id, storeId);
    if (!result.success) showNotification(result.error || `Could not open ${choice.name}`, 'error');
    else showNotification(`Opened ${displayName(game)} in ${choice.name}: press Update there`, 'info');
  } catch (err) {
    console.error('Store update error:', err);
    showNotification(`Could not open ${choice.name}`, 'error');
  }
}

/** Remove a game that isn't installed from the library for good (the main process asks first). */
async function forgetGame(game) {
  let result;
  try {
    result = await window.api.forgetGame(game.id);
  } catch (err) {
    console.error('Remove from library error:', err);
    showNotification('Could not remove the game', 'error');
    return;
  }
  if (result.canceled) return;
  if (!result.success) {
    showNotification(result.error || 'Could not remove the game', 'error');
    return;
  }
  // The main process deleted its data; drop the page's copies too.
  allGames = allGames.filter(g => g.id !== game.id);
  favorites.delete(game.id);
  hiddenGames.delete(game.id);
  recentlyPlayed = recentlyPlayed.filter(id => id !== game.id);
  collections = collections.map(c => ({ ...c, gameIds: c.gameIds.filter(id => id !== game.id) }));
  delete gameMetadata[game.id];
  coverCache.delete(game.id);
  heroCache.delete(game.id);
  if (modalGameId === game.id) closeModal();
  populateFilters();
  renderGames();
  extensionsOnGamesChanged();
  showNotification(`Removed ${displayName(game)} from your library`, 'success');
}

/** A short description suggested by an extension (ctx.metadata), as plain text. */
function descriptionHTML(game) {
  const suggestion = game.metadataSuggestion;
  if (!suggestion || !suggestion.description) return '';
  return `<p class="game-detail-description">${escapeHtml(suggestion.description)}
    <span class="genre-source">(from ${escapeHtml(suggestion.source)})</span></p>`;
}

function handleModalAction(e) {
  const target = e.target.closest('[data-action]');
  if (!target) return;
  const game = allGames.find(g => g.id === modalGameId);
  if (!game) return;

  switch (target.dataset.action) {
    case 'launch':
      launchGame(game);
      break;
    case 'pause-game':
      changePause(game, 'pause', target);
      break;
    case 'resume-game':
      changePause(game, 'resume', target);
      break;
    case 'close-paused-game':
      changePause(game, 'close', target);
      break;
    case 'launch-savable':
      gameSaveAction(target, async () => {
        const result = await window.api.gameSaveStart(game.id);
        if (result.success) addToRecentlyPlayed(game.id);
        return result;
      }, `Launching ${displayName(game)}. To save it, press Save and close here.`, 'Failed to launch game');
      break;
    case 'check-savable':
      gameSaveAction(target, () => window.api.gameSaveCheck(game.id), `${displayName(game)} passed. "Launch so it can be saved" is in its window now.`, 'Could not check the game');
      break;
    case 'save-whole-game':
      gameSaveAction(target, () => window.api.gameSaveNow(game.id), `Saved ${displayName(game)}. Find it under Saved in the sidebar.`, 'Could not save the game');
      break;
    case 'launch-exe':
      launchGame(game, game.executables[Number(target.dataset.index)]);
      break;
    case 'launch-steam':
      launchGame(game, 'steam');
      break;
    case 'launch-custom':
      launchGame(game, 'custom');
      break;
    case 'set-launch-target':
      setLaunchTarget(game, target.dataset.custom ? 'custom'
        : target.dataset.steam ? 'steam' : game.executables[Number(target.dataset.index)]);
      break;
    case 'edit-launch-command':
      openLaunchCommandForm(game);
      break;
    case 'lcf-browse-program':
      browseLaunchPath(game, 'program');
      break;
    case 'lcf-browse-folder':
      browseLaunchPath(game, 'folder');
      break;
    case 'lcf-save':
      saveLaunchCommand(game);
      break;
    case 'lcf-cancel':
      closeLaunchCommandForm(game);
      break;
    case 'lcf-remove':
      removeLaunchCommand(game);
      break;
    case 'save-launch-args':
      saveLaunchArgs(game);
      break;
    case 'save-fullscreen-key':
      saveFullscreenKey(game);
      break;
    case 'reset-fullscreen-key':
      saveFullscreenKey(game, true);
      break;
    case 'open-folder':
      openGameFolder(game);
      break;
    case 'create-shortcut':
      createDesktopShortcut(game);
      break;
    case 'more':
      showPanelMoreMenu(game, target);
      break;
    case 'favorite': {
      const nowFav = toggleFavorite(game.id);
      target.textContent = favoriteLabel(game);
      showNotification(nowFav ? `Added ${displayName(game)} to favorites` : `Removed ${displayName(game)} from favorites`,
        nowFav ? 'success' : 'info');
      renderGames();
      break;
    }
    case 'open-collection':
      currentView = COLLECTION_PREFIX + target.dataset.collectionId;
      updateViewButtons();
      renderGames();
      break;
    case 'remove-from-collection': {
      const collection = collections.find(c => c.id === target.dataset.collectionId);
      if (collection) removeGameFromCollection(collection, game);
      break;
    }
    case 'uninstall':
      runUninstaller(game);
      break;
    case 'store-install':
      storeInstall(game, target.dataset.store);
      break;
    case 'store-update':
      storeUpdate(game, target.dataset.store);
      break;
    case 'add-game-folder':
      addGameFolder(game);
      break;
    case 'forget-game':
      forgetGame(game);
      break;
    case 'change-cover':
      chooseCover(game);
      break;
    case 'reset-cover':
      resetCover(game);
      break;
    case 'open-save': {
      const folder = modalSaves && modalSaves.folders[Number(target.dataset.index)];
      if (folder) openSaveFolder(game, folder.path);
      break;
    }
    case 'backup-saves':
      backUpSaves(game, target);
      break;
    case 'open-save-backups':
      openSaveBackups(game);
      break;
    case 'toggle-restore':
      toggleRestoreList(game);
      break;
    case 'restore-save':
      restoreSaveBackup(game, target.dataset.name);
      break;
    case 'choose-saves':
      chooseSaveFolder(game);
      break;
    case 'reset-saves':
      resetSaveFolder(game);
      break;
    case 'toggle-hidden': {
      toggleHidden(game);
      renderGameDetail(game);
      loadModalHeader(game);
      break;
    }
    case 'filter-genre':
      setGenreFilter(target.dataset.genre);
      break;
    case 'edit-genres':
      startGenreEdit(game);
      break;
    case 'save-genres':
      saveGenres();
      break;
    case 'reset-genres':
      saveGenres(null);
      break;
    case 'cancel-genres':
      document.getElementById('modalGenres').innerHTML = genresRowHTML(game);
      break;
  }
}

function closeModal() {
  detailPanel.style.display = 'none';
  modalGameId = null;
  launchFormGameId = null;
  markSelectedCard();
}

// ===================================
// Game Actions
// ===================================

async function launchGame(game, exePath = null) {
  try {
    const result = await window.api.launchGame(game.id, exePath);
    if (result.success) {
      showNotification(`Launching ${displayName(game)}...`, 'success');
      const before = game.launchTarget;
      applyLaunchInfo(game, result);
      if (game.launchTarget !== before) {
        // Show the new Launch button and default marker
        if (modalGameId === game.id) {
          renderGameDetail(game);
          loadModalHeader(game);
        }
      }
      addToRecentlyPlayed(game.id);
    } else {
      showNotification(result.error || 'Failed to launch game', 'error');
    }
  } catch (err) {
    console.error('Launch error:', err);
    showNotification('Error launching game', 'error');
  }
}

/** Makes a launch option the Launch button's target without starting the game. */
async function setLaunchTarget(game, target) {
  try {
    const result = await window.api.setLaunchTarget(game.id, target);
    if (!result.success) {
      showNotification(result.error || 'Could not set the Launch button', 'error');
      return;
    }
    applyLaunchInfo(game, result);
    if (modalGameId === game.id) {
      renderGameDetail(game);
      loadModalHeader(game);
    }
    showNotification(`Launch button now starts ${launchTargetName(game)}`, 'success');
  } catch (err) {
    console.error('Set launch target error:', err);
    showNotification('Error setting the Launch button', 'error');
  }
}

async function createDesktopShortcut(game) {
  try {
    const result = await window.api.createShortcut(game.id);
    if (!result.success) {
      showNotification(result.error || 'Could not create the shortcut', 'error');
      return;
    }
    showNotification(result.fromSource
      ? 'Shortcut created on your desktop. It points at this development copy; make shortcuts from the installed app to keep them working.'
      : `Shortcut for ${displayName(game)} created on your desktop`, 'success');
  } catch (err) {
    console.error('Shortcut error:', err);
    showNotification('Could not create the shortcut', 'error');
  }
}

async function openGameFolder(game) {
  try {
    const result = await window.api.openGameFolder(game.id);
    if (!result.success) showNotification(result.error || 'Could not open folder', 'error');
  } catch (err) {
    console.error('Open folder error:', err);
    showNotification('Could not open folder', 'error');
  }
}

function toggleFavorite(gameId) {
  const nowFav = !favorites.has(gameId);
  if (nowFav) favorites.add(gameId);
  else favorites.delete(gameId);
  persistFavorites();
  extensionsOnGamesChanged();
  return nowFav;
}

async function runUninstaller(game) {
  try {
    const result = await window.api.runUninstaller(game.id);
    if (result.canceled) return;
    if (!result.success) {
      showNotification(result.error || 'Could not start uninstaller', 'error');
      return;
    }
    closeModal();
    showNotification(result.via
      ? `Opened ${result.via} to uninstall it`
      : 'Uninstaller started — rescan once it finishes', 'info');
  } catch (err) {
    console.error('Uninstaller error:', err);
    showNotification('Error starting uninstaller', 'error');
  }
}

function addToRecentlyPlayed(gameId) {
  recentlyPlayed = [gameId, ...recentlyPlayed.filter(id => id !== gameId)].slice(0, 50);
  persistRecent();
  if (currentView === 'recent' || sortedBy('last-played')) renderGames();
}

// ===================================
// Custom Covers
// ===================================

function rerenderModal(game) {
  if (modalGameId !== game.id) return;
  renderGameDetail(game);
  loadModalHeader(game);
}

async function chooseCover(game) {
  let result;
  try {
    result = await window.api.chooseCover(game.id);
  } catch (err) {
    console.error('Cover error:', err);
    showNotification('Could not change the cover', 'error');
    return;
  }
  if (result.canceled) return;
  if (!result.success) {
    showNotification(result.error || 'Could not change the cover', 'error');
    return;
  }
  game.coverImage = result.coverImage;
  game.heroImage = result.heroImage;
  game.customCover = true;
  const cover = { src: result.dataUrl, kind: 'cover' };
  coverCache.set(game.id, cover);
  heroCache.delete(game.id);
  const card = cardElements.get(game.id);
  if (card) applyCover(card, cover);
  rerenderModal(game);
  showNotification(`New cover set for ${displayName(game)}`, 'success');
}

async function resetCover(game) {
  let result;
  try {
    result = await window.api.resetCover(game.id);
  } catch (err) {
    console.error('Cover reset error:', err);
    result = { success: false };
  }
  if (!result.success) {
    showNotification(result.error || 'Could not reset the cover', 'error');
    return;
  }
  game.coverImage = result.coverImage;
  game.heroImage = result.heroImage;
  game.customCover = false;
  coverCache.delete(game.id);
  heroCache.delete(game.id);
  const card = cardElements.get(game.id);
  if (card) card.querySelector('.game-cover').innerHTML = coverPlaceholderHTML(displayName(game));
  requestCover(game);
  rerenderModal(game);
}

// ===================================
// Save Files
// ===================================

function backupDateLabel(folderName) {
  // Backup folders are named "YYYY-MM-DD HH-mm-ss"
  const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2})-(\d{2})-(\d{2})/.exec(folderName || '');
  if (!m) return folderName || '';
  const date = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  return date.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}

function savesHTML(game) {
  const info = modalSaves && modalSaves.gameId === game.id ? modalSaves : null;
  if (!info) return '<p class="saves-hint">Looking for save files…</p>';
  const rows = info.folders.map((f, i) => `
    <div class="save-folder${f.exists ? '' : ' missing'}">
      <span class="save-source">${escapeHtml(f.source)}</span>
      <span class="save-path" title="${escapeHtml(f.path)}">${escapeHtml(f.path)}</span>
      ${f.exists
        ? `<button class="link-btn" data-action="open-save" data-index="${i}">↗ Open</button>`
        : '<span class="save-missing">Folder not found</span>'}
    </div>`).join('');
  const canBackUp = info.folders.some(f => f.exists);
  const hint = info.folders.length === 0
    ? '<p class="saves-hint">No save folder found. Many games keep saves in Documents or AppData; choose the folder if you know where it is.</p>'
    : (!info.manual ? '<p class="saves-hint">Found automatically. If this is the wrong folder, choose the right one.</p>' : '');
  const actions = [
    canBackUp ? `<button class="action-btn secondary small" data-action="backup-saves"${info.backingUp ? ' disabled' : ''}>${info.backingUp ? 'Backing up…' : '⤓ Back Up Saves'}</button>` : '',
    info.backupCount > 0 ? `<button class="action-btn secondary small" data-action="toggle-restore"${info.backingUp ? ' disabled' : ''}>↩ Restore${info.restoreList ? ' ▴' : '…'}</button>` : '',
    info.backupCount > 0 ? '<button class="action-btn secondary small" data-action="open-save-backups">⊞ Open Backups</button>' : '',
    `<button class="link-btn" data-action="choose-saves">✎ ${info.folders.length > 0 ? 'Choose a different folder' : 'Choose save folder'}</button>`,
    info.manual ? '<button class="link-btn" data-action="reset-saves">↺ Find automatically</button>' : '',
  ].join('');

  return `
    ${rows}
    ${hint}
    <div class="saves-actions">${actions}</div>
    ${info.restoreList ? restoreListHTML(info) : ''}`;
}

/** Short status for the Saves section header, readable while it's closed. */
function savesMetaText(game) {
  const info = modalSaves && modalSaves.gameId === game.id ? modalSaves : null;
  if (!info) return 'Looking…';
  if (info.backingUp) return 'Backing up…';
  if (info.backupCount > 0) {
    return `Last backup ${backupDateLabel(info.lastBackup)}${info.backupCount > 1 ? ` · ${info.backupCount} backups` : ''}`;
  }
  if (info.folders.some(f => f.exists)) return 'Not backed up yet';
  return info.folders.length > 0 ? 'Folder not found' : 'No save folder found';
}

function restoreListHTML(info) {
  const rows = info.restoreList.map(b => `
    <div class="restore-row">
      <span class="restore-date">${escapeHtml(backupDateLabel(b.name))}</span>
      <span class="restore-meta">${b.bytes != null ? escapeHtml(formatSize(b.bytes) || '0 B') : ''}${b.beforeRestore ? ' · made automatically before a restore' : b.automatic ? ' · made automatically by an extension' : ''}</span>
      <button class="link-btn" data-action="restore-save" data-name="${escapeHtml(b.name)}"${info.backingUp ? ' disabled' : ''}>↩ Restore this</button>
    </div>`).join('');
  return `
    <div class="restore-list">
      <p class="saves-hint">Restoring replaces the current saves. They're backed up first, so a restore can be undone.</p>
      ${rows || '<p class="saves-hint">No backups found.</p>'}
    </div>`;
}

function showSaves(game, info) {
  // Keep the restore list open across refreshes of the same game
  const restoreList = modalSaves && modalSaves.gameId === game.id ? modalSaves.restoreList : null;
  modalSaves = { gameId: game.id, restoreList, ...info };
  if (modalGameId !== game.id) return;
  const el = document.getElementById('modalSaves');
  if (el) el.innerHTML = savesHTML(game);
  const meta = document.getElementById('modalSavesMeta');
  if (meta) meta.textContent = savesMetaText(game);
}

async function loadModalSaves(game) {
  try {
    const info = await window.api.savesGet(game.id);
    if (!info.success) throw new Error(info.error);
    showSaves(game, info);
  } catch (err) {
    console.error('Error finding saves:', err);
    showSaves(game, { folders: [], manual: false, backupCount: 0, lastBackup: null });
  }
}

async function openSaveFolder(game, folderPath) {
  try {
    const result = await window.api.savesOpen(game.id, folderPath);
    if (!result.success) showNotification(result.error || 'Could not open the save folder', 'error');
  } catch (err) {
    console.error('Open save folder error:', err);
    showNotification('Could not open the save folder', 'error');
  }
}

async function backUpSaves(game, button) {
  if (modalSaves && modalSaves.gameId === game.id) {
    showSaves(game, { ...modalSaves, backingUp: true });
  }
  let result;
  try {
    result = await window.api.savesBackup(game.id);
  } catch (err) {
    console.error('Save backup error:', err);
    result = { success: false, error: 'Backup failed' };
  }
  if (result.folders) showSaves(game, result);
  else if (modalSaves && modalSaves.gameId === game.id) showSaves(game, { ...modalSaves, backingUp: false });
  if (result.canceled) return;
  if (!result.success) {
    showNotification(result.error || 'Backup failed', 'error');
    return;
  }
  showNotification(`Backed up ${displayName(game)} saves (${formatSize(result.bytes) || '0 B'})`, 'success');
}

async function refreshModalSaves(gameId) {
  const game = allGames.find(g => g.id === gameId);
  if (!game) return;
  try {
    const info = await window.api.savesGet(game.id);
    if (!info.success) return;
    const wasOpen = modalSaves && modalSaves.gameId === game.id && modalSaves.restoreList;
    showSaves(game, { ...info, restoreList: wasOpen ? await loadRestoreList(game) : null });
  } catch (err) {
    console.error('Error refreshing saves:', err);
  }
}

async function loadRestoreList(game) {
  const result = await window.api.savesListBackups(game.id);
  if (!result.success) throw new Error(result.error);
  return result.backups;
}

async function toggleRestoreList(game) {
  if (!modalSaves || modalSaves.gameId !== game.id) return;
  if (modalSaves.restoreList) {
    showSaves(game, { ...modalSaves, restoreList: null });
    return;
  }
  try {
    showSaves(game, { ...modalSaves, restoreList: await loadRestoreList(game) });
  } catch (err) {
    console.error('Error listing backups:', err);
    showNotification('Could not list the backups', 'error');
  }
}

async function restoreSaveBackup(game, name) {
  if (modalSaves && modalSaves.gameId === game.id) showSaves(game, { ...modalSaves, backingUp: true });
  let result;
  try {
    result = await window.api.savesRestore(game.id, name);
  } catch (err) {
    console.error('Restore error:', err);
    result = { success: false, error: 'Restore failed' };
  }
  let restoreList = modalSaves && modalSaves.restoreList;
  try {
    restoreList = await loadRestoreList(game); // a "before restore" backup may have been added
  } catch (err) {
    console.error('Error listing backups:', err);
  }
  if (result.folders) showSaves(game, { ...result, restoreList });
  else if (modalSaves && modalSaves.gameId === game.id) showSaves(game, { ...modalSaves, backingUp: false, restoreList });
  if (result.canceled) return;
  if (!result.success) {
    showNotification(result.error || 'Restore failed', 'error');
    return;
  }
  showNotification(`Restored ${displayName(game)} saves from ${result.restoredFrom}`, 'success');
}

async function openSaveBackups(game) {
  try {
    const result = await window.api.savesOpenBackups(game.id);
    if (!result.success) showNotification(result.error || 'Could not open the backups folder', 'error');
  } catch (err) {
    console.error('Open backups error:', err);
    showNotification('Could not open the backups folder', 'error');
  }
}

async function chooseSaveFolder(game) {
  try {
    const result = await window.api.savesChoose(game.id);
    if (result.canceled) return;
    if (!result.success) {
      showNotification(result.error || 'Could not set the save folder', 'error');
      return;
    }
    showSaves(game, result);
  } catch (err) {
    console.error('Choose save folder error:', err);
    showNotification('Could not set the save folder', 'error');
  }
}

async function resetSaveFolder(game) {
  try {
    const result = await window.api.savesReset(game.id);
    if (result.success) showSaves(game, result);
  } catch (err) {
    console.error('Reset save folder error:', err);
  }
}

function showSaveBackupDir(info) {
  document.getElementById('saveBackupDir').textContent = info.dir;
  document.getElementById('saveBackupDir').title = info.dir;
  document.getElementById('saveBackupDirReset').style.display = info.isDefault ? 'none' : '';
}

async function loadSaveBackupDir() {
  try {
    showSaveBackupDir(await window.api.saveBackupDirGet());
  } catch (err) {
    console.error('Error loading save backup folder:', err);
  }
}

async function chooseSaveBackupDir() {
  try {
    const result = await window.api.saveBackupDirChoose();
    if (result.success) showSaveBackupDir(result);
  } catch (err) {
    console.error('Error choosing save backup folder:', err);
  }
}

async function resetSaveBackupDir() {
  try {
    const result = await window.api.saveBackupDirReset();
    if (result.success) showSaveBackupDir(result);
  } catch (err) {
    console.error('Error resetting save backup folder:', err);
  }
}

// ===================================
// Genres, Filters & Tile Size
// ===================================

function applyMetadata(game) {
  // Older metadata was keyed by folder name
  const meta = gameMetadata[game.id] || gameMetadata[game.folderName] || {};
  game.customName = meta.customName || undefined;
  game.customGenres = Array.isArray(meta.genres) ? meta.genres : null;
}

/** Hand-edited genres first, then Steam's, then genres an extension suggested. */
function effectiveGenres(game) {
  if (game.customGenres) return game.customGenres;
  if (game.genres && game.genres.length > 0) return game.genres;
  return game.genreSuggestion ? game.genreSuggestion.genres : [];
}

function scheduleGenreRefresh() {
  clearTimeout(genreRefreshTimer);
  genreRefreshTimer = setTimeout(() => {
    populateFilters();
    if (filtersActive()) renderGames();
  }, 250);
}

function refreshModalGenres(game) {
  const row = document.getElementById('modalGenres');
  // Don't replace the row while the user is typing in it
  if (row && !row.querySelector('.genre-input')) row.innerHTML = genresRowHTML(game);
}

// The app's own filters. Extensions add theirs with glm.registerFilter; all of
// them are in the filter bar and are combined (a game must pass every one that's on).
// options(games) gets the games that aren't hidden and returns [[value, label, title?]],
// with 'all' (no filter) first. A 'toggle' filter is on (true) or off.
libraryFilters.add({
  id: 'genre',
  owner: 'app',
  label: 'Genre',
  type: 'select',
  elementId: 'genreFilter',
  options(games) {
    const genreCounts = new Map();
    let uncategorized = 0;
    for (const game of games) {
      const genres = effectiveGenres(game);
      if (genres.length === 0) uncategorized++;
      for (const g of genres) genreCounts.set(g, (genreCounts.get(g) || 0) + 1);
    }
    const options = [['all', `All genres (${games.length})`]];
    for (const g of [...genreCounts.keys()].sort(compareText)) options.push([g, `${g} (${genreCounts.get(g)})`]);
    if (uncategorized > 0) options.push([UNCATEGORIZED, `Uncategorized (${uncategorized})`]);
    return options;
  },
  test: (game, value) => (value === UNCATEGORIZED
    ? effectiveGenres(game).length === 0
    : effectiveGenres(game).includes(value)),
});

libraryFilters.add({
  id: 'folder',
  owner: 'app',
  label: 'Folder',
  type: 'select',
  elementId: 'folderFilter',
  options(games) {
    const folders = new Map();
    for (const game of games) {
      if (!game.library) continue; // owned in a store, not in any folder
      const entry = folders.get(game.library) || { label: game.libraryLabel, count: 0 };
      entry.count++;
      folders.set(game.library, entry);
    }
    const options = [['all', `All folders (${games.length})`]];
    for (const [folder, { label, count }] of [...folders].sort((a, b) => compareText(a[1].label, b[1].label))) {
      options.push([folder, `${label} (${count})`, folder]);
    }
    return options;
  },
  test: (game, value) => game.library === value,
});

// Games that aren't installed (uninstalled ones, and ones owned in a store) are left
// out of the library unless this says otherwise. 'all' is every filter's "off" value, so
// here it means the usual view: installed games. libraryGames() does the work, because
// a filter's test can only narrow the list. Shown only when there are games that aren't installed.
const UNINSTALLED_FILTER = 'uninstalled';
libraryFilters.add({
  id: UNINSTALLED_FILTER,
  owner: 'app',
  label: 'Show',
  type: 'select',
  title: 'Installed games, games that aren\'t installed (uninstalled, on a drive that isn\'t connected, or owned in a store), or both.',
  options() {
    const games = allGames.filter(g => !hiddenGames.has(g.id));
    const installed = games.filter(isInstalled).length;
    return [
      ['all', `Installed (${installed})`],
      ['not-installed', `Not installed (${games.length - installed})`],
      ['both', `Both (${games.length})`],
    ];
  },
  test: () => true,
});

// Which store a game is in. Shown only when a store extension found games.
const STORE_FILTER = 'store';
const storeKey = s => `${s.store}${s.access === 'family' ? ':family' : ''}`;
libraryFilters.add({
  id: STORE_FILTER,
  owner: 'app',
  label: 'Store',
  type: 'select',
  options(games) {
    const stores = new Map();
    for (const game of games) {
      for (const s of game.stores || []) {
        const entry = stores.get(storeKey(s)) || { label: storeName(s), count: 0 };
        entry.count++;
        stores.set(storeKey(s), entry);
      }
    }
    return [['all', 'All stores'], ...[...stores].sort((a, b) => compareText(a[1].label, b[1].label)).map(([key, { label, count }]) => [key, `${label} (${count})`])];
  },
  test: (game, value) => (game.stores || []).some(s => storeKey(s) === value),
});

/** Show the "Show" and "Store" filters only when they have something to choose. */
function updateUninstalledToggle() {
  const group = document.querySelector(`#filterGroups [data-filter-id="${UNINSTALLED_FILTER}"]`);
  if (!group) return;
  const any = allGames.some(g => !isInstalled(g) && !hiddenGames.has(g.id));
  group.style.display = any || showingUninstalled() ? '' : 'none';
  const storeGroup = document.querySelector(`#filterGroups [data-filter-id="${STORE_FILTER}"]`);
  if (storeGroup) storeGroup.style.display = allGames.some(g => (g.stores || []).length > 0) ? '' : 'none';
}

function compareText(a, b) {
  return a.localeCompare(b, undefined, { sensitivity: 'base' });
}

function isFilterOn(filter, value) {
  return filter.type === 'toggle' ? value === true : value !== undefined && value !== 'all';
}

function filtersActive() {
  return libraryFilters.list().some(f => isFilterOn(f, filterValues.get(f.id)));
}

function clearFilters() {
  filterValues.clear();
  renderFilterBar();
  renderGames();
}

function setGenreFilter(genre) {
  populateFilters();
  const select = document.getElementById('genreFilter');
  if (!select || ![...select.options].some(o => o.value === genre)) return;
  filterValues.set('genre', genre);
  select.value = genre;
  if (currentView !== 'all') {
    currentView = 'all';
    updateViewButtons();
  }
  renderGames();
}

/** Build the filter bar's controls from libraryFilters (the app's first, then extensions'). */
function renderFilterBar() {
  const box = document.getElementById('filterGroups');
  if (!box) return;
  box.innerHTML = '';
  for (const filter of libraryFilters.list()) {
    const group = document.createElement('div');
    group.className = 'filter-group';
    group.dataset.filterId = filter.id;
    if (filter.type === 'toggle') {
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'filter-toggle';
      button.textContent = filter.label;
      if (filter.title) button.title = filter.title;
      button.setAttribute('aria-pressed', String(filterValues.get(filter.id) === true));
      group.appendChild(button);
    } else {
      const select = document.createElement('select');
      select.id = filter.elementId || `filter-${filter.id.replace(/[^a-z0-9-]/gi, '-')}`;
      const label = document.createElement('label');
      label.htmlFor = select.id;
      label.textContent = filter.label;
      if (filter.title) group.title = filter.title;
      group.append(label, select);
    }
    box.appendChild(group);
  }
  populateFilters();
}

function setupFilterBar() {
  const box = document.getElementById('filterGroups');
  box.addEventListener('change', (e) => {
    const group = e.target.closest('[data-filter-id]');
    if (!group || !e.target.matches('select')) return;
    filterValues.set(group.dataset.filterId, e.target.value);
    if (group.dataset.filterId === UNINSTALLED_FILTER) populateFilters(); // the genre and folder counts change
    renderGames();
  });
  box.addEventListener('click', (e) => {
    const button = e.target.closest('.filter-toggle');
    const group = button && button.closest('[data-filter-id]');
    if (!group) return;
    const on = filterValues.get(group.dataset.filterId) !== true;
    filterValues.set(group.dataset.filterId, on);
    button.setAttribute('aria-pressed', String(on));
    renderGames();
  });
  libraryFilters.onChange(() => {
    renderFilterBar();
    scheduleLibraryRefresh();
  });
  renderFilterBar();
}

/** Fill each select filter's options (counts change with the games). A value no longer offered goes back to 'all'. */
function populateFilters() {
  updateUninstalledToggle();
  const games = libraryGames().filter(g => !hiddenGames.has(g.id));
  for (const filter of libraryFilters.list()) {
    if (filter.type === 'toggle') continue;
    const select = document.querySelector(`#filterGroups [data-filter-id="${CSS.escape(filter.id)}"] select`);
    if (!select) continue;
    const result = callContribution(filter, 'options', filter.options, [games], Array.isArray);
    const options = result.ok && result.value.length > 0 ? result.value : [['all', 'All']];
    const value = filterValues.get(filter.id);
    if (value === undefined || !options.some(([v]) => v === value)) filterValues.set(filter.id, 'all');
    fillSelect(select, options, filterValues.get(filter.id));
  }
}

function fillSelect(select, options, selected) {
  select.innerHTML = '';
  for (const [value, label, title] of options) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    if (title) opt.title = title;
    select.appendChild(opt);
  }
  select.value = selected;
}

function updateFilterStatus(shown, total) {
  for (const group of document.querySelectorAll('#filterGroups [data-filter-id]')) {
    const filter = libraryFilters.get(group.dataset.filterId);
    const on = Boolean(filter) && isFilterOn(filter, filterValues.get(filter.id));
    const control = group.querySelector('select, .filter-toggle');
    if (control) control.classList.toggle('active', on);
  }
  document.getElementById('clearFilters').style.display = filtersActive() ? '' : 'none';
  const count = document.getElementById('resultCount');
  count.textContent = total > 0 && shown !== total
    ? `Showing ${shown} of ${total}`
    : '';
}

function applyTileSize() {
  document.documentElement.style.setProperty('--tile-min', `${tileSize}px`);
}

function updateTileSizeControl() {
  document.getElementById('tileSizeControl').classList.toggle('disabled', currentLayout !== 'grid');
}

function genresRowHTML(game) {
  const genres = effectiveGenres(game);
  const chips = genres.length > 0
    ? genres.map(g => `<button class="genre-chip" data-action="filter-genre" data-genre="${escapeHtml(g)}" title="Show all ${escapeHtml(g)} games">${escapeHtml(g)}</button>`).join('')
    : '<span class="genre-none">No genres</span>';
  const fromSteam = game.genres && game.genres.length > 0;
  let source = '';
  if (game.customGenres) {
    source = '<span class="genre-source">(edited)</span>';
  } else if (fromSteam) {
    source = `<span class="genre-source">(from ${isOwnedOnly(game) ? 'the store' : 'Steam'})</span>`;
  } else if (game.genreSuggestion && game.genreSuggestion.notAGame) {
    source = `<span class="genre-source">(${escapeHtml(game.genreSuggestion.source)} thinks this isn't a game)</span>`;
    if (!hiddenGames.has(game.id)) source += '<button class="link-btn" data-action="toggle-hidden">◌ Hide it</button>';
  } else if (game.genreSuggestion && game.genreSuggestion.genres.length > 0) {
    source = `<span class="genre-source">(suggested by ${escapeHtml(game.genreSuggestion.source)})</span>`;
  }
  // Buttons added by extensions (window.glm.registerGenreAction)
  return `${chips}${source}<button class="link-btn" data-action="edit-genres">✎ Edit genres</button>${extensionGenreActionsHTML(game)}`;
}

function startGenreEdit(game) {
  const row = document.getElementById('modalGenres');
  row.innerHTML = `
    <input class="genre-input" type="text" placeholder="e.g. Action, MOBA, Multiplayer"
      value="${escapeHtml(effectiveGenres(game).join(', '))}" aria-label="Genres, comma separated">
    <button class="link-btn" data-action="save-genres">Save</button>
    ${game.customGenres ? '<button class="link-btn" data-action="reset-genres" title="Go back to the detected genres">Reset</button>' : ''}
    <button class="link-btn" data-action="cancel-genres">Cancel</button>
  `;
  const input = row.querySelector('.genre-input');
  input.focus();
  input.select();
}

async function saveGenres(override) {
  const game = allGames.find(g => g.id === modalGameId);
  if (!game) return;

  let genres = override;
  if (override === undefined) {
    const input = document.querySelector('#modalGenres .genre-input');
    if (!input) return;
    genres = input.value.split(',').map(g => g.trim()).filter(Boolean);
  }

  try {
    const result = await window.api.editGameMetadata(game.id, { genres });
    if (!result.success) {
      showNotification(result.error || 'Could not save genres', 'error');
      return;
    }
    gameMetadata[game.id] = result.metadata;
    applyMetadata(game);
    populateFilters();
    renderGames();
    extensionsOnGamesChanged();
    const row = document.getElementById('modalGenres');
    if (row && modalGameId === game.id) row.innerHTML = genresRowHTML(game);
    showNotification(genres === null ? 'Genres reset' : 'Genres saved', 'success');
  } catch (err) {
    console.error('Error saving genres:', err);
    showNotification('Could not save genres', 'error');
  }
}

// ===================================
// Toolbar buttons, game context menu and library refreshes
// ===================================

let libraryLoaded = false; // the first scan has finished
let libraryRefreshQueued = false;

/**
 * Re-render the library (filters, toolbar buttons, tiles) once, on the next
 * frame, however many times it's asked for: after a registry changes or an
 * extension calls glm.refreshLibrary().
 */
function scheduleLibraryRefresh() {
  if (libraryRefreshQueued) return;
  libraryRefreshQueued = true;
  requestAnimationFrame(() => {
    libraryRefreshQueued = false;
    renderToolbarButtons();
    if (!libraryLoaded) return; // the first scan renders everything anyway
    populateFilters();
    renderGames();
  });
}

function renderToolbarButtons() {
  const box = document.getElementById('toolbarExtensions');
  if (!box) return;
  box.innerHTML = toolbarButtons.list().map((item) => {
    let active = false;
    if (item.isActive) {
      const result = callContribution(item, 'isActive', item.isActive, [], v => typeof v === 'boolean');
      active = result.ok && result.value;
    }
    return `<button type="button" class="view-btn toolbar-ext-btn${active ? ' active' : ''}" data-toolbar-id="${escapeHtml(item.id)}"
      title="${escapeHtml(item.title)}" aria-label="${escapeHtml(item.title)}"${item.isActive ? ` aria-pressed="${active}"` : ''}>${escapeHtml(item.icon)}</button>`;
  }).join('');
}

function setupToolbarButtons() {
  const box = document.getElementById('toolbarExtensions');
  box.addEventListener('click', (e) => {
    const button = e.target.closest('[data-toolbar-id]');
    const item = button && toolbarButtons.get(button.dataset.toolbarId);
    if (!item) return;
    callContribution(item, 'onClick', item.onClick, [e], null, { keepOn: true });
    renderToolbarButtons(); // isActive may have changed
  });
  toolbarButtons.onChange(renderToolbarButtons);
  renderToolbarButtons();
}

// The app's own game menu items (right-click on a tile or list row). Extensions
// add theirs after these with glm.registerGameMenuItem. label may be a function of the game.
for (const item of [
  { id: 'launch', label: 'Launch', when: game => isInstalled(game) && Boolean(game.launchTarget), onClick: game => launchGame(game) },
  {
    id: 'store-install',
    label: (game) => {
      const choices = installChoices(game);
      return choices.length === 1 ? `Install via ${choices[0].name}` : 'Install…';
    },
    when: game => installChoices(game).length > 0,
    // Owned in several stores: the game's window has a button for each.
    onClick: game => (installChoices(game).length === 1 ? storeInstall(game, installChoices(game)[0].id) : openGameDetail(game)),
  },
  {
    id: 'store-update',
    label: (game) => {
      const choices = updateChoices(game);
      return choices.length === 1 ? `Update in ${choices[0].name}` : 'Update…';
    },
    when: game => updateChoices(game).length > 0,
    onClick: game => (updateChoices(game).length === 1 ? storeUpdate(game, updateChoices(game)[0].id) : openGameDetail(game)),
  },
  { id: 'details', label: 'Show details', onClick: game => openGameDetail(game) },
  {
    id: 'favorite',
    label: game => (favorites.has(game.id) ? 'Remove from favorites' : 'Add to favorites'),
    onClick(game) {
      const nowFav = toggleFavorite(game.id);
      renderGames();
      if (modalGameId === game.id) applyLibraryButtons(game);
      showNotification(nowFav ? `Added ${displayName(game)} to favorites` : `Removed ${displayName(game)} from favorites`,
        nowFav ? 'success' : 'info');
    },
  },
  { id: 'open-folder', label: 'Open folder', when: isInstalled, onClick: game => openGameFolder(game) },
  {
    id: 'hide',
    label: game => (hiddenGames.has(game.id) ? 'Unhide' : 'Hide'),
    onClick(game) {
      toggleHidden(game);
      if (modalGameId === game.id) applyLibraryButtons(game);
    },
  },
  { id: 'forget', label: 'Remove from library…', when: game => !isInstalled(game) && !isOwnedOnly(game), onClick: game => forgetGame(game) },
]) {
  gameMenuItems.add({ ...item, owner: 'app' });
}

/** Menu entries for a game: the app's items, then extensions' items, whose when(game) is true. */
function gameMenuItemsFor(game) {
  const items = [];
  let sawExtension = false;
  for (const item of gameMenuItems.list()) {
    if (item.when) {
      const shown = callContribution(item, 'when', item.when, [game]);
      if (!shown.ok || !shown.value) continue;
    }
    let label = item.label;
    if (typeof label === 'function') {
      const result = callContribution(item, 'label', label, [game], v => typeof v === 'string' && v.trim() !== '');
      if (!result.ok) continue;
      label = result.value;
    }
    const fromExtension = item.owner !== 'app';
    items.push({
      label: label.trim().slice(0, 60),
      cover: item.cover === true,
      separatorBefore: fromExtension && !sawExtension,
      onSelect: () => callContribution(item, 'onClick', item.onClick, [game], null, { keepOn: true }),
    });
    if (fromExtension) sawExtension = true;
  }
  return items;
}

/** The context menu for a game. */
function showGameMenu(game, x, y) {
  showPopupMenu({ items: gameMenuItemsFor(game), x, y, label: `${displayName(game)} actions`, className: 'game-menu' });
}

function setupGameContextMenu() {
  gamesContainer.addEventListener('contextmenu', (e) => {
    const card = e.target.closest('.game-card');
    const game = card && allGames.find(g => g.id === card.dataset.id);
    if (!game) return;
    e.preventDefault();
    showGameMenu(game, e.clientX, e.clientY);
  });
}

// ===================================
// Utility Functions
// ===================================

function showLoading() {
  loadingContainer.style.display = 'flex';
  emptyState.style.display = 'none';
  gamesContainer.innerHTML = '';
  cardElements.clear();
}

function hideLoading() {
  loadingContainer.style.display = 'none';
}

let notificationTimer = null;
function showNotification(message, type = 'info') {
  clearTimeout(notificationTimer);
  notification.textContent = message;
  notification.className = `notification ${type}`;
  // Force a reflow so the show transition runs even when replacing a message.
  void notification.offsetWidth;
  notification.classList.add('show');
  notificationTimer = setTimeout(() => notification.classList.remove('show'), 3500);
}

/** Show how much disk space the games currently on screen take up. */
function updateTotalSize() {
  const el = document.getElementById('totalSize');
  if (shownGames.length === 0) {
    el.innerHTML = '';
    return;
  }
  let total = 0;
  let unmeasured = 0;
  for (const g of shownGames) {
    if (!isInstalled(g)) continue; // takes no space now
    if (g.folderSize > 0) total += g.folderSize;
    else unmeasured++;
  }
  const count = `${shownGames.length} ${shownGames.length === 1 ? 'game' : 'games'}`;
  el.innerHTML = `<span class="total-size-label">Total</span>${formatSize(total)}${unmeasured ? '+' : ''}`;
  el.title = unmeasured
    ? `${count} shown. ${unmeasured} still being measured, so the total will grow.`
    : `Disk space used by the ${count} shown`;
}

function formatSize(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), sizes.length - 1);
  return parseFloat((bytes / Math.pow(1024, i)).toFixed(2)) + ' ' + sizes[i];
}

function formatPlaytime(ms) {
  if (ms < 60000) return '<1m';
  const mins = Math.floor(ms / 60000);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return `${hours}h ${remMins}m`;
}

function playtimeLabel(game) {
  if (playState(game) === 'paused') {
    return '\u275A\u275A Paused \u00B7 ' + formatPlaytime(Date.now() - game.playtime.pausedSince);
  }
  if (game.playtime && game.playtime.playingSince) {
    return 'Playing \u00B7 ' + formatPlaytime(Date.now() - game.playtime.playingSince);
  }
  if (game.playtime && game.playtime.totalMs > 0) {
    return formatPlaytime(game.playtime.totalMs);
  }
  return '';
}

function lastPlayedLabel(game) {
  if (game.playtime && game.playtime.playingSince) return 'Now';
  const steamVal = game.lastPlayed || 0;
  const ptVal = (game.playtime && game.playtime.lastPlayed) || 0;
  const val = Math.max(steamVal, ptVal);
  if (val === 0) return '\u2014';
  return new Date(val).toLocaleDateString();
}

function updatePlaytimeDisplay(game) {
  const card = cardElements.get(game.id);
  if (card) {
    const ptEl = card.querySelector('.game-playtime');
    if (ptEl) ptEl.textContent = playtimeLabel(game);
    card.classList.toggle('is-playing', playState(game) === 'playing');
    card.classList.toggle('is-paused', playState(game) === 'paused');
  }
  if (modalGameId === game.id) {
    const play = modalContent.querySelector('#modalPlay');
    if (play && play.dataset.state !== playKey(game)) {
      play.dataset.state = playKey(game);
      play.innerHTML = playActionsHTML(game);
    }
    const note = playState(game) === 'paused' && play && play.querySelector('.pause-note');
    if (note) note.textContent = pauseNote(game);
    const modalPt = modalContent.querySelector('.game-detail-playtime');
    if (modalPt) modalPt.textContent = playtimeLabel(game) || '\u2014';
    const modalLp = modalContent.querySelector('.game-detail-lastplayed');
    if (modalLp) modalLp.textContent = lastPlayedLabel(game);
  }
}

function refreshPlayingTimers() {
  for (const game of allGames) {
    if (game.playtime && game.playtime.playingSince) {
      updatePlaytimeDisplay(game);
    }
  }
}

// ===================================
// Collections (user-made groups of games)
// ===================================

const COLLECTION_PREFIX = 'collection:';
const GAME_DRAG_TYPE = 'application/x-game-id';

function isCollectionView() {
  return currentView.startsWith(COLLECTION_PREFIX);
}

function currentCollection() {
  if (!isCollectionView()) return null;
  const id = currentView.slice(COLLECTION_PREFIX.length);
  return collections.find(c => c.id === id) || null;
}

function collectionsForGame(gameId) {
  return collections.filter(c => c.gameIds.includes(gameId));
}

async function loadCollections() {
  try {
    collections = (await window.api.collectionsGet()).collections;
  } catch (err) {
    console.error('Error loading collections:', err);
    collections = [];
  }
  renderCollectionsList();
}

async function saveCollections() {
  try {
    const result = await window.api.collectionsSave(collections);
    if (!result.success) throw new Error(result.error);
    collections = result.collections;
  } catch (err) {
    console.error('Error saving collections:', err);
    showNotification('Could not save collections', 'error');
  }
  renderCollectionsList();
  extensionsOnGamesChanged();
}

function newCollectionId() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

/** Returns the new collection, or null if the name is empty or taken. */
async function createCollection(rawName, gameIds = []) {
  const name = (rawName || '').trim().slice(0, 60);
  if (!name) return null;
  if (collections.some(c => c.name.toLowerCase() === name.toLowerCase())) {
    showNotification(`There's already a collection called "${name}"`, 'error');
    return null;
  }
  const collection = { id: newCollectionId(), name, gameIds: [...gameIds] };
  collections.push(collection);
  await saveCollections();
  return collection;
}

async function renameCollection(collection, rawName) {
  const name = (rawName || '').trim().slice(0, 60);
  if (!name || name === collection.name) return;
  if (collections.some(c => c !== collection && c.name.toLowerCase() === name.toLowerCase())) {
    showNotification(`There's already a collection called "${name}"`, 'error');
    return;
  }
  collection.name = name;
  await saveCollections();
  refreshModalCollections();
}

async function deleteCollection(collection) {
  if (!confirm(`Delete the collection "${collection.name}"?\n\nThe games stay in your library.`)) return;
  collections = collections.filter(c => c !== collection);
  if (currentView === COLLECTION_PREFIX + collection.id) {
    currentView = 'all';
    updateViewButtons();
  }
  await saveCollections();
  renderGames();
  refreshModalCollections();
}

async function addGameToCollection(collection, game) {
  if (collection.gameIds.includes(game.id)) {
    showNotification(`${displayName(game)} is already in ${collection.name}`, 'info');
    return;
  }
  collection.gameIds.push(game.id);
  await saveCollections();
  showNotification(`Added ${displayName(game)} to ${collection.name}`, 'success');
  if (currentView === COLLECTION_PREFIX + collection.id) renderGames();
  refreshModalCollections();
}

async function removeGameFromCollection(collection, game) {
  collection.gameIds = collection.gameIds.filter(id => id !== game.id);
  await saveCollections();
  showNotification(`Removed ${displayName(game)} from ${collection.name}`, 'info');
  if (currentView === COLLECTION_PREFIX + collection.id) renderGames();
  refreshModalCollections();
}

function collectionCount(collection) {
  if (allGames.length === 0) return collection.gameIds.length;
  const ids = new Set(libraryGames().filter(g => !hiddenGames.has(g.id)).map(g => g.id));
  return collection.gameIds.filter(id => ids.has(id)).length;
}

function renderCollectionsList() {
  const list = document.getElementById('collectionsList');
  if (!list || list.querySelector('.collection-name-input')) return; // don't wipe a name being typed
  if (collections.length === 0) {
    list.innerHTML = '<p class="collections-empty">Press + to make a collection, then drag games onto it.</p>';
    return;
  }
  const sorted = [...collections].sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  list.innerHTML = sorted.map(c => `
    <div class="collection-row" data-id="${escapeHtml(c.id)}">
      <button class="nav-btn collection-item${currentView === COLLECTION_PREFIX + c.id ? ' active' : ''}" data-view="${COLLECTION_PREFIX}${escapeHtml(c.id)}" title="${escapeHtml(c.name)}">
        <span class="nav-icon">▸</span>
        <span class="collection-name">${escapeHtml(c.name)}</span>
        <span class="collection-count">${collectionCount(c)}</span>
      </button>
      <div class="collection-actions">
        <button data-collection-action="rename" title="Rename">✎</button>
        <button data-collection-action="delete" title="Delete collection">✕</button>
      </div>
    </div>`).join('');
}

/** Swap an element for a text input; calls done(value) on Enter/blur or done(null) on Escape. */
function showNameInput(replaceEl, initial, placeholder, done) {
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'collection-name-input';
  input.maxLength = 60;
  input.value = initial;
  input.placeholder = placeholder;
  replaceEl.replaceWith(input);
  input.focus();
  input.select();
  let finished = false;
  const finish = (value) => {
    if (finished) return;
    finished = true;
    input.remove();
    done(value);
  };
  input.addEventListener('keydown', (e) => {
    e.stopPropagation(); // keep Escape from closing the game window
    if (e.key === 'Enter') finish(input.value);
    if (e.key === 'Escape') finish(null);
  });
  input.addEventListener('blur', () => finish(input.value));
  return input;
}

function startNewCollection() {
  const list = document.getElementById('collectionsList');
  if (list.querySelector('.collection-name-input')) return;
  const slot = document.createElement('div');
  list.prepend(slot);
  showNameInput(slot, '', 'Collection name', async (value) => {
    renderCollectionsList();
    if (value && value.trim()) {
      const created = await createCollection(value);
      if (created) showNotification(`Created ${created.name} — drag games onto it`, 'success');
    }
  });
}

function setupCollections() {
  const list = document.getElementById('collectionsList');
  document.getElementById('newCollectionBtn').addEventListener('click', startNewCollection);

  list.addEventListener('click', (e) => {
    const row = e.target.closest('.collection-row');
    if (!row) return;
    const collection = collections.find(c => c.id === row.dataset.id);
    if (!collection) return;
    const action = e.target.closest('[data-collection-action]');
    if (action && action.dataset.collectionAction === 'delete') {
      deleteCollection(collection);
    } else if (action && action.dataset.collectionAction === 'rename') {
      showNameInput(row.querySelector('.collection-name'), collection.name, 'Collection name', (value) => {
        renderCollectionsList();
        if (value !== null) renameCollection(collection, value);
      });
    } else if (e.target.closest('.collection-item') && !e.target.closest('.collection-name-input')) {
      currentView = COLLECTION_PREFIX + collection.id;
      updateViewButtons();
      renderGames();
    }
  });

  // Drag a game card onto a collection to add it.
  const rowFor = e => (e.dataTransfer.types.includes(GAME_DRAG_TYPE) ? e.target.closest('.collection-row') : null);
  list.addEventListener('dragover', (e) => {
    const row = rowFor(e);
    if (!row) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    list.querySelectorAll('.drop-target').forEach(r => r !== row && r.classList.remove('drop-target'));
    row.classList.add('drop-target');
  });
  list.addEventListener('dragleave', (e) => {
    const row = e.target.closest('.collection-row');
    if (row && !row.contains(e.relatedTarget)) row.classList.remove('drop-target');
  });
  list.addEventListener('drop', (e) => {
    const row = rowFor(e);
    if (!row) return;
    e.preventDefault();
    row.classList.remove('drop-target');
    const collection = collections.find(c => c.id === row.dataset.id);
    const game = allGames.find(g => g.id === e.dataTransfer.getData(GAME_DRAG_TYPE));
    if (collection && game) addGameToCollection(collection, game);
  });

  // The "Add to collection" picker in the game window, and the Run as administrator choice.
  modalContent.addEventListener('change', async (e) => {
    if (e.target.matches('#runAsAdminSelect')) {
      const game = allGames.find(g => g.id === modalGameId);
      if (game) saveRunAsAdmin(game, e.target.value);
      return;
    }
    if (!e.target.matches('.collection-picker')) return;
    const game = allGames.find(g => g.id === modalGameId);
    const value = e.target.value;
    if (!game || !value) return;
    if (value === '__new__') {
      showNameInput(e.target, '', 'New collection name', async (name) => {
        if (name && name.trim()) await createCollection(name, [game.id]);
        refreshModalCollections();
      });
      return;
    }
    const collection = collections.find(c => c.id === value);
    if (collection) await addGameToCollection(collection, game);
  });
}

function collectionsRowHTML(game) {
  const member = collectionsForGame(game.id);
  const chips = member.map(c => `
    <span class="collection-chip">
      <button class="link-btn" data-action="open-collection" data-collection-id="${escapeHtml(c.id)}" title="Show this collection">▸ ${escapeHtml(c.name)}</button>
      <button class="collection-chip-remove" data-action="remove-from-collection" data-collection-id="${escapeHtml(c.id)}" title="Remove from ${escapeHtml(c.name)}">✕</button>
    </span>`).join('');
  const others = collections
    .filter(c => !c.gameIds.includes(game.id))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }));
  const picker = `
    <select class="collection-picker" aria-label="Add to collection">
      <option value="">+ Add to collection…</option>
      ${others.map(c => `<option value="${escapeHtml(c.id)}">${escapeHtml(c.name)}</option>`).join('')}
      <option value="__new__">New collection…</option>
    </select>`;
  return `<span class="collections-label">Collections</span>${chips}${picker}`;
}

function refreshModalCollections() {
  const row = document.getElementById('modalCollections');
  if (!row || row.querySelector('.collection-name-input')) return;
  const game = allGames.find(g => g.id === modalGameId);
  if (game) row.innerHTML = collectionsRowHTML(game);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
