// The "Updating" banner holds from the start of an update until the app is ready again
// (L-299, the owner, Dec 17, 2026)
//
// What hid it early (his phone, Dec 17, 2:04 PM): the bridge said , the banner said
// "Updating"; the stream came back at 14:04:16.9 and the reconnect cleared the banner at 18.5
// (afterReconnect, setUpdating(false)) while the page was still the old build. The old page
// then looked like itself for about 6 s (the bridge was still starting, update-wait-bridge-starting),
// reloaded at 24.2, and the new page showed nothing about the update until it was up at 27.3.
//
// Now: the update writes a mark in sessionStorage (it survives the reload in the same tab) when it
// starts (app.js announceUpdating). While the mark is there the banner says the approved words,
// "Updating. Back in a moment"; the new page shows them from its first paint (index.html, right
// under the banner), and the mark goes only when the page is ready (ready() below): the stream to
// the Mac open, the bridge answered after that with this page's own build, the first reads done
// (the roster), and the state an update reload keeps (mic, hands-free) restored.
//
// Safety limit: an update that does not finish within HOLD_MAX_MS never leaves the banner up for
// good. The mark is dropped and a plain line says so for FAILED_SHOW_MS (nothing spoken); the link
// banner's own words take over if the Mac is still out of reach (it says it keeps retrying).

export const HOLD_KEY = "fleetvoice.updateHold";
export const HOLD_MAX_MS = 90000; // the longest an update may say "Updating"
export const FAILED_SHOW_MS = 20000; // the "did not finish" line stays this long, then goes
export const UPDATING_TEXT = "Updating. Back in a moment"; // the approved words (reconnect.js linkBanner)
export const FAILED_TEXT = "The update did not finish. The app keeps working on this version and tries again by itself.";

/** Is this page ready to be used after an update? Every fact must hold. */
export function updateReady({ linkOpen = false, versionOk = false, bootDone = false, restored = false, reloadComing = false } = {}) {
  return Boolean(linkOpen && versionOk && bootDone && restored && !reloadComing);
}

export class UpdateHold {
  /** store: { get(): object|null, set(v|null) }; now: clock. */
  constructor({ store, now = () => Date.now() } = {}) {
    this.store = store;
    this.now = now;
    this.failedAt = 0;
  }

  read() {
    try {
      const v = this.store.get();
      return v && typeof v.since === "number" ? v : null;
    } catch {
      return null;
    }
  }

  write(v) {
    try {
      this.store.set(v);
    } catch {}
  }

  /** An update starts (a bridge restart or a reload into a new build). One mark per update. */
  start(why = "") {
    const cur = this.read();
    const now = this.now();
    if (cur && now - cur.since < HOLD_MAX_MS) return false;
    this.failedAt = 0;
    this.write({ since: now, why });
    return true;
  }

  get holding() {
    return Boolean(this.read());
  }

  /** The page is ready (updateReady): the mark goes. Returns the hold's length in ms, or -1. */
  ready(facts) {
    const cur = this.read();
    if (!cur || !updateReady(facts)) return -1;
    this.write(null);
    return this.now() - cur.since;
  }

  /** What the banner says for the update: { text, recheckMs, failed }. "" shows nothing. */
  view() {
    const now = this.now();
    const cur = this.read();
    if (cur) {
      const age = now - cur.since;
      if (age < HOLD_MAX_MS) return { text: UPDATING_TEXT, recheckMs: HOLD_MAX_MS - age + 50, failed: false };
      this.write(null); // the safety limit: never up for good
      this.failedAt = now;
    }
    if (this.failedAt && now - this.failedAt < FAILED_SHOW_MS) {
      return { text: FAILED_TEXT, recheckMs: FAILED_SHOW_MS - (now - this.failedAt) + 50, failed: true, justFailed: Boolean(cur) };
    }
    this.failedAt = 0;
    return { text: "", recheckMs: 0, failed: false };
  }
}

/** The mark read at first paint (index.html has its own copy of this rule, without modules). */
export function holdShowsAtLoad(raw, now = Date.now()) {
  try {
    const v = JSON.parse(raw || "null");
    return Boolean(v && typeof v.since === "number" && now - v.since < HOLD_MAX_MS);
  } catch {
    return false;
  }
}
