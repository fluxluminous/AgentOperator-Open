// replyfloor.js: the answer to his message is said on the device he sent it from (the owner, Dec 6, 2026,
// about 5:27 PM, OperatorLab: "After you said checking why remote control isn't showing it, this
// message after that was clearly finished, but didn't start being spoken.").
//
// What happened (client.log and the bridge's access log, Dec 6): 5:21:13 PM he sent from the phone,
// which claimed the floor (POST /api/device/active) with the send. The quick line played (fast-ack
// spoken, 5:21:14.8); the bridge held the agent's headline (headline-suppressed, turn continues,
// 5:21:22.6). The Mac's open page then claimed the floor (its POST /api/device/active lands between
// the phone's 4th and 5th 4-second reads after the send, about 5:21:30), so the phone's next read
// made speakHere() false. At 5:21:39.5 the answer (14 sentences, [needs you]) arrived: every speak()
// returned at "another device is the one he is using" without a log line (answer-owed heard 0;
// kept-offered and held-replies-play 14 at 5:21:39.7, then nothing: no clip, no refusal). The Mac was
// on another session, so nobody said it. His tap on its play button (5:22:20) played it.
//
// The rule: a reply clip refused only because another device holds the floor is still said here
// when it is the answer owed to a message he sent from this device (the owed entry, not older than
// his newest message there), unless this computer mirrors the phone (it never speaks). Logged
// owed-speak-here; any other reply refused this way is logged speak-elsewhere (once per turn). A
// change of who holds the floor is logged device-floor. Pure here (tests/replyfloor.test.mjs).

/** The decision for a clip speak() would refuse because speakHere() is false.
 *  facts: {mirror, system, turn, owed: an owed kept entry for the turn, old: it is older than his
 *  newest message to the session}. Returns {act: "here" | "elsewhere", why}. */
export function floorVerdict({ mirror = false, system = false, turn = null, owed = false, old = false } = {}) {
  if (mirror) return { act: "elsewhere", why: "mirroring" };
  if (system || turn == null) return { act: "elsewhere", why: "not-a-reply" };
  if (!owed) return { act: "elsewhere", why: "not-his-answer" };
  if (old) return { act: "elsewhere", why: "older-than-his-message" };
  return { act: "here", why: "another-device" };
}

/** Once per key (a turn, a floor change): true the first time. Bounded. */
export function onceKeys(max = 200) {
  const seen = new Set();
  return (key) => {
    if (seen.has(key)) return false;
    seen.add(key);
    if (seen.size > max) seen.delete(seen.values().next().value);
    return true;
  };
}
