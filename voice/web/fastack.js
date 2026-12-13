// The quick acknowledgement (S-004 stage 2, the owner 2026-12-06: [the owner's words, omitted]).
// The bridge (voice/bridge/app/fastack.py) sends a `fast_ack` event {text, for_turn, ms, floor_ms,
// ready_ms} once a small warm model has one short line for his message and the floor after his send
// has passed (fastack.py floor_ms, setting fastAckDelayMs). The page speaks it in the agent's own
// voice as a line with no turn: no reply kind, no receipt, no "heard" mark, no notice.
// The thinking sound is untouched: like any other speech it only pauses the loop while it plays.
// Setting "fastAck" (global, on by default); the bridge checks it too.

export const SETTING = "fastAck";

/** Why the page says nothing (a short reason for the client log), or null to speak it. */
export function fastAckVerdict(f = {}) {
  if (f.on === false) return "off";
  if (f.agentText) return "agent-first"; // the agent's own words are here: they win
  if (f.muted) return "muted";
  if (f.talking) return "talking"; // he is talking or typing again: never over him
  if (f.playing) return "playing"; // something else plays: never queued behind it (stale by then)
  if (f.away) return "away"; // the shell's background voice has the turn
  if (f.quiet) return "quiet"; // back after a reload: replies are shown, not spoken, until he acts
  if (f.confirmOnly) return "confirm-only"; // a send whose reply is not spoken
  if (f.here === false) return "other-device"; // another device is the one he is using
  return null;
}

// Shown as it is spoken (the owner, Dec 6 about 2:40 AM: [the owner's words, omitted]
// ). The line becomes its own bubble
// on the agent's side, in the quieter reply look already in the page (.msg.assistant.quiet: dashed,
// muted), the moment it is released to be spoken; the reading highlight follows it like any spoken
// line. A dropped line (never spoken) shows nothing. It is never unread, unheard or counted (no
// notice, no Lightning round entry), never part of the agent's reply (a replay of the reply never
// starts on it) and never takes the reply's place: the agent's first line arrives in its own bubble
// as before. Not kept across a reload: the transcript is rebuilt from the agent's own record, which
// never holds it, and keeping it beside the history is not cheap with the existing storage.

/** data-fast-ack="1": the quick line's bubble. */
export const isFastAck = (el) => el?.dataset?.fastAck === "1";

/** Dress a fresh assistant bubble as the quick line (turn: the message it answers). */
export function markFastAck(el, turn = null) {
  el.dataset.fastAck = "1";
  if (turn != null) el.dataset.fastAckFor = String(turn);
  el.classList.add("quiet");
  return el;
}
