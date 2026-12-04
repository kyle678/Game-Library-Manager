// ===================================
// Game Library Manager - Frontend Logic
// ===================================

const SORT_OPTIONS = [
  ['name-asc', 'Name (A-Z)'],
  ['name-desc', 'Name (Z-A)'],
  ['size-desc', 'Size (Largest)'],
  ['size-asc', 'Size (Smallest)'],
  ['playtime', 'Most Played'],
  ['recent', 'Recently Played'],
];
const SORT_LABELS = Object.fromEntries(SORT_OPTIONS);
const VIEWS = ['all', 'favorites', 'recent'];
const IMAGE_CONCURRENCY = 6;
const TILE_MIN = 140;
const TILE_MAX = 320;
const TILE_DEFAULT = 200;
const UNCATEGORIZED = '__uncategorized__';
const HIDDEN_VIEW = 'hidden';

let allGames = [];
let currentView = 'all';
let currentLayout = 'grid';
let currentSort = 'name-asc';
let genreFilter = 'all';
let folderFilter = 'all';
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
let aiSettings = { enabled: false, endpoint: '', model: '' };
let genreRefreshTimer = null;

// game id -> { src, kind: 'cover' | 'icon' } or null when nothing could be loaded
const coverCache = new Map();
const heroCache = new Map();
const cardElements = new Map(); // game id -> card element currently on screen
let shownGames = []; // games that passed the current view, filters and search
const coverQueue = [];
const queuedCovers = new Set();
let activeCoverLoads = 0;

// DOM Elements
const gamesContainer = document.getElementById('gamesContainer');
const searchInput = document.getElementById('searchInput');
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

  searchInput.addEventListener('input', () => renderGames());

  // A desktop shortcut launched a game through the app.
  window.api.onShortcutLaunch((info) => {
    if (!info.success) return; // the main process already showed the error
    addToRecentlyPlayed(info.id);
    const game = allGames.find(g => g.id === info.id);
    if (game && info.launchTarget !== undefined) game.launchTarget = info.launchTarget;
    showNotification(`Launching ${game ? displayName(game) : info.name} from its desktop shortcut...`, 'success');
  });

  document.querySelectorAll('.nav-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      currentView = btn.dataset.view;
      updateViewButtons();
      renderGames();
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

  document.getElementById('genreFilter').addEventListener('change', (e) => {
    genreFilter = e.target.value;
    renderGames();
  });
  document.getElementById('folderFilter').addEventListener('change', (e) => {
    folderFilter = e.target.value;
    renderGames();
  });
  document.getElementById('clearFilters').addEventListener('click', clearFilters);

  const tileSlider = document.getElementById('tileSize');
  tileSlider.value = tileSize;
  tileSlider.addEventListener('input', () => {
    tileSize = Number(tileSlider.value);
    applyTileSize();
  });
  tileSlider.addEventListener('change', () => persistSettings({ tileSize }));

  document.getElementById('sortBtn').addEventListener('click', cycleSortOrder);

  document.getElementById('modalClose').addEventListener('click', closeModal);
  modalContent.addEventListener('click', handleModalAction);

  document.getElementById('settingsBtn').addEventListener('click', openSettings);
  setupAccentSwatches();
  document.getElementById('settingsClose').addEventListener('click', closeSettings);
  settingsOverlay.addEventListener('click', (e) => {
    if (e.target === settingsOverlay) closeSettings();
  });
  document.getElementById('saveSettings').addEventListener('click', saveSettings);
  document.getElementById('addFolderBtn').addEventListener('click', addFolder);
  document.getElementById('exportLibraryBtn').addEventListener('click', exportLibrary);
  document.getElementById('importLibraryBtn').addEventListener('click', importLibrary);
  document.getElementById('saveBackupDirBtn').addEventListener('click', chooseSaveBackupDir);
  document.getElementById('saveBackupDirReset').addEventListener('click', resetSaveBackupDir);
  setupCollections();
  document.getElementById('folderList').addEventListener('click', (e) => {
    const btn = e.target.closest('.remove-folder-btn');
    if (btn) removeFolder(configFolders[Number(btn.dataset.index)]);
  });

  document.getElementById('scanBtn').addEventListener('click', () => scanGames(true));
  document.getElementById('scanBtnEmpty').addEventListener('click', () => {
    if (lastScan.noFolders) openSettings();
    else if (allGames.length > 0 && filtersActive()) clearFilters();
    else scanGames(true);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeModal();
      closeSettings();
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

  window.api.onGameGenres((update) => {
    const game = allGames.find(g => g.id === update.id);
    if (!game) return;
    game.aiGenres = update.aiGenres;
    game.aiIsGame = update.aiIsGame;
    game.aiModel = update.aiModel;
    scheduleGenreRefresh();
    if (modalGameId === game.id) refreshModalGenres(game);
  });

  window.api.onAiStatus((status) => {
    if (status.error) {
      showNotification(`AI genre detection stopped: ${status.error}`, 'error');
    } else if (status.running) {
      showNotification(`Detecting genres for ${status.total} game${status.total === 1 ? '' : 's'} with ${status.model}...`, 'info');
    } else if (status.done > 0) {
      showNotification(`AI added genres for ${status.done} game${status.done === 1 ? '' : 's'}`, 'success');
    }
  });

  document.getElementById('aiEnabled').addEventListener('change', updateAiFieldsState);
  document.getElementById('aiRefresh').addEventListener('click', refreshAiModels);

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

  window.api.onPlaytime((update) => {
    const game = allGames.find(g => g.id === update.id);
    if (!game) return;
    game.playtime = {
      totalMs: update.totalMs,
      sessions: update.sessions,
      lastPlayed: update.lastPlayed,
      playingSince: update.playingSince,
    };
    updatePlaytimeDisplay(game);
    if (currentSort === 'playtime') renderGames();
  });
  setInterval(refreshPlayingTimers, 30000);

  await loadConfigFolders();
  try {
    aiSettings = (await window.api.aiGetSettings()).settings;
  } catch (err) {
    console.error('Error loading AI settings:', err);
  }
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
  currentSort = SORT_LABELS[settings.sortOrder] ? settings.sortOrder : 'name-asc';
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
  try {
    aiSettings = (await window.api.aiGetSettings()).settings;
  } catch (err) {
    console.error('Error loading AI settings:', err);
  }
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

async function saveSettings() {
  try {
    const result = await window.api.aiSaveSettings({
      enabled: document.getElementById('aiEnabled').checked,
      endpoint: document.getElementById('aiEndpoint').value,
      model: document.getElementById('aiModel').value,
    });
    if (!result.success) {
      showNotification(result.error || 'Could not save AI settings', 'error');
      return;
    }
    aiSettings = result.settings;
  } catch (err) {
    console.error('Error saving AI settings:', err);
    showNotification('Could not save AI settings', 'error');
    return;
  }

  const defaultView = document.getElementById('defaultView').value;
  const sortOrder = document.getElementById('sortOrder').value;
  persistSettings({ defaultView, sortOrder });

  currentView = defaultView;
  currentSort = sortOrder;
  updateViewButtons();
  updateSortLabel();
  renderGames();

  closeSettings();
  showNotification('Settings saved!', 'success');
}

function openSettings() {
  const settings = readJSON('gameLibrarySettings', {});
  document.getElementById('defaultView').value = VIEWS.includes(settings.defaultView) ? settings.defaultView : 'all';
  document.getElementById('sortOrder').value = currentSort;
  renderFolderList();
  loadAccentSwatches();
  loadAiSettingsForm();
  loadSaveBackupDir();
  settingsOverlay.style.display = 'flex';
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
    if (swatch) setAccent(swatch.dataset.color);
  });
  // Preview while dragging in the color picker; save once a color is chosen.
  box.addEventListener('input', (e) => {
    if (e.target.id === 'accentCustom') applyAccent(e.target.value);
  });
  box.addEventListener('change', (e) => {
    if (e.target.id === 'accentCustom') setAccent(e.target.value);
  });
}

async function loadAiSettingsForm() {
  try {
    const { settings, defaultEndpoint } = await window.api.aiGetSettings();
    aiSettings = settings;
    document.getElementById('aiEnabled').checked = settings.enabled;
    const endpointInput = document.getElementById('aiEndpoint');
    endpointInput.value = settings.endpoint;
    endpointInput.placeholder = `Ollama address (default: ${defaultEndpoint})`;
    fillSelect(document.getElementById('aiModel'), [[settings.model, settings.model]], settings.model);
    updateAiFieldsState();
    refreshAiModels();
  } catch (err) {
    console.error('Error loading AI settings:', err);
  }
}

function updateAiFieldsState() {
  document.getElementById('aiFields').classList.toggle('disabled', !document.getElementById('aiEnabled').checked);
}

async function refreshAiModels() {
  const status = document.getElementById('aiStatus');
  const select = document.getElementById('aiModel');
  const selected = select.value || aiSettings.model;
  status.className = 'setting-hint';
  status.textContent = 'Checking Ollama...';

  let result;
  try {
    result = await window.api.aiListModels(document.getElementById('aiEndpoint').value);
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
  fillSelect(select, options, selected || (result.models[0] || ''));
  status.className = 'setting-hint ok';
  status.textContent = `Connected to ${result.endpoint} — ${result.models.length} model${result.models.length === 1 ? '' : 's'} available`;
}

function closeSettings() {
  if (settingsOverlay.style.display === 'none') return;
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

async function scanGames(force = false) {
  if (scanning) return;
  scanning = true;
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
    } else if (!result.noFolders) {
      showNotification(`Found ${allGames.length} game${allGames.length === 1 ? '' : 's'}`, 'success');
    }
  } catch (err) {
    console.error('Scan error:', err);
    showNotification('Error scanning games', 'error');
  } finally {
    scanning = false;
    hideLoading();
    renderGames();
  }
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
  const isLegacy = (entry) => typeof entry === 'string' && !/[\\/]/.test(entry);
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

/** Games shown in the library: everything except hidden games, or only those in the Hidden view. */
function viewableGames() {
  return currentView === HIDDEN_VIEW
    ? allGames.filter(g => hiddenGames.has(g.id))
    : allGames.filter(g => !hiddenGames.has(g.id));
}

function hiddenCount() {
  return allGames.filter(g => hiddenGames.has(g.id)).length;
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
  showNotification(nowHidden
    ? `Hid ${displayName(game)}. Find it under Hidden in the sidebar.`
    : `${displayName(game)} is back in your library`, 'info');
  return nowHidden;
}

function renderGames() {
  const searchTerm = searchInput.value.trim().toLowerCase();
  let filtered = viewableGames();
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

  if (genreFilter === UNCATEGORIZED) {
    filtered = filtered.filter(g => effectiveGenres(g).length === 0);
  } else if (genreFilter !== 'all') {
    filtered = filtered.filter(g => effectiveGenres(g).includes(genreFilter));
  }

  if (folderFilter !== 'all') {
    filtered = filtered.filter(g => g.library === folderFilter);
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

  // The Recently Played view is always ordered by recency.
  filtered = sortGames(filtered, currentView === 'recent' ? 'recent' : currentSort);

  gamesContainer.innerHTML = '';
  cardElements.clear();

  if (scanning) return;

  if (filtered.length === 0) {
    showEmptyState(searchTerm);
    return;
  }

  emptyState.style.display = 'none';

  const container = document.createElement('div');
  container.className = currentLayout === 'grid' ? 'games-grid' : 'games-list';
  for (const game of filtered) {
    container.appendChild(createGameCard(game));
  }
  gamesContainer.appendChild(container);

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
  } else if (allGames.length === 0) {
    title.textContent = 'No Games Found';
    message.textContent = 'No games were found in your folders. Check them in Settings, or scan again.';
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

function createGameCard(game) {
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
  const sizeStr = game.folderSize ? formatSize(game.folderSize) : '';

  card.innerHTML = `
    <div class="game-cover">${coverPlaceholderHTML(name)}</div>
    <div class="game-info">
      <div class="game-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
      <div class="game-meta">
        <span class="game-size">${sizeStr}</span>
        <span class="game-playtime">${escapeHtml(playtimeLabel(game))}</span>
        <button class="game-fav-btn${isFav ? ' on' : ''}" title="Toggle Favorite">${isFav ? '★' : '☆'}</button>
      </div>
    </div>
  `;

  if (game.playtime && game.playtime.playingSince) card.classList.add('is-playing');
  if (game.id === modalGameId) card.classList.add('selected');

  const cached = coverCache.get(game.id);
  if (cached) applyCover(card, cached);

  card.addEventListener('click', (e) => {
    if (!e.target.closest('.game-fav-btn')) openGameDetail(game);
  });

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
    activeCoverLoads++;
    loadCover(game)
      .then((cover) => {
        coverCache.set(game.id, cover);
        const card = cardElements.get(game.id);
        if (card && cover) applyCover(card, cover);
      })
      .finally(() => {
        queuedCovers.delete(game.id);
        activeCoverLoads--;
        pumpCoverQueue();
      });
  }
}

async function loadCover(game) {
  try {
    if (game.coverImage) {
      const result = await window.api.loadCoverImage(game.id, 'cover');
      if (result.dataUrl) return { src: result.dataUrl, kind: 'cover' };
      console.warn(`Cover failed for ${game.name}:`, result.error);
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
  if (game.heroImage) {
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

function sortGames(games, sortKey) {
  const sorted = [...games];
  const byName = (a, b) => displayName(a).localeCompare(displayName(b), undefined, { sensitivity: 'base' });

  switch (sortKey) {
    case 'name-desc':
      sorted.sort((a, b) => byName(b, a));
      break;
    case 'size-desc':
      sorted.sort((a, b) => (b.folderSize || 0) - (a.folderSize || 0) || byName(a, b));
      break;
    case 'size-asc':
      sorted.sort((a, b) => (a.folderSize || 0) - (b.folderSize || 0) || byName(a, b));
      break;
    case 'playtime':
      sorted.sort((a, b) => ((b.playtime && b.playtime.totalMs) || 0) - ((a.playtime && a.playtime.totalMs) || 0) || byName(a, b));
      break;
    case 'recent':
      sorted.sort((a, b) => {
        const aIdx = recentlyPlayed.indexOf(a.id);
        const bIdx = recentlyPlayed.indexOf(b.id);
        if (aIdx === -1 && bIdx === -1) return byName(a, b);
        if (aIdx === -1) return 1;
        if (bIdx === -1) return -1;
        return aIdx - bIdx;
      });
      break;
    case 'name-asc':
    default:
      sorted.sort(byName);
  }

  return sorted;
}

function cycleSortOrder() {
  const keys = SORT_OPTIONS.map(([key]) => key);
  currentSort = keys[(keys.indexOf(currentSort) + 1) % keys.length];
  persistSettings({ sortOrder: currentSort });
  updateSortLabel();
  renderGames();
}

function updateSortLabel() {
  document.getElementById('sortLabel').textContent = SORT_LABELS[currentSort];
}

function updateViewButtons() {
  document.querySelectorAll('.nav-btn').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.view === currentView);
  });
}

// ===================================
// Game Detail Modal
// ===================================

function openGameDetail(game) {
  modalGameId = game.id;
  if (!modalSaves || modalSaves.gameId !== game.id) modalSaves = null;
  renderGameDetail(game);
  loadModalSaves(game);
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

function renderGameDetail(game) {
  const name = displayName(game);
  const isFav = favorites.has(game.id);
  const isSteam = game.source === 'steam';

  const defaultBadge = '<span class="exe-default-badge">Launch button</span>';
  const launchOptions = [
    ...(isSteam ? [`
        <div class="exe-item${game.launchTarget === 'steam' ? ' is-default' : ''}" data-action="launch-steam" title="Start through Steam">
          <span>▶</span>
          <span>Steam</span>
          ${game.launchTarget === 'steam' ? defaultBadge : ''}
        </div>`] : []),
    ...game.executables.map((exe, i) => `
        <div class="exe-item${game.launchTarget === exe ? ' is-default' : ''}" data-action="launch-exe" data-index="${i}" title="${escapeHtml(exe)}">
          <span>▶</span>
          <span>${escapeHtml(exe.slice(game.path.length + 1) || exe)}</span>
          ${game.launchTarget === exe ? defaultBadge : ''}
        </div>`),
  ];

  const exeListHTML = launchOptions.length > 1 ? `
    <div class="game-detail-exe-list">
      <div class="exe-list-title">Launch options — the one you use becomes the Launch button</div>
      ${launchOptions.join('')}
    </div>` : '';

  const canLaunch = Boolean(game.launchTarget);
  const launchLabel = game.launchTarget === 'steam'
    ? 'Play via Steam'
    : `Launch ${game.launchTarget ? escapeHtml(game.launchTarget.split(/[\\/]/).pop()) : 'Game'}`;

  modalContent.innerHTML = `
    <div class="game-detail-header">
      <div class="placeholder-bg"><span>▦</span></div>
      <div class="cover-controls">
        <button class="cover-btn" data-action="change-cover" title="Use your own image as this game's cover">◩ Change cover</button>
        ${game.customCover ? '<button class="cover-btn" data-action="reset-cover" title="Go back to the cover the app found">↺ Reset</button>' : ''}
      </div>
      <div class="game-detail-overlay">
        <h2 class="game-detail-title">${escapeHtml(name)}</h2>
        <span class="game-detail-status">✓ Installed${isSteam ? ' · Steam' : ''}</span>
      </div>
    </div>

    <div class="game-detail-body">
      <div class="game-detail-actions">
        ${canLaunch ? `<button class="action-btn launch" data-action="launch">▶ ${launchLabel}</button>` : ''}
        <button class="action-btn secondary" data-action="open-folder">↗ Open Folder</button>
        ${canLaunch ? '<button class="action-btn secondary" data-action="create-shortcut" title="Put a shortcut on your desktop that launches this game through Game Library Manager, so play time is tracked">⧉ Desktop Shortcut</button>' : ''}
        <button class="action-btn secondary" data-action="favorite">${isFav ? '★ Favorited' : '☆ Add to Favorites'}</button>
        <button class="action-btn secondary" data-action="toggle-hidden" title="${hiddenGames.has(game.id) ? 'Show this game in your library again' : 'Keep this game out of your library views (it stays installed)'}">${hiddenGames.has(game.id) ? '● Unhide' : '◌ Hide'}</button>
        ${game.hasUninstaller ? `<button class="action-btn danger" data-action="uninstall">✕ Uninstall</button>` : ''}
      </div>

      <div class="game-detail-ext" id="modalExtensions">${extensionDetailSlotHTML(game)}</div>

      <div class="game-detail-stats">
        <div class="stat-card">
          <div class="stat-value game-detail-size">${game.folderSize ? formatSize(game.folderSize) : '—'}</div>
          <div class="stat-label">Size on Disk</div>
        </div>
        <div class="stat-card">
          <div class="stat-value">${game.executables.length}</div>
          <div class="stat-label">Executables</div>
        </div>
        <div class="stat-card">
          <div class="stat-value game-detail-playtime">${escapeHtml(playtimeLabel(game) || '\u2014')}</div>
          <div class="stat-label">Play Time</div>
        </div>
        <div class="stat-card">
          <div class="stat-value game-detail-lastplayed">${escapeHtml(lastPlayedLabel(game))}</div>
          <div class="stat-label">Last Played</div>
        </div>
      </div>

      <div class="game-detail-genres" id="modalGenres">${genresRowHTML(game)}</div>

      <div class="game-detail-collections" id="modalCollections">${collectionsRowHTML(game)}</div>

      <div class="game-detail-saves" id="modalSaves">${savesHTML(game)}</div>

      <div class="game-detail-path" title="${escapeHtml(game.path)}">${escapeHtml(game.path)}</div>

      ${exeListHTML}
    </div>
  `;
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
    case 'launch-exe':
      launchGame(game, game.executables[Number(target.dataset.index)]);
      break;
    case 'launch-steam':
      launchGame(game, 'steam');
      break;
    case 'open-folder':
      openGameFolder(game);
      break;
    case 'create-shortcut':
      createDesktopShortcut(game);
      break;
    case 'favorite': {
      const nowFav = toggleFavorite(game.id);
      target.textContent = nowFav ? '★ Favorited' : '☆ Add to Favorites';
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
    case 'ai-genres':
      askAiForGenres(game, target);
      break;
    case 'cancel-genres':
      document.getElementById('modalGenres').innerHTML = genresRowHTML(game);
      break;
  }
}

function closeModal() {
  detailPanel.style.display = 'none';
  modalGameId = null;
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
      if (result.launchTarget !== undefined && result.launchTarget !== game.launchTarget) {
        game.launchTarget = result.launchTarget;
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
    showNotification(result.viaSteam
      ? 'Opened Steam\'s uninstall dialog — rescan once it finishes'
      : 'Uninstaller started — rescan once it finishes', 'info');
  } catch (err) {
    console.error('Uninstaller error:', err);
    showNotification('Error starting uninstaller', 'error');
  }
}

function addToRecentlyPlayed(gameId) {
  recentlyPlayed = [gameId, ...recentlyPlayed.filter(id => id !== gameId)].slice(0, 50);
  persistRecent();
  if (currentView === 'recent' || currentSort === 'recent') renderGames();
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
  const label = '<span class="saves-label">Saves</span>';
  if (!info) return `<div class="saves-header">${label}<span class="saves-meta">Looking for save files…</span></div>`;

  const backupMeta = info.backupCount > 0
    ? `Last backup ${escapeHtml(backupDateLabel(info.lastBackup))}${info.backupCount > 1 ? ` · ${info.backupCount} backups` : ''}`
    : 'Not backed up yet';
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
    <div class="saves-header">${label}<span class="saves-meta">${canBackUp || info.backupCount > 0 ? backupMeta : ''}</span></div>
    ${rows}
    ${hint}
    <div class="saves-actions">${actions}</div>
    ${info.restoreList ? restoreListHTML(info) : ''}`;
}

function restoreListHTML(info) {
  const rows = info.restoreList.map(b => `
    <div class="restore-row">
      <span class="restore-date">${escapeHtml(backupDateLabel(b.name))}</span>
      <span class="restore-meta">${b.bytes != null ? escapeHtml(formatSize(b.bytes) || '0 B') : ''}${b.beforeRestore ? ' · made automatically before a restore' : ''}</span>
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

function effectiveGenres(game) {
  if (game.customGenres) return game.customGenres;
  if (game.genres && game.genres.length > 0) return game.genres;
  return game.aiGenres || [];
}

function scheduleGenreRefresh() {
  clearTimeout(genreRefreshTimer);
  genreRefreshTimer = setTimeout(() => {
    populateFilters();
    if (genreFilter !== 'all') renderGames();
  }, 250);
}

function refreshModalGenres(game) {
  const row = document.getElementById('modalGenres');
  // Don't replace the row while the user is typing in it
  if (row && !row.querySelector('.genre-input')) row.innerHTML = genresRowHTML(game);
}

async function askAiForGenres(game, button) {
  button.disabled = true;
  button.textContent = 'Asking AI...';
  try {
    const result = await window.api.aiClassifyGame(game.id);
    if (!result.success) {
      showNotification(result.error || 'AI genre detection failed', 'error');
      refreshModalGenres(game);
      return;
    }
    game.aiGenres = result.aiGenres;
    game.aiIsGame = result.aiIsGame;
    game.aiModel = result.aiModel;
    populateFilters();
    if (genreFilter !== 'all') renderGames();
    if (modalGameId === game.id) refreshModalGenres(game);
    showNotification(result.aiIsGame === false
      ? `${result.aiModel} thinks ${displayName(game)} isn't a game`
      : `Genres suggested by ${result.aiModel}`, 'success');
  } catch (err) {
    console.error('AI genre error:', err);
    showNotification('AI genre detection failed', 'error');
    refreshModalGenres(game);
  }
}

function filtersActive() {
  return genreFilter !== 'all' || folderFilter !== 'all';
}

function clearFilters() {
  genreFilter = 'all';
  folderFilter = 'all';
  document.getElementById('genreFilter').value = 'all';
  document.getElementById('folderFilter').value = 'all';
  renderGames();
}

function setGenreFilter(genre) {
  populateFilters();
  const select = document.getElementById('genreFilter');
  if (![...select.options].some(o => o.value === genre)) return;
  genreFilter = genre;
  select.value = genre;
  if (currentView !== 'all') {
    currentView = 'all';
    updateViewButtons();
  }
  renderGames();
}

function populateFilters() {
  const byName = (a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' });

  // Genres
  const games = allGames.filter(g => !hiddenGames.has(g.id));
  const genreCounts = new Map();
  let uncategorized = 0;
  for (const game of games) {
    const genres = effectiveGenres(game);
    if (genres.length === 0) uncategorized++;
    for (const g of genres) genreCounts.set(g, (genreCounts.get(g) || 0) + 1);
  }
  const genreOptions = [['all', `All genres (${games.length})`]];
  for (const g of [...genreCounts.keys()].sort(byName)) {
    genreOptions.push([g, `${g} (${genreCounts.get(g)})`]);
  }
  if (uncategorized > 0) genreOptions.push([UNCATEGORIZED, `Uncategorized (${uncategorized})`]);
  if (!genreOptions.some(([v]) => v === genreFilter)) genreFilter = 'all';
  fillSelect(document.getElementById('genreFilter'), genreOptions, genreFilter);

  // Folders
  const folders = new Map();
  for (const game of games) {
    const entry = folders.get(game.library) || { label: game.libraryLabel, count: 0 };
    entry.count++;
    folders.set(game.library, entry);
  }
  const folderOptions = [['all', `All folders (${games.length})`]];
  for (const [folder, { label, count }] of [...folders].sort((a, b) => byName(a[1].label, b[1].label))) {
    folderOptions.push([folder, `${label} (${count})`, folder]);
  }
  if (!folderOptions.some(([v]) => v === folderFilter)) folderFilter = 'all';
  fillSelect(document.getElementById('folderFilter'), folderOptions, folderFilter);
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
  document.getElementById('genreFilter').classList.toggle('active', genreFilter !== 'all');
  document.getElementById('folderFilter').classList.toggle('active', folderFilter !== 'all');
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
    source = '<span class="genre-source">(from Steam)</span>';
  } else if (game.aiIsGame === false) {
    source = `<span class="genre-source">(${escapeHtml(game.aiModel)} thinks this isn't a game)</span>`;
    if (!hiddenGames.has(game.id)) source += '<button class="link-btn" data-action="toggle-hidden">◌ Hide it</button>';
  } else if (game.aiGenres && game.aiGenres.length > 0) {
    source = `<span class="genre-source">(suggested by ${escapeHtml(game.aiModel)})</span>`;
  }
  const aiButton = aiSettings.enabled && !fromSteam && !game.customGenres
    ? `<button class="link-btn" data-action="ai-genres">✦ ${game.aiGenres === null ? 'Ask AI' : 'Ask AI again'}</button>`
    : '';
  return `${chips}${source}<button class="link-btn" data-action="edit-genres">✎ Edit genres</button>${aiButton}`;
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
    const row = document.getElementById('modalGenres');
    if (row && modalGameId === game.id) row.innerHTML = genresRowHTML(game);
    showNotification(genres === null ? 'Genres reset' : 'Genres saved', 'success');
  } catch (err) {
    console.error('Error saving genres:', err);
    showNotification('Could not save genres', 'error');
  }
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
    card.classList.toggle('is-playing', Boolean(game.playtime && game.playtime.playingSince));
  }
  if (modalGameId === game.id) {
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
  const ids = new Set(allGames.filter(g => !hiddenGames.has(g.id)).map(g => g.id));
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

  // The "Add to collection" picker in the game window.
  modalContent.addEventListener('change', async (e) => {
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
