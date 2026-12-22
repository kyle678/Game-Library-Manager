// ===================================
// Remote Desktop, page side: the Settings section (sharing, pairing, paired
// PCs) and the "Use another PC's desktop" window opened from the toolbar.
// Same layout as Game Streaming's, with its own pairings.
// ===================================
(() => {
  const EXT = 'remote-desktop';
  const glm = window.glm;
  const { escapeHtml } = glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);

  let current = null; // state from main.js
  let settingsEl = null;
  let countdown = null;
  let connectWin = null;
  const errorText = err => String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

  function apply(next) {
    current = next;
    fillSettings();
    if (connectWin) connectWin.stateChanged();
  }

  async function load() {
    try {
      apply(await call('state'));
    } catch (err) {
      console.error(`[ext:${EXT}] Could not load:`, err);
    }
  }

  /** Resolves true if the user clicks okLabel, false if they close the box. */
  function confirmBox(title, text, okLabel) {
    return new Promise((resolve) => {
      let answer = false;
      const box = glm.openOverlay({
        className: 'rd-confirm',
        html: `
          <h2>${escapeHtml(title)}</h2>
          <p class="setting-hint">${escapeHtml(text)}</p>
          <div class="backup-row">
            <button type="button" class="primary-btn" data-ok>${escapeHtml(okLabel)}</button>
            <button type="button" class="action-btn secondary small" data-cancel>Cancel</button>
          </div>`,
        onClose: () => resolve(answer),
      });
      box.body.querySelector('[data-ok]').addEventListener('click', () => { answer = true; box.close(); });
      box.body.querySelector('[data-cancel]').addEventListener('click', () => box.close());
      box.body.querySelector('[data-cancel]').focus();
    });
  }

  function ago(ms) {
    if (!ms) return 'never';
    const s = Math.round((Date.now() - ms) / 1000);
    if (s < 60) return 'just now';
    if (s < 3600) return `${Math.round(s / 60)} min ago`;
    if (s < 86400) return `${Math.round(s / 3600)} h ago`;
    return new Date(ms).toLocaleDateString();
  }

  // ===================================
  // Settings
  // ===================================

  function renderSettings(el) {
    settingsEl = el;
    el.innerHTML = `
      <details class="setting-fold" open>
        <summary>Share this PC's desktop with paired PCs</summary>
        <p class="rd-warning">A paired PC sees everything on the shared display and, if you allow it below, can use this PC as if it sat in front of it. Pair only PCs you own.</p>
        <label class="toggle-row">
          <input type="checkbox" id="rdHosting">
          <span>Allow remote desktop to this PC</span>
        </label>
        <p class="setting-hint" id="rdHostStatus"></p>
        <div id="rdStreaming"></div>
        <div id="rdPairing" class="rd-pairing"></div>
        <div id="rdClients"></div>
      </details>
      <details class="setting-fold">
        <summary>Sharing options</summary>
        <div class="rd-fields">
          <label class="rd-field">
            <span>PC name</span>
            <input type="text" id="rdName" maxlength="64" spellcheck="false">
          </label>
          <label class="rd-field rd-field-port">
            <span>Port</span>
            <input type="number" id="rdPort" min="1024" max="65535">
          </label>
        </div>
        <label class="toggle-row">
          <input type="checkbox" id="rdOutside">
          <span>Accept connections from outside my network</span>
        </label>
        <p class="setting-hint" id="rdOutsideHint"></p>
        <label class="toggle-row">
          <input type="checkbox" id="rdInput">
          <span>Let the other PC use this PC's keyboard and mouse</span>
        </label>
        <p class="setting-hint">Off: the other PC can only watch.</p>
        <div id="rdWake"></div>
      </details>
      <details class="setting-fold">
        <summary>Use another PC's desktop</summary>
        <p class="setting-hint">Click <strong>🖥️</strong> at the top of the library to find PCs on your network, pair with one and connect.</p>
        <div class="rd-fields">
          <label class="rd-field">
            <span>Picture quality</span>
            <select id="rdQuality">
              <option value="auto">Automatic: as sharp as the connection allows, without adding delay</option>
              <option value="high">High: 1080p, 60 fps, up to 20 Mbit/s</option>
              <option value="medium">Medium: 720p, 60 fps, up to 6.5 Mbit/s</option>
              <option value="low">Low: 540p, 60 fps, up to 2.8 Mbit/s</option>
            </select>
          </label>
          <label class="rd-field">
            <span>Frame rate</span>
            <select id="rdFps">
              <option value="30">Up to 30 fps</option>
              <option value="60">Up to 60 fps</option>
              <option value="120">Up to 120 fps (when the other PC's display runs at 120 Hz or more)</option>
            </select>
          </label>
          <label class="rd-field">
            <span>Automatic aims for</span>
            <select id="rdPriority">
              <option value="latency">Fast: the least delay, the picture gets softer sooner</option>
              <option value="balanced">Balanced</option>
              <option value="quality">Sharp: a sharper picture, allows a little more delay</option>
            </select>
          </label>
        </div>
        <p class="setting-hint">For new connections. During one, the menu in its window (Ctrl+Alt+Shift+O, or hold Back + Start on a controller) changes these for that connection and can save them here.</p>
        <div id="rdHosts"></div>
      </details>`;

    el.querySelector('#rdHosting').addEventListener('change', async (e) => {
      const box = e.target;
      if (!box.checked) {
        save({ hosting: false });
        return;
      }
      box.checked = false; // until confirmed
      const ok = await confirmBox('Allow remote desktop to this PC?',
        'PCs you pair will be able to see this PC\'s screen and, unless you turn it off, use its keyboard and mouse. A red bar with a Stop button shows on this PC while it is shared.',
        'Allow');
      if (ok) save({ hosting: true });
    });
    el.querySelector('#rdOutside').addEventListener('change', async (e) => {
      const box = e.target;
      if (!box.checked) {
        save({ allowOutside: false });
        return;
      }
      box.checked = false; // until confirmed
      const ok = await confirmBox('Accept connections from outside your network?',
        'Only PCs you paired can connect, but this PC will answer anyone who can reach its port. Leave this off unless you use a VPN such as Tailscale or have set up port forwarding yourself.',
        'Accept outside connections');
      if (ok) save({ allowOutside: true });
    });
    el.querySelector('#rdInput').addEventListener('change', e => save({ allowInput: e.target.checked }));
    el.querySelector('#rdQuality').addEventListener('change', e => save({ quality: e.target.value }));
    el.querySelector('#rdFps').addEventListener('change', e => save({ fps: Number(e.target.value) }));
    el.querySelector('#rdPriority').addEventListener('change', e => save({ priority: e.target.value }));
    el.querySelector('#rdName').addEventListener('change', e => save({ name: e.target.value }));
    el.querySelector('#rdPort').addEventListener('change', e => save({ port: Number(e.target.value) }));
    el.addEventListener('click', onSettingsClick);
    fillSettings();
    checkWake();
  }

  // Can this PC be woken by the PCs paired to it? Asked once per Settings visit (it runs powercfg).
  async function checkWake() {
    const box = settingsEl && settingsEl.querySelector('#rdWake');
    if (!box) return;
    const head = '<div class="rd-subheading">Waking this PC from sleep</div>';
    box.innerHTML = `${head}<p class="setting-hint">Checking…</p>`;
    let check;
    try {
      check = await call('wake-check');
    } catch (err) {
      box.innerHTML = `${head}<p class="setting-hint error">${escapeHtml(errorText(err))}</p>`;
      return;
    }
    const lines = [];
    if (check.canWake) {
      lines.push('<p class="setting-hint ok">Paired PCs on your home network can wake this PC from sleep (not when it is shut down).</p>');
    } else {
      lines.push('<p class="setting-hint">Paired PCs can&rsquo;t wake this PC from sleep yet:</p>');
      lines.push(`<ul class="rd-wake-list">${check.problems.map(p => `<li>${escapeHtml(p)}</li>`).join('')}</ul>`);
    }
    if (check.signInOnWake) {
      lines.push('<p class="setting-hint">Windows asks for sign-in when this PC wakes, and the sign-in screen can&rsquo;t be shown or used from another PC. To use it right after waking it, set Settings → Accounts → Sign-in options → "If you&rsquo;ve been away, when should Windows require you to sign in again?" to Never. Anyone at this PC then gets in without signing in after sleep.</p>');
    }
    box.innerHTML = head + lines.join('');
  }

  async function save(patch) {
    try {
      apply(await call('set-settings', patch));
    } catch (err) {
      glm.notify(errorText(err), 'error');
      load();
    }
  }

  async function onSettingsClick(e) {
    const btn = e.target.closest('button[data-rd]');
    if (!btn) return;
    const action = btn.dataset.rd;
    try {
      if (action === 'pair-start') {
        await call('start-pairing');
        await load();
      } else if (action === 'pair-cancel') {
        await call('cancel-pairing');
        await load();
      } else if (action === 'revoke') {
        const name = btn.dataset.name;
        if (!await confirmBox(`Remove ${name}?`, `It won't be able to connect to this PC's desktop until it is paired again.`, 'Remove')) return;
        apply(await call('revoke-client', btn.dataset.id));
      } else if (action === 'stop-stream') {
        apply(await call('stop-hosting-stream'));
      } else if (action === 'forget') {
        const name = btn.dataset.name;
        if (!await confirmBox(`Forget ${name}?`, `To use its desktop again you'll need to pair with it again.`, 'Forget')) return;
        apply(await call('forget-host', btn.dataset.id));
      }
    } catch (err) {
      glm.notify(errorText(err), 'error');
    }
  }

  function setValue(input, value) {
    if (document.activeElement !== input) input.value = value;
  }

  function fillSettings() {
    if (!settingsEl || !current) return;
    const el = settingsEl;
    const { settings, hosting } = current;
    el.querySelector('#rdHosting').checked = settings.hosting;
    el.querySelector('#rdOutside').checked = settings.allowOutside;
    el.querySelector('#rdInput').checked = settings.allowInput;
    el.querySelector('#rdQuality').value = settings.quality;
    el.querySelector('#rdFps').value = String(settings.fps || 60);
    el.querySelector('#rdPriority').value = settings.priority || 'balanced';
    setValue(el.querySelector('#rdName'), settings.name);
    el.querySelector('#rdName').placeholder = current.defaultName;
    setValue(el.querySelector('#rdPort'), String(settings.port));

    const status = el.querySelector('#rdHostStatus');
    status.classList.toggle('error', Boolean(hosting.error));
    status.classList.toggle('ok', hosting.listening);
    if (hosting.error) {
      status.textContent = hosting.error;
    } else if (hosting.listening) {
      const where = hosting.addresses.length ? hosting.addresses.map(a => `${a}:${hosting.port}`).join(', ') : `port ${hosting.port}`;
      status.textContent = `Sharing is possible as "${current.name}" on ${where}. If Windows asks whether to allow Game Library Manager on private networks, allow it.`;
    } else {
      status.textContent = 'Off. Nothing on this PC is listening for remote desktop.';
      status.classList.remove('ok');
    }
    el.querySelector('#rdOutsideHint').textContent = settings.allowOutside
      ? 'On: paired PCs can connect from any address that reaches this PC. Nothing is opened on your router by this app.'
      : 'Off: only PCs on your home network can connect. Nothing is opened on your router.';

    el.querySelector('#rdStreaming').innerHTML = current.streaming ? `
      <div class="rd-row rd-streaming">
        <span class="rd-row-main">
          <span class="rd-row-name"><span class="rd-dot"></span>${escapeHtml(current.streaming.to)} is using ${escapeHtml(current.streaming.title)}</span>
          <span class="rd-row-meta">${current.streaming.state === 'connected' ? `Since ${escapeHtml(new Date(current.streaming.since).toLocaleTimeString())}` : 'Connecting…'}</span>
        </span>
        <button type="button" class="action-btn secondary small" data-rd="stop-stream">Stop</button>
      </div>` : '';

    const pairingEl = el.querySelector('#rdPairing');
    clearInterval(countdown);
    countdown = null;
    if (current.pairing) {
      const pin = current.pairing.pin;
      pairingEl.innerHTML = `
        <p class="setting-hint">On the other PC, click <strong>🖥️</strong> in the library, choose "${escapeHtml(current.name)}" and enter this PIN:</p>
        <div class="rd-pin" aria-label="PIN">${escapeHtml(pin.slice(0, 3))} ${escapeHtml(pin.slice(3))}</div>
        <p class="setting-hint" id="rdPinTimer"></p>
        <div class="backup-row"><button type="button" class="action-btn secondary small" data-rd="pair-cancel">Cancel</button></div>`;
      const tick = () => {
        const left = Math.max(0, Math.round((current.pairing ? current.pairing.expiresAt - Date.now() : 0) / 1000));
        const timer = pairingEl.querySelector('#rdPinTimer');
        if (timer) timer.textContent = `Works once, for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} more.`;
        if (left <= 0) load();
      };
      tick();
      countdown = setInterval(tick, 1000);
    } else {
      pairingEl.innerHTML = `
        <div class="backup-row">
          <button type="button" class="action-btn secondary small" data-rd="pair-start"${hosting.listening ? '' : ' disabled'}>Pair a device…</button>
        </div>`;
    }

    el.querySelector('#rdClients').innerHTML = current.clients.length ? `
      <div class="rd-subheading">PCs that can use this one</div>
      ${current.clients.map(c => `
        <div class="rd-row">
          <span class="rd-row-main">
            <span class="rd-row-name">${escapeHtml(c.name)}</span>
            <span class="rd-row-meta">${c.connected ? '<span class="rd-dot"></span>Connected' : `Last seen ${escapeHtml(ago(c.lastSeen))}`}</span>
          </span>
          <button type="button" class="action-btn secondary small" data-rd="revoke" data-id="${escapeHtml(c.deviceId)}" data-name="${escapeHtml(c.name)}">Remove</button>
        </div>`).join('')}` : '';

    el.querySelector('#rdHosts').innerHTML = current.hosts.length ? `
      <div class="rd-subheading">PCs this one can use</div>
      ${current.hosts.map(h => `
        <div class="rd-row">
          <span class="rd-row-main">
            <span class="rd-row-name">${escapeHtml(h.name)}</span>
            <span class="rd-row-meta">${escapeHtml(h.address)}:${h.port}${h.usable ? '' : ' · pairing unreadable, pair again'}</span>
          </span>
          <button type="button" class="action-btn secondary small" data-rd="forget" data-id="${escapeHtml(h.deviceId)}" data-name="${escapeHtml(h.name)}">Forget</button>
        </div>`).join('')}` : '';
  }

  // ===================================
  // Connect window
  // ===================================

  function openConnect() {
    if (connectWin) return;
    let offDisconnected = null;
    const overlay = glm.openOverlay({
      className: 'rd-browser',
      html: '<div class="rd-browser-body"></div>',
      onClose: () => {
        if (offDisconnected) offDisconnected();
        connectWin = null;
        call('disconnect').catch(() => {});
      },
    });
    const root = overlay.body.querySelector('.rd-browser-body');
    let found = null;      // discovered PCs, or null while searching
    let searching = false;
    let pairFor = null;    // deviceId whose PIN form is open
    let busy = false;
    let message = null;    // { text, error }
    const displays = new Map(); // hostId -> { loading } | { list } | { error }

    async function search() {
      searching = true;
      render();
      try {
        found = await call('discover');
      } catch (err) {
        found = [];
        message = { text: errorText(err), error: true };
      }
      searching = false;
      render();
    }

    async function wake(hostId) {
      displays.set(hostId, { waking: true });
      render();
      try {
        const result = await call('wake', hostId);
        if (result.locked) {
          displays.set(hostId, { error: result.lockedMessage || `${result.name} is awake but locked: sign in on it first.`, locked: true });
          render();
          return;
        }
      } catch (err) {
        displays.set(hostId, { error: errorText(err) });
        render();
        return;
      }
      loadDisplays(hostId);
    }

    async function loadDisplays(hostId) {
      displays.set(hostId, { loading: true });
      render();
      try {
        const result = await call('displays', hostId);
        displays.set(hostId, { list: result.displays || [] });
      } catch (err) {
        displays.set(hostId, { error: errorText(err) });
      }
      render();
    }

    function displayPicker(hostId) {
      const d = displays.get(hostId);
      if (!d) return '';
      if (d.loading) return '<p class="setting-hint">Connecting…</p>';
      if (d.waking) return '<p class="setting-hint">Waking it… This can take a minute.</p>';
      if (d.error) {
        const host = current && current.hosts.find(h => h.deviceId === hostId);
        const canWake = Boolean(host && host.canWake && !d.locked);
        return `<p class="setting-hint error">${escapeHtml(d.error)}</p>${canWake ? `
          <p class="setting-hint">If ${escapeHtml(host.name)} is asleep, wake it from here.</p>
          <div class="backup-row"><button type="button" class="action-btn secondary small" data-rd-act="wake" data-id="${escapeHtml(hostId)}">Wake ${escapeHtml(host.name)}</button></div>` : ''}`;
      }
      if (!d.list.length) return '<p class="setting-hint">No displays.</p>';
      return `<div class="rd-displays">${d.list.map(s => `
        <button type="button" class="primary-btn rd-display-btn" data-rd-act="watch" data-id="${escapeHtml(hostId)}" data-display="${escapeHtml(s.id)}">
          <span>${escapeHtml(s.name)}</span><small>${s.width} × ${s.height}</small>
        </button>`).join('')}</div>`;
    }

    function hostRow(h, paired) {
      const id = h.deviceId;
      const pinForm = pairFor === id ? `
        <form class="rd-pin-form" data-pair="${escapeHtml(id)}" data-address="${escapeHtml(`${h.address}:${h.port}`)}">
          <input type="text" name="pin" inputmode="numeric" maxlength="7" placeholder="6-digit PIN" autocomplete="off" aria-label="PIN shown on ${escapeHtml(h.name)}">
          <button type="submit" class="primary-btn"${busy ? ' disabled' : ''}>Pair</button>
          <button type="button" class="action-btn secondary small" data-rd-act="pair-cancel">Cancel</button>
        </form>
        <p class="setting-hint">On ${escapeHtml(h.name)}, open Settings → Extensions → Remote Desktop and click "Pair a device" to see the PIN.</p>` : '';
      return `
        <div class="rd-host">
          <div class="rd-host-line">
            <span class="rd-row-main">
              <span class="rd-row-name">${escapeHtml(h.name)}</span>
              <span class="rd-row-meta">${escapeHtml(h.address)}:${h.port}${paired && h.connected ? ' · <span class="rd-dot"></span>connected' : ''}</span>
            </span>
            ${paired
              ? `<button type="button" class="primary-btn" data-rd-act="connect" data-id="${escapeHtml(id)}">Connect</button>`
              : `<button type="button" class="action-btn secondary small" data-rd-act="pair" data-id="${escapeHtml(id)}">Pair…</button>`}
          </div>
          ${paired ? displayPicker(id) : pinForm}
        </div>`;
    }

    function render() {
      const paired = current ? current.hosts : [];
      const pairedIds = new Set(paired.map(h => h.deviceId));
      const others = (found || []).filter(h => !pairedIds.has(h.deviceId));
      root.innerHTML = `
        <h2>Use another PC's desktop</h2>
        ${message ? `<p class="setting-hint ${message.error ? 'error' : 'ok'}">${escapeHtml(message.text)}</p>` : ''}
        <div class="rd-subheading">Paired PCs</div>
        ${paired.length ? paired.map(h => hostRow(h, true)).join('') : '<p class="setting-hint">None yet. Pair with a PC below.</p>'}
        <div class="rd-subheading rd-subheading-row">
          <span>On your network</span>
          <button type="button" class="link-btn" data-rd-act="search"${searching ? ' disabled' : ''}>${searching ? 'Searching…' : 'Search again'}</button>
        </div>
        ${found === null ? '<p class="setting-hint">Searching…</p>'
          : others.length ? others.map(h => hostRow(h, false)).join('')
            : `<p class="setting-hint">${found.length ? 'No other PCs.' : 'No PCs found. On the other PC, turn on Remote Desktop and "Allow remote desktop to this PC" in Settings → Extensions, or add it by address.'}</p>`}
        <div class="rd-subheading">Add by address</div>
        <form class="rd-pin-form" data-pair="manual">
          <input type="text" name="address" placeholder="192.168.1.20 or 192.168.1.20:47710" spellcheck="false" aria-label="Address of the other PC">
          <input type="text" name="pin" inputmode="numeric" maxlength="7" placeholder="PIN" autocomplete="off" aria-label="PIN" class="rd-pin-input">
          <button type="submit" class="primary-btn"${busy ? ' disabled' : ''}>Pair</button>
        </form>`;
      const pinInput = root.querySelector(`form[data-pair="${CSS.escape(pairFor || '')}"] input[name="pin"]`);
      if (pinInput && pairFor !== 'manual') pinInput.focus();
    }

    async function submitPair(form) {
      const address = form.dataset.pair === 'manual' ? form.elements.address.value : form.dataset.address;
      const pin = form.elements.pin.value.replace(/\s/g, '');
      busy = true;
      message = { text: 'Pairing…', error: false };
      render();
      try {
        const result = await call('pair', address, pin);
        message = null;
        pairFor = null;
        busy = false;
        await load();
        glm.notify(`Paired with ${result.name}`, 'success');
        loadDisplays(result.hostId);
        return;
      } catch (err) {
        message = { text: errorText(err), error: true };
      }
      busy = false;
      render();
    }

    root.addEventListener('click', async (e) => {
      const btn = e.target.closest('[data-rd-act]');
      if (!btn || btn.disabled) return;
      const act = btn.dataset.rdAct;
      if (act === 'search') search();
      else if (act === 'pair') { pairFor = btn.dataset.id; message = null; render(); }
      else if (act === 'pair-cancel') { pairFor = null; render(); }
      else if (act === 'connect') loadDisplays(btn.dataset.id);
      else if (act === 'wake') wake(btn.dataset.id);
      else if (act === 'watch') {
        try {
          await call('watch', btn.dataset.id, btn.dataset.display);
        } catch (err) {
          glm.notify(errorText(err), 'error');
        }
      }
    });
    root.addEventListener('submit', (e) => {
      e.preventDefault();
      if (!busy) submitPair(e.target);
    });
    offDisconnected = glm.on(EXT, 'disconnected', ({ hostId, reason }) => {
      if (displays.has(hostId) && !displays.get(hostId).loading) {
        displays.set(hostId, { error: `Disconnected: ${reason}` });
        render();
      }
    });

    connectWin = {
      stateChanged() {
        // Don't wipe a PIN or address being typed.
        const typing = [...root.querySelectorAll('input')].some(i => i.value || i === document.activeElement);
        if (!busy && !typing) render();
      },
    };
    render();
    search();
  }

  // ===================================
  // Registration
  // ===================================

  glm.registerSettingsSection({ id: EXT, title: 'Remote Desktop', render: renderSettings, onOpen: load });
  if (glm.has && glm.has('registerToolbarButton')) {
    glm.registerToolbarButton({ id: `${EXT}:connect`, title: "Use another PC's desktop", icon: '🖥️', onClick: openConnect });
  }
  glm.on(EXT, 'state', apply);
  load();
})();
