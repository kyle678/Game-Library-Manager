// ===================================
// Mod Manager, page side: a "Mods" section in an installed game's panel (and
// the same list in an overlay from the game's right-click menu), and a Settings
// section. The files are handled by main.js.
// ===================================
(() => {
  const EXT = 'mod-manager';
  const glm = window.glm;
  const { escapeHtml } = glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);
  const has = name => Boolean(glm.has && glm.has(name));
  const errorText = err => String((err && err.message) || err).replace(/^Error invoking remote method[^:]*: (Error: )?/, '');

  const views = new Map();     // game id -> what main.js returned for it
  const working = new Map();   // game id -> text shown while an operation runs
  const notices = new Map();   // game id -> { text, tone } after an operation
  const confirmRemove = new Set(); // mod ids whose Remove button was clicked once
  let counts = {};             // game id -> { mods, enabled }
  let overlay = null;          // { gameId, overlay } while the overlay is open
  let settingsEl = null;
  const AUTO = '__auto'; // "Play modded with": the loader found in the game folder

  function formatBytes(bytes) {
    if (!bytes) return '0 B';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    const i = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    return `${(bytes / 1024 ** i).toFixed(i ? 1 : 0)} ${units[i]}`;
  }

  // ===================================
  // Loading and running operations
  // ===================================

  function redraw(gameId) {
    if (glm.currentGameId() === gameId) glm.refreshGameDetail();
    if (overlay && overlay.gameId === gameId) overlay.body.innerHTML = listHTML(gameId, true);
  }

  async function load(gameId) {
    try {
      views.set(gameId, await call('list', gameId));
    } catch (err) {
      notices.set(gameId, { text: `Could not read the mods: ${errorText(err)}`, tone: 'error' });
    }
    redraw(gameId);
  }

  async function refreshCounts() {
    try { counts = await call('counts'); } catch { counts = {}; }
  }

  /** Run an operation on a game's mods, show "working" while it runs and what came of it after. */
  async function run(gameId, label, channel, ...args) {
    if (working.has(gameId)) return;
    working.set(gameId, label);
    notices.delete(gameId);
    redraw(gameId);
    try {
      const result = await call(channel, gameId, ...args);
      if (result) {
        views.set(gameId, result);
        const parts = [];
        if (result.problems && result.problems.length) {
          parts.push(`${result.problems.length} file${result.problems.length === 1 ? '' : 's'} could not be changed: ${result.problems.slice(0, 3).join('; ')}${result.problems.length > 3 ? '…' : ''}`);
        }
        if (result.kept && result.kept.length) {
          parts.push(`${result.kept.length} modded file${result.kept.length === 1 ? ' was' : 's were'} changed since (a game update?) and left as they are: ${result.kept.slice(0, 3).join(', ')}${result.kept.length > 3 ? '…' : ''}. Their backups were set aside in the mod store's backups\\…\\_kept folder.`);
        }
        if (parts.length) notices.set(gameId, { text: parts.join(' '), tone: 'error' });
      }
    } catch (err) {
      notices.set(gameId, { text: errorText(err), tone: 'error' });
    } finally {
      working.delete(gameId);
    }
    await refreshCounts();
    redraw(gameId);
    fillSettings();
  }

  // ===================================
  // The list
  // ===================================

  function modHTML(mod, i, total, busy) {
    const dis = busy ? ' disabled' : '';
    const where = mod.target ? `game folder\\${mod.target}` : 'the game folder';
    const top = mod.top.length
      ? mod.top.map(escapeHtml).join(', ') + (mod.topCount > mod.top.length ? `, … (${mod.topCount} items)` : '')
      : 'nothing';
    const canUnwrap = mod.unwrap;
    const removing = confirmRemove.has(mod.id);
    return `
      <li class="mm-mod${mod.enabled ? ' is-on' : ''}" data-mm-mod="${escapeHtml(mod.id)}">
        <div class="mm-mod-head">
          <label class="mm-toggle" title="${mod.enabled ? 'Turn off: take its files out and put the originals back' : 'Turn on: copy its files into the game folder'}">
            <input type="checkbox" data-mm-enabled${mod.enabled ? ' checked' : ''}${dis}>
          </label>
          <input type="text" class="mm-name" data-mm-name value="${escapeHtml(mod.name)}" maxlength="80" aria-label="Mod name"${dis}>
          <span class="mm-meta">${mod.files} file${mod.files === 1 ? '' : 's'} · ${formatBytes(mod.bytes)}</span>
          <button type="button" class="mm-icon-btn" data-mm-act="up" title="Move up (lower mods win)"${i === 0 || busy ? ' disabled' : ''}>↑</button>
          <button type="button" class="mm-icon-btn" data-mm-act="down" title="Move down (lower mods win)"${i === total - 1 || busy ? ' disabled' : ''}>↓</button>
        </div>
        <div class="mm-mod-body">
          <label class="mm-target">Goes into
            <span class="mm-target-root">game folder\\</span>
            <input type="text" data-mm-target value="${escapeHtml(mod.target)}" placeholder="(the game folder itself)" maxlength="200"
              title="A subfolder of the game folder, like BepInEx\\plugins" aria-label="Subfolder"${dis}>
          </label>
          <p class="setting-hint mm-top">Contains: ${top}${mod.enabled ? ` · in ${escapeHtml(where)}: ${mod.deployed} file${mod.deployed === 1 ? '' : 's'}` : ''}</p>
          <div class="mm-actions">
            ${canUnwrap ? `<button type="button" class="link-btn" data-mm-act="unwrap" title="Use what's inside ${escapeHtml(mod.top[0])} as the mod's top"${dis}>Unwrap ${escapeHtml(mod.top[0])}</button>` : ''}
            <button type="button" class="link-btn" data-mm-act="open"${dis}>Open mod's files</button>
            <button type="button" class="link-btn mm-remove${removing ? ' is-confirming' : ''}" data-mm-act="remove"${dis}>${removing ? 'Click again to remove' : 'Remove'}</button>
          </div>
        </div>
      </li>`;
  }

  const exeLabel = (view, exe) => (exe.toLowerCase().startsWith(`${view.gamePath.toLowerCase()}\\`) ? exe.slice(view.gamePath.length + 1) : exe);

  /** "Play modded with": which of the game's exes the Play modded button starts. */
  function playRowHTML(view, dis) {
    const selected = !view.playChosen ? AUTO : (view.play || '');
    const auto = view.playSuggested ? `Found: ${exeLabel(view, view.playSuggested)}` : 'Found: none';
    const options = [
      [AUTO, auto],
      ['', 'No Play modded button'],
      ...view.executables.map(exe => [exe, exeLabel(view, exe)]),
    ].map(([value, label]) => `<option value="${escapeHtml(value)}"${value === selected ? ' selected' : ''}>${escapeHtml(label)}</option>`).join('');
    return `
        <div class="mm-play">
          <label class="mm-play-label">Play modded with
            <select data-mm-play-exe${dis}>${options}</select></label>
          ${view.play && glm.has && !glm.has('registerLaunchAction') ? `<button type="button" class="mm-add-btn" data-mm-play${dis}>▶ Play modded</button>` : ''}
        </div>
        <p class="setting-hint mm-play-hint">${view.play
          ? 'A separate ▶ Play modded button under Launch starts this. The Launch button keeps starting the game as before.'
          : 'Pick the game\'s mod loader (for example StardewModdingAPI.exe) to get a ▶ Play modded button beside Launch.'}</p>`;
  }

  async function setPlayExe(gameId, exe) {
    try {
      views.set(gameId, await call('set-play-exe', gameId, exe));
    } catch (err) {
      notices.set(gameId, { text: errorText(err), tone: 'error' });
    }
    await refreshCounts();
    redraw(gameId);
  }

  async function playModded(gameId) {
    const game = glm.getGame(gameId);
    try {
      await call('play', gameId);
      glm.notify(`Starting ${game ? game.displayName || game.name : 'the game'} with mods…`, 'success');
    } catch (err) {
      glm.notify(errorText(err), 'error');
    }
  }

  function listHTML(gameId, inOverlay = false) {
    const view = views.get(gameId);
    const game = glm.getGame(gameId);
    const busy = working.has(gameId);
    const notice = notices.get(gameId);
    const head = inOverlay && game ? `<h2>Mods</h2><p class="setting-hint">${escapeHtml(game.displayName || game.name)}</p>` : '';
    if (!view) return `${head}<div class="mm-section"><p class="setting-hint">Loading…</p></div>`;
    const dis = busy ? ' disabled' : '';
    const mods = view.mods;
    return `${head}
      <div class="mm-section" data-mm-game="${escapeHtml(gameId)}">
        ${playRowHTML(view, dis)}
        <div class="mm-add">
          <span class="mm-add-label">Add a mod:</span>
          <button type="button" class="mm-add-btn" data-mm-add="folder"${dis}>Folder…</button>
          <button type="button" class="mm-add-btn" data-mm-add="files"${dis}>Files…</button>
          <button type="button" class="mm-add-btn" data-mm-add="zip"${dis}>.zip…</button>
        </div>
        ${busy ? `<p class="setting-hint mm-working">${escapeHtml(working.get(gameId))}</p>` : ''}
        ${notice ? `<p class="setting-hint ${notice.tone === 'error' ? 'error' : 'ok'} mm-notice">${escapeHtml(notice.text)}</p>` : ''}
        ${view.playing ? '<p class="setting-hint">The game is running: turning mods on or off waits until it is closed.</p>' : ''}
        ${mods.length ? `<ol class="mm-list">${mods.map((m, i) => modHTML(m, i, mods.length, busy)).join('')}</ol>`
          : '<p class="setting-hint">No mods yet. A mod is copied into the mod store when you add it; the game folder only changes when you turn it on.</p>'}
        ${mods.length > 1 ? '<p class="setting-hint">When two mods that are on have the same file, the lower one wins.</p>' : ''}
        <p class="setting-hint">Turning a mod on copies its files into the game folder and backs up any file it replaces. Turning it off takes them out and puts the originals back.</p>
      </div>`;
  }

  function modIdOf(target) {
    const row = target.closest('[data-mm-mod]');
    return row ? row.dataset.mmMod : null;
  }

  function onClick(e, gameId) {
    if (e.target.closest('[data-mm-play]')) {
      playModded(gameId);
      return;
    }
    const add = e.target.closest('[data-mm-add]');
    if (add) {
      run(gameId, 'Copying the mod into the mod store…', 'add', add.dataset.mmAdd);
      return;
    }
    const act = e.target.closest('[data-mm-act]');
    if (!act) return;
    const modId = modIdOf(act);
    if (!modId) return;
    const action = act.dataset.mmAct;
    if (action !== 'remove' && confirmRemove.delete(modId)) redraw(gameId);
    switch (action) {
      case 'up':
      case 'down':
        run(gameId, 'Changing the order…', 'move', modId, action === 'up' ? -1 : 1);
        break;
      case 'unwrap':
        run(gameId, 'Unwrapping…', 'unwrap', modId);
        break;
      case 'open':
        call('open-mod', gameId, modId).catch(err => glm.notify(`Could not open the folder: ${errorText(err)}`, 'error'));
        break;
      case 'remove':
        if (!confirmRemove.has(modId)) {
          confirmRemove.add(modId);
          redraw(gameId);
          setTimeout(() => { if (confirmRemove.delete(modId)) redraw(gameId); }, 4000);
        } else {
          confirmRemove.delete(modId);
          run(gameId, 'Removing the mod…', 'remove', modId);
        }
        break;
      default:
    }
  }

  function onChange(e, gameId) {
    if (e.target.matches('[data-mm-play-exe]')) {
      const value = e.target.value;
      setPlayExe(gameId, value === AUTO ? null : value);
      return;
    }
    const modId = modIdOf(e.target);
    if (!modId) return;
    if (e.target.matches('[data-mm-enabled]')) {
      run(gameId, e.target.checked ? 'Turning the mod on: copying files…' : 'Turning the mod off: putting the originals back…',
        'set-enabled', modId, e.target.checked);
    } else if (e.target.matches('[data-mm-name]')) {
      run(gameId, 'Renaming…', 'rename', modId, e.target.value);
    } else if (e.target.matches('[data-mm-target]')) {
      run(gameId, 'Changing where the mod goes…', 'set-target', modId, e.target.value);
    }
  }

  // Enter in a text box saves it (by blurring, which fires 'change').
  function onKeyDown(e) {
    if (e.key === 'Enter' && e.target.matches('[data-mm-name], [data-mm-target]')) e.target.blur();
  }
  document.addEventListener('keydown', (e) => {
    if (e.target && e.target.closest && e.target.closest('.mm-section')) onKeyDown(e);
  });

  function openOverlay(game) {
    if (overlay) overlay.close();
    const o = glm.openOverlay({
      className: 'mm-overlay',
      html: listHTML(game.id, true),
      onClose: () => { if (overlay && overlay.ref === o) overlay = null; },
    });
    overlay = { gameId: game.id, body: o.body, ref: o, close: () => o.close() };
    o.body.addEventListener('click', e => onClick(e, game.id));
    o.body.addEventListener('change', e => onChange(e, game.id));
    load(game.id);
  }

  // ===================================
  // Settings
  // ===================================

  function renderSettings(el) {
    settingsEl = el;
    el.innerHTML = `
      <p class="setting-hint" id="mmSummary">Loading…</p>
      <div class="backup-row">
        <button type="button" class="secondary-btn" id="mmAllOff">Turn off all mods</button>
        <button type="button" class="secondary-btn" id="mmOpenStore">Open mod store</button>
      </div>
      <p class="setting-hint" id="mmAllOffResult"></p>
      <p class="setting-hint">Manage a game's mods in the Mods section of its panel, or with "Manage mods…" in its right-click menu. Mods are copies kept in the mod store, so the files you added from stay untouched. Turning off this extension leaves mods that are on in the game folders: turn them off first if you want the originals back.</p>`;
    el.querySelector('#mmAllOff').addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const out = el.querySelector('#mmAllOffResult');
      btn.disabled = true;
      out.className = 'setting-hint';
      out.textContent = 'Turning mods off and putting the original files back…';
      try {
        const r = await call('turn-all-off');
        const parts = [`Done for ${r.games} game${r.games === 1 ? '' : 's'}.`];
        if (r.skipped.length) parts.push(`Skipped: ${r.skipped.join(', ')}.`);
        if (r.problems.length) parts.push(`Problems: ${r.problems.slice(0, 5).join('; ')}${r.problems.length > 5 ? '…' : ''}`);
        out.textContent = parts.join(' ');
        out.className = `setting-hint ${r.problems.length || r.skipped.length ? 'error' : 'ok'}`;
      } catch (err) {
        out.textContent = errorText(err);
        out.className = 'setting-hint error';
      }
      btn.disabled = false;
      views.clear();
      await refreshCounts();
      fillSettings();
      const open = glm.currentGameId();
      if (open) load(open);
    });
    el.querySelector('#mmOpenStore').addEventListener('click', () => {
      call('open-store').catch(err => glm.notify(`Could not open the folder: ${errorText(err)}`, 'error'));
    });
    fillSettings();
  }

  async function fillSettings() {
    if (!settingsEl) return;
    const out = settingsEl.querySelector('#mmSummary');
    try {
      const s = await call('summary');
      out.textContent = s.mods
        ? `${s.mods} mod${s.mods === 1 ? '' : 's'} for ${s.games} game${s.games === 1 ? '' : 's'}, ${s.enabled} on. Mod store: ${formatBytes(s.bytes)} of mods, ${formatBytes(s.backupBytes)} of backed-up game files.`
        : 'No mods yet.';
    } catch (err) {
      out.textContent = `Could not read the mod store: ${errorText(err)}`;
    }
  }

  // ===================================
  // Registration
  // ===================================

  glm.registerSettingsSection({ id: EXT, title: 'Mod Manager', render: renderSettings, onOpen: () => fillSettings() });

  glm.registerGameDetailSection({
    id: EXT,
    title: 'Mods',
    summary: (game) => {
      if (working.has(game.id)) return 'Working…';
      const c = counts[game.id];
      return c && c.mods ? `${c.mods} mod${c.mods === 1 ? '' : 's'}, ${c.enabled} on` : 'None';
    },
    render: game => listHTML(game.id),
    onClick: (e, game) => onClick(e, game.id),
    onChange: (e, game) => onChange(e, game.id),
  });

  glm.onGameDetailOpen((game) => { load(game.id); });

  if (has('registerGameMenuItem')) {
    glm.registerGameMenuItem({
      id: `${EXT}:manage`,
      label: (game) => {
        const c = counts[game.id];
        return c && c.mods ? `Manage mods (${c.enabled}/${c.mods} on)…` : 'Manage mods…';
      },
      onClick: game => openOverlay(game),
    });
    glm.registerGameMenuItem({
      id: `${EXT}:play`,
      label: () => 'Play modded',
      when: game => Boolean(counts[game.id] && counts[game.id].play),
      onClick: game => playModded(game.id),
    });
  }

  // A second launch button under the app's own: the mod loader. The Launch button is left as it is.
  if (has('registerLaunchAction')) {
    glm.registerLaunchAction({
      id: `${EXT}:play`,
      label: 'Play modded',
      title: (game) => {
        const c = counts[game.id];
        return c && c.play ? `Start ${c.play.split(/[\\/]/).pop()} (the Launch button above stays as it is)` : '';
      },
      when: game => Boolean(counts[game.id] && counts[game.id].play),
      onClick: game => playModded(game.id),
    });
  }

  // After a rescan the suggested loaders may have changed.
  glm.on(EXT, 'counts-changed', async () => {
    await refreshCounts();
    glm.refreshGameDetail();
  });

  refreshCounts().then(() => {
    glm.refreshGameDetail();
    const open = glm.currentGameId();
    if (open) load(open);
  });
})();
