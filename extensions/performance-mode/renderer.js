// ===================================
// Performance Mode, page side: an on/off switch in each game's panel, and a
// Settings section to pick the power plan and the programs to close. The
// program list is only saved after the user has seen it in a confirmation.
// ===================================
(() => {
  const EXT = 'performance-mode';
  const glm = window.glm;
  const { escapeHtml } = glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);
  const ULTIMATE = 'e9a42b02-d5df-448d-aa00-03f14749eb61';

  let info = null; // from main.js 'get'
  let enabled = new Set(); // games with performance mode on (off until turned on)
  let settingsEl = null;
  let programsEdited = false; // typed into and not saved yet: don't overwrite it

  function apply(next) {
    info = next;
    enabled = new Set(next.enabled || []);
    fillSettings();
    glm.refreshGameDetail();
  }

  async function load() {
    try {
      apply(await call('get'));
    } catch (err) {
      console.error(`[ext:${EXT}] Could not load:`, err);
    }
  }

  // ===================================
  // Game panel
  // ===================================

  function sectionHTML(game) {
    if (!info) return '';
    const on = enabled.has(game.id);
    const plan = info.target ? info.target.name : null;
    const what = plan ? `switch to ${escapeHtml(plan)} while it runs` : 'no high-performance plan on this PC';
    const programs = info.settings.programs.length;
    return `
      <label class="toggle-row pm-toggle" title="Performance Mode: set up in Settings">
        <input type="checkbox" data-pm-game${on ? ' checked' : ''}>
        <span>Performance mode <span class="pm-detail">(${what}${programs ? `, close ${programs} program${programs === 1 ? '' : 's'}` : ''})</span></span>
      </label>`;
  }

  async function onSectionChange(e, game) {
    const box = e.target.closest('[data-pm-game]');
    if (!box) return;
    try {
      enabled = new Set(await call('set-game', game.id, box.checked));
    } catch (err) {
      glm.notify('Could not save the setting', 'error');
    }
    glm.refreshGameDetail();
  }

  // ===================================
  // Settings
  // ===================================

  function renderSettings(el) {
    settingsEl = el;
    el.innerHTML = `
      <p class="setting-hint" id="pmStatus">Reading the power plans…</p>
      <div class="backup-row pm-restore" id="pmRestoreRow" hidden>
        <button type="button" id="pmRestore">Switch back now</button>
      </div>
      <label class="pm-field">
        <span>Power plan while playing</span>
        <select id="pmTarget" aria-label="Power plan while playing"></select>
      </label>
      <p class="setting-hint">Automatic uses Ultimate Performance if this PC has it, else High Performance.</p>
      <p class="setting-hint" id="pmUltimateHint" hidden>
        This PC doesn't show the Ultimate Performance plan. To add it, run
        <code>powercfg -duplicatescheme ${ULTIMATE}</code> in a terminal opened as administrator,
        then open Settings again.
      </p>
      <details class="setting-fold" data-save-now>
        <summary>Programs to close first</summary>
        <textarea id="pmPrograms" class="pm-programs" aria-label="Programs to close first" rows="3" spellcheck="false" placeholder="Optional. One per line, e.g. onedrive.exe"></textarea>
      <p class="setting-hint" id="pmProgramsSaved"></p>
      <div class="backup-row">
        <button type="button" id="pmReview">Review and save the list…</button>
      </div>
      </details>
      <p class="setting-hint">
        Switches the Windows power plan when a game starts from this app and switches back once the last one
        is closed. It's off for every game until you turn it on in that game's panel, under Performance mode. Listed programs are asked to close, like
        clicking their ✕; nothing else is ever closed.
      </p>`;
    el.querySelector('#pmTarget').addEventListener('change', async (e) => {
      try {
        apply(await call('set-target', e.target.value));
      } catch {
        glm.notify('Could not save the power plan', 'error');
      }
    });
    el.querySelector('#pmPrograms').addEventListener('input', () => { programsEdited = true; });
    el.querySelector('#pmReview').addEventListener('click', reviewPrograms);
    el.querySelector('#pmRestore').addEventListener('click', async () => {
      try {
        apply(await call('restore-now'));
      } catch {
        glm.notify('Could not switch the power plan back', 'error');
      }
    });
    fillSettings();
  }

  function statusText() {
    if (info.error) return info.error;
    const now = info.active ? `The power plan now is ${info.active.name}.` : '';
    if (info.switched) {
      const n = info.switched.games.length;
      return `${now} Switched from ${info.switched.previous.name} for ${n === 0 ? 'a game' : `${n} game${n === 1 ? '' : 's'}`}; it goes back when ${n > 1 ? 'they are' : 'it is'} closed.`;
    }
    if (!info.target) {
      return `${now} This PC has no High Performance or Ultimate Performance plan, so the plan isn't switched. (Many laptops only offer Balanced.)`;
    }
    return now;
  }

  function fillSettings() {
    if (!settingsEl || !info) return;
    const status = settingsEl.querySelector('#pmStatus');
    status.textContent = statusText();
    status.classList.toggle('error', Boolean(info.error));
    settingsEl.querySelector('#pmRestoreRow').hidden = !info.switched;

    const select = settingsEl.querySelector('#pmTarget');
    const auto = info.settings.target === 'auto' && info.target ? `Automatic (now ${info.target.name})` : 'Automatic';
    const options = [['auto', auto]];
    for (const plan of info.plans) options.push([plan.guid, plan.name]);
    if (info.settings.target !== 'auto' && !info.plans.some(p => p.guid === info.settings.target)) {
      options.push([info.settings.target, 'A plan that no longer exists']);
    }
    select.innerHTML = options.map(([value, label]) => `<option value="${escapeHtml(value)}">${escapeHtml(label)}</option>`).join('');
    select.value = info.settings.target;
    select.disabled = Boolean(info.error);

    // Offered only when High Performance is here but Ultimate isn't.
    settingsEl.querySelector('#pmUltimateHint').hidden = info.hasUltimate || !info.target;

    const saved = info.settings.programs;
    settingsEl.querySelector('#pmProgramsSaved').textContent = saved.length
      ? `Closed before each game: ${saved.join(', ')}.`
      : 'No programs are closed.';
    if (!programsEdited) settingsEl.querySelector('#pmPrograms').value = saved.join('\n');
  }

  async function reviewPrograms() {
    const names = settingsEl.querySelector('#pmPrograms').value.split(/[\r\n,;]+/);
    let checked;
    try {
      checked = await call('check-programs', names);
    } catch {
      glm.notify('Could not check the list', 'error');
      return;
    }
    const { valid, invalid } = checked;
    const list = items => `<ul class="pm-list">${items.join('')}</ul>`;
    const overlay = glm.openOverlay({
      className: 'pm-confirm',
      html: `
        <h2>Programs to close</h2>
        ${valid.length
          ? `<p class="setting-hint">Before each game with performance mode on, these will be asked to close:</p>
             ${list(valid.map(name => `<li>${escapeHtml(name)}</li>`))}`
          : '<p class="setting-hint">No programs will be closed.</p>'}
        ${invalid.length
          ? `<p class="setting-hint">Left out:</p>
             ${list(invalid.map(item => `<li>${escapeHtml(item.name)} <span class="pm-why">${escapeHtml(item.reason)}</span></li>`))}`
          : ''}
        <div class="pm-actions">
          <button type="button" class="action-btn secondary small" data-pm-cancel>Cancel</button>
          <button type="button" class="action-btn small" data-pm-save>Save this list</button>
        </div>`,
    });
    overlay.body.addEventListener('click', async (e) => {
      if (e.target.closest('[data-pm-cancel]')) {
        overlay.close();
        return;
      }
      if (!e.target.closest('[data-pm-save]')) return;
      overlay.close();
      try {
        info = await call('set-programs', valid);
        enabled = new Set(info.enabled || []);
        programsEdited = false;
        fillSettings();
        glm.refreshGameDetail();
        glm.notify(valid.length ? 'Program list saved' : 'No programs will be closed', 'success');
      } catch {
        glm.notify('Could not save the list', 'error');
      }
    });
    const save = overlay.body.querySelector('[data-pm-save]');
    if (save) save.focus();
  }

  // ===================================
  // Registration
  // ===================================

  glm.registerSettingsSection({ id: EXT, title: 'Performance Mode', render: renderSettings, onOpen: load });
  glm.registerGameDetailSection({
    id: EXT,
    title: 'Performance mode',
    summary: game => (enabled.has(game.id) ? 'On' : 'Off'),
    render: sectionHTML,
    onChange: onSectionChange,
  });

  // The plan was switched or switched back in main.js.
  glm.on(EXT, 'changed', load);

  load();
})();
