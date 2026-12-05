// ===================================
// Game Streaming, adaptive quality (runs in the host's capture window; also
// loadable in Node for tests). Once a second it looks at how the stream is
// doing and picks a step on a ladder of resolution, frame rate and bitrate,
// to keep latency steady rather than to keep the picture sharp at any cost.
//
// Signs of trouble (any of them, two seconds in a row, steps down; severe
// trouble steps down two at once, after one second):
//   - packets lost (over 3 %)
//   - the round trip grows well past its usual value (a queue is building)
//   - the client's buffer grows, or its picture freezes, or it shows far
//     fewer frames than are sent (it can't decode them in time)
//   - the encoder can't keep up (Chromium's qualityLimitationReason 'cpu')
//   - the encoder is held back by bandwidth and the estimate stays below
//     this step's bitrate: jump straight to a step that fits (not in the
//     first seconds, while the estimate ramps up)
// Steps up after a quiet spell (10 s at first). A step up that's followed by
// trouble within 15 s doubles that wait, up to 2 minutes, so the quality
// doesn't keep bouncing at the edge of what the network can carry.
//
// The client picks a priority for Automatic (how much delay and buffering
// count as trouble: PRIORITIES) and a frame rate cap (30, 60 or 120; 120 lifts
// the 60 fps steps when the host's display is fast enough).
// ===================================
(function (root) {
  // Lowest to highest. Resolution goes before frame rate: for games a smooth
  // 60 fps reads better than sharp 30 fps.
  const LADDER = [
    { height: 360, fps: 30, kbps: 1000 },
    { height: 540, fps: 30, kbps: 1800 },
    { height: 540, fps: 60, kbps: 2800 },
    { height: 720, fps: 60, kbps: 4500 },
    { height: 720, fps: 60, kbps: 6500 },
    { height: 900, fps: 60, kbps: 9000 },
    { height: 1080, fps: 60, kbps: 12000 },
    { height: 1080, fps: 60, kbps: 16000 },
    { height: 1080, fps: 60, kbps: 20000 },
  ];

  // Modes the client can pick. 'auto' moves over the whole ladder; the others stay on one step.
  const MODES = {
    auto: { label: 'Automatic', fixed: null, start: 7 },
    high: { label: 'High (1080p, 60 fps)', fixed: 8 },
    medium: { label: 'Medium (720p, 60 fps)', fixed: 4 },
    low: { label: 'Low (540p, 60 fps)', fixed: 2 },
  };

  // What Automatic aims for: lowest delay drops sooner and climbs slower.
  //   jitterMs  the client's buffer counts as trouble past this
  //   rttAdd, rttMul  the round trip counts as trouble past base + rttAdd and base * rttMul
  //   upWait    seconds of quiet before the first step up
  //   headroom  the share of the bandwidth estimate a step's bitrate may use
  const PRIORITIES = {
    latency: { label: 'Lowest delay', jitterMs: 40, rttAdd: 25, rttMul: 1.3, upWait: 15, headroom: 0.75 },
    balanced: { label: 'Balanced', jitterMs: 80, rttAdd: 40, rttMul: 1.5, upWait: 10, headroom: 0.9 },
    quality: { label: 'Sharpest picture', jitterMs: 150, rttAdd: 80, rttMul: 2, upWait: 8, headroom: 0.95 },
  };
  const FPS_CAPS = [30, 60, 120];
  const cleanPriority = p => (PRIORITIES[p] ? p : 'balanced');
  const cleanFps = f => (FPS_CAPS.includes(Number(f)) ? Number(f) : 60);

  const BAD_TICKS_TO_DROP = 2;
  const HOLD_AFTER_DROP_S = 4;
  const UP_WAIT_MAX_S = 120;
  const UNSTABLE_AFTER_UP_S = 15;
  const RTT_WINDOW = 30;
  const WARMUP_S = 5;
  // After the quality changes, the encoder restarts at the new rate and the
  // client's buffer briefly jumps: don't judge it for this long.
  const SETTLE_S = 6;

  /** The highest step whose bitrate fits a bandwidth estimate, or null without one. */
  function bandwidthLevel(kbps, headroom = 0.9) {
    if (!(kbps > 0)) return null;
    let best = 0;
    for (let i = 0; i < LADDER.length; i++) if (LADDER[i].kbps <= kbps * headroom) best = i;
    return best;
  }

  class QualityController {
    /**
     * @param {string} mode one of MODES
     * @param {{ priority?: string, fps?: number }} [opts] see PRIORITIES and FPS_CAPS
     */
    constructor(mode = 'auto', { priority = 'balanced', fps = 60 } = {}) {
      this.priority = cleanPriority(priority);
      this.fpsCap = cleanFps(fps);
      this.setMode(mode);
      this.rtts = [];
      this.badTicks = 0;
      this.goodTicks = 0;
      this.holdTicks = 0;
      this.sinceUp = Infinity;
      this.reason = 'starting';
      this.lastClient = null;
      this.ticks = 0;
      this.lowBandwidthTicks = 0;
      this.settle = SETTLE_S;
    }

    setMode(mode) {
      this.mode = MODES[mode] ? mode : 'auto';
      const m = MODES[this.mode];
      this.level = m.fixed !== null ? m.fixed : m.start;
      this.reason = m.fixed !== null ? 'fixed' : 'starting';
      this.badTicks = 0;
      this.goodTicks = 0;
      this.upWait = PRIORITIES[this.priority].upWait;
      return this.current();
    }

    /** What Automatic aims for (PRIORITIES); doesn't move the current step. */
    setPriority(priority) {
      this.priority = cleanPriority(priority);
      this.upWait = Math.max(this.upWait, PRIORITIES[this.priority].upWait);
      return this.current();
    }

    /** 30, 60 or 120 frames a second at most. */
    setFpsCap(fps) {
      this.fpsCap = cleanFps(fps);
      return this.current();
    }

    current() {
      const step = LADDER[this.level];
      // The full-rate steps (60) follow the cap up to 120; the 30 fps steps stay at 30 or less.
      const fps = step.fps >= 60 ? this.fpsCap : Math.min(step.fps, this.fpsCap);
      return { ...step, fps, level: this.level, mode: this.mode, reason: this.reason, priority: this.priority, fpsCap: this.fpsCap };
    }

    /**
     * One second of stats. Returns the step to use (the same object shape as
     * current()) and whether it changed.
     * @param {object} s
     * @param {number} [s.rttMs]          round trip (RTCP), host side
     * @param {number} [s.lossFraction]   0-1, from the client's receiver reports
     * @param {number} [s.availableKbps]  the bandwidth estimate
     * @param {string} [s.limitedBy]      qualityLimitationReason
     * @param {number} [s.sentKbps]       what the video actually sent this second
     * @param {object} [s.client]         the client's own view: { fps, jitterMs, freezes, at, sentFps }
     * @param {number} [s.now]            ms clock, for how fresh the client's view is
     */
    tick(s) {
      const before = this.level;
      if (MODES[this.mode].fixed !== null) return { ...this.current(), changed: false };
      this.sinceUp += 1;
      this.ticks += 1;
      if (this.settle > 0) this.settle -= 1;
      const trouble = this._trouble(s);
      const fit = bandwidthLevel(s.availableKbps, PRIORITIES[this.priority].headroom);
      // Only when the encoder says bandwidth holds it back: on a quiet scene the
      // estimate stays low just because little is sent.
      // And only when most of the estimate is in use: Chromium also says
      // 'bandwidth' when its estimate is low because little was being sent.
      const using = !(s.sentKbps >= 0) || s.sentKbps >= s.availableKbps * 0.7;
      const squeezed = s.limitedBy === 'bandwidth' && using && fit !== null && fit < this.level && this.ticks > WARMUP_S;
      this.lowBandwidthTicks = squeezed ? this.lowBandwidthTicks + 1 : 0;

      if (this.holdTicks > 0) this.holdTicks -= 1;
      if (this.lowBandwidthTicks >= BAD_TICKS_TO_DROP) {
        this._down(fit, `bandwidth about ${(s.availableKbps / 1000).toFixed(1)} Mbit/s`);
      } else if (trouble) {
        this.badTicks += 1;
        this.goodTicks = 0;
        // Severe: two steps at once, right away (and again 2 s after a drop, not sooner:
        // a queue takes a moment to drain).
        if (trouble.severe && this.holdTicks <= HOLD_AFTER_DROP_S - 2 && this.level > 0) this._down(this.level - 2, trouble.reason);
        else if (this.badTicks >= BAD_TICKS_TO_DROP && this.holdTicks === 0 && this.level > 0) {
          this._down(this.level - 1, trouble.reason);
        }
      } else {
        this.badTicks = 0;
        this.goodTicks += 1;
        // The estimate rarely rises far past what's sent, so it can't show room
        // for the next step; it can show there's none (below this step).
        const room = fit === null || fit >= this.level;
        if (this.goodTicks >= this.upWait && this.level < LADDER.length - 1 && room) {
          this.level += 1;
          this.goodTicks = 0;
          this.sinceUp = 0;
          this.settle = SETTLE_S;
          this.reason = 'connection steady';
        }
      }
      return { ...this.current(), changed: this.level !== before };
    }

    _down(level, reason) {
      this.lowBandwidthTicks = 0;
      if (this.sinceUp <= UNSTABLE_AFTER_UP_S) this.upWait = Math.min(UP_WAIT_MAX_S, this.upWait * 2);
      this.level = Math.max(0, level);
      this.reason = reason;
      this.badTicks = 0;
      this.goodTicks = 0;
      this.holdTicks = HOLD_AFTER_DROP_S;
      this.settle = SETTLE_S;
      this.sinceUp = Infinity;
    }

    /** { reason, severe } when the stream is in trouble this second, else null. */
    _trouble(s) {
      const p = PRIORITIES[this.priority];
      const bad = (reason, severe = false) => ({ reason, severe });
      if (typeof s.rttMs === 'number' && s.rttMs >= 0) {
        this.rtts.push(s.rttMs);
        if (this.rtts.length > RTT_WINDOW) this.rtts.shift();
      }
      // The network: losses and a growing queue (the worse of the two).
      const base = this.rtts.length >= 3 ? Math.min(...this.rtts) : null;
      // A queue that's already draining (after a drop) isn't new trouble.
      const draining = typeof this.prevRtt === 'number' && s.rttMs < this.prevRtt * 0.9;
      this.prevRtt = s.rttMs;
      const lost = s.lossFraction > 0.03 ? bad(`${Math.round(s.lossFraction * 100)} % of packets lost`, s.lossFraction > 0.1) : null;
      const delayed = base !== null && !draining && s.rttMs > base + p.rttAdd && s.rttMs > base * p.rttMul
        ? bad(`delay up to ${Math.round(s.rttMs)} ms`, s.rttMs > base + p.rttAdd * 4) : null;
      if (lost || delayed) return (delayed && delayed.severe ? delayed : null) || lost || delayed;
      if (s.limitedBy === 'cpu') return bad('the encoder is busy');
      const c = s.client;
      const fresh = c && typeof s.now === 'number' && s.now - c.at < 3000 && this.settle === 0;
      if (fresh) {
        // A still screen sends few frames, which the client can mistake for
        // freezes and buffering: judge those only while frames flow at full rate.
        const flowing = c.sentFps >= this.current().fps * 0.8;
        const froze = this.lastClient && c.freezes > this.lastClient.freezes;
        this.lastClient = c;
        if (flowing && c.jitterMs > p.jitterMs) return bad(`the other PC is buffering ${Math.round(c.jitterMs)} ms`, c.jitterMs > p.jitterMs * 3);
        if (flowing && froze) return bad('the picture froze');
        if (flowing && c.fps > 0 && c.fps < c.sentFps * 0.75) return bad('the other PC drops frames');
      }
      return null;
    }
  }

  const api = { LADDER, MODES, PRIORITIES, FPS_CAPS, QualityController };
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.GsAdapt = api;
}(typeof window !== 'undefined' ? window : globalThis));
