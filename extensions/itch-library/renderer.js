// itch.io Library, page side: the settings section.
(() => {
  const glm = window.glm;
  const ID = 'itch-library';
  let root = null;

  function showStatus(status) {
    const box = root && root.querySelector('#itch-library-status');
    if (!box) return;
    if (!status) box.innerHTML = '<p class="setting-hint">Reading the itch app\'s list…</p>';
    else if (status.error) box.innerHTML = `<p class="setting-hint error">${glm.escapeHtml(status.error)}</p>`;
    else box.innerHTML = `<p class="setting-hint ok">Showing ${status.own} game${status.own === 1 ? '' : 's'} you own, installed or not.</p>`;
  }

  const load = () => glm.invoke(ID, 'get').then(({ status }) => showStatus(status));

  glm.registerSettingsSection({
    id: 'itch-library',
    render(el) {
      root = el;
      el.innerHTML = `
        <div id="itch-library-status"></div>
        <p class="setting-hint">The list comes from the itch app's own database on this PC, so a new purchase shows after the itch app has run and you rescan. Covers come from itch's own image server.</p>`;
      load().catch(err => showStatus({ error: err.message }));
    },
    onOpen: () => load().catch(() => {}),
  });
  glm.on(ID, 'status', showStatus);
})();
