// ===================================
// Phone Streaming, page side: the Settings section (on/off, port, the
// address with a QR code, pairing a phone with a PIN, paired phones).
// ===================================
(() => {
  const EXT = 'phone-streaming';
  const glm = window.glm;
  const { escapeHtml } = glm;
  const call = (channel, ...args) => glm.invoke(EXT, channel, ...args);
  const errorText = err => String((err && err.message) || err).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

  let current = null;
  let settingsEl = null;
  let countdown = null;
  let shownUrl = null; // the address the QR code shows
  let qrFor = null;

  async function load() {
    try {
      apply(await call('state'));
    } catch (err) {
      console.error(`[ext:${EXT}] Could not load:`, err);
    }
  }

  function apply(next) {
    current = next;
    fill();
  }

  function confirmBox(title, text, okLabel) {
    return new Promise((resolve) => {
      let answer = false;
      const box = glm.openOverlay({
        className: 'ps-confirm',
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

  function render(el) {
    settingsEl = el;
    el.innerHTML = `
      <label class="toggle-row">
        <input type="checkbox" id="psEnabled">
        <span>Let phones on my home network play games from this PC</span>
      </label>
      <p class="setting-hint" id="psStatus"></p>
      <div id="psStreaming"></div>
      <div id="psAddress"></div>
      <div id="psPairing" class="ps-pairing"></div>
      <div id="psDevices"></div>
      <details class="setting-fold">
        <summary>Name, port and closing games</summary>
      <div class="ps-fields">
        <label class="ps-field">
          <span>Name phones see</span>
          <input type="text" id="psName" maxlength="64" spellcheck="false">
        </label>
        <label class="ps-field ps-field-port">
          <span>Port</span>
          <input type="number" id="psPort" min="1024" max="65535">
        </label>
      </div>
      <label class="toggle-row">
        <input type="checkbox" id="psCloseUnwatched">
        <span>Close a streamed game when no one has watched it for 10 minutes</span>
      </label>
      <p class="setting-hint">Counts from when the phone loses the connection or goes to sleep without stopping. A game is never closed while someone uses this PC's own keyboard or mouse.</p>
      </details>
      <details class="setting-fold">
        <summary>Controller and stats overlay</summary>
      <div class="ps-fields">
        <label class="ps-field">
          <span>Stats overlay shortcut</span>
          <input type="text" id="psOverlayKey" maxlength="40" spellcheck="false" placeholder="None">
        </label>
      </div>
      <p class="setting-hint">The phone's stream menu can press this on this PC to show or hide your stats overlay (the one you'd open here with this shortcut, such as the NVIDIA App's or RivaTuner's). Ctrl, Alt and/or Shift plus a key, e.g. Alt+K. It's pressed only while the game is in front. Leave it empty to hide the menu item.</p>
      <label class="ps-field ps-field-pad">
        <span>Controller appears on the PC as</span>
        <select id="psPadAs">
          <option value="match">Match my controller</option>
          <option value="xbox">Always Xbox 360</option>
          <option value="ds4">Always DualShock 4</option>
        </select>
      </label>
      <p class="setting-hint">Match: a PS4 controller plays as a DualShock 4 (PlayStation button prompts), any other as an Xbox 360 controller. Choose Xbox 360 for games that only support Xbox controllers.</p>
      </details>`;
    el.querySelector('#psEnabled').addEventListener('change', e => save({ enabled: e.target.checked }));
    el.querySelector('#psName').addEventListener('change', e => save({ name: e.target.value }));
    el.querySelector('#psPort').addEventListener('change', e => save({ port: Number(e.target.value) }));
    el.querySelector('#psCloseUnwatched').addEventListener('change', e => save({ closeUnwatched: e.target.checked }));
    el.querySelector('#psOverlayKey').addEventListener('change', async (e) => {
      await save({ overlayKey: e.target.value });
      // Shows how it was saved ("alt + k" -> "Alt+K"), or what's still saved after an error.
      if (current) e.target.value = current.settings.overlayKey || '';
    });
    el.querySelector('#psPadAs').addEventListener('change', e => save({ padAs: e.target.value }));
    el.addEventListener('click', onClick);
    el.addEventListener('change', (e) => {
      if (e.target.id === 'psUrl') {
        shownUrl = e.target.value;
        fill();
      }
    });
    fill();
  }

  async function save(patch) {
    try {
      apply(await call('set-settings', patch));
    } catch (err) {
      glm.notify(errorText(err), 'error');
      load();
    }
  }

  async function onClick(e) {
    const btn = e.target.closest('button[data-ps]');
    if (!btn) return;
    try {
      const action = btn.dataset.ps;
      if (action === 'pair-start') apply(await call('start-pairing'));
      else if (action === 'pair-cancel') apply(await call('cancel-pairing'));
      else if (action === 'stop-stream') apply(await call('stop-stream'));
      else if (action === 'keep-running') apply(await call('keep-running', btn.dataset.id));
      else if (action === 'copy') {
        await navigator.clipboard.writeText(shownUrl);
        glm.notify('Address copied', 'success');
      } else if (action === 'remove') {
        const name = btn.dataset.name;
        if (!await confirmBox(`Remove ${name}?`, 'It won\'t be able to open your library or play until it is paired again.', 'Remove')) return;
        apply(await call('remove-device', btn.dataset.id));
      }
    } catch (err) {
      glm.notify(errorText(err), 'error');
    }
  }

  function setValue(input, value) {
    if (document.activeElement !== input) input.value = value;
  }

  async function showQr(box, url) {
    if (qrFor === url && box.firstChild) return;
    qrFor = url;
    try {
      const svg = await call('qr', url);
      if (qrFor === url) box.innerHTML = svg; // made in main.js from the address alone: rectangles only
    } catch {
      box.textContent = '';
    }
  }

  function fill() {
    if (!settingsEl || !current) return;
    const el = settingsEl;
    const { settings } = current;
    el.querySelector('#psEnabled').checked = settings.enabled;
    setValue(el.querySelector('#psName'), settings.name);
    setValue(el.querySelector('#psPort'), String(settings.port));
    el.querySelector('#psCloseUnwatched').checked = settings.closeUnwatched !== false;
    setValue(el.querySelector('#psOverlayKey'), settings.overlayKey || '');
    setValue(el.querySelector('#psPadAs'), settings.padAs || 'match');

    const s = current.streaming;
    el.querySelector('#psStreaming').innerHTML = (s ? `
      <div class="ps-row">
        <span class="ps-row-main">
          <span class="ps-row-name"><span class="ps-dot"></span>Streaming ${escapeHtml(s.title)} to ${escapeHtml(s.to)}</span>
          <span class="ps-row-meta">${s.state === 'connected' ? `Since ${escapeHtml(new Date(s.since).toLocaleTimeString())}` : 'Connecting…'}</span>
        </span>
        <button type="button" class="action-btn secondary small" data-ps="stop-stream">Stop</button>
      </div>` : '') + (current.closing || []).map(c => `
      <div class="ps-row">
        <span class="ps-row-main">
          <span class="ps-row-name">${escapeHtml(c.title)} is no longer watched</span>
          <span class="ps-row-meta">It will be closed at ${escapeHtml(new Date(c.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }))} unless it's streamed again</span>
        </span>
        <button type="button" class="action-btn secondary small" data-ps="keep-running" data-id="${escapeHtml(c.gameId)}">Keep it running</button>
      </div>`).join('');

    const status = el.querySelector('#psStatus');
    status.classList.toggle('error', Boolean(current.error));
    status.classList.toggle('ok', current.running && !current.error);
    if (current.error) status.textContent = current.error;
    else if (current.running) status.textContent = 'On. Only phones on this network can connect, and only after pairing. If Windows asks whether to allow Game Library Manager on private networks, allow it.';
    else if (current.starting) status.textContent = 'Starting…';
    else status.textContent = 'Off. Nothing on this PC is listening for phones.';

    // Address and QR code
    const addressEl = el.querySelector('#psAddress');
    const urls = current.urls || [];
    if (!current.running) {
      addressEl.innerHTML = '';
      qrFor = null;
    } else if (!urls.length) {
      addressEl.innerHTML = '<p class="setting-hint error">This PC isn\'t on a network right now.</p>';
      qrFor = null;
    } else {
      if (!urls.includes(shownUrl)) shownUrl = urls[0];
      if (!addressEl.querySelector('.ps-qr')) {
        addressEl.innerHTML = `
          <div class="ps-address">
            <div class="ps-qr" aria-label="QR code of the address"></div>
            <div class="ps-address-text">
              <div class="ps-subheading">On your phone, open</div>
              <div class="ps-url-row"></div>
              <p class="setting-hint">Scan the code with the phone's camera, or type the address in its browser. The phone warns once that the connection isn't private: this PC made its own certificate, so choose <strong>Advanced → Proceed</strong> (Chrome) or <strong>Show Details → visit this website</strong> (Safari).</p>
              <p class="setting-hint ps-fingerprint"></p>
            </div>
          </div>`;
        qrFor = null;
      }
      const row = addressEl.querySelector('.ps-url-row');
      row.innerHTML = `${urls.length > 1
        ? `<select id="psUrl" data-save-now class="ps-url-select">${urls.map(u => `<option value="${escapeHtml(u)}"${u === shownUrl ? ' selected' : ''}>${escapeHtml(u)}</option>`).join('')}</select>`
        : `<code class="ps-url">${escapeHtml(shownUrl)}</code>`}
        <button type="button" class="action-btn secondary small" data-ps="copy">Copy</button>`;
      addressEl.querySelector('.ps-fingerprint').textContent = current.fingerprint
        ? `Certificate fingerprint (SHA-256), to compare with what the phone shows: ${current.fingerprint}` : '';
      showQr(addressEl.querySelector('.ps-qr'), shownUrl);
    }

    // Pairing
    const pairingEl = el.querySelector('#psPairing');
    clearInterval(countdown);
    countdown = null;
    if (current.pairing) {
      const pin = current.pairing.pin;
      pairingEl.innerHTML = `
        <p class="setting-hint">On the phone, open the address above and type this PIN:</p>
        <div class="ps-pin" aria-label="PIN">${escapeHtml(pin.slice(0, 3))} ${escapeHtml(pin.slice(3))}</div>
        <p class="setting-hint" id="psPinTimer"></p>
        <div class="backup-row"><button type="button" class="action-btn secondary small" data-ps="pair-cancel">Cancel</button></div>`;
      const tick = () => {
        const left = Math.max(0, Math.round((current.pairing ? current.pairing.expiresAt - Date.now() : 0) / 1000));
        const timer = pairingEl.querySelector('#psPinTimer');
        if (timer) timer.textContent = `Works once, for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')} more.`;
        if (left <= 0) load();
      };
      tick();
      countdown = setInterval(tick, 1000);
    } else {
      pairingEl.innerHTML = `
        <div class="backup-row">
          <button type="button" class="action-btn secondary small" data-ps="pair-start"${current.running ? '' : ' disabled'}>Pair a phone…</button>
        </div>`;
    }

    // Paired phones
    const devicesEl = el.querySelector('#psDevices');
    devicesEl.innerHTML = current.devices.length ? `
      <div class="ps-subheading">Paired phones</div>
      ${current.devices.map(d => `
        <div class="ps-row">
          <span class="ps-row-main">
            <span class="ps-row-name">${escapeHtml(d.name)}</span>
            <span class="ps-row-meta">${d.online ? '<span class="ps-dot"></span>Open now' : `Last seen ${escapeHtml(ago(d.lastSeen))}`}${d.lastAddress ? ` · ${escapeHtml(d.lastAddress)}` : ''}</span>
          </span>
          <button type="button" class="action-btn secondary small" data-ps="remove" data-id="${escapeHtml(d.id)}" data-name="${escapeHtml(d.name)}">Remove</button>
        </div>`).join('')}` : '';
  }

  glm.registerSettingsSection({ id: EXT, title: 'Phone Streaming', render, onOpen: load });
  glm.on(EXT, 'state', apply);
  load();
})();
