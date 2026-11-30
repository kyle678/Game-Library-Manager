// ===================================
// Game Library Manager - Frontend Logic
// ===================================

const SORT_OPTIONS = [
  ['name-asc', 'Name (A-Z)'],
  ['name-desc', 'Name (Z-A)'],
  ['size-desc', 'Size (Largest)'],
  ['size-asc', 'Size (Smallest)'],
  ['recent', 'Recently Played'],
];
const SORT_LABELS = Object.fromEntries(SORT_OPTIONS);
const VIEWS = ['all', 'favorites', 'recent'];
const IMAGE_CONCURRENCY = 6;

let allGames = [];
let currentView = 'all';
let currentLayout = 'grid';
let currentSort = 'name-asc';
let favorites = new Set();   // game ids (folder paths)
let recentlyPlayed = [];     // game ids, most recent first
let gameMetadata = {};       // folder name -> { customName, category, rating }
let configFolders = [];
let foldersChanged = false;
let scanning = false;
let lastScan = { noFolders: false };
let modalGameId = null;

// game id -> { src, kind: 'cover' | 'icon' } or null when nothing could be loaded
const coverCache = new Map();
const heroCache = new Map();
const cardElements = new Map(); // game id -> card element currently on screen
const coverQueue = [];
const queuedCovers = new Set();
let activeCoverLoads = 0;

// DOM Elements
const gamesContainer = document.getElementById('gamesContainer');
const searchInput = document.getElementById('searchInput');
const loadingContainer = document.getElementById('loadingContainer');
const emptyState = document.getElementById('emptyState');
const modalOverlay = document.getElementById('modalOverlay');
const modalContent = document.getElementById('modalContent');
const settingsOverlay = document.getElementById('settingsOverlay');
const notification = document.getElementById('notification');

// ===================================
// Initialization
// ===================================

document.addEventListener('DOMContentLoaded', async () => {
  loadSettings();
  updateViewButtons();
  updateSortLabel();

  searchInput.addEventListener('input', () => renderGames());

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
      renderGames();
    });
  });

  document.getElementById('sortBtn').addEventListener('click', cycleSortOrder);

  document.getElementById('modalClose').addEventListener('click', closeModal);
  modalOverlay.addEventListener('click', (e) => {
    if (e.target === modalOverlay) closeModal();
  });
  modalContent.addEventListener('click', handleModalAction);

  document.getElementById('settingsBtn').addEventListener('click', openSettings);
  document.getElementById('settingsClose').addEventListener('click', closeSettings);
  settingsOverlay.addEventListener('click', (e) => {
    if (e.target === settingsOverlay) closeSettings();
  });
  document.getElementById('saveSettings').addEventListener('click', saveSettings);
  document.getElementById('addFolderBtn').addEventListener('click', addFolder);
  document.getElementById('folderList').addEventListener('click', (e) => {
    const btn = e.target.closest('.remove-folder-btn');
    if (btn) removeFolder(configFolders[Number(btn.dataset.index)]);
  });

  document.getElementById('scanBtn').addEventListener('click', () => scanGames(true));
  document.getElementById('scanBtnEmpty').addEventListener('click', () => {
    if (lastScan.noFolders) openSettings();
    else scanGames(true);
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeModal();
      closeSettings();
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      e.preventDefault();
      searchInput.focus();
    }
  });

  window.api.onGameSize(({ id, size }) => {
    const game = allGames.find(g => g.id === id);
    if (!game) return;
    game.folderSize = size;
    const card = cardElements.get(id);
    const sizeEl = card && card.querySelector('.game-size');
    if (sizeEl) sizeEl.textContent = formatSize(size);
    if (modalGameId === id) {
      const modalSize = modalContent.querySelector('.game-detail-size');
      if (modalSize) modalSize.textContent = formatSize(size);
    }
  });

  await loadConfigFolders();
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

  const favs = readJSON('gameLibraryFavorites', []);
  favorites = new Set(Array.isArray(favs) ? favs : []);

  const recent = readJSON('gameLibraryRecent', []);
  recentlyPlayed = Array.isArray(recent) ? recent : [];
}

function persistSettings(partial) {
  const settings = { ...readJSON('gameLibrarySettings', {}), ...partial };
  localStorage.setItem('gameLibrarySettings', JSON.stringify(settings));
}

function persistFavorites() {
  localStorage.setItem('gameLibraryFavorites', JSON.stringify([...favorites]));
}

function persistRecent() {
  localStorage.setItem('gameLibraryRecent', JSON.stringify(recentlyPlayed));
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

function saveSettings() {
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
  settingsOverlay.style.display = 'flex';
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
    for (const game of allGames) {
      const meta = gameMetadata[game.folderName] || {};
      game.customName = meta.customName;
      game.category = meta.category;
      game.rating = meta.rating;
    }

    migrateStoredIds();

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

function renderGames() {
  const searchTerm = searchInput.value.trim().toLowerCase();
  let filtered = [...allGames];

  if (currentView === 'favorites') {
    filtered = filtered.filter(g => favorites.has(g.id));
  } else if (currentView === 'recent') {
    filtered = filtered.filter(g => recentlyPlayed.includes(g.id));
  }

  if (searchTerm) {
    filtered = filtered.filter(g =>
      displayName(g).toLowerCase().includes(searchTerm) ||
      g.folderName.toLowerCase().includes(searchTerm));
  }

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
    if (searchTerm) {
      title.textContent = 'No Matches';
      message.textContent = 'No games match your search.';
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

  const name = displayName(game);
  const isFav = favorites.has(game.id);
  const sizeStr = game.folderSize ? formatSize(game.folderSize) : '';

  card.innerHTML = `
    <div class="game-cover">${coverPlaceholderHTML(name)}</div>
    <div class="game-info">
      <div class="game-name" title="${escapeHtml(name)}">${escapeHtml(name)}</div>
      <div class="game-meta">
        <span class="game-size">${sizeStr}</span>
        <button class="game-fav-btn" title="Toggle Favorite">${isFav ? '⭐' : '☆'}</button>
      </div>
    </div>
  `;

  const cached = coverCache.get(game.id);
  if (cached) applyCover(card, cached);

  card.addEventListener('click', (e) => {
    if (!e.target.closest('.game-fav-btn')) openGameDetail(game);
  });

  const favBtn = card.querySelector('.game-fav-btn');
  favBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const nowFav = toggleFavorite(game.id);
    favBtn.textContent = nowFav ? '⭐' : '☆';
    if (currentView === 'favorites' && !nowFav) renderGames();
  });

  cardElements.set(game.id, card);
  return card;
}

function coverPlaceholderHTML(name) {
  return `<div class="cover-placeholder">
    <span class="placeholder-icon">🎮</span>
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
  renderGameDetail(game);
  modalOverlay.style.display = 'flex';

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

  const exeListHTML = game.executables.length > 0 ? `
    <div class="game-detail-exe-list">
      <div class="exe-list-title">Executables — click to launch directly</div>
      ${game.executables.map((exe, i) => `
        <div class="exe-item" data-action="launch-exe" data-index="${i}" title="${escapeHtml(exe)}">
          <span>▶</span>
          <span>${escapeHtml(exe.slice(game.path.length + 1) || exe)}</span>
        </div>`).join('')}
    </div>` : '';

  const canLaunch = isSteam || game.executables.length > 0;

  modalContent.innerHTML = `
    <div class="game-detail-header">
      <div class="placeholder-bg"><span>🎮</span></div>
      <div class="game-detail-overlay">
        <h2 class="game-detail-title">${escapeHtml(name)}</h2>
        <span class="game-detail-status">✓ Installed${isSteam ? ' · Steam' : ''}</span>
      </div>
    </div>

    <div class="game-detail-body">
      <div class="game-detail-actions">
        ${canLaunch ? `<button class="action-btn launch" data-action="launch">▶ ${isSteam ? 'Play via Steam' : 'Launch Game'}</button>` : ''}
        <button class="action-btn secondary" data-action="open-folder">📂 Open Folder</button>
        <button class="action-btn secondary" data-action="favorite">${isFav ? '⭐ Favorited' : '☆ Add to Favorites'}</button>
        ${game.hasUninstaller ? `<button class="action-btn danger" data-action="uninstall">🗑️ Uninstall</button>` : ''}
      </div>

      <div class="game-detail-stats">
        <div class="stat-card">
          <div class="stat-value game-detail-size">${game.folderSize ? formatSize(game.folderSize) : '—'}</div>
          <div class="stat-label">Size on Disk</div>
        </div>
        <div class="stat-card">
          <div class="stat-value">${game.executables.length}</div>
          <div class="stat-label">Executables</div>
        </div>
        ${game.lastPlayed ? `
          <div class="stat-card">
            <div class="stat-value">${escapeHtml(new Date(game.lastPlayed).toLocaleDateString())}</div>
            <div class="stat-label">Last Played (Steam)</div>
          </div>` : ''}
      </div>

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
    case 'open-folder':
      openGameFolder(game);
      break;
    case 'favorite': {
      const nowFav = toggleFavorite(game.id);
      target.textContent = nowFav ? '⭐ Favorited' : '☆ Add to Favorites';
      showNotification(nowFav ? `Added ${displayName(game)} to favorites` : `Removed ${displayName(game)} from favorites`,
        nowFav ? 'success' : 'info');
      renderGames();
      break;
    }
    case 'uninstall':
      runUninstaller(game);
      break;
  }
}

function closeModal() {
  modalOverlay.style.display = 'none';
  modalGameId = null;
}

// ===================================
// Game Actions
// ===================================

async function launchGame(game, exePath = null) {
  try {
    const result = await window.api.launchGame(game.id, exePath);
    if (result.success) {
      showNotification(`Launching ${displayName(game)}...`, 'success');
      addToRecentlyPlayed(game.id);
    } else {
      showNotification(result.error || 'Failed to launch game', 'error');
    }
  } catch (err) {
    console.error('Launch error:', err);
    showNotification('Error launching game', 'error');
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

function formatSize(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), sizes.length - 1);
  return parseFloat((bytes / Math.pow(1024, i)).toFixed(2)) + ' ' + sizes[i];
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
