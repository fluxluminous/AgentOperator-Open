// beforesend.js: nothing from before his latest message in a session is ever spoken by itself
// (the owner, Dec 6, 2026, about 6:12 PM, 2DBot in the Lightning round: [the owner's words, omitted]
//
//
//
//
//
//
// ).
//
// What played (client.log, 2DBot 787c2c0a): 5:29:14 PM the owed answer 4076d4bc305a (3:58 PM, 90
// minutes old, older than his messages there) by keptToOffer and sayKeptFirst("enter") (A2); 5:38:05
// PM 38d3f6ac743f (5:29 PM, before his 5:31 PM message) by the round's held reply, with 54a7cfd0ce47
// (about 3 h old) and 224cea39142b (3:45 PM) queued by sayKeptFirst("rapid") (A14); 6:03:18 and
// 6:12:19 PM the same two old ones queued again by the round (refused then by the restart guard).
// The existing backstop (readstate.js mayPlayGeneral) let them through: every kept and owed path
// set heldNeverHeard, the flag meant only for "From earlier", and it knew only messages sent from
// this phone.
//
// The rule (pure here, tests/beforesend_1206.test.mjs; app.js applies it in speak() and at play):
//  - The cut is his latest message to the session from any device: from when his talk for it began
//    when it was sent here (so a reply that came while he was talking is after the cut: the one
//    exception, "From earlier" then "To your latest", untouched), else when it was sent elsewhere
//    (the roster's last_user_active, the Mac, the Claude app).
//  - A reply clip from before the cut never plays by itself: heard or not, owed or not, by any path.
//    His own press (a play button, Previous, the transport) always plays.
//  - Exempt as at the forward gate (forwardgate.js exemptWhy): his press, system lines, the pile's
//    summary, and a round for one agent (agentround.js; it goes item by item on his own next).

import { exemptWhy } from "./forwardgate.js";

/** His newest message elsewhere (the roster's last_user_active, from the session's transcript) counts
 *  as a newer message than the one sent here only past this. The transcript stamps a message when its
 *  turn starts, which for an agent busy at his send is later than the send; replies that came in
 *  between came after his message and must still play (docs/wiki/OPEN.md). */
export const SAME_MSG_MS = 10 * 60 * 1000;

/** The cut for a session (ms, 0 none). ownSentAt: his newest message sent from this device;
 *  talkStart: when his talk for it began (keptunheard.js messageStart); anySentAt: his newest
 *  message from any device (the roster's last_user_active). */
export function sendCut({ ownSentAt = 0, talkStart = 0, anySentAt = 0, sameMs = SAME_MSG_MS } = {}) {
  const own = Number(talkStart) || Number(ownSentAt) || 0;
  const any = Number(anySentAt) || 0;
  if (!own || any > (Number(ownSentAt) || 0) + sameMs) return any || own; // a newer message from the Mac or another device
  return own;
}


/** Is this clip a reply from before the cut, about to play by itself? Returns null (it may) or
 *  {at, cut, behindMs}. meta: the speak meta ({turn_id, at, force, replay, system, ...}); bornWhileTalking:
 *  its first sentence came while he was recording (app.js bornWhileRecording), the one exception. A
 *  clip with no time (at null) is not judged (it came now). */
export function beforeSendBlock(meta = {}, cut = 0) {
  const m = meta || {};
  // His press, not an agent's reply, or a round for one agent (each item on his own next; it says
  // the replies it held during the round at its end, "From earlier"): as the forward gate.
  if (exemptWhy(m)) return null;
  if (m.bornWhileTalking) return null; // the one exception: it came while he was recording ("From earlier")
  const at = m.at == null ? null : Number(m.at);
  if (at == null || !Number.isFinite(at) || !cut || at >= cut) return null;
  return { at, cut: Number(cut), behindMs: Number(cut) - at };
}
