// ===================================
// Unsaved changes in Settings. Loaded before renderer.js.
//
// Controls in the Settings window save when they get a "change" event. This holds that event
// back, for the app's own controls and every extension's, and hands it over when the user
// presses Save. Discard puts the old values back. Extensions need no code for it.
//
// Not held: password boxes, and anything inside [data-save-now] (boxes a button reads, switches
// that take effect at once). "input" events always go through, so a preview can follow a change
// before it's saved.
// ===================================
const settingsDraft = (() => {
  const held = new Map();       // control -> the value the user gave it
  const extra = new Map();      // name -> { save, discard }: changes that aren't a control's (the accent color)
  const before = new WeakMap(); // control -> its value before the user touched it
  let window_ = null;
  let reloadForms = () => {};
  let handingOver = false;

  const isBox = el => el.type === 'checkbox' || el.type === 'radio';
  const read = el => (isBox(el) ? el.checked : el.value);
  const write = (el, value) => { if (isBox(el)) el.checked = value; else el.value = value; };
  const holds = el => el instanceof Element && el.matches('input, select, textarea')
    && !['password', 'file', 'button', 'submit'].includes(el.type) && !el.closest('[data-save-now]');

  const count = () => {
    for (const el of [...held.keys()]) {
      if (el.isConnected) continue;
      const again = el.id && document.getElementById(el.id); // drawn again since
      if (again && !held.has(again)) held.set(again, held.get(el));
      held.delete(el);
    }
    return held.size + extra.size;
  };

  function show() {
    const n = count();
    document.getElementById('settingsUnsaved').textContent = n === 0 ? '' : `${n} unsaved change${n === 1 ? '' : 's'}`;
    document.getElementById('settingsSave').disabled = n === 0;
    document.getElementById('settingsDiscard').disabled = n === 0;
  }

  function hold(el) {
    const value = read(el);
    if (before.has(el) && before.get(el) === value) held.delete(el); // back to what it was
    else held.set(el, value);
    show();
  }

  /** A form was filled in again (new status, another control saved): keep showing the unsaved values. */
  function keep() {
    if (handingOver || count() === 0) return;
    for (const [el, value] of held) {
      if (read(el) === value) continue;
      write(el, value);
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  }

  function save() {
    count();
    const controls = [...held];
    const others = [...extra.values()];
    held.clear();
    extra.clear();
    handingOver = true;
    try {
      // All at once, so a form filled in again by the first one can't undo the rest.
      for (const [el, value] of controls) write(el, value);
      for (const [el, value] of controls) {
        write(el, value);
        before.set(el, value);
        el.dispatchEvent(new Event('change', { bubbles: true }));
      }
    } finally {
      handingOver = false;
    }
    for (const change of others) change.save();
    show();
  }

  function discard() {
    count();
    const controls = [...held.keys()];
    const others = [...extra.values()];
    held.clear();
    extra.clear();
    if (controls.length + others.length === 0) return;
    handingOver = true;
    try {
      for (const el of controls) {
        if (!before.has(el)) continue;
        write(el, before.get(el));
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
    } finally {
      handingOver = false;
    }
    for (const change of others) change.discard();
    show();
    reloadForms();
  }

  /** Ask about unsaved changes. Resolves to false if the user goes back to them. */
  function leave() {
    const n = count();
    if (n === 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      let answer = false;
      const box = glmOpenOverlay({
        className: 'unsaved-modal',
        html: `
          <h2>Save your changes?</h2>
          <p class="setting-hint">${n === 1 ? 'One setting was changed' : `${n} settings were changed`} but not saved yet.</p>
          <div class="unsaved-buttons">
            <button type="button" class="secondary-btn" data-answer="back">Keep editing</button>
            <button type="button" class="secondary-btn" data-answer="discard">Discard</button>
            <button type="button" class="primary-btn" data-answer="save">Save</button>
          </div>`,
        onClose: () => resolve(answer),
      });
      box.body.addEventListener('click', (e) => {
        const what = e.target.closest('[data-answer]')?.dataset.answer;
        if (!what) return;
        answer = what !== 'back';
        box.close();
        if (what === 'save') save();
        if (what === 'discard') discard();
      });
      box.body.querySelector('[data-answer="save"]').focus();
    });
  }

  function setup(el, reload) {
    window_ = el;
    reloadForms = reload;
    const remember = (control) => { if (control && holds(control) && !held.has(control)) before.set(control, read(control)); };
    window_.addEventListener('pointerdown', (e) => {
      remember(e.target);
      remember(e.target.closest('label')?.control);
    }, true);
    // A read-only box takes a shortcut, and may show a hint once it has the focus.
    window_.addEventListener('focusin', (e) => { if (!e.target.readOnly) remember(e.target); }, true);
    window_.addEventListener('focusout', () => setTimeout(keep), true);
    window_.addEventListener('input', (e) => { if (!handingOver && holds(e.target)) hold(e.target); }, true);
    window_.addEventListener('change', (e) => {
      if (handingOver || !holds(e.target)) return;
      e.stopImmediatePropagation();
      hold(e.target);
    }, true);
    document.getElementById('settingsSave').addEventListener('click', save);
    document.getElementById('settingsDiscard').addEventListener('click', discard);
    show();
  }

  return {
    setup, keep, leave,
    /** Hold a change that isn't a control's. */
    set(name, change) { extra.set(name, change); show(); },
    /** Everything was replaced (an import): forget the changes. */
    forget() { held.clear(); extra.clear(); show(); },
  };
})();
