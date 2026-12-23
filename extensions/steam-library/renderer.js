// Steam Library, page side: the settings section.
(() => {
  const glm = window.glm;
  const ID = 'steam-library';
  const esc = glm.escapeHtml;
  const REASONS = {
    family: ['from your Steam family', "Shared with you by family members; you don't own them yourself."],
    tests: ['test servers and betas', 'Listed by Steam as games of their own.'],
    software: ['programs', 'Not games.'],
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
    const box = root && root.querySelector('#steam-library-status');
    if (!box) return;
    if (!status) box.innerHTML = '<p class="setting-hint">Reading Steam\'s list…</p>';
    else if (status.error) box.innerHTML = `<p class="setting-hint error">${esc(status.error)}</p>`;
    else {
      box.innerHTML = `<p class="setting-hint ok">Showing ${games(status.own)} of your own${status.family ? ` and ${status.family} from your Steam family` : ''}, installed or not.</p>
        ${Object.entries(status.leftOut).map(leftOutHTML).join('')}`;
    }
  }

  async function load() {
    const { settings, status } = await glm.invoke(ID, 'get');
    root.querySelector('#steam-library-family').checked = settings.family;
    root.querySelector('#steam-library-tests').checked = settings.tests;
    showStatus(status);
  }

  glm.registerSettingsSection({
    id: 'steam-library',
    render(el) {
      root = el;
      el.innerHTML = `
        <div id="steam-library-status"></div>
        <label class="toggle-row"><input type="checkbox" id="steam-library-family"> Also show my Steam family's games</label>
        <label class="toggle-row"><input type="checkbox" id="steam-library-tests"> Also show test servers and betas</label>
        <p class="setting-hint">The list comes from Steam's own files on this PC, so a new purchase shows after Steam has run and you rescan. Missing covers are downloaded from Steam.</p>`;
      el.addEventListener('change', (e) => {
        const key = { 'steam-library-family': 'family', 'steam-library-tests': 'tests' }[e.target.id];
        if (key) glm.invoke(ID, 'set-settings', { [key]: e.target.checked }).catch(err => glm.notify(err.message, 'error'));
      });
      load().catch(err => showStatus({ error: err.message }));
    },
    onOpen: () => load().catch(() => {}),
  });
  glm.on(ID, 'status', showStatus);
})();
