// ===================================
// Phone Streaming: moving around the page with a controller (the library,
// the game sheet, the stream menu). Turns a controller's state into presses:
// up / down / left / right (d-pad or left stick, repeating while held), a
// (Cross), b (Circle), start (Options), back (Share).
// ===================================
window.PadNav = () => {
  const BIT = { up: 1, down: 2, left: 4, right: 8, a: 16, b: 32, start: 64, back: 128, x: 256, y: 512 };
  const DIRS = BIT.up | BIT.down | BIT.left | BIT.right;
  let prev = 0;
  let repeatAt = 0;
  let ignore = 0; // held when reset: not pressed until let go

  const pressed = (gp, i) => Boolean(gp.buttons[i] && gp.buttons[i].pressed);

  function held(gp) {
    let m = 0;
    if (pressed(gp, 12) || gp.axes[1] < -0.5) m |= BIT.up;
    if (pressed(gp, 13) || gp.axes[1] > 0.5) m |= BIT.down;
    if (pressed(gp, 14) || gp.axes[0] < -0.5) m |= BIT.left;
    if (pressed(gp, 15) || gp.axes[0] > 0.5) m |= BIT.right;
    if (pressed(gp, 0)) m |= BIT.a;
    if (pressed(gp, 1)) m |= BIT.b;
    if (pressed(gp, 2)) m |= BIT.x;
    if (pressed(gp, 3)) m |= BIT.y;
    if (pressed(gp, 9)) m |= BIT.start;
    if (pressed(gp, 8)) m |= BIT.back;
    return m;
  }

  return {
    /** The presses since the last poll: { up, down, left, right, a, b, x, y, start, back }. */
    poll(gp, now = performance.now()) {
      let m = held(gp);
      ignore &= m;
      m &= ~ignore;
      const fresh = m & ~prev;
      // A direction held repeats after 400 ms, every 120 ms.
      const repeat = (m & DIRS) && (m & DIRS) === (prev & DIRS) && now >= repeatAt ? m & DIRS : 0;
      if (fresh & DIRS) repeatAt = now + 400;
      else if (repeat) repeatAt = now + 120;
      prev = m;
      const act = fresh | repeat;
      const out = {};
      for (const [name, bit] of Object.entries(BIT)) out[name] = Boolean(act & bit);
      return out;
    },
    /** Whatever is held now doesn't count as pressed until it's let go. */
    reset(gp) {
      ignore = gp ? held(gp) : ~0;
      prev = 0;
    },
  };
};

/** The first connected controller with the standard layout, or null. */
window.firstPad = () => {
  const list = navigator.getGamepads ? [...navigator.getGamepads()] : [];
  return list.find(gp => gp && gp.connected && gp.mapping === 'standard') || null;
};
