// ===================================
// Play Time Stats, main side.
//
// Every play session the app counts ('session-ended') is appended to a log,
// ctx.dataPath\sessions.jsonl, one line per session:
//   {"g":"<game id>","s":<start ms>,"d":<duration ms>}
// The log is what the weekly chart is made from. Play time from before the
// extension was on (or while it was off) is only in each game's total
// (game.playtime.totalMs): the stats show it as "before the log started".
// A game removed from the library has its sessions taken out of the log.
// ===================================
const fs = require('fs');
const path = require('path');

const LOG_FILE = 'sessions.jsonl';
const DAY_MS = 24 * 60 * 60 * 1000;

let ctx = null;
let cache = null; // { mtimeMs, size, sessions }

function logPath() {
  return path.join(ctx.dataPath, LOG_FILE);
}

/** Sessions from the log: [{ g, s, d }]. Bad lines are skipped. */
function readLog() {
  let stat;
  try {
    stat = fs.statSync(logPath());
  } catch {
    return [];
  }
  if (cache && cache.mtimeMs === stat.mtimeMs && cache.size === stat.size) return cache.sessions;
  const sessions = [];
  for (const line of fs.readFileSync(logPath(), 'utf8').split('\n')) {
    if (!line.trim()) continue;
    try {
      const entry = JSON.parse(line);
      if (typeof entry.g === 'string' && Number.isFinite(entry.s) && Number.isFinite(entry.d) && entry.d > 0) sessions.push(entry);
    } catch {
      // a line cut short by a crash; skip it
    }
  }
  cache = { mtimeMs: stat.mtimeMs, size: stat.size, sessions };
  return sessions;
}

function appendSession(gameId, session) {
  if (!session || !Number.isFinite(session.start) || !Number.isFinite(session.durationMs) || session.durationMs <= 0) return;
  ctx.ensureDataPath();
  fs.appendFileSync(logPath(), `${JSON.stringify({ g: gameId, s: session.start, d: Math.round(session.durationMs) })}\n`);
}

function removeGame(gameId) {
  const sessions = readLog();
  const kept = sessions.filter(e => e.g !== gameId);
  if (kept.length === sessions.length) return;
  const temp = `${logPath()}.tmp`;
  fs.writeFileSync(temp, kept.map(e => JSON.stringify(e)).join('\n') + (kept.length ? '\n' : ''));
  fs.renameSync(temp, logPath());
  cache = null;
}

/** Local calendar day of a time, as 'YYYY-MM-DD'. */
function dayKey(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * Everything the stats page shows. Sessions are counted on the day they
 * started. Games that aren't installed are included.
 */
function stats() {
  const now = Date.now();
  const sessions = readLog();
  const days = {};
  const daysByGame = {}; // { 'YYYY-MM-DD': { <game id>: ms } }, for the per-game chart
  const loggedByGame = new Map();
  const recentByGame = new Map(); // last 28 days
  let firstLogged = null;
  for (const { g, s, d } of sessions) {
    const key = dayKey(s);
    days[key] = (days[key] || 0) + d;
    const perGame = daysByGame[key] || (daysByGame[key] = {});
    perGame[g] = (perGame[g] || 0) + d;
    loggedByGame.set(g, (loggedByGame.get(g) || 0) + d);
    if (now - s <= 28 * DAY_MS) recentByGame.set(g, (recentByGame.get(g) || 0) + d);
    if (firstLogged === null || s < firstLogged) firstLogged = s;
  }

  const games = [];
  for (const game of ctx.games.list({ includeUninstalled: true })) {
    const totalMs = (game.playtime && game.playtime.totalMs) || 0;
    const logged = loggedByGame.get(game.id) || 0;
    if (totalMs <= 0 && logged <= 0) continue;
    games.push({
      id: game.id,
      name: game.customName || game.name,
      installed: game.installed !== false,
      totalMs: Math.max(totalMs, logged),
      sessions: (game.playtime && game.playtime.sessions) || 0,
      lastPlayed: (game.playtime && game.playtime.lastPlayed) || null,
      recentMs: recentByGame.get(game.id) || 0,
      // Play time from before the log started (or while the extension was off).
      unloggedMs: Math.max(0, totalMs - logged),
    });
  }
  return { now, days, daysByGame, firstLogged, sessionCount: sessions.length, games };
}

function activate(context) {
  ctx = context;
  ctx.on('session-ended', (game) => {
    try {
      appendSession(game.id, game.session);
    } catch (err) {
      ctx.log.error('Could not record the session:', err);
    }
  });
  ctx.on('game-removed', ({ id }) => {
    try {
      removeGame(id);
    } catch (err) {
      ctx.log.error('Could not remove the game from the log:', err);
    }
  });
  ctx.ipc.handle('stats', () => stats());
}

function deactivate() {
  ctx = null;
  cache = null;
}

module.exports = { activate, deactivate, dayKey };
