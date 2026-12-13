// deploywait.js: a bridge deploy waiting for his quiet gap, and his one press that releases it.
// The owner, Dec 9, 2026, about 2:24 PM: [the owner's words, omitted]
// 
//
// The bridge says when a deploy starts and stops waiting (deploy_waiting events, sessions.py
// drain; a page that connects during the wait gets it at once). While one waits the header's
// "Update now" pill shows with the build's short id. One press: the pill goes at once (no second
// press, no confirmation), the page asks the bridge to release the wait (POST api/deploy/release),
// and the press carries through: when the restarted bridge has the new build, this page reloads
// into it at once, without a second "Update now". A release by an agent on his word carries the
// same way to every page. Pure, so node tests run it.

/** How long a press (or a release) still counts when the new build arrives. */
export const CARRY_MS = 20 * 60 * 1000;

export class DeployWait {
  constructor() {
    this.wait = null; // {commit, reason, since} while a deploy waits on this bridge
    this.pressedAt = 0; // his press on this page, for this wait
    this.givenAt = 0; // the release (his press here, or by anyone) to carry into the reload
  }

  /** A deploy_waiting event. Returns "shown", "over" or null (nothing changed). */
  apply(ev, now = Date.now()) {
    if (!ev || ev.type !== "deploy_waiting") return null;
    if (ev.waiting) {
      const same = this.wait && this.wait.since === ev.since && this.wait.commit === (ev.commit || "");
      this.wait = { commit: String(ev.commit || ""), reason: String(ev.reason || ""), since: ev.since || 0 };
      if (!same) this.pressedAt = 0;
      if (ev.released) this.givenAt ||= now; // released already (a page connecting late)
      return same ? null : "shown";
    }
    const was = this.wait;
    this.wait = null;
    this.pressedAt = 0;
    if (ev.released?.by && ev.outcome !== "deferred") this.givenAt ||= now; // his release, from any page or an agent
    if (ev.outcome === "deferred") this.givenAt = 0; // nothing restarts: nothing to carry
    return was ? "over" : null;
  }

  /** Is the pill up for a waiting deploy? */
  get showPill() {
    return Boolean(this.wait && !this.pressedAt);
  }

  /** The pill's words: "Update now" and the build id. */
  label() {
    const id = this.wait?.commit ? this.wait.commit.slice(0, 7) : "";
    return id ? `Update now · ${id}` : "Update now";
  }

  /** His press: true if it releases a waiting deploy (the pill goes now), false if none waits. */
  press(now = Date.now()) {
    if (!this.showPill) return false;
    this.pressedAt = now;
    this.givenAt = now;
    return true;
  }

  /** The new build has arrived: was "Update now" already given (then the reload goes at once)?
   *  Used once. */
  takeCarried(now = Date.now()) {
    const ok = Boolean(this.givenAt && now - this.givenAt < CARRY_MS);
    this.givenAt = 0;
    return ok;
  }
}
