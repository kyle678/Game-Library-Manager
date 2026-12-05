// ===================================
// Contributions - registries for the parts of the library view that the app
// and extensions both add to (sort options, filters, tile badges, toolbar
// buttons, game menu items), the guard every callback runs through, and the
// small popup menu used by the sort button and the game context menu.
//
// Loaded before renderer.js, which registers the app's own entries (owner
// 'app'); extensions-ui.js registers extensions' entries for window.glm.
// Knows nothing about games itself.
// ===================================

/** A callback that failed in this many separate tasks is switched off until the window reloads. */
const CONTRIBUTION_MAX_FAILURES = 3;

// Failures are counted once per task (one render, one sort, one click), so a
// render that throws for all 500 tiles counts and logs once, not 500 times.
let contributionTask = 0;
let contributionTaskOpen = false;
function currentContributionTask() {
  if (!contributionTaskOpen) {
    contributionTaskOpen = true;
    contributionTask++;
    queueMicrotask(() => { contributionTaskOpen = false; });
  }
  return contributionTask;
}

function contributionLabel(owner) {
  return owner === 'app' ? '[app]' : `[ext:${owner}]`;
}

class ContributionRegistry {
  /** @param {string} kind e.g. 'sort option', used in messages */
  constructor(kind) {
    this.kind = kind;
    this.items = new Map(); // id -> entry, in registration order
    this.listeners = new Set();
  }

  /**
   * Add an entry ({ id, owner, ...callbacks }). Throws if the id is taken.
   * @returns {() => void} unregister
   */
  add(entry) {
    if (this.items.has(entry.id)) throw new Error(`${this.kind} "${entry.id}" already exists`);
    const item = { ...entry, registry: this, failures: 0, failedTask: -1, disabled: false };
    this.items.set(item.id, item);
    this._changed();
    return () => this.remove(item.id);
  }

  remove(id) {
    if (this.items.delete(id)) this._changed();
  }

  get(id) {
    const item = this.items.get(id);
    return item && !item.disabled ? item : null;
  }

  /** Entries that are still working, in registration order (the app's own come first). */
  list() {
    const result = [];
    for (const item of this.items.values()) if (!item.disabled) result.push(item);
    return result;
  }

  /** cb() after an entry is added, removed or switched off. Returns an unsubscribe function. */
  onChange(cb) {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  _changed() {
    for (const cb of this.listeners) {
      try { cb(); } catch (err) { console.error(`${this.kind} listener failed:`, err); }
    }
  }
}

/**
 * Note a failed callback: log it (once per task) and switch the entry off after
 * CONTRIBUTION_MAX_FAILURES tasks with failures, unless `keepOn` (clicks).
 */
function contributionFailed(item, what, err, keepOn = false) {
  const task = currentContributionTask();
  if (item.failedTask === task) return;
  item.failedTask = task;
  item.failures++;
  const registry = item.registry;
  console.error(contributionLabel(item.owner), `${registry.kind} "${item.id}" ${what} failed:`, err);
  if (!keepOn && item.failures >= CONTRIBUTION_MAX_FAILURES && !item.disabled) {
    item.disabled = true;
    console.error(contributionLabel(item.owner), `${registry.kind} "${item.id}" turned off until the window reloads, after failing ${item.failures} times`);
    registry._changed();
  }
}

function describeValue(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'an array';
  return typeof value === 'string' ? `a string ("${value.slice(0, 40)}")` : `${typeof value} ${String(value).slice(0, 40)}`;
}

const CONTRIBUTION_FAILED = Object.freeze({ ok: false });

/**
 * Run one callback of an entry. Never throws. `check(value)` returns true for an
 * acceptable return value; anything else counts as a failure.
 * @returns {{ ok: boolean, value?: any }}
 */
function callContribution(item, what, fn, args, check = null, { keepOn = false } = {}) {
  if (!item || item.disabled || typeof fn !== 'function') return CONTRIBUTION_FAILED;
  let value;
  try {
    value = fn(...args);
  } catch (err) {
    contributionFailed(item, what, err, keepOn);
    return CONTRIBUTION_FAILED;
  }
  if (value && typeof value.then === 'function') {
    // Async callbacks (clicks): report a rejection, but the result itself isn't used.
    value.then(null, (err) => contributionFailed(item, what, err, keepOn));
    return { ok: true, value: undefined };
  }
  if (check && !check(value)) {
    contributionFailed(item, what, new TypeError(`returned ${describeValue(value)}`), keepOn);
    return CONTRIBUTION_FAILED;
  }
  return { ok: true, value };
}

// ===================================
// Popup menu (sort menu, game context menu)
// ===================================

let openPopupMenu = null;

function closePopupMenu() {
  if (!openPopupMenu) return;
  const menu = openPopupMenu;
  openPopupMenu = null;
  menu.cleanup();
  menu.element.remove();
}

/**
 * Show a menu at a point or under an element. items: [{ label, onSelect, checked?,
 * disabled?, separatorBefore?, title? }]. Closed by a choice, a click elsewhere,
 * Escape, scrolling or resizing. Arrow keys move between items.
 */
function showPopupMenu({ items, x = 0, y = 0, anchor = null, className = '', label = 'Menu' }) {
  closePopupMenu();
  if (!items || items.length === 0) return;
  const menu = document.createElement('div');
  menu.className = `popup-menu ${className}`.trim();
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', label);
  items.forEach((item, i) => {
    if (item.separatorBefore && i > 0) {
      const sep = document.createElement('div');
      sep.className = 'popup-menu-separator';
      sep.setAttribute('role', 'separator');
      menu.appendChild(sep);
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'popup-menu-item';
    button.setAttribute('role', item.checked === undefined ? 'menuitem' : 'menuitemradio');
    if (item.checked !== undefined) button.setAttribute('aria-checked', String(Boolean(item.checked)));
    button.disabled = Boolean(item.disabled);
    if (item.title) button.title = item.title;
    const check = document.createElement('span');
    check.className = 'popup-menu-check';
    check.textContent = item.checked ? '✓' : '';
    const text = document.createElement('span');
    text.textContent = item.label;
    button.append(check, text);
    button.addEventListener('click', (e) => {
      e.stopPropagation();
      closePopupMenu();
      item.onSelect(e);
    });
    menu.appendChild(button);
  });
  document.body.appendChild(menu);

  // Keep the menu on screen.
  if (anchor) {
    const rect = anchor.getBoundingClientRect();
    x = rect.left;
    y = rect.bottom + 4;
  }
  const { width, height } = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4, Math.min(x, window.innerWidth - width - 4))}px`;
  menu.style.top = `${Math.max(4, y + height > window.innerHeight - 4 ? y - height : y)}px`;

  const buttons = () => [...menu.querySelectorAll('.popup-menu-item:not(:disabled)')];
  const onKey = (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      e.preventDefault();
      closePopupMenu();
      if (anchor) anchor.focus();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const list = buttons();
      const at = list.indexOf(document.activeElement);
      const next = e.key === 'ArrowDown' ? (at + 1) % list.length : (at - 1 + list.length) % list.length;
      if (list[next]) list[next].focus();
    } else if (e.key === 'Tab') {
      closePopupMenu();
    }
  };
  const onPointer = (e) => {
    if (!menu.contains(e.target)) closePopupMenu();
  };
  const onScroll = () => closePopupMenu();
  window.addEventListener('keydown', onKey, true);
  window.addEventListener('mousedown', onPointer, true);
  window.addEventListener('wheel', onScroll, { passive: true });
  window.addEventListener('resize', onScroll);
  window.addEventListener('blur', onScroll);
  openPopupMenu = {
    element: menu,
    cleanup() {
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('mousedown', onPointer, true);
      window.removeEventListener('wheel', onScroll);
      window.removeEventListener('resize', onScroll);
      window.removeEventListener('blur', onScroll);
    },
  };
  const first = menu.querySelector('[aria-checked="true"]:not(:disabled)') || buttons()[0];
  if (first) first.focus();
}
