// livehandoff.js: the page's part of the live handoff trial (bridge livehandoff.py,
// fleet hand_to / hand_back).
//
// An agent passes the user to another session, which talks with the user itself. The bridge tells every
// page the live handoff ({type: "handoff", active}); the switch to the holder and back is an
// ordinary agent switch carrying the handoff id (agentswitch.js), and for it the page waits for
// a gap in speech first, so the last line of whoever handed the owner over is not cut.
//
// The safety net: "next" or "back to the operator" as the whole utterance, said to the holder,
// is never sent to it: the page asks the bridge to bring the owner back (POST api/handoff/next), and
// only if the bridge says there is no handoff do the words go as a message after all.
// A switch of the owner's own (tap, row, voice, ...) to another session ends the handoff quietly.
//
// Prepared openings: an agent asked ahead gives its opening (who it is plus its question); the
// bridge announces it ({type: "handoff_ready"}) so the page fetches the clip at once, and the
// handoff to it carries the text (active.opening). On arrival the page says it in the agent's
// voice instead of the name and the thinking sound (openingToSay). One that comes after the owner
// arrived (the agent was still preparing) is said as soon as the handoff carries it.
// Exactly once, whichever comes first: once a reply of the agent's has played, a late opening
// is not said; the page posts api/handoff/heard so the bridge knows (an opening it never hears
// about is given back to the agent to say as a reply). The dead-air guard is below.
//
// Pure parts are node tested (tests/livehandoff.test.mjs). Keep the phrases in step with
// bridge/app/livehandoff.py is_return_phrase.

export const SETTING = "liveHandoff";

/** Switches the owner made themselves: leaving the holder by one of these ends the handoff. Not
 *  "restore" (the app reopening) and not "agent" (an agent's switch, the handoff's own). */
export const LEFT_BY = new Set(["tap", "row", "chip", "banner", "swipe", "pin", "create", "voice", "wake", "button", "intent"]);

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

/** Does leaving for sid by `by` end the handoff (the owner's own switch away from the holder)? */
export function endsByLeaving(active, sid, by) {
  return Boolean(active && sid && LEFT_BY.has(by) && active.to?.session_id !== sid);
}

/** A prepared opening (bridge livehandoff.py prepare / hand_ready) to say now: the live
 *  handoff carries one, the owner is on its agent (sid), and this handoff's was not said yet (said:
 *  the handoff id whose opening was said). The text, or "". */
export function openingToSay(active, sid, said = "") {
  if (!active?.id || !sid || active.id === said) return "";
  if (active.to?.session_id !== sid) return "";
  if (active.unheard) return ""; // the bridge asked the agent to say it itself (it never played here)
  return String(active.opening || "").trim();
}

// What the user hears is what the user sees: the opening once played, but the
// only copy in its conversation was its [quiet] reply, folded into "Background", so the newest
// bubble on screen was an old "Handed back.". Now the opening is drawn as the agent's newest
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

/** Coming back (same day): the owner left the agent for a few minutes, came back by hand and talked to
 *  it. A handoff the owner left by themselves (the bridge's resumable: ended switched_away or no_answer,
 *  under 30 minutes ago) resumes when the owner talks to that agent again, so its replies are spoken
 *  and "next" works. Should these words to sid resume it first? */
export function shouldResume({ resumable = null, active = null, sid = "", on = true } = {}) {
  if (!on || active || !resumable?.id || !sid) return false;
  return resumable.to?.session_id === sid;
}

// The dead-air guard (a handoff once left only the thinking sound for 52 s). Once the user
// is on the line, the agent's first words (its opening or a reply)
// should play at once. Nothing from it NUDGE_MS after arrival: one short line says it is
// still getting ready; still nothing at GIVE_UP_MS: a line says it did not answer and the user goes
// back (bridge /api/handoff/noanswer). Never over speech or the user's own talk.
export const NUDGE_MS = 12000;
export const GIVE_UP_MS = 40000;

/** The guard's next step: "wait", "nudge", "give_up" or "done". arrivedAt: when the owner arrived;
 *  heard: the agent's first words played; engaged: the owner talked to it themselves (their turn now);
 *  busy: speech playing or the owner's talk open. */
export function deadAirStep({ arrivedAt = 0, now = Date.now(), heard = false, nudged = false, busy = false, engaged = false, nudgeMs = NUDGE_MS, giveUpMs = GIVE_UP_MS } = {}) {
  if (!arrivedAt || heard || engaged) return "done";
  const t = now - arrivedAt;
  if (t >= giveUpMs) return busy ? "wait" : "give_up";
  if (t >= nudgeMs && !nudged) return busy ? "wait" : "nudge";
  return "wait";
}

/** The guard's lines. blocked: its terminal shows a permission prompt or a menu (the roster row
 *  "needs_attention", blockedvoice.js blockKey), so it cannot answer until the owner does. */
export const stillReadyLine = (name, blocked = false) =>
  `${String(name || "").trim() || "The agent"} ${blocked ? "is waiting on a permission prompt" : "is still getting ready"}.`;
export const noAnswerLine = (name, blocked = false) =>
  `${String(name || "").trim() || "The agent"} ${blocked ? "is waiting on a permission prompt. Answer its card first" : "did not answer"}.`;

// The handoff protocol this page speaks (bridge livehandoff.py PROTO): 2 moves the shell's
// background voice to the agent (below). The page reports it (GET api/handoff?device=&proto=);
// a page that never did is not handed openings: the bridge says them as replies.
export const PROTO = 2;

// No answer, observed: the app was in the background, the turn handed to the shell's
// background voice (BgVoice, bgvoice.js) armed for the operator's session. The handoff switched
// the page, but everything it said for the agent (the opening, the guard's lines, the agent's
// own reply) waited for the user's return, and the shell listened to the operator only: silence, then
// the user was sent back. Now the shell follows the user: disarmed, then armed for the agent.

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
export function isHolderWords(meta, sid) {
  if (!meta || !sid || meta.sid !== sid) return false;
  if (meta.handoffOpening) return true;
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
