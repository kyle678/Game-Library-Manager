// In-game overlay page. Shows the running game's NVIDIA settings and writes each
// change to the driver profile right away (through window.nvOverlay, see preload.js).
(() => {
  const api = window.nvOverlay;
  const $ = (id) => document.getElementById(id);
  let state = null;
  let busy = false;

  const esc = (value) => String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  const GROUPS = [
    ['framegen', 'Frame generation'],
    ['upscaling', 'Upscaling'],
    ['other', 'Other'],
  ];

  function featureRow(f, choices) {
    const id = `f-${f.key}`;
    const badges = (f.dlssOnly ? '<span class="badge">DLSS games only</span>' : '') +
      (f.restart ? '<span class="badge restart">needs game restart</span>' : '');
    let control;
    if (f.number) {
      control = `<input type="number" id="${id}" data-key="${esc(f.key)}" min="${f.number.min}" max="${f.number.max}" step="1" value="${esc(choices[f.key])}">`;
    } else {
      control = `<select id="${id}" data-key="${esc(f.key)}">${f.options.map(o =>
        `<option value="${esc(o.value)}"${o.value === choices[f.key] ? ' selected' : ''}>${esc(o.label)}</option>`).join('')}</select>`;
    }
    return `<div class="row"><label for="${id}">${esc(f.label)}${badges}</label>${control}<p class="hint">${esc(f.help)}</p></div>`;
  }

  function render(message) {
    const content = $('content');
    const footer = $('footer');
    footer.innerHTML = `<kbd>${esc((state && state.shortcut) || '')}</kbd> or <kbd>Esc</kbd> closes this and returns to the game. ` +
      'Shown over windowed and borderless games. Games in exclusive full screen, and some that minimize when they lose focus, ' +
      'minimize while this is open and come back when it closes.';
    if (!state || !state.game) {
      $('game-name').textContent = '';
      content.innerHTML = '<p class="note">No game launched from the library is running.</p>';
      return;
    }
    const g = state.game;
    const s = g.setting;
    $('game-name').textContent = g.name;
    let html = '';
    if (!s.exe) {
      content.innerHTML = '<p class="note error">This game has no exe to set driver settings for.</p>';
      return;
    }
    html += `<label class="toggle"><input type="checkbox" id="enabled"${s.enabled ? ' checked' : ''}> Use these settings for this game</label>`;
    html += `<fieldset id="features"${s.enabled ? '' : ' disabled'}>`;
    for (const [group, title] of GROUPS) {
      const features = state.features.filter(f => f.group === group);
      if (features.length === 0) continue;
      html += `<h2>${esc(title)}</h2>${features.map(f => featureRow(f, s.choices)).join('')}`;
    }
    html += '</fieldset>';
    html += '<p class="note warn">The driver reads these when the game starts. Changes are saved to the game\'s driver profile now and take effect the next time you start the game.</p>';
    if (g.error) html += `<p class="note error">${esc(g.error)}</p>`;
    else if (message) html += `<p class="note ok">${esc(message)}</p>`;
    if (g.profile) {
      html += `<p class="muted">Driver profile: ${esc(g.profile.name)}${g.createdProfile ? ' (made by the launcher)' : ''}</p>`;
    }
    // Re-rendering replaces the controls: keep keyboard focus where it was.
    const focusedId = document.activeElement && content.contains(document.activeElement) ? document.activeElement.id : null;
    content.innerHTML = html;
    const again = focusedId && document.getElementById(focusedId);
    if (again) again.focus();
  }

  async function load() {
    try {
      state = await api.getState();
      render();
    } catch (err) {
      state = null;
      $('content').innerHTML = `<p class="note error">${esc(err.message)}</p>`;
    }
  }

  let pending = null; // changes made while a save is running, sent right after it

  async function update(patch) {
    if (!state || !state.game) return;
    if (busy) {
      pending = { ...(pending || {}), ...patch, choices: { ...((pending && pending.choices) || {}), ...(patch.choices || {}) } };
      return;
    }
    busy = true;
    try {
      state.game = await api.update(patch);
      render('Saved to the driver profile. Restart the game to use it.');
    } catch (err) {
      $('content').insertAdjacentHTML('beforeend', `<p class="note error">${esc(err.message)}</p>`);
    } finally {
      busy = false;
    }
    if (pending) {
      const next = pending;
      pending = null;
      update(next);
    }
  }

  $('content').addEventListener('change', (event) => {
    const t = event.target;
    if (t.id === 'enabled') {
      update({ enabled: t.checked });
    } else if (t.dataset.key) {
      const value = t.type === 'number' ? Number(t.value) || 0 : t.value;
      update({ choices: { [t.dataset.key]: value } });
    }
  });
  $('close').addEventListener('click', () => api.close());
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      api.close();
    }
  });
  api.onShown(() => {
    load().then(() => {
      const first = document.querySelector('#content input, #content select');
      if (first) first.focus();
    });
  });
  load();
})();
