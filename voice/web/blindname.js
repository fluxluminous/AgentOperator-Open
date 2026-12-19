// blindname.js: when the app says an agent's name (pure; tested in tests/blindname.test.mjs).
// The owner, 2026-11-11: a name is spoken only when he switched to or addressed an agent BLIND
// (by voice, by a hardware or system trigger, or with the page hidden). When he got there by
// SIGHT (a tap, a swipe, opening the app) the screen already says who it is: silence.
// Every session switch carries one reason (selectSession(id, { by })); app.js announceAgent
// asks speaksName and says nameLine in that agent's own voice.
// Trial since 2026-12-12 (TOUCH, setting touchSwitchName, on by default): a switch by touch says it too.

/** He could not see where he was going: the name confirms it by ear. */
export const BLIND = ["voice", "wake", "button", "intent", "agent", "rapid"];
// voice: a spoken switch command or its "which one?" answer.  wake: "Hey X" / "Quietly X" /
// "Silently X".  button: a Bluetooth talk button (multi-press, Pinned agent K, Next session).
// intent: a system trigger (Action button, Lock Screen control, Siri, Apple Watch).
// agent: an agent put him on the line (switch_app_session, agentswitch.js).
// rapid: Lightning round (first called rapid fire) took him to an agent that has something for him (rapidfire.js).

/** He was looking at it. */
export const SIGHTED = ["tap", "row", "chip", "banner", "swipe", "pin", "create", "restore"];
// tap: any on-screen tap (the default).  row: a Sessions list row.  chip: an "X has something"
// notice or a "Sent to X" chip.  banner: the alert banner.  swipe: an edge swipe.  create: a
// session he just made.  restore: the app opened onto its last session.

/** Touch arrivals that say the name in the trial (TOUCH_SETTING): he moved by hand, and an
 *  accidental touch (a brush on a notice, an edge swipe in a car mount) moved him without his
 *  knowing.
 *  create and restore are the app's own. */
export const TOUCH = ["tap", "row", "chip", "banner", "swipe", "pin"];
export const TOUCH_SETTING = "touchSwitchName"; // global, on by default (settings.js, bridge settings.py)

/** An agent's name as an announcement says it: a leading "The" is dropped ("The Operator" is said
 *  "Operator").
 *  Case-insensitive; only a leading "The " followed by more text. The shown name does not change. */
export const spokenName = (name) => {
  const n = String(name ?? "").trim();
  const m = /^the\s+(\S.*)$/i.exec(n);
  return m ? m[1] : n;
};

/** What is said, in the agent's own voice. One place, so the wording is one edit.
 *  The owner, 2026-11-19: just the name, no : the name alone identifies it.
 *  The period gives the voice a finished, falling sentence; a name that already ends in
 *  . ! or ? keeps its own. */
export const NAME_LINE = "{name}.";
export const nameLine = (name) => NAME_LINE.replace("{name}", spokenName(name)).replace(/([.!?])\.$/, "$1");

/** True when he got there without seeing it. A hidden page makes any switch blind, except the
 *  two the app does by itself for a session he chose by sight earlier. */
export function isBlind(by, hidden = false) {
  if (BLIND.includes(by)) return true;
  return Boolean(hidden) && by !== "restore" && by !== "create";
}

/** Say the agent's name now?
 *  by: the reason (above).  hidden: the page is not visible.
 *  words: he said a message along with the name ("Hey X, do this", a button hold): he is
 *    talking, and X's reply answers by ear.
 *  silent: the trigger asked for no sound ("Quietly X", a provisional button pick).
 *  replyComing: a reply of X starts speaking on arrival (its held replies): that is X's voice.
 *  justSaid: this agent's name was just said for this same switch.
 *  touch: the trial setting (TOUCH_SETTING) is on; a TOUCH arrival then says the name too, before
 *    anything is read there (a reply coming does not skip it: its voice alone did not tell him).
 *  same: he was already in that agent (no switch): nothing for a touch. */
export function speaksName({ by = "tap", hidden = false, words = false, silent = false, replyComing = false, justSaid = false, touch = false, same = false } = {}) {
  return nameCause({ by, hidden, words, silent, replyComing, justSaid, touch, same }) !== null;
}

/** Why the name is said: "blind", "touch" (the trial), or null when it is not. */
export function nameCause({ by = "tap", hidden = false, words = false, silent = false, replyComing = false, justSaid = false, touch = false, same = false } = {}) {
  if (isBlind(by, hidden)) return words || silent || replyComing || justSaid ? null : "blind";
  if (touch && !same && TOUCH.includes(by) && !silent && !justSaid) return "touch";
  return null;
}

/** A switch's name is said at the switch or not at all (the owner, 2026-12-14)
 *  Dec 14, 9:35 AM: he tapped
 *  The Surveyor's row, held the talk button 1.5 s later, and the name, due only after the session
 *  attached (4.8 s), waited behind his talk and was said after his send. Why a due name is dropped:
 *  "talking" (he holds a talk or is speaking), "sent" (a message of his went since the switch began),
 *  or null (say it now). A late name is never queued behind his words. */
export function nameTooLate({ talking = false, sentAt = 0, switchAt = 0 } = {}) {
  if (talking) return "talking";
  if (switchAt > 0 && sentAt >= switchAt) return "sent";
  return null;
}

/** Arriving in an agent plays the replies that waited for him there (its chip, its unheard
 *  replies), except after "Hey X" (by "wake").
 *  That switch only listens; the waiting reply stays unread with
 *  its place kept, for a play press or a replay. Every other way of switching is unchanged. */
export const arrivalPlaysHeld = (by = "tap") => by !== "wake" && by !== "agent";
// 2026-11-27: an agent's switch (by "agent") is the same: he hears the name, not old replies.
