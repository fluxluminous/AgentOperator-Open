// "Received." for a quiet send ("Quietly / Silently <agent>, ..."; V-021), said the moment the
// bridge has his words, never after the reply that is speaking.
//
// The owner, 2026-12-09 (about 12:30 PM, by voice): [the owner's words, omitted]
// and a moment later: "It should
// delay you from speaking a little bit." So the cue comes first and the agent's speech waits for
// it: a reply not started yet starts just after it; a reply already speaking pauses for it (the
// clip keeps its place) and goes on from where it stopped. Never mixed over the speech, never
// restarted, never dropped.
//
// Before this, the line was put at the back of the speech queue when the message was delivered:
// on Dec 9 it waited 4.9 s for the delivery and then 17.9 s behind a reply that began meanwhile.

import { RECEIVED_LINE } from "./wake.js";

export { RECEIVED_LINE };

/** The pause after the cue before the reply goes on (the cue's own length plus this gap). */
export const RECEIVED_GAP_MS = 150;
/** The clip is warm almost always (made at the send); a slow voice never holds the reply longer. */
export const RECEIVED_CLIP_WAIT_MS = 2500;

/** How the cue is said now.
 *  "queue": nothing is playing or on its way: it goes first in the speech queue, so a reply that
 *    comes after it waits for it. Also when a rule of speak() must decide (held: his talk is open,
 *    muted, away, another device has the floor): the cue then follows those rules as before.
 *  "over": a reply plays or is on its way: it is paused where it is, the cue plays on its own
 *    player, and the reply goes on after it.
 *  "over-paused": he paused the reply himself: the cue plays on its own player and the reply
 *    stays paused. */
export function receivedRoute({ queue, held = false } = {}) {
  if (held || !queue || !queue.isActive) return "queue";
  return queue.paused ? "over-paused" : "over";
}

/** Say the cue now. deps: queue (SpeechQueue), held (see receivedRoute), speak() (the line through
 *  the speech queue, as any line), clip(line) -> Promise<Blob> (the warm clip), play(blob) ->
 *  Promise<boolean> (the clip on its own cue player, settled when it ended), mayResume() (false
 *  when he paused or moved the reply meanwhile), log(ev, data), info (merged into the log line:
 *  the timing from the end of his words), now(), sleep(ms). Resolves to the log line. */
export async function sayReceivedNow(line, { queue, held = false, speak, clip, play, mayResume = () => true, log = () => {}, info = {}, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), gapMs = RECEIVED_GAP_MS, clipWaitMs = RECEIVED_CLIP_WAIT_MS } = {}) {
  const t0 = now();
  const route = receivedRoute({ queue, held });
  const done = (extra) => {
    const d = { ...info, route, ...extra, ms: now() - t0 };
    log("received-cue", d);
    return d;
  };
  if (route === "queue") {
    speak();
    return done({ act: "queued", rules: held || undefined });
  }
  // Paused first, so a reply about to start waits for the cue too (its clip holds at its start).
  const paused = route === "over";
  if (paused) queue.pause();
  const resume = () => {
    if (paused && queue.paused && mayResume()) {
      queue.resume();
      return true;
    }
    return false;
  };
  let blob = null;
  try {
    blob = await Promise.race([clip(line), sleep(clipWaitMs).then(() => null)]);
  } catch {}
  if (!blob) {
    // No clip in time: the reply goes on, and the cue is said next in the queue (never lost).
    const resumed = resume();
    speak();
    return done({ act: "fallback", why: "clip", resumed });
  }
  const startMs = now() - t0;
  let heard = false;
  try {
    heard = (await play(blob)) === true;
  } catch {}
  if (paused) await sleep(gapMs);
  const resumed = resume();
  return done({ act: "played", heard, paused, resumed, startMs });
}
