// EA Library, page side: the settings section.
(() => {
  const glm = window.glm;
  const ID = 'ea-library';
  let root = null;

  function showStatus(status) {
    const box = root && root.querySelector('#ea-library-status');
    if (!box) return;
    if (!status) box.innerHTML = '<p class="setting-hint">Reading the EA app\'s list…</p>';
    else if (status.error) box.innerHTML = `<p class="setting-hint error">${glm.escapeHtml(status.error)}</p>`;
    else box.innerHTML = `<p class="setting-hint ok">Showing ${status.own} game${status.own === 1 ? '' : 's'} you own, installed or not.</p>`;
  }

  const load = () => glm.invoke(ID, 'get').then(({ status }) => showStatus(status));

  glm.registerSettingsSection({
    id: 'ea-library',
    render(el) {
      root = el;
      el.innerHTML = `
        <div id="ea-library-status"></div>
        <p class="setting-hint">The list comes from the EA app's own log on this PC, so a new purchase shows after the EA app has run and you rescan. Names and covers come from EA's public catalog.</p>`;
      load().catch(err => showStatus({ error: err.message }));
    },
    onOpen: () => load().catch(() => {}),
  });
  glm.on(ID, 'status', showStatus);
})();
