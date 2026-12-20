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

/** The local midnight after a time. */
function nextMidnight(ms) {
  const d = new Date(ms);
  d.setHours(24, 0, 0, 0);
  return d.getTime();
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * Everything the stats page shows. A session that runs past midnight counts
 * on each day for the time played on it. Games that aren't installed are
 * included. lastHours: the last 24 hours, by the hour (the current hour last,
 * so far), each with the time each game was played in it.
 */
function stats() {
  const now = Date.now();
  const sessions = readLog();
  const days = {};
  const daysByGame = {}; // { 'YYYY-MM-DD': { <game id>: ms } }, for the per-game chart
  const loggedByGame = new Map();
  let firstLogged = null;
  const thisHour = new Date(now).setMinutes(0, 0, 0);
  const lastHours = [];
  for (let i = 23; i >= 0; i--) lastHours.push({ start: thisHour - i * HOUR_MS, byGame: {} });
  for (const { g, s, d } of sessions) {
    const end = s + d;
    for (let at = s; at < end;) { // one piece per local day
      const until = Math.min(end, nextMidnight(at));
      const key = dayKey(at);
      days[key] = (days[key] || 0) + (until - at);
      const perGame = daysByGame[key] || (daysByGame[key] = {});
      perGame[g] = (perGame[g] || 0) + (until - at);
      at = until;
    }
    // The last 24 hours, hour by hour.
    for (const hour of lastHours) {
      const overlap = Math.min(end, hour.start + HOUR_MS) - Math.max(s, hour.start);
      if (overlap > 0) hour.byGame[g] = (hour.byGame[g] || 0) + overlap;
    }
    loggedByGame.set(g, (loggedByGame.get(g) || 0) + d);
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
      // Play time from before the log started (or while the extension was off).
      unloggedMs: Math.max(0, totalMs - logged),
    });
  }
  return { now, days, daysByGame, lastHours, firstLogged, sessionCount: sessions.length, games };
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
