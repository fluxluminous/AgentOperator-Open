// taptoggle.js: what a single press does with nothing speaking and nothing paused (pure).
//
// Until 2026-12-06 this file also made a quick tap on the transcript text play and pause
// (the owner, 2026-11-11: [the owner's words, omitted], then
// "that same quick tap on a bubble plays it"). Removed at his word on 2026-12-06: [the owner's words, omitted]
// A reply's play
// button and the transport bar are the playback controls; the text is only text.

import { mayPlayGeneral } from "./readstate.js";

// A single press with nothing speaking and nothing paused (the Bluetooth talk key, a tap on the
// mic button, the app's own copy with the page away) plays the latest message of the session on
// screen, from its start. Until 2026-11-30 it played the topmost reply visible on screen (the owner,
// 2026-11-19). The owner, 2026-11-30: [the owner's words, omitted]
//
// , then: "No, it should play the latest message. Speak it out loud."
//
// Decided (the brief: never skip unheard replies silently): when the newest replies are unheard
// (never played to their end; a reply still arriving counts), they play in order, oldest first,
// so the latest is the last one heard. Only the unbroken run at the end counts: back to the
// newest heard reply or his own last message, whichever is later, at most UNHEARD_RUN_MAX (the
// newest ones). Otherwise the latest reply alone, again. Quiet replies (a folded background
// reply, a no-op routine one) are never "the latest" unless the session has nothing else.
// Playing, paused (and a reply a switch set aside, app.js playParked) are decided before this.
// Since 2026-12-03 (the owner: [the owner's words, omitted]
// ): a reply above his last message is old (readstate.js
// mayPlayGeneral) and is never "the latest"; with no reply after his last message a press plays
// nothing (the thud). Its own play button still plays it.
// Since 2026-12-05 (the owner: [the owner's words, omitted]
// ): a reply he had started hearing and that was cut (started, still
// unheard) is left out of the run when a newer reply is in it; the newer one plays, the cut one
// stays outlined (Previous, or its play button). Alone it still plays (resume where it stopped).
// Replies never started keep playing oldest first.
/** At most this many unheard replies in one press (the newest ones). */
export const UNHEARD_RUN_MAX = 8;
/** items: the session's transcript in order, each { mine: true } (his own message; a fleet
 *  prompt is not his) or an agent reply with text { unheard, quiet, started, turn }.
 *  -> null (no reply after his last message: the thud), or { kind: "unheard" | "latest", indices (into items, oldest
 *  first), skipped (unheard replies left out by the cap) }. */
export function idlePressPlan(items) {
  const list = Array.isArray(items) ? items : [];
  const replies = [];
  let lastMine = -1;
  list.forEach((it, i) => {
    if (!it) return;
    if (it.mine) lastMine = i;
    else replies.push({ it, i });
  });
  const fresh = replies.filter((x) => mayPlayGeneral({ userAfter: x.i < lastMine }));
  let pool = fresh.filter((x) => !x.it.quiet);
  if (!pool.length) pool = fresh;
  if (!pool.length) return null;
  const run = [];
  for (let k = pool.length - 1; k >= 0 && pool[k].i > lastMine && pool[k].it.unheard && !pool[k].it.quiet; k--) run.unshift(pool[k].i);
  // A cut reply (started) with a newer one after it in the run: left out (the newer plays). A later
  // bubble of the same turn (turn known on both) is its own rest, not a newer reply.
  const sameTurn = (a, b) => a.turn != null && a.turn === b.turn;
  for (let k = run.length - 2; k >= 0; k--) {
    const it = list[run[k]];
    if (it.started && run.slice(k + 1).some((j) => !sameTurn(it, list[j]))) run.splice(k, 1);
  }
  if (run.length) return { kind: "unheard", indices: run.slice(-UNHEARD_RUN_MAX), skipped: Math.max(0, run.length - UNHEARD_RUN_MAX) };
  return { kind: "latest", indices: [pool[pool.length - 1].i], skipped: 0 };
}
