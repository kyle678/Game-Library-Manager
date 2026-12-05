// ===================================
// Disk Cleanup Helper, main side.
//
// Finds installed games that are big and haven't been played for a while,
// ranked by size × days since last played. The last time a game was played is
// the later of Steam's last-played time and the app's own play time records;
// a game never played is dated by when its folder was created (roughly when
// it was installed). Only lists games and opens their folders: it never
// deletes, moves or uninstalls anything.
//
// Storage: settings: { months, minGB }
// ===================================
const fs = require('fs');

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_CHOICES = [1, 3, 6, 12, 24];
const SIZE_CHOICES = [1, 5, 10, 20, 50];
const DEFAULTS = { months: 6, minGB: 10 };
const GB = 1024 ** 3;

let ctx = null;
const createdCache = new Map(); // folder -> birth time (ms) or null

function readSettings() {
  const saved = ctx.storage.get('settings', {});
  const s = saved && typeof saved === 'object' ? saved : {};
  return {
    months: MONTH_CHOICES.includes(s.months) ? s.months : DEFAULTS.months,
    minGB: SIZE_CHOICES.includes(s.minGB) ? s.minGB : DEFAULTS.minGB,
  };
}

async function folderCreated(dir) {
  if (createdCache.has(dir)) return createdCache.get(dir);
  let time = null;
  try {
    const stat = await fs.promises.stat(dir);
    time = stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs || null;
  } catch {
    // unreadable; leave it undated
  }
  createdCache.set(dir, time);
  return time;
}

/** The games worth a look, best candidates first. */
async function candidates(now = Date.now()) {
  const { months, minGB } = readSettings();
  const cutoff = now - months * 30 * DAY_MS;
  const playing = new Set(ctx.games.playing());
  const result = [];
  let unmeasured = 0;
  for (const game of ctx.games.list()) { // installed games only
    if (playing.has(game.id)) continue;
    if (!(game.folderSize > 0)) {
      unmeasured++;
      continue;
    }
    if (game.folderSize < minGB * GB) continue;
    const played = Math.max(game.lastPlayed || 0, (game.playtime && game.playtime.lastPlayed) || 0);
    const installed = played ? null : await folderCreated(game.path);
    const since = played || installed;
    if (!since || since > cutoff) continue;
    const days = Math.max(1, Math.floor((now - since) / DAY_MS));
    result.push({
      id: game.id,
      name: game.customName || game.name,
      source: game.source,
      size: game.folderSize,
      lastPlayed: played || null,
      installedAt: installed,
      days,
      totalMs: (game.playtime && game.playtime.totalMs) || 0,
      score: (game.folderSize / GB) * days,
    });
  }
  result.sort((a, b) => b.score - a.score);
  const totalSize = result.reduce((sum, g) => sum + g.size, 0);
  return { settings: readSettings(), games: result, totalSize, unmeasured };
}

function activate(context) {
  ctx = context;
  ctx.ipc.handle('list', () => candidates());
  ctx.ipc.handle('set-settings', (patch) => {
    const settings = readSettings();
    if (patch && MONTH_CHOICES.includes(patch.months)) settings.months = patch.months;
    if (patch && SIZE_CHOICES.includes(patch.minGB)) settings.minGB = patch.minGB;
    ctx.storage.set('settings', settings);
    return settings;
  });
  ctx.ipc.handle('open-folder', async (gameId) => {
    const game = ctx.games.get(gameId); // installed games from the scan only
    if (!game) throw new Error('Unknown game');
    const error = await require('electron').shell.openPath(game.path);
    if (error) throw new Error(error);
  });
  // A rescan may have new folders; folder dates are cheap to read again.
  ctx.on('games-scanned', () => createdCache.clear());
}

function deactivate() {
  ctx = null;
  createdCache.clear();
}

module.exports = { activate, deactivate, MONTH_CHOICES, SIZE_CHOICES };
