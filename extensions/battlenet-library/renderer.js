// Battle.net Library, page side: the settings section.
(() => {
  const glm = window.glm;
  const ID = 'battlenet-library';
  const esc = glm.escapeHtml;
  let root = null;

  function showStatus(status) {
    const box = root && root.querySelector('#battlenet-library-status');
    if (!box) return;
    if (!status) box.innerHTML = '<p class="setting-hint">Reading Battle.net\'s list…</p>';
    else if (status.error) box.innerHTML = `<p class="setting-hint error">${esc(status.error)}</p>`;
    else {
      box.innerHTML = `<p class="setting-hint ok">Showing ${status.own} game${status.own === 1 ? '' : 's'} on your account, installed or not.</p>
        ${status.free.length ? `<p class="setting-hint">Free to play: ${status.free.map(esc).join(', ')}.</p>` : ''}`;
    }
  }

  async function load() {
    const { settings, status } = await glm.invoke(ID, 'get');
    root.querySelector('#battlenet-library-free').checked = settings.free;
    showStatus(status);
  }

  glm.registerSettingsSection({
    id: 'battlenet-library',
    render(el) {
      root = el;
      el.innerHTML = `
        <div id="battlenet-library-status"></div>
        <label class="toggle-row"><input type="checkbox" id="battlenet-library-free"> Also show free games you've played</label>
        <p class="setting-hint">The list comes from Battle.net's own files on this PC, so a new purchase shows after Battle.net has run and you rescan. Installing opens the game's page in Battle.net, where you press Install.</p>`;
      el.addEventListener('change', (e) => {
        if (e.target.id === 'battlenet-library-free') glm.invoke(ID, 'set-settings', { free: e.target.checked }).catch(err => glm.notify(err.message, 'error'));
      });
      load().catch(err => showStatus({ error: err.message }));
    },
    onOpen: () => load().catch(() => {}),
  });
  glm.on(ID, 'status', showStatus);
})();
