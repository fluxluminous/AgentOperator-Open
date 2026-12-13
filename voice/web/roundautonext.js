// roundautonext.js: a TRIAL (Dec 10, 2026). In a Lightning round, a stop that only updates him moves
// on by itself a short beat after its last sentence has played, without his next (pure rules and a
// small controller with injected timers; app.js wires it, node tested).
//
// The owner, Dec 10, 2026, about 4:15 PM: [the owner's words, omitted]
//
//
//
// 
//
// History: on Dec 6, 5:36 to 5:39 PM news stops left by themselves 6 s after their speech (eight in a
// row) and he ruled then that every stop waits for him ([the owner's words, omitted]
// ). This trial reverses that for updates only,
// behind roundAutoNextAfterNews (on by default for the trial). Off: today's behaviour exactly.
//
// The rule (decide): the stop he is at was made by the round (visit by "rapid"), and everything it
// presented is an update: kind "unseen" (news) or "answer" (an owed answer) that asks nothing (asks
// false: no [needs you], no question to him, no prompt, block, ask, verdict, loop or live opening among
// its reasons), and no presented reply asks him something. Its own words sounded here and ended (the
// arrival plan played to its end), nothing plays or waits to play, and beatMs (roundAutoNextBeatMs,
// default 700) have passed since the last sound ended. Then the round goes on as his next would: the
// next ready agent, else the wait stop, else (the round cleared) its done sound.
//
// Never (a cancel for this stop, logged once as round-auto-cancel with why): any action of his since
// arriving (tap, key, button press: "tap" | "key" | "button"), he paused it ("paused"), scrolled or
// scrubs ("scroll"), talks or dictates ("talking"), unsent text or files ("unsent"), a presented reply
// needs him ("needs-you"), that agent still has a loop on him the round counts ("loop-pending"),
// talk-back muted ("muted": nothing was heard, so nothing is rushed past; the choice made for the
// trial), talk-back on another device ("elsewhere"), or the moment passed (more than LATE_MS after the
// beat, e.g. the page was hidden: "late"). A stop he came to himself (his switch, his back swipe) never
// auto-moves, and a stop that auto-moved once never does again (no ping-pong).
//
// Logs (for the trial's numbers): round-auto-next {sid, kind, beatMs, sinceMs, trigger, to, wait, end};
// round-auto-cancel {sid, kind, why}; round-auto-back {sid, by, secs}: he went back to the agent an
// auto-move took him from within BACK_MS (it felt rushed).

export const SETTING = "roundAutoNextAfterNews";
export const DEFAULT = true; // the trial: on
export const BEAT_SETTING = "roundAutoNextBeatMs";
export const BEAT_MS = 700;
export const BEAT_MAX_MS = 10000;
/** Past the beat by more than this (a hidden page, a held round): the moment has passed. */
export const LATE_MS = 3000;
/** Back to the agent an auto-move took him from within this long: logged round-auto-back. */
export const BACK_MS = 30000;

/** The beat setting in milliseconds, in range (a bad value: the default). */
export function beatOf(v) {
  const n = Number(v);
  return v != null && v !== "" && Number.isFinite(n) && n >= 0 ? Math.min(BEAT_MAX_MS, Math.round(n)) : BEAT_MS;
}
/** The setting: on unless it is false. */
export const isOn = (v) => v !== false;

/** The stop presents updates only (the kinds newsHeard treats as told: news, an owed answer that asks nothing). */
export function newsOnly(v = {}) {
  if (!v || v.asks || v.waitFor || v.loop || v.inPlace) return false;
  return v.kind === "unseen" || v.kind === "answer";
}

/** The stop's identity for "auto-moved once": the agent and what it presented. */
export const stopKey = (v = {}) => `${v.sid || ""}|${[...(v.presented || [])].map(String).sort().join(",")}`;

const no = (why) => ({ go: false, why, final: false });
const cancel = (why) => ({ go: false, why, final: true });

/** f: on (the setting), round (Lightning round on), activeId, visit (the round's visit: sid, by, kind,
 *  asks, at, said, saidAt, autoAt, autoCancel, sentAt, answeredAt), movedBefore (this stop auto-moved
 *  once), needs (a presented reply asks him), loopPending, muted, here, paused, scrubbing, talking,
 *  unsent, sending, held (a handoff, a round for one agent, the list round, hidden, quiet, first
 *  action), playing (anything sounding or queued here), sounded (its own words sounded and the
 *  arrival plan ended), lastEnd (the last sound's end), beatMs, now.
 *  Returns {go: true, waitMs, beatMs, sinceMs} | {go: false, why, final} (final: cancel this stop). */
export function decide(f = {}) {
  const v = f.visit || {};
  if (!f.on) return no("off");
  if (!f.round) return no("no-round");
  if (!v.sid || v.sid !== f.activeId) return no("no-stop");
  if (v.by !== "rapid") return no("his-visit"); // he came himself (a switch, a back): never
  if (!newsOnly(v)) return no("not-news");
  if (v.autoAt) return no("moved");
  if (v.autoCancel) return no("cancelled");
  if (v.sentAt || v.answeredAt) return no("answered"); // his send moves him by its own rule
  if (f.movedBefore) return cancel("auto-once");
  if (f.needs) return cancel("needs-you");
  if (f.loopPending) return cancel("loop-pending");
  if (f.muted) return cancel("muted");
  if (f.here === false) return cancel("elsewhere");
  if (f.paused) return cancel("paused");
  if (f.scrubbing) return cancel("scroll");
  if (f.talking) return cancel("talking");
  if (f.unsent) return cancel("unsent");
  if (f.sending) return no("sending");
  if (f.held) return no("held");
  if (f.playing) return no("playing");
  if (!v.said || !f.sounded || !((f.lastEnd || 0) >= (v.saidAt || 0))) return no("not-heard");
  const now = f.now ?? Date.now();
  const beatMs = beatOf(f.beatMs);
  const sinceMs = Math.max(0, now - (f.lastEnd || 0));
  if (sinceMs > beatMs + LATE_MS) return cancel("late");
  return { go: true, waitMs: Math.max(0, beatMs - sinceMs), beatMs, sinceMs };
}

/** The controller. facts(): decide's facts (without movedBefore); move(visit): the round goes on,
 *  returns what it did ({to, wait, end}) for the log. check(trigger): "speech-end" (arms the beat),
 *  "beat" (the timer), "tick" (the round's tick: a fallback and the muted cancel). touched(how): his
 *  action at this stop. back(sid, by): he switched himself to sid. Returns true from check when it moved. */
export function createAutoNext({ facts = () => ({}), move = () => ({}), log = () => {}, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t), now = () => Date.now() } = {}) {
  let timer = null;
  let last = null; // {from, at}: the last auto-move
  const moved = new Set(); // stopKey of every stop that auto-moved (newest 200)
  const stop = () => {
    if (timer != null) clearTimer(timer);
    timer = null;
  };
  const arm = (ms) => {
    stop();
    timer = setTimer(() => {
      timer = null;
      check("beat");
    }, Math.max(0, ms));
  };
  const short = (sid) => String(sid || "").slice(0, 8);
  function cancelStop(v, why) {
    if (!v || v.autoCancel || v.autoAt) return;
    v.autoCancel = why;
    stop();
    log("round-auto-cancel", { sid: short(v.sid), kind: v.kind || null, why });
  }
  function check(trigger = "tick") {
    const f = facts() || {};
    const v = f.visit;
    const d = decide({ ...f, movedBefore: Boolean(v && moved.has(stopKey(v))), now: f.now ?? now() });
    if (!d.go) {
      if (d.final) cancelStop(v, d.why);
      else if (trigger === "speech-end" && d.why === "not-heard") arm(beatOf(f.beatMs)); // the plan's end may be ticked just after
      else if (d.why !== "not-heard" && d.why !== "held" && d.why !== "sending") stop();
      return false;
    }
    if (d.waitMs > 0 || trigger === "speech-end") return arm(d.waitMs), false; // never a move from inside the player's own callback
    stop();
    v.autoAt = now();
    moved.add(stopKey(v));
    while (moved.size > 200) moved.delete(moved.values().next().value);
    last = { from: v.sid, at: v.autoAt };
    let did = {};
    try {
      did = move(v) || {};
    } catch (err) {
      did = { err: String(err?.message || err).slice(0, 120) };
    }
    log("round-auto-next", { sid: short(v.sid), kind: v.kind || null, beatMs: d.beatMs, sinceMs: d.sinceMs, trigger, secs: Math.round((v.autoAt - (v.at || v.autoAt)) / 100) / 10, ...did });
    return true;
  }
  return {
    check,
    /** His action at the stop he is on (tap, key, button): no auto-move here. */
    touched(how = "tap") {
      const f = facts() || {};
      const v = f.visit;
      if (!f.on || !f.round || !v || v.sid !== f.activeId || v.by !== "rapid" || !newsOnly(v)) return;
      cancelStop(v, how);
    },
    /** He switched himself to sid (by): back to the agent an auto-move just took him from is logged. */
    back(sid, by = "") {
      if (!last || !sid || sid !== last.from) return;
      const ms = now() - last.at;
      if (ms <= BACK_MS) log("round-auto-back", { sid: short(sid), by, secs: Math.round(ms / 100) / 10 });
      last = null;
    },
    stop,
    get last() {
      return last;
    },
    get armed() {
      return timer != null;
    },
  };
}
