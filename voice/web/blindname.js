// blindname.js: when the app says an agent's name (pure; tested in tests/blindname.test.mjs).
// A name is spoken only when the user switched to or addressed an agent BLIND
// (by voice, by a hardware or system trigger, or with the page hidden). When the user got there by
// SIGHT (a tap, a swipe, opening the app) the screen already says who it is: silence.
// Every session switch carries one reason (selectSession(id, { by })); app.js announceAgent
// asks speaksName and says nameLine in that agent's own voice.

/** The user could not see where the switch went: the name confirms it by ear. */
export const BLIND = ["voice", "wake", "button", "intent", "agent"];
// voice: a spoken switch command or its "which one?" answer.  wake: "Hey X" / "Quietly X" /
// "Silently X".  button: a Bluetooth talk button (multi-press, Pinned agent K, Next session).
// intent: a system trigger (Action button, Lock Screen control, Siri, Apple Watch).
// agent: an agent put the user on the line (switch_app_session, agentswitch.js).

/** The user was looking at it. */
export const SIGHTED = ["tap", "row", "chip", "banner", "swipe", "pin", "create", "restore"];
// tap: any on-screen tap (the default).  row: a Sessions list row.  chip: an "X has something"
// notice or a "Sent to X" chip.  banner: the alert banner.  swipe: an edge swipe.  create: a
// session just made.  restore: the app opened onto its last session.

/** What is said, in the agent's own voice. One place, so the wording is one edit.
 *  Just the name ("X."), no "speaking": the name alone identifies it.
 *  The period gives the voice a finished, falling sentence; a name that already ends in
 *  . ! or ? keeps its own. */
export const NAME_LINE = "{name}.";
export const nameLine = (name) => NAME_LINE.replace("{name}", String(name || "").trim()).replace(/([.!?])\.$/, "$1");

/** True when the user got there without seeing it. A hidden page makes any switch blind, except the
 *  two the app does by itself for a session chosen by sight earlier. */
export function isBlind(by, hidden = false) {
  if (BLIND.includes(by)) return true;
  return Boolean(hidden) && by !== "restore" && by !== "create";
}

/** Say the agent's name now?
 *  by: the reason (above).  hidden: the page is not visible.
 *  words: a message came along with the name ("Hey X, do this", a button hold): the user is
 *    talking, and X's reply answers by ear.
 *  silent: the trigger asked for no sound ("Quietly X", a provisional button pick).
 *  replyComing: a reply of X starts speaking on arrival (its held replies): that is X's voice.
 *  justSaid: this agent's name was just said for this same switch. */
export function speaksName({ by = "tap", hidden = false, words = false, silent = false, replyComing = false, justSaid = false } = {}) {
  if (!isBlind(by, hidden)) return false;
  return !(words || silent || replyComing || justSaid);
}

/** Arriving in an agent plays the replies that waited there (its chip, its unheard
 *  replies), except after "Hey X" (by "wake"): invoking an agent by name must not resume
 *  playing where it left off. That switch only listens; the waiting reply stays unread with
 *  its place kept, for a play press or a replay. Every other way of switching is unchanged. */
export const arrivalPlaysHeld = (by = "tap") => by !== "wake" && by !== "agent";
// An agent's switch (by "agent") is the same: the user hears the name, not old replies.
