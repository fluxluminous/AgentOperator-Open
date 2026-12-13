// Kept clips never go up ahead of speech (2026-12-09).
// The owner, 7:04 AM: "Long pause before agent started speaking". The phone was uploading the WAV of
// his 36 s hold (the "keep the clip for checking" upload, 1.17 MB) on a slow link, and every
// other web request queued behind it: the first spoken clip asked the Mac 10.3 s late
// (.agent/handoff/slow-first-audio-2026-12-09.md). So a kept clip now waits for its turn:
//
// - Never before the usual short delay (delayMs, the old fixed KEEP_DELAY_MS): his words go first.
// - Held while busy() names a reason: a reply is due and nothing sounds yet ("reply-due"), a
//   clip is queued but not sounding (being fetched, "audio-fetch"), or he is talking or a message
//   is being sent ("sending"). Released when busy() is clear: the reply is sounding (its first
//   audio is here) or the phone is idle.
// - One at a time, oldest first. An upload already going is never aborted.
// - Cap: after capMs held it goes even though a reply is still due (a long agent turn, a stuck
//   flag), but still never while a clip is being fetched; after hardCapMs it goes regardless.
// - Held clips live in this page's memory only: a reload or a closed app drops them (debug
//   clips; his message itself is safe in the outbox until the bridge has its words).
// Every hold and its release is logged (stt-keep-held, stt-keep-released) with why and how long.

export const KEEP_DELAY_MS = 1500; // after the words have gone up: never in their way
export const KEEP_CAP_MS = 120000; // a reply's first audio nearly always comes well inside 2 minutes
export const KEEP_HARD_CAP_MS = 300000; // even a stuck speech queue never holds a clip past 5 minutes
export const KEEP_POLL_MS = 1000; // how often a held clip looks again (onPlay also nudges at once)

/** Why a kept clip must wait now, or null. From the speech queue and the app's state:
 *  active (a clip playing or queued), audible (really sounding), paused (by him or the lock
 *  screen: nothing is being asked of the link for it), awaiting (a reply is due), sending (he
 *  is talking, or a message of his is on its way up). */
export function keepBusy({ active = false, audible = false, paused = false, awaiting = false, sending = false } = {}) {
  if (sending) return "sending";
  if (active && audible) return null; // a reply sounds: its first audio is here
  if (active && !paused) return "audio-fetch"; // queued, not sounding: being fetched or about to start
  if (awaiting && !active) return "reply-due";
  return null;
}

export class KeepGate {
  constructor({ busy = () => null, sounding = () => false, log = () => {}, now = () => Date.now(), setTimer = (f, ms) => setTimeout(f, ms), clearTimer = (t) => clearTimeout(t), delayMs = KEEP_DELAY_MS, capMs = KEEP_CAP_MS, hardCapMs = KEEP_HARD_CAP_MS, pollMs = KEEP_POLL_MS } = {}) {
    Object.assign(this, { busy, sounding, log, now, setTimer, clearTimer, delayMs, capMs, hardCapMs, pollMs });
    this.items = []; // {uid, send, readyAt, heldWhy, heldAt, done}
    this.sending = null; // {uid, startedAt} while an upload is going
    this.timer = null;
  }

  /** Queue one upload (send() returns its promise). Resolves when it has gone up or failed. */
  add(uid, send) {
    return new Promise((done) => {
      this.items.push({ uid, send, readyAt: this.now() + this.delayMs, heldWhy: null, heldAt: 0, done });
      this.pump();
    });
  }

  /** Look again now (a clip began sounding, say). */
  nudge() {
    this.pump();
  }

  /** How long the upload going now has been out (0: none). For the health check's log line. */
  inFlightMs() {
    return this.sending ? Math.max(0, this.now() - this.sending.startedAt) : 0;
  }

  get size() {
    return this.items.length;
  }

  _later(ms) {
    if (this.timer) this.clearTimer(this.timer);
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.pump();
    }, Math.max(0, ms));
  }

  pump() {
    if (this.sending) return; // one at a time: the next looks again when this one ends
    const it = this.items[0];
    if (!it) return;
    const t = this.now();
    if (t < it.readyAt) return this._later(it.readyAt - t);
    let why = null;
    try {
      why = this.busy() || null;
    } catch {
      why = null;
    }
    const held = t - it.readyAt;
    let over = null;
    if (why && held >= this.hardCapMs) over = "hard-cap";
    else if (why && why !== "audio-fetch" && held >= this.capMs) over = "cap";
    if (why && !over) {
      if (it.heldWhy !== why) {
        // First hold, or the reason changed (reply due, then a clip being fetched): one line each.
        this.log("stt-keep-held", { uid: it.uid, why, was: it.heldWhy, heldMs: held, queued: this.items.length });
        it.heldWhy = why;
        if (!it.heldAt) it.heldAt = t;
      }
      return this._later(this.pollMs);
    }
    this.items.shift();
    if (it.heldAt) {
      let s = false;
      try {
        s = Boolean(this.sounding());
      } catch {}
      this.log("stt-keep-released", { uid: it.uid, why: over || (s ? "speaking" : "idle"), heldFor: it.heldWhy, waitedMs: t - it.heldAt, still: over ? why : null, queued: this.items.length });
    }
    this.sending = { uid: it.uid, startedAt: t };
    let p;
    try {
      p = Promise.resolve(it.send());
    } catch (err) {
      p = Promise.reject(err);
    }
    p.catch(() => {}).then(() => {
      this.sending = null;
      it.done();
      this.pump();
    });
  }
}
