// ===================================
// My Extension, page side: a Settings section, a badge on tiles with a note,
// and a right-click menu item to edit the note. Uses only window.glm.
// ===================================
(() => {
  const EXT = 'my-extension'; // your manifest id
  const glm = window.glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);

  let notes = {};

  glm.registerSettingsSection({
    id: EXT,
    title: 'My Extension',
    render(el) {
      el.innerHTML = '<p class="setting-hint">Right-click a game to give it a note. Notes show as a badge on its tile.</p>';
    },
  });

  // The library API (badges, menu items, sort options, filters...) needs app
  // version 1.2.0 or later; check before using it.
  if (glm.has && glm.has('registerTileBadge')) {
    glm.registerTileBadge({
      id: `${EXT}:note`,
      render: game => notes[game.id] || '', // runs for every tile: keep it cheap
    });

    glm.registerGameMenuItem({
      id: `${EXT}:edit-note`,
      label: game => (notes[game.id] ? 'Edit note' : 'Add note'),
      onClick: (game) => {
        const overlay = glm.openOverlay({
          html: `
            <h2>Note for ${glm.escapeHtml(game.displayName)}</h2>
            <input type="text" class="myext-input" maxlength="40" value="${glm.escapeHtml(notes[game.id] || '')}">
            <div class="backup-row"><button class="primary-btn" type="button">Save</button></div>`,
        });
        const input = overlay.body.querySelector('.myext-input');
        input.focus();
        overlay.body.querySelector('button').addEventListener('click', async () => {
          try {
            notes = await call('set-note', game.id, input.value);
            glm.refreshLibrary(); // re-render the badges
          } catch (err) {
            glm.notify('Could not save the note', 'error');
          }
          overlay.close();
        });
      },
    });
  }

  call('get-notes')
    .then((saved) => {
      notes = saved;
      if (glm.has && glm.has('refreshLibrary')) glm.refreshLibrary();
    })
    .catch(err => console.error(`[ext:${EXT}] Could not load notes:`, err));
})();
