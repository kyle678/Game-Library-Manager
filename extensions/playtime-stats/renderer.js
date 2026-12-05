// ===================================
// Play Time Stats, page side: the stats page (glm.openOverlay), opened from a
// toolbar button and from its Settings section. Plain HTML and CSS: totals,
// a bar chart of hours per week (with a table view) and the most played games.
// The numbers come from main.js.
// ===================================
(() => {
  const EXT = 'playtime-stats';
  const glm = window.glm;
  const { escapeHtml } = glm;
  const has = name => Boolean(glm.has && glm.has(name));
  const DAY_MS = 24 * 60 * 60 * 1000;
  const WEEKS = 26;
  const TOP = 10;

  let overlay = null;
  let topMode = 'all'; // 'all' | 'recent'
  let data = null;

  // ===================================
  // Numbers
  // ===================================

  function formatTime(ms) {
    const mins = Math.round(ms / 60000);
    if (mins < 60) return `${mins}m`;
    const hours = Math.floor(mins / 60);
    if (hours >= 100) return `${hours.toLocaleString()}h`;
    return `${hours}h ${mins % 60}m`;
  }

  function dayKey(date) {
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  }

  function sumDays(days, start, count) {
    let total = 0;
    const d = new Date(start);
    for (let i = 0; i < count; i++) {
      total += days[dayKey(d)] || 0;
      d.setDate(d.getDate() + 1);
    }
    return total;
  }

  /** The last WEEKS weeks (Monday to Sunday, local time), oldest first: [{ start, ms }]. */
  function weeks(days, now) {
    const monday = new Date(now);
    monday.setHours(0, 0, 0, 0);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    const result = [];
    for (let i = WEEKS - 1; i >= 0; i--) {
      const start = new Date(monday);
      start.setDate(start.getDate() - i * 7);
      result.push({ start, ms: sumDays(days, start, 7) });
    }
    return result;
  }

  // ===================================
  // Rendering
  // ===================================

  function tile(value, label, hint = '') {
    return `<div class="pts-tile"${hint ? ` title="${escapeHtml(hint)}"` : ''}>
      <div class="pts-tile-value">${escapeHtml(value)}</div>
      <div class="pts-tile-label">${escapeHtml(label)}</div>
    </div>`;
  }

  function tilesHTML() {
    const { days, now, games } = data;
    const today = new Date(now);
    today.setHours(0, 0, 0, 0);
    const back = n => new Date(today.getTime() - (n - 1) * DAY_MS);
    const total = games.reduce((sum, g) => sum + g.totalMs, 0);
    const played = games.filter(g => g.totalMs > 0).length;
    return `<div class="pts-tiles">
      ${tile(formatTime(total), 'Total play time', 'All games, including uninstalled ones')}
      ${tile(formatTime(sumDays(days, back(7), 7)), 'Last 7 days')}
      ${tile(formatTime(sumDays(days, back(30), 30)), 'Last 30 days')}
      ${tile(String(played), played === 1 ? 'Game played' : 'Games played')}
    </div>`;
  }

  function weekLabel(start) {
    return start.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }

  function chartHTML() {
    const list = weeks(data.days, data.now);
    const max = Math.max(...list.map(w => w.ms));
    const logStart = data.firstLogged ? new Date(data.firstLogged) : null;
    if (logStart) logStart.setHours(0, 0, 0, 0);
    // A round top for the axis: whole hours.
    const topHours = Math.max(1, Math.ceil(max / 3600000));
    const topMs = topHours * 3600000;

    let lastMonth = -1;
    const columns = list.map((w, i) => {
      const end = new Date(w.start.getTime() + 6 * DAY_MS);
      const beforeLog = !logStart || end < logStart;
      const height = w.ms > 0 ? Math.max(2, (w.ms / topMs) * 100) : 0;
      const month = w.start.getMonth();
      const label = month !== lastMonth ? w.start.toLocaleDateString(undefined, { month: 'short' }) : '';
      lastMonth = month;
      const tip = beforeLog
        ? `Week of ${weekLabel(w.start)}: before the log started`
        : `Week of ${weekLabel(w.start)}: ${w.ms > 0 ? formatTime(w.ms) : 'nothing played'}${i === list.length - 1 ? ' (this week so far)' : ''}`;
      return `<div class="pts-col${beforeLog ? ' before-log' : ''}" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}" role="img">
        <div class="pts-bar" style="height:${height.toFixed(1)}%"></div>
        <span class="pts-x">${escapeHtml(label)}</span>
      </div>`;
    }).join('');

    const rows = list.slice().reverse().map(w => `<tr><td>${escapeHtml(weekLabel(w.start))}</td><td>${w.ms > 0 ? escapeHtml(formatTime(w.ms)) : '—'}</td></tr>`).join('');
    return `
      <section class="pts-section">
        <h3>Hours per week</h3>
        <div class="pts-chart">
          <div class="pts-y"><span>${topHours}h</span><span>0</span></div>
          <div class="pts-plot">
            <div class="pts-grid"></div>
            <div class="pts-cols">${columns}</div>
          </div>
        </div>
        <details class="pts-table-toggle">
          <summary>Show as a table</summary>
          <table class="pts-table"><thead><tr><th>Week of</th><th>Played</th></tr></thead><tbody>${rows}</tbody></table>
        </details>
      </section>`;
  }

  function topHTML() {
    const key = topMode === 'all' ? 'totalMs' : 'recentMs';
    const games = data.games.filter(g => g[key] > 0).sort((a, b) => b[key] - a[key]).slice(0, TOP);
    const max = games.length ? games[0][key] : 1;
    const rows = games.map(g => `
      <li class="pts-game" title="${escapeHtml(`${g.name}: ${formatTime(g[key])}${g.sessions ? `, ${g.sessions} session${g.sessions === 1 ? '' : 's'} in all` : ''}`)}">
        <span class="pts-game-name">${escapeHtml(g.name)}${g.installed ? '' : ' <span class="pts-tag">uninstalled</span>'}</span>
        <span class="pts-game-track"><span class="pts-game-bar" style="width:${Math.max(1, (g[key] / max) * 100).toFixed(1)}%"></span></span>
        <span class="pts-game-time">${escapeHtml(formatTime(g[key]))}</span>
      </li>`).join('');
    const empty = topMode === 'all'
      ? 'No play time yet. Launch a game from the app and it is counted.'
      : 'Nothing played in the last 4 weeks.';
    return `
      <section class="pts-section">
        <div class="pts-section-head">
          <h3>Most played</h3>
          <div class="pts-switch" role="group" aria-label="Period">
            <button type="button" class="pts-switch-btn${topMode === 'all' ? ' active' : ''}" data-pts-top="all" aria-pressed="${topMode === 'all'}">All time</button>
            <button type="button" class="pts-switch-btn${topMode === 'recent' ? ' active' : ''}" data-pts-top="recent" aria-pressed="${topMode === 'recent'}">Last 4 weeks</button>
          </div>
        </div>
        ${rows ? `<ol class="pts-games">${rows}</ol>` : `<p class="setting-hint">${empty}</p>`}
      </section>`;
  }

  function noteHTML() {
    const unlogged = data.games.reduce((sum, g) => sum + g.unloggedMs, 0);
    const since = data.firstLogged
      ? `The weekly chart and "last 4 weeks" start on ${new Date(data.firstLogged).toLocaleDateString()}, the first session recorded since this extension was turned on.`
      : 'The weekly chart fills in from the next game you play from the app.';
    const earlier = unlogged >= 60000 ? ` ${formatTime(unlogged)} played before that is counted in the totals only.` : '';
    return `<p class="setting-hint pts-note">${escapeHtml(since + earlier)} Only games started from the app (or its desktop shortcuts) are counted.</p>`;
  }

  function render() {
    if (!overlay) return;
    overlay.body.innerHTML = data
      ? `<h2>Play Time</h2>${tilesHTML()}${chartHTML()}${topHTML()}${noteHTML()}`
      : '<h2>Play Time</h2><p class="setting-hint">Loading…</p>';
  }

  async function openStats() {
    if (overlay) return;
    overlay = glm.openOverlay({ className: 'pts-modal', onClose: () => { overlay = null; } });
    overlay.body.addEventListener('click', (e) => {
      const button = e.target.closest('[data-pts-top]');
      if (!button) return;
      topMode = button.dataset.ptsTop;
      render();
    });
    render();
    try {
      data = await glm.invoke(EXT, 'stats');
    } catch (err) {
      console.error(`[ext:${EXT}] Could not load the stats:`, err);
      if (overlay) overlay.body.innerHTML = '<h2>Play Time</h2><p class="setting-hint error">Could not load the stats.</p>';
      return;
    }
    render();
  }

  // ===================================
  // Registration
  // ===================================

  glm.registerSettingsSection({
    id: EXT,
    title: 'Play Time Stats',
    render(el) {
      el.innerHTML = `
        <div class="backup-row"><button type="button" class="secondary-btn" id="ptsOpen">Open play time stats</button></div>
        <p class="setting-hint">Totals, your most played games and hours per week. Also opened with the ◔ button above the library.</p>`;
      el.querySelector('#ptsOpen').addEventListener('click', openStats);
    },
  });

  if (has('registerToolbarButton')) {
    glm.registerToolbarButton({ id: `${EXT}:open`, title: 'Play time stats', icon: '◔', onClick: openStats });
  }

  // Refresh an open stats page when a session ends (play time changes).
  if (has('onGamesChanged')) {
    let timer = null;
    glm.onGamesChanged(() => {
      if (!overlay || !data) return;
      clearTimeout(timer);
      timer = setTimeout(() => {
        glm.invoke(EXT, 'stats').then((next) => { data = next; render(); }).catch(() => {});
      }, 1000);
    });
  }
})();
