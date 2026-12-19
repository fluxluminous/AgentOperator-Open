// speechowner.js: the one speech owner, page side (2026-11-12).
//
// The cause (his phone's
// log): the page, kept awake behind the lock screen by the live microphone, spoke each reply as
// it streamed in while the app's own reply speaker (after an Action button or Lock Screen talk)
// spoke the same reply again; nothing tied the two together.
//
// Every clip the page's speech queue plays asks for the floor first (SpeechQueue's gate):
//  - In the iPhone app the shell is the authority (SpeechOwner.swift, Capacitor.Plugins.SpeechOwner):
//    the page asks it, waits while another voice speaks, never says a reply another speaker
//    started, and stops at once when the shell gives the floor away (event "speech" revoked).
//    The shell also refuses a page speech clip without the current grant at the player itself.
//  - In a browser (no shell) the same rules run here, with the page as the only speaker.
// Rules (the same in SpeechOwnerPure.swift): an automatic reply is said at most once per device;
// something he asks for (replay, previous, resume, a spoken cue) takes the floor after the
// holder is silent; an automatic start waits while the floor is held (also while paused);
// a holder silent and quiet for staleAfter seconds can be taken over. SpeechOwnerPure.swift's
// rules 7 and 8 (a reply counts as started once its player is heard; away, a page not heard
// within seconds of its grant loses the floor, event "speech" revoked by "silent") are the
// shell's alone: in a browser the page is the only producer, so the local rules keep marking a
// reply at its grant.

export const KINDS = ["reply", "replay", "previous", "resume", "cue"];
const asked = (kind) => kind !== "reply";

/** The rules, pure (mirror of SpeechArbiter in SpeechOwnerPure.swift). */
export class SpeechArbiter {
  constructor({ staleAfter = 8, spokenMax = 400 } = {}) {
    this.current = null; // { token, who, kind, sid, turn, key, paused, seen }
    this.stopping = new Map(); // token -> grant told to stop, silence not confirmed
    this.spoken = new Map(); // "sid|turn" -> who started it
    this.sounding = new Map(); // who -> since
    this.next = 0;
    this.staleAfter = staleAfter;
    this.spokenMax = spokenMax;
  }

  get holder() {
    return this.current?.who ?? null;
  }

  mayStart(token) {
    return this.current?.token === token && this.stopping.size === 0;
  }

  /** c: { who, kind, sid, turn }. Returns { granted }, { afterStop, stop }, { wait } or { deny }. */
  request(c, now) {
    const key = `${c.sid || ""}|${c.turn || ""}`;
    const first = c.turn ? this.spoken.get(key) : null;
    if (c.kind === "reply" && first && first !== c.who) return { deny: `spoken by ${first}` };
    const cur = this.current;
    if (!cur) return { granted: this._grant(c, key, now) };
    if (cur.who === c.who) {
      this.current = null;
      return { granted: this._grant(c, key, now) };
    }
    if (asked(c.kind) || this.stale(cur, now)) {
      this.stopping.set(cur.token, cur);
      this.current = null;
      return { afterStop: this._grant(c, key, now), stop: cur };
    }
    return { wait: `${cur.paused ? "paused" : "busy"}: ${cur.who}` };
  }

  _grant(c, key, now) {
    const token = ++this.next;
    this.current = { token, who: c.who, kind: c.kind, sid: c.sid || "", turn: c.turn || "", key, paused: false, seen: now };
    if (c.turn && !this.spoken.has(key) && c.kind !== "cue") {
      this.spoken.set(key, c.who);
      if (this.spoken.size > this.spokenMax) this.spoken.delete(this.spoken.keys().next().value);
    }
    return token;
  }

  stale(g, now) {
    return !g.paused && !this.sounding.has(g.who) && now - g.seen > this.staleAfter;
  }

  confirm(token) {
    this.stopping.delete(token);
    return this.stopping.size === 0 && this.current != null;
  }

  release(token) {
    this.stopping.delete(token);
    if (this.current?.token !== token) return false;
    this.current = null;
    return true;
  }

  revokeAll() {
    const cur = this.current;
    if (cur) this.stopping.set(cur.token, cur);
    this.current = null;
    return cur;
  }

  report(token, paused, now) {
    if (this.current?.token !== token) return;
    this.current.paused = Boolean(paused);
    this.current.seen = now;
  }

  /** A player of `who` starts or stops sounding; returns an overlap when another already was. */
  sound(who, on, now) {
    if (!on) {
      this.sounding.delete(who);
      if (this.current?.who === who) this.current.seen = now;
      return null;
    }
    if (!this.sounding.has(who)) this.sounding.set(who, now);
    if (this.current?.who === who) this.current.seen = now;
    const others = [...this.sounding.keys()].filter((w) => w !== who).sort();
    return others.length ? { who, with: others, holder: this.holder } : null;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowS = () => Date.now() / 1000;

/** The page's speaker: asks the shell when there is one, else its own arbiter. */
export class SpeechOwnerClient {
  constructor({ plugin = null, log = () => {}, waitMs = 400, maxWaitMs = 15 * 60 * 1000, now = nowS } = {}) {
    this.plugin = plugin && typeof plugin.claim === "function" ? plugin : null;
    this.log = log;
    this.waitMs = waitMs;
    this.maxWaitMs = maxWaitMs;
    this.now = now;
    this.local = new SpeechArbiter();
    this.token = null; // the page's grant (null: none)
    this.key = null; // its "sid|turn"
    this.gen = 0; // bumps when the queue is flushed or the floor is taken: waiting asks give up
    this.revokedFns = [];
    this.waiting = false;
    this.plugin?.addListener?.("speech", (e) => {
      if (e?.type !== "revoked") return;
      const had = this.token;
      this.token = null;
      this.key = null;
      this.gen++;
      this.log("speech-owner", { act: "revoked", by: e.by || "", token: had ?? -1 });
      for (const fn of this.revokedFns) {
        try {
          fn(e);
        } catch {}
      }
    });
  }

  /** The shell is the authority. */
  get native() {
    return Boolean(this.plugin);
  }

  /** The grant the native player checks (-1: none, so it refuses), or null in a browser. */
  grant() {
    return this.native ? this.token ?? -1 : null;
  }

  onRevoked(fn) {
    this.revokedFns.push(fn);
  }

  /** Waiting asks give up (the queue was flushed). */
  cancelWaits() {
    this.gen++;
  }

  /** Ask for the floor before a clip: { kind, sid, turn }. Resolves { ok, why, denied }. */
  async claim({ kind = "reply", sid = "", turn = "" } = {}) {
    const key = `${sid}|${turn}`;
    // Its own next sentence of the reply it holds: no new ask (the shell watches the player).
    // A replay's next sentence likewise (Dec 17, 8:07 PM, The Bright Beacon: grants 65 and 66 in one second
    // were the two sentences of one replay, each asking the shell again).
    if (this.token != null && this.key === key && (kind === "reply" || kind === "replay")) return { ok: true, token: this.token };
    const gen = this.gen;
    const t0 = Date.now();
    let said = false;
    for (;;) {
      if (gen !== this.gen) return { ok: false, why: "cancelled" };
      let r;
      if (this.native) {
        try {
          r = await this.plugin.claim({ kind, sid, turn });
        } catch (err) {
          // An older shell without the method: the page's own rules (as before this change).
          this.log("speech-owner", { act: "native-failed", err: String(err?.message || err).slice(0, 80) });
          this.plugin = null;
          continue;
        }
      } else {
        const v = this.local.request({ who: "page", kind, sid, turn }, this.now());
        if (v.granted) r = { answer: "go", token: v.granted };
        else if (v.afterStop) r = { answer: "go", token: v.afterStop }; // only the page speaks here
        else if (v.deny) r = { answer: "deny", why: v.deny };
        else r = { answer: "wait", why: v.wait };
      }
      if (gen !== this.gen) {
        if (r?.answer === "go") this._release(r.token, "late");
        return { ok: false, why: "cancelled" };
      }
      if (r?.answer === "go") {
        if (this.token != null && this.token !== r.token && !this.native) this.local.release(this.token);
        this.token = r.token;
        this.key = key;
        this.waiting = false;
        if (said) this.log("speech-owner", { act: "granted-after-wait", ms: Date.now() - t0, kind, turn });
        return { ok: true, token: r.token };
      }
      if (r?.answer === "deny") {
        this.log("speech-owner", { act: "deny", kind, turn, why: r.why || "" });
        return { ok: false, denied: true, why: r.why || "denied" };
      }
      // Another voice has the floor: wait for it (never over it).
      if (!said) {
        said = true;
        this.log("speech-owner", { act: "wait", kind, turn, why: r?.why || "" });
      }
      this.waiting = true;
      if (Date.now() - t0 > this.maxWaitMs) {
        this.waiting = false;
        return { ok: false, why: "timeout" };
      }
      await sleep(this.waitMs);
    }
  }

  /** The page holds the floor, paused or not (keeps it from going stale). */
  report(paused) {
    if (this.token == null) return;
    if (this.native) this.plugin.report?.({ token: this.token, paused: Boolean(paused) }).catch?.(() => {});
    else this.local.report(this.token, paused, this.now());
  }

  /** The queue is idle (or stopped): the floor goes back. */
  release(why = "") {
    const t = this.token;
    this.token = null;
    this.key = null;
    if (t != null) this._release(t, why);
  }

  _release(token, why) {
    if (this.native) this.plugin.release?.({ token, why }).catch?.(() => {});
    else this.local.release(token);
  }

  /** The shell refused a clip (its grant is gone, a revoke this page missed): ask again next time. */
  lost() {
    this.token = null;
    this.key = null;
  }

  /** The page (re)started: nothing an older page held counts. */
  reset() {
    this.token = null;
    this.key = null;
    if (this.native) return this.plugin.reset?.().catch?.(() => {});
    this.local = new SpeechArbiter();
  }

  /** Speech through WebKit (no native player): the shell's invariant check hears it this way. */
  sound(on) {
    if (this.native) this.plugin.sound?.({ on: Boolean(on) }).catch?.(() => {});
  }
}

/** What a queued clip asks for (pure): the kind and the reply it belongs to. */
export function claimFor(meta = {}, activeId = "") {
  const m = meta || {};
  const kind = m.resume ? "resume" : m.prev ? "previous" : m.replay || m.force ? "replay" : "reply";
  const turn = m.turn_id != null && !m.system ? String(m.turn_id) : "";
  return { kind, sid: String(m.sid || activeId || ""), turn };
}
