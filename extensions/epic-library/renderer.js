// Epic Library, page side: the settings section.
(() => {
  const glm = window.glm;
  const ID = 'epic-library';
  const esc = glm.escapeHtml;
  const REASONS = {
    tests: ['test servers and betas', 'Listed by Epic as games of their own.'],
    software: ['programs', 'Not games.'],
    unknown: ['not known yet', "Epic hasn't stored yet whether these are games. Open its library once, then rescan."],
  };
  const games = n => `${n} game${n === 1 ? '' : 's'}`;
  let root = null;

  function leftOutHTML([key, names]) {
    if (!names.length) return '';
    const [label, why] = REASONS[key];
    return `<details class="store-left-out"><summary>${names.length} left out: ${label}</summary>
      <p class="setting-hint">${why}</p><ul>${names.map(n => `<li>${esc(n)}</li>`).join('')}</ul></details>`;
  }

  function showStatus(status) {
    const box = root && root.querySelector('#epic-library-status');
    if (!box) return;
    if (!status) box.innerHTML = '<p class="setting-hint">Reading Epic\'s list…</p>';
    else if (status.error) box.innerHTML = `<p class="setting-hint error">${esc(status.error)}</p>`;
    else {
      box.innerHTML = `<p class="setting-hint ok">Showing ${games(status.own)} you own, installed or not.</p>
        ${Object.entries(status.leftOut).map(leftOutHTML).join('')}`;
    }
  }

  async function load() {
    const { settings, status } = await glm.invoke(ID, 'get');
    root.querySelector('#epic-library-tests').checked = settings.tests;
    showStatus(status);
  }

  glm.registerSettingsSection({
    id: 'epic-library',
    render(el) {
      root = el;
      el.innerHTML = `
        <div id="epic-library-status"></div>
        <label class="toggle-row"><input type="checkbox" id="epic-library-tests"> Also show test servers and betas</label>
        <p class="setting-hint">The list comes from the Epic Games Launcher's own files on this PC, so a new purchase shows after the launcher has run and you rescan. Covers are downloaded from Epic.</p>`;
      el.addEventListener('change', (e) => {
        if (e.target.id === 'epic-library-tests') glm.invoke(ID, 'set-settings', { tests: e.target.checked }).catch(err => glm.notify(err.message, 'error'));
      });
      load().catch(err => showStatus({ error: err.message }));
    },
    onOpen: () => load().catch(() => {}),
  });
  glm.on(ID, 'status', showStatus);
})();
