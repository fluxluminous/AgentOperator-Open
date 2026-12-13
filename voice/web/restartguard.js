// restartguard.js: a reply he has heard to its end, or that is playing now, is never started again
// on its own; nothing replays or jumps backwards without his press (the owner, Dec 6, about 11:40 AM:
// "There have been at least twice, two times today, where playing through an agent's message will
// jump back to an older message or to a beginning, something earlier. What just happened was you read
// your latest message and it completed and then for some reason it jumped back to the beginning and
// said fair, the first word, and then stopped.")
//
// What happened (his phone's client.log, Dec 6, OperatorLab 5f690d79, turn e9a00e34744f): the
// headline [the owner's words, omitted] played as sentences 0 to 2 of the answer to his
// message; the final reply came as sentences 3 to 5 and the turn ended while sentence 1 was playing.
// The once-a-second safety net (releaseHeld) then offered the owed answer again "from its first
// sentence" (keptToOffer, fromStart): sentences 1 to 5 were still queued (speak-dup-skipped), but
// sentence 0 had already been said, and fromStart lets a said sentence through, so "Fair." went to
// the end of the queue and was said after the last sentence. The same at 10:08 (turn 451519c755af,
// its headline again at the end) and 10:53 (8bb51037, "From earlier:" and its first sentence again).
//
// The rule (pure here; app.js speak() wires it, tests/restartguard.test.mjs):
//  - Only an automatic restart is judged: a sentence asked for "from the start" (fromStart) that was
//    already said on this device. His own press (force, a replay) is never stopped, and a sentence
//    not said yet is never stopped.
//  - "playing": a later sentence of the same reply is queued or playing: the reply is under way, and
//    a said sentence put behind it would jump backwards at its end.
//  - "heard-to-end": every sentence of the reply that has words was said here: played to its end,
//    it is not started again by itself.
//  - "heard-here": this sentence was heard to its end in this visit (since he came to the session;
//    app.js arrivalHeard, cleared at a switch). Within one visit a reply he paused or that was cut
//    goes on from where it stopped, never from its start (the owner, Nov 19: [the owner's words, omitted]
//    ; Dec 10, 8:32 AM, AntiChat: [the owner's words, omitted]
//    ). What happened: the arrival said sentence 0 of the owed answer 2dc3fda2ed00 and paused
//    at his press 11.8 s into sentence 1; he played another bubble; when that ended, the 1 s safety
//    net (keptToOffer) offered the owed answer again from its first sentence, nothing of it was
//    queued any more, so sentence 0 was said a second time and sentence 1 from its start.
//  - Otherwise (a reply he heard part of and comes back to after a switch, or after a reload) it
//    still plays from its first sentence (Dec 5, 10:45 PM: [the owner's words, omitted]
//    ).

/** Why this sentence must not be said again now ("playing" | "heard-here" | "heard-to-end"), or null.
 *  meta: the speak meta ({turn_id, index, fromStart, force, replay, system}); spoken(turn, index):
 *  said on this device before; inQueue(turn, index): a later sentence of that reply (index above
 *  this one) is queued or playing now; heardHere(turn, index): heard to its end in this visit;
 *  heardEnd(turn, index): played to its end on this device (default: spoken);
 *  texts: the reply's sentences as known, by index. */
export function restartBlock(meta = {}, { spoken = () => false, inQueue = () => false, heardHere = () => false, heardEnd = null, texts = [] } = {}) {
  const m = meta || {};
  if (!m.fromStart || m.force || m.replay || m.system) return null;
  if (m.turn_id == null || m.index == null) return null;
  if (!spoken(m.turn_id, m.index) && !heardHere(m.turn_id, m.index)) return null;
  if (inQueue(m.turn_id, Number(m.index))) return "playing";
  if (heardHere(m.turn_id, m.index)) return "heard-here";
  const idx = (Array.isArray(texts) ? texts : []).map((t, i) => (t && String(t).trim() ? i : -1)).filter((i) => i >= 0);
  // Heard to its very end: every sentence played to its end (heardEnd; a sentence begun and cut, by his
  // jump away for one, is not heard: Dec 10, 2026, jumpcut.js). Without heardEnd: begun counts.
  const end = typeof heardEnd === "function" ? heardEnd : spoken;
  if (idx.length && idx.includes(Number(m.index)) && idx.every((i) => end(m.turn_id, i))) return "heard-to-end";
  return null;
}
