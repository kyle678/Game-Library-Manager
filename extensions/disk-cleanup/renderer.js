// ===================================
// Disk Cleanup Helper, page side: a Settings section with a summary, and a
// list (glm.openOverlay) of big games not played for a while, with how old
// and how big they are and an "Open folder" button. Nothing is ever deleted.
// ===================================
(() => {
  const EXT = 'disk-cleanup';
  const glm = window.glm;
  const { escapeHtml } = glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);
  const MONTHS = [1, 3, 6, 12, 24];
  const SIZES = [1, 5, 10, 20, 50];

  let summaryEl = null;
  let overlay = null;

  function formatSize(bytes) {
    const gb = bytes / 1024 ** 3;
    return gb >= 100 ? `${Math.round(gb)} GB` : `${gb.toFixed(1)} GB`;
  }

  function formatAge(days) {
    if (days < 60) return `${days} days`;
    const months = Math.round(days / 30.4);
    if (months < 24) return `${months} months`;
    return `${(days / 365).toFixed(1).replace(/\.0$/, '')} years`;
  }

  function monthsLabel(n) {
    return n === 1 ? '1 month' : n < 12 ? `${n} months` : n === 12 ? '1 year' : `${n / 12} years`;
  }

  function summaryText(result) {
    const { games, totalSize, settings } = result;
    if (games.length === 0) {
      return `No installed game of ${settings.minGB} GB or more has gone unplayed for ${monthsLabel(settings.months)}.`;
    }
    return `${games.length} game${games.length === 1 ? '' : 's'} of ${settings.minGB} GB or more, ${formatSize(totalSize)} in all, not played for ${monthsLabel(settings.months)} or longer.`;
  }

  // ===================================
  // The list
  // ===================================

  function rowHTML(game) {
    const when = game.lastPlayed
      ? `Last played ${escapeHtml(new Date(game.lastPlayed).toLocaleDateString())} (${escapeHtml(formatAge(game.days))} ago)`
      : `Never played · installed ${escapeHtml(new Date(game.installedAt).toLocaleDateString())} (${escapeHtml(formatAge(game.days))} ago)`;
    return `
      <li class="dc-row">
        <div class="dc-main">
          <div class="dc-name">${escapeHtml(game.name)}${game.source === 'steam' ? ' <span class="dc-tag">Steam</span>' : ''}</div>
          <div class="dc-when">${when}</div>
        </div>
        <div class="dc-size">${escapeHtml(formatSize(game.size))}</div>
        <button type="button" class="action-btn secondary small dc-open" data-dc-open="${escapeHtml(game.id)}" title="${escapeHtml(game.id)}">Open folder</button>
      </li>`;
  }

  function selectHTML(id, values, current, label) {
    return `<select id="${id}">${values.map(v => `<option value="${v}"${v === current ? ' selected' : ''}>${escapeHtml(label(v))}</option>`).join('')}</select>`;
  }

  function renderList(result) {
    if (!overlay) return;
    const { settings, games, unmeasured } = result;
    overlay.body.innerHTML = `
      <h2>Disk Cleanup</h2>
      <div class="dc-controls">
        <label for="dcMonths">Not played for</label>
        ${selectHTML('dcMonths', MONTHS, settings.months, monthsLabel)}
        <label for="dcSize">and at least</label>
        ${selectHTML('dcSize', SIZES, settings.minGB, v => `${v} GB`)}
      </div>
      <p class="setting-hint">${escapeHtml(summaryText(result))} Biggest and longest unplayed first. Open a folder to check it, then uninstall from the game's panel if you want to: nothing is deleted from here.</p>
      ${games.length ? `<ol class="dc-list">${games.map(rowHTML).join('')}</ol>` : ''}
      ${unmeasured ? `<p class="setting-hint">${unmeasured} game${unmeasured === 1 ? ' is' : 's are'} still being measured and ${unmeasured === 1 ? "isn't" : "aren't"} listed yet.</p>` : ''}`;
  }

  async function refresh() {
    let result;
    try {
      result = await call('list');
    } catch (err) {
      console.error(`[ext:${EXT}] Could not list games:`, err);
      if (overlay) overlay.body.innerHTML = '<h2>Disk Cleanup</h2><p class="setting-hint error">Could not list your games.</p>';
      return;
    }
    renderList(result);
    if (summaryEl) summaryEl.textContent = summaryText(result);
  }

  async function changeSetting(patch) {
    try {
      await call('set-settings', patch);
    } catch (err) {
      glm.notify('Could not save the setting', 'error');
    }
    refresh();
  }

  function openList() {
    if (overlay) return;
    overlay = glm.openOverlay({ className: 'dc-modal', html: '<h2>Disk Cleanup</h2><p class="setting-hint">Looking at your games…</p>', onClose: () => { overlay = null; } });
    overlay.body.addEventListener('change', (e) => {
      if (e.target.id === 'dcMonths') changeSetting({ months: Number(e.target.value) });
      if (e.target.id === 'dcSize') changeSetting({ minGB: Number(e.target.value) });
    });
    overlay.body.addEventListener('click', (e) => {
      const button = e.target.closest('[data-dc-open]');
      if (!button) return;
      call('open-folder', button.dataset.dcOpen).catch(err => glm.notify(`Could not open the folder: ${err.message}`, 'error'));
    });
    refresh();
  }

  glm.registerSettingsSection({
    id: EXT,
    title: 'Disk Cleanup',
    render(el) {
      el.innerHTML = `
        <p class="setting-hint" id="dcSummary"></p>
        <div class="backup-row"><button type="button" class="secondary-btn" id="dcShow">Show games to clean up…</button></div>`;
      summaryEl = el.querySelector('#dcSummary');
      el.querySelector('#dcShow').addEventListener('click', openList);
    },
    onOpen() {
      call('list').then((result) => { if (summaryEl) summaryEl.textContent = summaryText(result); }).catch(() => {});
    },
  });
})();
