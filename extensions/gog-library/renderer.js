// GOG Library, page side: the settings section.
(() => {
  const glm = window.glm;
  const ID = 'gog-library';
  let root = null;

  function showStatus(status) {
    const box = root && root.querySelector('#gog-library-status');
    if (!box) return;
    if (!status) box.innerHTML = '<p class="setting-hint">Reading GOG Galaxy\'s list…</p>';
    else if (status.error) box.innerHTML = `<p class="setting-hint error">${glm.escapeHtml(status.error)}</p>`;
    else box.innerHTML = `<p class="setting-hint ok">Showing ${status.own} game${status.own === 1 ? '' : 's'} you own, installed or not.</p>`;
  }

  const load = () => glm.invoke(ID, 'get').then(({ status }) => showStatus(status));

  glm.registerSettingsSection({
    id: 'gog-library',
    render(el) {
      root = el;
      el.innerHTML = `
        <div id="gog-library-status"></div>
        <p class="setting-hint">The list comes from GOG Galaxy's own database on this PC, so a new purchase shows after Galaxy has run and you rescan. Covers come from GOG's own image server.</p>`;
      load().catch(err => showStatus({ error: err.message }));
    },
    onOpen: () => load().catch(() => {}),
  });
  glm.on(ID, 'status', showStatus);
})();
