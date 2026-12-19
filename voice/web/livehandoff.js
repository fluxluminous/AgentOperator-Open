// livehandoff.js: the page's part of the live handoff trial (2026-11-29; bridge livehandoff.py,
// fleet hand_to / hand_back).
//
// An agent passes him to another session, which talks with him itself. The bridge tells every
// page the live handoff ({type: "handoff", active}); the switch to the holder and back is an
// ordinary agent switch carrying the handoff id (agentswitch.js), and for it the page waits for
// a gap in speech first, so the last line of whoever handed him over is not cut.
//
// The safety net: "next" or "back to the operator" as the whole utterance, said to the holder,
// is never sent to it: the page asks the bridge to bring him back (POST api/handoff/next), and
// only if the bridge says there is no handoff do the words go as a message after all.
// A switch of his own (tap, row, voice, ...) to another session ends the handoff quietly.
//
// Prepared openings: an agent asked ahead gives its opening (who it is plus its question); the
// bridge announces it ({type: "handoff_ready"}) so the page fetches the clip at once, and the
// handoff to it carries the text (active.opening). On arrival the page says it in the agent's
// voice instead of the name and the thinking sound (openingToSay). One that comes after he
// arrived (the agent was still preparing) is said as soon as the handoff carries it.
// Exactly once, whichever comes first: once a reply of the agent's has played, a late opening
// is not said; the page posts api/handoff/heard so the bridge knows (an opening it never hears
// about is given back to the agent to say as a reply). The dead-air guard is below.
//
// Pure parts are node tested (tests/livehandoff.test.mjs). Keep the phrases in step with
// bridge/app/livehandoff.py is_return_phrase.

export const SETTING = "liveHandoff";

/** Switches he made himself: leaving the holder by one of these ends the handoff. Not
 *  "restore" (the app reopening) and not "agent" (an agent's switch, the handoff's own). "skip":
 *  his Lightning round skip press; the round's own move ("rapid") is not his hand. */
export const LEFT_BY = new Set(["tap", "row", "chip", "banner", "swipe", "pin", "create", "voice", "wake", "button", "intent", "skip"]);

const LEAD = "(?:(?:ok(?:ay)?|alright|all right|thanks|thank you|great|got it|cool|perfect)\\s+)*";
const TAIL = "(?:\\s+please)?";
const FIXED = [
  "next", "next one", "next item", "next question", "next please", "go next", "on to the next(?: one)?",
  "(?:go |take me |put me |send me )?back to (?:the )?operator",
  "(?:that'?s all|that is all|i'?m done|we'?re done|done)(?:\\s+(?:next|for now))?",
];

export function normText(s) {
  return String(s || "")
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The whole utterance asks to go back: "next", "okay, next", "back to the operator",
 *  "back to <return name>". Anything longer is a message for the agent. */
export function isReturnPhrase(text, retName = "") {
  const t = normText(text);
  if (!t || t.length > 60) return false;
  const alts = [...FIXED];
  const n = normText(retName);
  if (n && n !== "operator") alts.push(`(?:go |take me |put me |send me )?back to (?:the )?${esc(n)}`);
  return new RegExp(`^${LEAD}(?:${alts.join("|")})${TAIL}$`).test(t);
}

/** Should these words go to the bridge as "bring me back" instead of to the agent? */
export function isNextForHandoff(text, { active, sid, on = true, literal = false } = {}) {
  if (!on || literal || !active || !sid) return false;
  return active.to?.session_id === sid && isReturnPhrase(text, active.ret?.name || "");
}

/** Does leaving for sid by `by` end the handoff (his own switch away from the holder)? */
export function endsByLeaving(active, sid, by) {
  return Boolean(active && sid && LEFT_BY.has(by) && active.to?.session_id !== sid);
}

/** A prepared opening (bridge livehandoff.py prepare / hand_ready) to say now: the live
 *  handoff carries one, he is on its agent (sid), and this handoff's was not said yet (said:
 *  the handoff id whose opening was said). The text, or "". */
export function openingToSay(active, sid, said = "") {
  if (!active?.id || !sid || active.id === said) return "";
  if (active.to?.session_id !== sid) return "";
  if (active.unheard) return ""; // the bridge asked the agent to say it itself (it never played here)
  return String(active.opening || "").trim();
}

// What he hears is what he sees (Nov 30, CoinBot): the opening played, but the
// only copy in its conversation was its [quiet] reply, folded into "Background", so the newest
// bubble he saw was last night's "Handed back.". Now the opening is drawn as the agent's newest
// bubble the moment it plays (turn id "handoff-<id>", a small tag), and the bridge keeps it in
// that session's history under the same turn id, so a reload or a late history draws it once.

/** The turn id an opening's bubble has, here and in the bridge's history (livehandoff.py opening_item). */
export const openingTurnId = (hid) => `handoff-${hid}`;
/** The small tag on an opening's bubble (the existing src-tag look). */
export const OPENING_TAG = "live handoff";

/** History items' turn ids: a bubble drawn here with one of them is the same message (drawn once). */
export function historyTurnIds(msgs = []) {
  return new Set((msgs || []).map((m) => m?.turn_id).filter(Boolean));
}

/** Coming back (same day): he left the agent for a few minutes, came back by hand and talked to
 *  it. A handoff he left by himself (the bridge's resumable: ended switched_away or no_answer,
 *  under 30 minutes ago) resumes when he talks to that agent again, so its replies are spoken
 *  and "next" works. Should these words to sid resume it first? */
export function shouldResume({ resumable = null, active = null, sid = "", on = true, round = false } = {}) {
  if (!on || active || !resumable?.id || !sid) return false;
  // round: Lightning round brought him to this agent (its move or its skip), not his own hand.
  // His answer there is a round answer and he moves on at once; resuming the old handoff held
  // the round on it (Dec 8, 1:48 PM, OperatorLab).
  if (round) return false;
  return resumable.to?.session_id === sid;
}

// The dead-air guard (2026-11-29: he was put through to CoinBot and heard only the thinking
// sound for 52 s). Once he is on the line, the agent's first words (its opening or a reply)
// should play at once. Nothing from it NUDGE_MS after he arrived: one short line says it is
// still getting ready; still nothing at GIVE_UP_MS: a line says it did not answer and he goes
// back (bridge /api/handoff/noanswer). Never over speech or his own talk.
export const NUDGE_MS = 12000;
export const GIVE_UP_MS = 40000;

// Never while he talks or the agent works (2026-12-04, 5:49 PM: the guard gave up the instant he
// let go of a 24 s talk to CoinBot, before his words were sent, while CoinBot's turn ran; he
// was moved away and its answer waited 22 minutes). He is engaged from his press or hold, not
// from the send. Past GIVE_UP_MS with the agent's turn running he stays: the still-getting-ready
// line once more, then nothing until it answers or goes idle without a word.

/** The guard's next step: "wait", "nudge", "working" (say once that it is still at it, and
 *  stay), "give_up" or "done". arrivedAt: when he arrived; heard: the agent's first words
 *  played; engaged: he talked to it himself (his press, hold or message: his turn now); busy:
 *  speech playing, his talk open or his words on their way; working: the agent's turn is
 *  running; toldWorking: "working" was said already. */
export function deadAirStep({ arrivedAt = 0, now = Date.now(), heard = false, nudged = false, busy = false, engaged = false, working = false, toldWorking = false, nudgeMs = NUDGE_MS, giveUpMs = GIVE_UP_MS } = {}) {
  if (!arrivedAt || heard || engaged) return "done";
  const t = now - arrivedAt;
  if (t >= giveUpMs) {
    if (busy) return "wait";
    if (working) return toldWorking ? "wait" : "working";
    return "give_up";
  }
  if (t >= nudgeMs && !nudged) return busy ? "wait" : "nudge";
  return "wait";
}

/** A reply that lands after the guard took him away is not lost (5:49 PM, CoinBot): its
 *  sentences play at the next gap, the first led by the approved "From earlier:" preface.
 *  late: {sid, until, turn} kept when the guard returned him (turn: the one reply that plays);
 *  sid, turn: the sentence's; active: the session he is on. {lead} or null. */
export const LATE_REPLY_MS = 10 * 60 * 1000;
export function lateReply(late, { sid = "", active = "", turn = null, now = Date.now() } = {}) {
  if (!late?.sid || sid !== late.sid || sid === active || turn == null || now > late.until) return null;
  if (late.turn != null && late.turn !== turn) return null; // its first reply only
  return { lead: late.turn == null };
}

/** The guard's lines. blocked: its terminal shows a permission prompt or a menu (the roster row
 *  "needs_attention", blockedvoice.js blockKey), so it cannot answer until he does. */
export const stillReadyLine = (name, blocked = false) =>
  `${String(name || "").trim() || "The agent"} ${blocked ? "is waiting on a permission prompt" : "is still getting ready"}.`;
export const noAnswerLine = (name, blocked = false) =>
  `${String(name || "").trim() || "The agent"} ${blocked ? "is waiting on a permission prompt. Answer its card first" : "did not answer"}.`;

// The handoff protocol this page speaks (bridge livehandoff.py PROTO): 2 moves the shell's
// background voice to the agent (below). The page reports it (GET api/handoff?device=&proto=);
// a page that never did is not handed openings: the bridge says them as replies.
export const PROTO = 2;

// No answer, Nov 29 night: the app was in the background, the turn handed to the shell's
// background voice (BgVoice, bgvoice.js) armed for the operator's session. The handoff switched
// the page, but everything it said for the agent (the opening, the guard's lines, the agent's
// own reply) waited for his return, and the shell listened to the operator only: silence, then
// he was sent back. Now the shell follows him: disarmed, then armed for the agent.

/** Should the shell follow this switch? A live handoff's switch (or a guard line: lines), the
 *  page hidden, the turn handed to the shell for another session (or for this one, to say a
 *  line). */
export function shellFollows({ hidden = false, armed = false, armedSid = "", sid = "", handoff = false, lines = 0 } = {}) {
  if (!hidden || !armed || !sid || (!handoff && !lines)) return false;
  return armedSid !== sid || lines > 0;
}

/** What the shell gave back when it follows (afterReturn's list): the new session's own reply
 *  sentences go on with it (carry), the old session's wait in its chip (chip), the app's lines
 *  of either (a name, a guard line said meanwhile) are stale and dropped. */
export function followItems(again = [], sid = "") {
  const out = { carry: [], chip: [], dropped: 0 };
  for (const it of again || []) {
    const m = it.meta || {};
    const its = it.sid || m.sid || "";
    const reply = m.turn_id != null && !m.system && !m.sysVoice;
    if (!reply) out.dropped++;
    else if (its === sid) out.carry.push(it);
    else out.chip.push(it);
  }
  return out;
}

/** Is this queue item the holder's own words (a reply sentence or its opening), not the
 *  app's lines (its name, the guard's line)? */
// The bridge's plain line on a cold handoff (livehandoff.py COMING_LINE): said in the agent's
// voice while it wakes, never its first words (the dead-air guard keeps watching).
export const COMING_SUFFIX = "-coming";
export function isHolderWords(meta, sid) {
  if (!meta || !sid || meta.sid !== sid) return false;
  if (meta.handoffOpening) return true;
  if (String(meta.turn_id ?? "").endsWith(COMING_SUFFIX)) return false;
  return meta.turn_id != null && !meta.system && !meta.sysVoice;
}

export const GAP_MIN_MS = 1200; // the handing agent's last sentence may still be on its way
export const GAP_QUIET_MS = 1500; // no reply text this long, nothing playing: a gap
export const GAP_MAX_MS = 12000; // never wait longer than this: then switch anyway

/** A handoff switch waits for a gap in speech (true: keep waiting). facts: {waited (ms since
 *  the switch could have gone), speaking, replyAt (last reply text seen), now}. */
export function waitForGap({ waited = 0, speaking = false, replyAt = 0, now = Date.now() } = {}) {
  if (waited >= GAP_MAX_MS) return false;
  if (waited < GAP_MIN_MS) return true;
  return Boolean(speaking) || now - (replyAt || 0) < GAP_QUIET_MS;
}
