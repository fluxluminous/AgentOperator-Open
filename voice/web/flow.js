// flow.js: Flow, how the app behaves by default (Dec 15, 2026), pure (app.js wires it, node tested in
// tests/flow_1215.test.mjs).
//
// Flow is not a round he starts. With no Lightning round running the round's own machinery runs with
// priming off: nobody is asked to prepare anything, stored loops are not stops, and he moves to another
// agent only on his own send or skip (after his send he first stays for the reply: stayAfterSend, Dec 16). What is new here:
//
// - the one button has three faces: Flow (a wave), Lightning round (the bolt), One (a dot: he stays with
//   the agent he is on, nobody else rings or pulls him). Since Dec 16 Flow and Lightning round are the two
//   modes and One is a side step (faceTap: his 10 second rule);
// - a wall: only the agents he picked (the long press, roundpick.js, the synced setting roundPick)
//   ring or pull him, even one blocked on him; One is the wall of the agent on screen. The counts on
//   the button still show everything waiting outside;
// - the order when several are ready: an agent that needs him (stopped on him: a prompt, a block, an
//   ask, a question) before one with only news, and within each, longest waiting first;
// - a soft bell once when another agent becomes ready while he is busy (talking, dictating, listening
//   to a reply, or still at an agent that has something for him), never repeated as a nag; since Dec 16
//   only after a full minute of silence on both sides (BELL_QUIET_MS);
// - the carry: after that, one minute of silence with nothing playing takes him to the ready agent
//   by itself (the minute holds while he talks or audio plays). Fully idle (nothing playing, not
//   talking, nothing more where he is) a ready agent takes him over at once;
// - any narrowing (One, or a picked group) falls back to Flow with everyone after NARROW_IDLE_MS
//   without an action of his (a send, speech, a touch or a button press). This is the one place for
//   the selection's lifetime.
//
// "Ready" is the round's own classification (rapidfire.js openItems, replykind.js): replies with
// content or a question are stops, acknowledgements and progress notes never are.

import { tone } from "./palette.js";

/** How long he must be silent, with nothing playing, after the bell before he is carried over. */
export const CARRY_MS = 60 * 1000;
/** The bell waits for this long of silence on both sides (Dec 16, his word): nothing played and he has
 *  not spoken; speech from either side starts it over. Changed from "the first quiet moment" (Dec 15). */
export const BELL_QUIET_MS = 60 * 1000;
/** A beat after an agent finishes speaking before the round or Flow moves him to the next (Dec 16). */
export const MOVE_BEAT_MS = 1000;

/** Flow after his send (Dec 16, about 1:10 PM, L-299): he stays with the agent he just spoke to. Its
 *  reply may begin within STAY_WAIT_MS; after it has finished, STAY_QUIET_MS of quiet from him before
 *  he is moved on to another ready agent. The Lightning round keeps its instant move (never called).
 *  Dec 17 (L-299): shortened from 20 s and 5 s to about half, his "split the difference". */
export const STAY_WAIT_MS = 8 * 1000;
export const STAY_QUIET_MS = 2 * 1000;
/** Does Flow hold him at the agent he just sent to? st: the last result's st (or null). f: {sid (the
 *  agent he is on), sentAt (his last send there, 0 none), replyAt (the last reply text on its stream),
 *  replying (its reply playing or queued here), lastEnd (the last playback end), his (he talks, holds,
 *  dictates or typed something new), touchAt (his last touch)}. Phases: wait (no reply yet, inside
 *  STAY_WAIT_MS), hearing (the reply begun, still playing), quiet (STAY_QUIET_MS after it ended),
 *  stay (he talked, typed or touched after the reply began: he stays until his next send). A reply
 *  that begins after the wait ran out (he stayed: nobody else was ready) is heard the same way. A bare
 *  acknowledgement is a reply here. Returns {st, hold, why}. */
export function stayAfterSend(st, f = {}, now = Date.now(), { waitMs = STAY_WAIT_MS, quietMs = STAY_QUIET_MS, bellMs = 0, holdQuestion = false } = {}) {
  if (!f.sid || !f.sentAt) return { st: null, hold: false, why: "no-send" };
  const s = st && st.sid === f.sid && st.sentAt === f.sentAt ? { ...st } : { sid: f.sid, sentAt: f.sentAt, beganAt: 0, engaged: false };
  if (!s.beganAt && (f.replying || (f.replyAt || 0) > f.sentAt)) s.beganAt = now;
  if (s.beganAt && !s.engaged && (f.his || (f.touchAt || 0) > s.beganAt)) s.engaged = true;
  if (s.engaged) return { st: s, hold: true, why: "flow-stay" };
  if (!s.beganAt) return now - f.sentAt < waitMs ? { st: s, hold: true, why: "flow-wait" } : { st: s, hold: false, why: "flow-no-reply" };
  if (f.replying) return { st: s, hold: true, why: "flow-hearing" };
  // Once its reply began, the listening rule governs (Dec 17, 5:12 PM, L-299: the Examiner asked him a
  // question and he was moved the instant it ended, flowStayQuietSec 0): a reply that asks him holds
  // him until he answers or leaves himself (flowHoldOnQuestion, his 5:14 PM words); any other reply
  // waits for the bell's silence (flowBellQuietSec, bellMs), restarted by any speech or touch.
  if (holdQuestion && f.asks) return { st: s, hold: true, why: "flow-hold-question" };
  const since = Math.max(s.beganAt, f.replyAt || 0, f.lastEnd || 0, f.touchAt || 0, f.speechAt || 0);
  return now - since < Math.max(quietMs, bellMs) ? { st: s, hold: true, why: "flow-quiet" } : { st: s, hold: false, why: "flow-heard" };
}
/** Flow, with no send of his pending: the agent he is with asked him something (its reply he is
 *  hearing or heard ends asking him, an open ask or a prompt of it) and he has not answered: Flow never
 *  moves him by itself, however long the silence (Dec 17, 5:14 PM, L-299, flowHoldOnQuestion). His own
 *  next, swipe, tap or wake word still go (they never pass through the tick's decision). d: the
 *  tick's decision; returns it, or a stay "flow-hold-question". */
export const questionGate = (d = {}, { on = true, asks = false } = {}) => (d.act === "move" && on && asks ? { act: "stay", why: "flow-hold-question", to: d.to } : d);
/** A move Flow's hold refuses becomes a stay with the hold's reason; anything else passes. */
export const stayGate = (d = {}, h = {}) => (d.act === "move" && h.hold ? { act: "stay", why: h.why, to: d.to } : d);
/** The bell may ring: silent (nothing playing, he does not speak) now, and for BELL_QUIET_MS since the
 *  last speech of either side (lastSpeechAt; 0: none since the page opened, so silent long enough). */
export const bellQuiet = ({ quietNow = true, lastSpeechAt = 0, settled = true } = {}, now = Date.now(), ms = BELL_QUIET_MS) => Boolean(quietNow) && (ms >= SHORT_QUIET_MS || settled !== false) && now - (lastSpeechAt || 0) >= ms;
/** Below the old 5 s minimum (0 allowed since Dec 17), the bell and the carry also wait for the reply
 *  stream to settle (the round's settled), so a gap between a reply's sentences never rings or moves. */
export const SHORT_QUIET_MS = 5 * 1000;
/** A move waits for the beat: an agent's speech ended less than MOVE_BEAT_MS ago. */
export const beatHolds = (lastEndAt = 0, now = Date.now(), ms = MOVE_BEAT_MS) => Boolean(lastEndAt) && now - lastEndAt >= 0 && now - lastEndAt < ms;
/** Flow: after any playback ends, at least STAY_QUIET_MS of quiet before a move of the round's tick
 *  (Dec 17, L-299: he was carried the instant a reply ended). Covers replies he did not send for (one
 *  waiting when he arrived), where stayAfterSend has no send to hold on, and the "fully idle at once"
 *  carry, which only waited MOVE_BEAT_MS. The Lightning round keeps the beat. */
export const quietHolds = (lastEndAt = 0, now = Date.now(), ms = STAY_QUIET_MS) => beatHolds(lastEndAt, now, ms);

/** A narrowing (One, or a picked group) lasts this long after his last action, then Flow with everyone. */
export const NARROW_IDLE_MS = 30 * 60 * 1000;
/** A tap that lands on the bolt starts the Lightning round only after he rests on it this long; a
 *  further tap inside it passes over to One and nothing is sent (Dec 15, H-068). */
export const BOLT_SETTLE_MS = 3 * 1000;
/** The synced setting for the face shown with no Lightning round running: "flow" or "one". */
export const FACE_SETTING = "roundFace";
/** The synced setting that makes Flow the default (false: the button as before Dec 15, off/on/selected). */
export const DEFAULT_SETTING = "flowDefault";
export const FACES = ["flow", "lightning", "one"];
export const BELL = "flow_bell";

/** The face shown: a running Lightning round is the bolt; otherwise the saved face (flow unless "one"). */
export const faceOf = ({ round = false, face = "flow", settling = false } = {}) => (round || settling ? "lightning" : face === "one" ? "one" : "flow");

/** A tap in One this soon after he arrived there goes on to the third state, the mode he did not come
 *  from; later it goes back to the mode he came from (Dec 16, about 9:30 AM, H-068; 3 s is our pick,
 *  he has not confirmed the number). */
export const ONE_QUICK_MS = 3 * 1000;
/** Kept for the record: until the Dec 16 fix a tap within this long of arriving in a mode went to the
 *  other mode instead of One, so quick taps could never reach One. Not used by faceTap any more. */
export const SIDE_STEP_MS = 10 * 1000;
/** A Lightning round he stepped aside from (to One) resumes as it was if he comes back within this
 *  long: nobody is asked again; later it is a fresh round. */
export const ROUND_PAUSE_MS = 30 * 60 * 1000;

/** Flow's timing and switches as app settings (Dec 17, L-299)
 *  The constants above stay the defaults; the bridge's settings.py SCHEMA has the same
 *  keys and ranges. Read at each use, so a change in Settings, on another device or by an agent counts
 *  at the next tick, with no reload. */
export const TUNING = {
  flowStayWaitSec: { def: STAY_WAIT_MS / 1000, min: 0, max: 60, step: 1 }, // 0: no wait for the reply
  flowStayQuietSec: { def: STAY_QUIET_MS / 1000, min: 0, max: 15, step: 0.5 },
  flowBellQuietSec: { def: BELL_QUIET_MS / 1000, min: 0, max: 300, step: 5 }, // the bell and the carry; 0: as soon as quiet
  flowOneQuickSec: { def: ONE_QUICK_MS / 1000, min: 1, max: 10, step: 0.5 },
  // minutes: an agent he started with may ring or speak this long (interrupt.js STARTED_MS); 0: only Important ones
  flowStartedMin: { def: 60, min: 0, max: 480, step: 5, unit: 60 * 1000 },
  // a count, not a time: every Nth move goes to the agent waiting longest (olderturn.js, Dec 17); 0: off
  flowOlderEvery: { def: 10, min: 0, max: 50, step: 1, unit: 1 },
};
/** On or off, both on by default: the bell, and Flow moving him by itself (off: never carried; the
 *  pills and the bell still tell him). */
export const SWITCHES = { flowBell: true, flowCarry: true, flowHoldOnQuestion: true };
/** The tuning in force. get(key): the stored value or undefined. Out of range is clamped; anything
 *  else not a number is the default. Returns {waitMs, quietMs, bellMs, oneQuickMs, startedMs, olderEvery, bell, carry}. */
export function tuning(get = () => undefined) {
  const sec = (k) => {
    const t = TUNING[k];
    const v = get(k);
    return (typeof v === "number" && Number.isFinite(v) ? Math.min(t.max, Math.max(t.min, v)) : t.def) * (t.unit || 1000);
  };
  const on = (k) => (typeof get(k) === "boolean" ? get(k) : SWITCHES[k]);
  return { waitMs: sec("flowStayWaitSec"), quietMs: sec("flowStayQuietSec"), bellMs: sec("flowBellQuietSec"), oneQuickMs: sec("flowOneQuickSec"), startedMs: sec("flowStartedMin"), olderEvery: Math.round(sec("flowOlderEvery")), bell: on("flowBell"), carry: on("flowCarry"), holdQuestion: on("flowHoldOnQuestion") };
}

/** His tap (Dec 16 fix): Flow and Lightning round are the two modes, One is always one tap away.
 *  st: {round, face, settleAt (a tap landed on the bolt and it has not started yet, 0 if none),
 *  arrivedAt (when he arrived in One, 0 unknown), home (the mode he came to One from)}.
 *  - in Flow or Lightning round (settling or running), at any speed: One, home = that mode;
 *  - in One, within ONE_QUICK_MS of arriving: the other mode, the one he did not come from;
 *  - in One, later: back to home;
 *  - in One reached some other way (app start, a reload, home unknown): Flow, at any speed.
 *  Returns {to, settleAt (the bolt settles from now when going to Lightning round), passed (a settling
 *  bolt left before it started), home, arrivedAt (now when he arrives in One, else 0), resume (back
 *  to a round he stepped aside from)}. */
export function faceTap({ round = false, face = "flow", settleAt = 0, arrivedAt = 0, home = "" } = {}, now = Date.now(), ms = ONE_QUICK_MS) {
  const from = faceOf({ round, face, settling: Boolean(settleAt) });
  const passed = Boolean(settleAt) && !round;
  if (from !== "one") return { to: "one", settleAt: 0, passed, home: from, arrivedAt: now, resume: false };
  const known = home === "flow" || home === "lightning";
  const quick = known && arrivedAt > 0 && now - arrivedAt < ms;
  const to = !known ? "flow" : quick ? (home === "flow" ? "lightning" : "flow") : home;
  const resume = to === "lightning" && home === "lightning";
  return { to, settleAt: to === "lightning" && !resume ? now : 0, passed: false, home: "", arrivedAt: 0, resume };
}
/** The bolt settled: he rested on it for BOLT_SETTLE_MS, so the Lightning round starts (once). */
export const settled = (settleAt = 0, now = Date.now(), ms = BOLT_SETTLE_MS) => Boolean(settleAt) && now - settleAt >= ms;
/** A round he stepped aside from may resume as it was (within ROUND_PAUSE_MS of the step). */
export const mayResume = (pausedAt = 0, now = Date.now(), ms = ROUND_PAUSE_MS) => Boolean(pausedAt) && now - pausedAt < ms;

/** The order until Dec 16 (kept for the record and the old tests): Flow, then Lightning round, then One, then Flow. */
export function nextFace(face) {
  const i = FACES.indexOf(face);
  return FACES[(i < 0 ? 1 : i + 1) % FACES.length]; // unknown reads as Flow
}

/** Narrowed: One, or a picked group that leaves someone out (pin: how many are in of how many). */
export const narrowed = ({ face = "flow", in: n = 0, of = 0, mode = "all" } = {}) => face === "one" || ((mode === "only" || mode === "except") && n < of);

/** The narrowing ran out: no action of his for NARROW_IDLE_MS. */
export const narrowExpired = (lastAct = 0, now = Date.now(), ms = NARROW_IDLE_MS) => now - (lastAct || 0) >= ms;

/** The wall: only these agents ring or pull him. face "one": the agent on screen only; otherwise the
 *  picked group (has(sid): in the group), everyone when nothing is picked (has null). */
export function wall(queue = [], { face = "flow", activeId = "", has = null } = {}) {
  if (face === "one") return (queue || []).filter((c) => c?.sid && c.sid === activeId);
  if (!has) return [...(queue || [])];
  return (queue || []).filter((c) => c?.sid && has(c.sid));
}

/** Stopped on him (a question, a prompt, a block, an ask, the fleet's blocked verdict), not only news. */
export const stopped = (c) => Boolean(c?.needs) || ["prompt", "block", "ask", "verdict"].some((k) => (c?.kinds || [c?.kind]).includes(k));

/** Several ready: stopped on him first, then longest waiting first (at: when it began to wait; unknown
 *  last within its tier). Stable for equal items. Items of one agent stay together after its first. */
export function order(queue = []) {
  const at = (c) => (c?.at > 0 ? c.at : Infinity);
  const ranked = (queue || []).map((c, i) => ({ c, i })).sort((a, b) => (stopped(a.c) === stopped(b.c) ? at(a.c) - at(b.c) || a.i - b.i : stopped(a.c) ? -1 : 1));
  return ranked.map((x) => x.c);
}

/** The bell: once per agent that becomes ready. prev: {ready: Set of sids ready last time, keys: Set
 *  of item keys seen, held: Set of sids whose bell waits}. An agent rings when it was not ready last
 *  time AND brings an item not seen before (an item that only flickered out and back never rings again).
 *  Rings only while he is busy; idle, he is carried over instead. Never over sound or his voice (his
 *  word, Dec 15 evening): while quiet is false (a reply or any app speech playing, he speaks, holds to
 *  talk or dictates) the bell is held, and rings once at the first quiet tick for the held agents still
 *  ready and not reached meanwhile (one ring for all of them). Returns {ring: [sids], fresh, ready,
 *  keys, held} (keep ready, keys and held). */
export function bells(prev = {}, queue = [], activeId = "", { busy = true, quiet = true, maxKeys = 400 } = {}) {
  const ready0 = prev.ready || new Set();
  const keys0 = prev.keys || new Set();
  const ready = new Set();
  const fresh = new Set();
  for (const c of queue || []) {
    if (!c?.sid) continue;
    ready.add(c.sid);
    const ks = c.keys?.length ? c.keys : [c.key || `${c.sid}:${c.turn ?? c.kind ?? ""}`];
    if (c.sid !== activeId && !ready0.has(c.sid) && ks.some((k) => !keys0.has(k))) fresh.add(c.sid);
  }
  const keys = new Set(keys0);
  for (const c of queue || []) for (const k of c?.keys?.length ? c.keys : [c?.key || `${c?.sid}:${c?.turn ?? c?.kind ?? ""}`]) keys.add(k);
  while (keys.size > maxKeys) keys.delete(keys.values().next().value);
  // The first look (a page just opened) only learns who is ready: nothing rings for what already waited.
  if (!prev.ready) return { ring: [], fresh: [], ready, keys, held: new Set() };
  // Held and new together, minus whoever left the queue or is the agent he is on now (reached).
  const due = [...new Set([...(prev.held || []), ...fresh])].filter((sid) => ready.has(sid) && sid !== activeId);
  if (!quiet) return { ring: [], fresh: [...fresh], ready, keys, held: new Set(due) };
  return { ring: busy ? due : [], fresh: [...fresh], ready, keys, held: new Set() };
}

/** The blocked cue in One (Dec 16, his yes to the proposal): only agents he spoke with this recently. */
export const BLOCKED_RECENT_MS = 2 * 60 * 60 * 1000;
/** The kinds that stop an agent fully on him: a permission prompt or menu on its terminal ("prompt")
 *  or a hard block from blocked_on_owner ("block"). Never an ordinary question or news. */
export const FULL_STOPS = new Set(["prompt", "block"]);

/** The blocked cue in One: one soft bell per agent per block. prev: Set of block keys already cued
 *  (or null: the first look only learns what already waited). queue: the whole round queue, not the
 *  wall. spokeAt(sid): when he last spoke to that agent (ms). quiet: the bell's minute of silence on
 *  both sides has passed and he is not muted. Returns {ring: [{sid, key}], cued: Set}. A block that is
 *  not rung yet (not quiet) waits; a block that ends is forgotten, so a new block rings again. */
export function blockedCue(prev, queue = [], { activeId = "", spokeAt = () => 0, quiet = true, now = Date.now(), recentMs = BLOCKED_RECENT_MS } = {}) {
  const stops = [];
  for (const c of queue || []) {
    if (!c?.sid || c.sid === activeId) continue;
    const kinds = c.kinds?.length ? c.kinds : [c.kind];
    if (!kinds.some((k) => FULL_STOPS.has(k))) continue;
    if (!(now - (Number(spokeAt(c.sid)) || 0) <= recentMs)) continue;
    stops.push({ sid: c.sid, key: `${c.sid}|${c.key || c.kind}` });
  }
  const live = new Set(stops.map((x) => x.key));
  if (!prev) return { ring: [], cued: live };
  const cued = new Set([...prev].filter((k) => live.has(k)));
  const due = stops.filter((x) => !cued.has(x.key));
  if (!quiet || !due.length) return { ring: [], cued };
  const ring = [];
  for (const x of due) if (!ring.some((r) => r.sid === x.sid)) ring.push(x);
  for (const x of due) cued.add(x.key);
  return { ring, cued };
}

/** The carry. st: {to, quietMs, at} or null; f: {to: the ready agent ("" none), idle, talking,
 *  playing, held (sending, unsent words, his finger on the screen)}. The minute counts only while he
 *  is silent with nothing playing and nothing held; it holds otherwise (never starts over). Ticks are
 *  counted at most gapMs at a time (a hidden page does not count). Returns {st, go, why}. */
export function carry(st, f = {}, now = Date.now(), { ms = CARRY_MS, gapMs = 2000, on = true } = {}) {
  if (!f.to) return { st: null, go: false, why: "none" };
  if (!on) return { st: null, go: false, why: "off" }; // flowCarry off (Dec 17): never carried
  const s = st && st.to ? st : { to: f.to, quietMs: 0, at: now };
  const quiet = !f.talking && !f.playing && !f.held && (ms >= SHORT_QUIET_MS || f.settled !== false);
  const dt = Math.max(0, Math.min(now - (s.at || now), gapMs));
  const next = { to: f.to, quietMs: (s.quietMs || 0) + (quiet ? dt : 0), at: now };
  if (f.idle && quiet) return { st: next, go: true, why: "idle" };
  if (quiet && next.quietMs >= ms) return { st: next, go: true, why: "minute" };
  return { st: next, go: false, why: quiet ? "counting" : "held" };
}

/** The decisions of the round's decide() that the carry may turn into a move: he is only held by
 *  his own stop (not answered yet, his own choice, a settling pause) or by something the minute
 *  waits out. Never over hidden, elsewhere, a handoff, a list round, a first action, and so on. */
export const CARRY_OVER = new Set(["waiting-answer", "his-choice", "settling", "playing", "talking", "sending", "unsent", "busy"]);

/** The button's spoken label for each face. */
export function faceLabel(face) {
  if (face === "one") return "Just this agent: nobody else interrupts you.";
  if (face === "lightning") return "";
  return "Flow: takes you to whoever needs you when you finish.";
}

/** The icons, in the bolt's style (the same 24 by 24 box, outlined, filled while pressed). */
export const BOLT_D = "M13.5 2 4.5 13.5h6.2L9.8 22l9.7-12.3h-6.4z";
export const WAVE_D = "M2.5 13.5c2.2-5 4.6-5 6.8 0s4.6 5 6.8 0 3.7-4.4 5.4-2.4";
/** One (Dec 16): a filled dot at the centre of the button (styles.css data-face one);
 *  the "1 🤖" pill under the button stays. Until then the embossed 1 (ONE_OLD_D). */
export const ONE_D = "M12 8.6a3.4 3.4 0 1 0 0 6.8a3.4 3.4 0 1 0 0-6.8z";
export const ONE_OLD_D = "M11 3h3.2v15.2H17V21H7.4v-2.8h3.4V7.4L7.6 9.1 6.4 6.6z";
export const iconOf = (face) => (face === "one" ? ONE_D : face === "flow" ? WAVE_D : BOLT_D);

/** The next-agent button's face (Dec 16, his word): in a Lightning round the bolt beside the skip mark,
 *  in Flow the wave from the Flow button in the bolt's place. The skip mark itself is unchanged. */
export const nextAgentFace = ({ round = false, one = false } = {}) => (round ? "lightning" : one ? "one" : "flow");

// One's own order (oneNext, fully stopped first, then stopped on him, then the rest; Dec 16) went on
// Dec 17 at 4:00 PM (L-299): One steps through the same line as Flow and the Lightning round (nextline.js).

/** The bell: a soft, short jingle of small bells (three light strikes and a fourth, quieter), made in
 *  code like the app's other cues ({samples, rate}). About 0.8 s, gentle, no click. */
export function renderBell(rate = 22050) {
  const out = new Float32Array(Math.round(0.8 * rate));
  const strikes = [[0, 1318.5, 0.5], [0.075, 1568, 0.42], [0.15, 1760, 0.36], [0.27, 1568, 0.24]];
  for (const [at, f0, amp] of strikes) tone(out, rate, { at, dur: 0.5, f0, attack: 0.003, tau: 0.16, release: 0.06, amp, harm: [[2.76, 0.18], [5.4, 0.05]] });
  let peak = 0;
  for (const v of out) peak = Math.max(peak, Math.abs(v));
  const g = peak > 0 ? 0.25 / peak : 1;
  for (let i = 0; i < out.length; i++) out[i] *= g;
  return { samples: out, rate };
}

/** A swipe skips (the round's next and back) only in a running Lightning round; in Flow and One it
 *  keeps its meaning: the previous or next agent in his sorted list, ready or not (Dec 15). */
export const swipeSkips = ({ round = false } = {}) => Boolean(round);
/** Swipe back goes to the agent he was with just before, by his own trail (rapidfire.js backFrom),
 *  in Lightning round and in Flow (and One) alike, however he got here: a carry, a round step or his
 *  own switch (the owner, Dec 17)
 *  Swipe forward keeps each mode's rule (swipeSkips). Off: the sorted list, as before. */
export const swipeBackTrail = ({ round = false, on = false } = {}) => Boolean(round || on);
