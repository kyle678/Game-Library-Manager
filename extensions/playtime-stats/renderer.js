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
  let topMode = 'all'; // 'all' | 'recent' (last 4 weeks) | 'week' (last 7 days) | 'today'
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

  /**
   * The last WEEKS weeks (Monday to Sunday, local time), oldest first:
   * [{ start, ms, byGame: Map<game id, ms> }].
   */
  function weeks(days, daysByGame, now) {
    const monday = new Date(now);
    monday.setHours(0, 0, 0, 0);
    monday.setDate(monday.getDate() - ((monday.getDay() + 6) % 7));
    const result = [];
    for (let i = WEEKS - 1; i >= 0; i--) {
      const start = new Date(monday);
      start.setDate(start.getDate() - i * 7);
      const byGame = new Map();
      const d = new Date(start);
      for (let j = 0; j < 7; j++) {
        const perGame = (daysByGame && daysByGame[dayKey(d)]) || {};
        for (const [id, ms] of Object.entries(perGame)) byGame.set(id, (byGame.get(id) || 0) + ms);
        d.setDate(d.getDate() + 1);
      }
      result.push({ start, ms: sumDays(days, start, 7), byGame });
    }
    return result;
  }

  // ===================================
  // Game colors
  //
  // The chart's most played game wears the app's accent. The rest take the
  // dark-surface categorical hues below in fixed order, minus the one closest
  // to the accent so no two games look alike. A game keeps its color in every
  // bar; games past the top SERIES fold into a gray "Other".
  // ===================================

  const SERIES = 8;
  const OTHER = '__other__';
  const OTHER_COLOR = '#6b6e76';
  const PALETTE = ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23', '#9887ef', '#eb6263'];

  function hexToRgb(hex) {
    let h = String(hex || '').trim().replace('#', '');
    if (h.length === 3) h = h.split('').map(c => c + c).join('');
    if (!/^[0-9a-f]{6}$/i.test(h)) return null;
    return [0, 2, 4].map(i => parseInt(h.slice(i, i + 2), 16) / 255);
  }

  function oklab(hex) {
    const rgb = hexToRgb(hex);
    if (!rgb) return null;
    const [r, g, b] = rgb.map(c => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    const l = Math.cbrt(0.4122214708 * r + 0.5363015887 * g + 0.0514459929 * b);
    const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
    const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
    return [
      0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
      1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
      0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
    ];
  }

  function colorDistance(a, b) {
    const x = oklab(a);
    const y = oklab(b);
    if (!x || !y) return Infinity;
    return Math.hypot(x[0] - y[0], x[1] - y[1], x[2] - y[2]);
  }

  /** The SERIES colors for the chart, most played game first. */
  function seriesColors() {
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim();
    if (!hexToRgb(accent)) return PALETTE.slice(0, SERIES);
    let nearest = 0;
    PALETTE.forEach((c, i) => { if (colorDistance(c, accent) < colorDistance(PALETTE[nearest], accent)) nearest = i; });
    return [accent, ...PALETTE.filter((_, i) => i !== nearest)].slice(0, SERIES);
  }

  /**
   * The games the chart names, most played in the shown weeks first:
   * [{ id, name, color, ms }], with one "Other" entry at the end when needed.
   */
  function chartSeries(list) {
    const totals = new Map();
    for (const w of list) for (const [id, ms] of w.byGame) totals.set(id, (totals.get(id) || 0) + ms);
    const names = new Map(data.games.map(g => [g.id, g.name]));
    const ranked = [...totals.entries()].filter(([, ms]) => ms > 0).sort((a, b) => b[1] - a[1]);
    // A game no longer in the library has no name: it goes to "Other".
    const named = ranked.filter(([id]) => names.has(id));
    const fit = named.length <= SERIES ? SERIES : SERIES - 1; // leave a slot for "Other"
    const colors = seriesColors();
    const series = named.slice(0, fit).map(([id, ms], i) => ({ id, name: names.get(id), color: colors[i], ms }));
    const shown = new Set(series.map(s => s.id));
    const otherMs = ranked.filter(([id]) => !shown.has(id)).reduce((sum, [, ms]) => sum + ms, 0);
    if (otherMs > 0) series.push({ id: OTHER, name: 'Other games', color: OTHER_COLOR, ms: otherMs });
    return series;
  }

  /** One week's time per chart series, in series order: [{ series, ms }]. */
  function weekParts(week, series) {
    const shown = new Set(series.map(s => s.id));
    let other = 0;
    for (const [id, ms] of week.byGame) if (!shown.has(id)) other += ms;
    return series
      .map(s => ({ series: s, ms: s.id === OTHER ? other : (week.byGame.get(s.id) || 0) }))
      .filter(p => p.ms > 0);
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
    const { list, series } = chartWeeks;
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
      const parts = weekParts(w, series);
      const summary = parts.map(p => `${p.series.name} ${formatTime(p.ms)}`).join(', ');
      const tip = beforeLog
        ? `Week of ${weekLabel(w.start)}: before the log started`
        : `Week of ${weekLabel(w.start)}: ${w.ms > 0 ? `${formatTime(w.ms)}${summary ? ` (${summary})` : ''}` : 'nothing played'}${i === list.length - 1 ? ', this week so far' : ''}`;
      // Bottom to top in series order, so the most played game sits on the baseline.
      const segments = parts.map(p => `<div class="pts-seg" data-pts-game="${escapeHtml(p.series.id)}" style="flex-grow:${p.ms};background:${p.series.color}"></div>`).join('');
      return `<div class="pts-col${beforeLog ? ' before-log' : ''}" data-pts-week="${i}" aria-label="${escapeHtml(tip)}" role="img">
        <div class="pts-bar" style="height:${height.toFixed(1)}%">${segments}</div>
        <span class="pts-x">${escapeHtml(label)}</span>
      </div>`;
    }).join('');

    const legend = series.length ? `<ul class="pts-legend">${series.map(s => `
      <li class="pts-legend-item" data-pts-game="${escapeHtml(s.id)}" tabindex="0" title="${escapeHtml(`${s.name}: ${formatTime(s.ms)} in the last ${WEEKS} weeks`)}">
        <span class="pts-swatch" style="background:${s.color}"></span>
        <span class="pts-legend-name">${escapeHtml(s.name)}</span>
        <span class="pts-legend-time">${escapeHtml(formatTime(s.ms))}</span>
      </li>`).join('')}</ul>` : '';

    const rows = list.slice().reverse().map((w) => {
      const parts = weekParts(w, series).sort((a, b) => b.ms - a.ms);
      const games = parts.map(p => `${p.series.name} ${formatTime(p.ms)}`).join(', ');
      return `<tr><td>${escapeHtml(weekLabel(w.start))}</td><td>${w.ms > 0 ? escapeHtml(formatTime(w.ms)) : '—'}</td><td>${escapeHtml(games)}</td></tr>`;
    }).join('');
    return `
      <section class="pts-section">
        <h3>Hours per week</h3>
        <div class="pts-chart">
          <div class="pts-y"><span>${topHours}h</span><span>0</span></div>
          <div class="pts-plot">
            <div class="pts-grid"></div>
            <div class="pts-cols">${columns}</div>
            <div class="pts-tip" hidden></div>
          </div>
        </div>
        ${legend}
        <details class="pts-table-toggle">
          <summary>Show as a table</summary>
          <table class="pts-table"><thead><tr><th>Week of</th><th>Played</th><th>Games</th></tr></thead><tbody>${rows}</tbody></table>
        </details>
      </section>`;
  }

  // ===================================
  // Chart hover: a tooltip per week, and a legend entry lights up its game
  // ===================================

  let chartWeeks = null; // the weeks and series the chart was drawn from

  function showTip(col) {
    const plot = col.closest('.pts-plot');
    const tip = plot && plot.querySelector('.pts-tip');
    if (!tip || !chartWeeks) return;
    const i = Number(col.dataset.ptsWeek);
    const w = chartWeeks.list[i];
    if (!w) return;
    const end = new Date(w.start.getTime() + 6 * DAY_MS);
    const title = `${weekLabel(w.start)} – ${weekLabel(end)}${i === chartWeeks.list.length - 1 ? ' (so far)' : ''}`;
    let body;
    if (col.classList.contains('before-log')) {
      body = '<div class="pts-tip-empty">Before the log started</div>';
    } else if (w.ms <= 0) {
      body = '<div class="pts-tip-empty">Nothing played</div>';
    } else {
      const parts = weekParts(w, chartWeeks.series).sort((a, b) => b.ms - a.ms);
      body = parts.map(p => `<div class="pts-tip-row"><span class="pts-swatch" style="background:${p.series.color}"></span><span class="pts-tip-name">${escapeHtml(p.series.name)}</span><span class="pts-tip-time">${escapeHtml(formatTime(p.ms))}</span></div>`).join('')
        + `<div class="pts-tip-row pts-tip-total"><span></span><span class="pts-tip-name">Total</span><span class="pts-tip-time">${escapeHtml(formatTime(w.ms))}</span></div>`;
    }
    tip.innerHTML = `<div class="pts-tip-title">${escapeHtml(title)}</div>${body}`;
    tip.hidden = false;
    // Beside the column, on whichever side has room.
    const plotBox = plot.getBoundingClientRect();
    const colBox = col.getBoundingClientRect();
    const width = tip.offsetWidth;
    let left = colBox.right - plotBox.left + 8;
    if (left + width > plotBox.width) left = colBox.left - plotBox.left - width - 8;
    tip.style.left = `${Math.max(0, left)}px`;
  }

  function hideTip() {
    const tip = overlay && overlay.body.querySelector('.pts-tip');
    if (tip) tip.hidden = true;
  }

  function focusGame(id) {
    const chart = overlay && overlay.body.querySelector('.pts-chart');
    if (!chart) return;
    chart.classList.toggle('pts-focus', Boolean(id));
    for (const seg of chart.querySelectorAll('.pts-seg')) seg.classList.toggle('on', seg.dataset.ptsGame === id);
    for (const item of overlay.body.querySelectorAll('.pts-legend-item')) item.classList.toggle('on', item.dataset.ptsGame === id);
  }

  /** Each game's logged time over `count` days ending today (local days, sessions counted on the day they started). */
  function perGameDays(count) {
    const today = new Date(data.now);
    today.setHours(0, 0, 0, 0);
    const d = new Date(today);
    d.setDate(d.getDate() - (count - 1));
    const result = new Map();
    for (let i = 0; i < count; i++) {
      const perGame = (data.daysByGame && data.daysByGame[dayKey(d)]) || {};
      for (const [id, ms] of Object.entries(perGame)) result.set(id, (result.get(id) || 0) + ms);
      d.setDate(d.getDate() + 1);
    }
    return result;
  }

  const TOP_MODES = [
    { mode: 'all', label: 'All time', empty: 'No play time yet. Launch a game from the app and it is counted.' },
    { mode: 'recent', label: 'Last 4 weeks', empty: 'Nothing played in the last 4 weeks.' },
    { mode: 'week', label: 'Last 7 days', empty: 'Nothing played in the last 7 days.' },
    { mode: 'today', label: 'Today', empty: 'Nothing played today yet.' },
  ];

  function topHTML() {
    const current = TOP_MODES.find(m => m.mode === topMode) || TOP_MODES[0];
    const days = current.mode === 'today' ? perGameDays(1) : current.mode === 'week' ? perGameDays(7) : null;
    const timeOf = g => (days ? days.get(g.id) || 0 : current.mode === 'recent' ? g.recentMs : g.totalMs);
    const games = data.games.map(g => ({ g, ms: timeOf(g) })).filter(x => x.ms > 0).sort((a, b) => b.ms - a.ms).slice(0, TOP);
    const max = games.length ? games[0].ms : 1;
    const rows = games.map(({ g, ms }) => `
      <li class="pts-game" title="${escapeHtml(`${g.name}: ${formatTime(ms)}${g.sessions ? `, ${g.sessions} session${g.sessions === 1 ? '' : 's'} in all` : ''}`)}">
        <span class="pts-game-name">${escapeHtml(g.name)}${g.installed ? '' : ' <span class="pts-tag">uninstalled</span>'}</span>
        <span class="pts-game-track"><span class="pts-game-bar" style="width:${Math.max(1, (ms / max) * 100).toFixed(1)}%"></span></span>
        <span class="pts-game-time">${escapeHtml(formatTime(ms))}</span>
      </li>`).join('');
    const empty = current.empty;
    const buttons = TOP_MODES.map(m => `<button type="button" class="pts-switch-btn${m.mode === current.mode ? ' active' : ''}" data-pts-top="${m.mode}" aria-pressed="${m.mode === current.mode}">${m.label}</button>`).join('');
    return `
      <section class="pts-section">
        <div class="pts-section-head">
          <h3>Most played</h3>
          <div class="pts-switch" role="group" aria-label="Period">${buttons}</div>
        </div>
        ${rows ? `<ol class="pts-games">${rows}</ol>` : `<p class="setting-hint">${empty}</p>`}
      </section>`;
  }

  function noteHTML() {
    const unlogged = data.games.reduce((sum, g) => sum + g.unloggedMs, 0);
    const since = data.firstLogged
      ? `The weekly chart and the recent periods start on ${new Date(data.firstLogged).toLocaleDateString()}, the first session recorded since this extension was turned on.`
      : 'The weekly chart fills in from the next game you play from the app.';
    const earlier = unlogged >= 60000 ? ` ${formatTime(unlogged)} played before that is counted in the totals only.` : '';
    return `<p class="setting-hint pts-note">${escapeHtml(since + earlier)} Only games started from the app (or its desktop shortcuts) are counted.</p>`;
  }

  function render() {
    if (!overlay) return;
    if (data) {
      const list = weeks(data.days, data.daysByGame, data.now);
      chartWeeks = { list, series: chartSeries(list) };
    }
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
    overlay.body.addEventListener('mouseover', (e) => {
      const col = e.target.closest('.pts-col');
      if (col) showTip(col);
      const item = e.target.closest('.pts-legend-item');
      const seg = e.target.closest('.pts-seg');
      focusGame(item ? item.dataset.ptsGame : seg ? seg.dataset.ptsGame : null);
    });
    overlay.body.addEventListener('mouseleave', () => { hideTip(); focusGame(null); });
    overlay.body.addEventListener('mouseout', (e) => {
      if (!e.relatedTarget || !e.relatedTarget.closest || !e.relatedTarget.closest('.pts-cols')) hideTip();
    });
    overlay.body.addEventListener('focusin', (e) => {
      const item = e.target.closest('.pts-legend-item');
      if (item) focusGame(item.dataset.ptsGame);
    });
    overlay.body.addEventListener('focusout', () => focusGame(null));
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
