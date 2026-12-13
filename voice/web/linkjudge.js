// linkjudge.js: when is the link to the Mac down? Pure; the clock is injected.
//
// 2026-11-19 (reconnect-causes-2026-11-19.md): the phone reached redmac through a Tailscale
// relay that stalls for seconds at a time. ONE missed health poll (2 s timeout) marked the link
// down: 32 link-downs in 3 hours, 17 of them while the stream stayed open and working, median
// outage 6 s, 24 of 37 under 8 s. So the link is down only on sustained evidence: failed checks
// (health polls, the roster) at least minFails times, spanning at least downAfterMs, with no
// sign of life in between. Any sign of life (a health answer, any message on the stream,
// pongs included) clears the count. A stall that clears before that is "ridden out": nothing
// on screen, no sound, one telemetry line with its length.
//
// downAfterMs 10 s: absorbs the common stalls (about 70% of today's episodes were 10 s or
// less, and those include the old logic's own reconnect time) while a real outage is still
// declared within about 12 s, close to when the old banner showed (8 s after a 2 s timeout).

export const LINK_JUDGE = {
  downAfterMs: 10000, // failures must span this long
  minFails: 2, // and be at least this many checks
  recheckMs: 3000, // while in doubt, look again this soon
  healthTimeoutMs: 4000, // one health poll may take this long on a relayed path
};

export class LinkJudge {
  constructor({ now = () => Date.now(), schedule = {} } = {}) {
    this.now = now;
    this.s = { ...LINK_JUDGE, ...schedule };
    this.down = false;
    this.since = 0; // when the evidence began (the first failed check started)
    this.fails = 0;
    this.srcs = new Set();
    this.lastErr = "";
    this.lastAliveAt = 0;
    this.lastAliveBy = "";
  }

  /** In doubt: a check failed, but not enough to say the link is down. */
  get suspect() {
    return !this.down && this.fails > 0;
  }

  _reset() {
    this.since = 0;
    this.fails = 0;
    this.srcs = new Set();
    this.lastErr = "";
  }

  /** A sign of life (by: "health" | "ws" | ...). Returns null (nothing was wrong),
   * {event: "ridden", ms, fails, srcs} (a stall cleared before it counted), or
   * {event: "up", ms, since} (the link was down and is back). */
  alive(by = "") {
    const now = this.now();
    this.lastAliveAt = now;
    this.lastAliveBy = by;
    if (this.down) {
      const r = { event: "up", ms: now - this.since, since: this.since, by };
      this.down = false;
      this._reset();
      return r;
    }
    if (!this.fails) return null;
    const r = { event: "ridden", ms: now - this.since, fails: this.fails, srcs: [...this.srcs], by };
    this._reset();
    return r;
  }

  /** A check failed (src: "health" | "sessions" | ...). startedAt: when the request went out
   * (a timeout says nothing about the moments before it). Returns null (already down),
   * {event: "suspect", fails, spanMs} or {event: "down", since, evidence}. */
  fail(src, { startedAt = null, err = "" } = {}) {
    if (this.down) return null;
    const now = this.now();
    // Evidence starts when the request went out, but never before the last sign of life.
    const start = Math.max(startedAt ?? now, this.lastAliveAt);
    if (!this.fails) this.since = Math.min(start, now);
    this.fails++;
    this.srcs.add(src);
    this.lastErr = String(err || "").slice(0, 200);
    const spanMs = now - this.since;
    if (this.fails < this.s.minFails || spanMs < this.s.downAfterMs) return { event: "suspect", fails: this.fails, spanMs };
    this.down = true;
    return {
      event: "down",
      since: this.since,
      evidence: { fails: this.fails, spanMs, srcs: [...this.srcs], err: this.lastErr, aliveAgoMs: this.lastAliveAt ? now - this.lastAliveAt : null, lastAliveBy: this.lastAliveBy || null },
    };
  }

  /** Down on other evidence (the stream did not come back in 30 s): say so here too, so the
   * next sign of life brings it back. since: when that evidence began. */
  markDown(since = this.now()) {
    if (this.down) return;
    this.down = true;
    this.since = this.since && this.fails ? Math.min(this.since, since) : since;
  }

  /** Up on other evidence. */
  markUp() {
    this.down = false;
    this._reset();
  }
}
