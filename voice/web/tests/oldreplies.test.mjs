// Run: node voice/web/tests/oldreplies.test.mjs
// Casey, 2026-12-03: [the owner's words, omitted]
//
// 
// One rule (readstate.js mayPlayGeneral) behind every general control: the transport's Play
// (transport.js playAction with hasLatest), a single press or mic tap (taptoggle.js
// idlePressPlan, also the app's copy away), a resume of a paused reply (app.js pausedIsOld), a
// parked reply (app.js playParked), auto-play and catch-ups (splitByMarker, the speak backstop).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { mayPlayGeneral, ReadStore, splitByMarker, markerAt } from "../readstate.js";
import { idlePressPlan } from "../taptoggle.js";
import { playAction, transportView } from "../transport.js";
import { catchUpPlan } from "../catchup.js";

// The helper. On screen, his message after it decides; off screen, when it came against the marker.
assert.equal(mayPlayGeneral({ userAfter: true }), false, "his message below it: old");
assert.equal(mayPlayGeneral({ userAfter: false }, 5000), true, "below his last message: new, whatever the clock says");
assert.equal(mayPlayGeneral({ userAfter: false, at: 1 }, 5000), true, "the page's order wins over a fast or slow Mac clock");
assert.equal(mayPlayGeneral({ at: 900 }, 1000), false, "came before his message");
assert.equal(mayPlayGeneral({ at: 1000 }, 1000), false, "the same moment: old");
assert.equal(mayPlayGeneral({ at: 1100 }, 1000), true, "came after it");
assert.equal(mayPlayGeneral({ at: 900 }, 0), true, "no message of his: nothing is old");
assert.equal(mayPlayGeneral({ at: null }, 1000), true, "an unknown time is not held back");
assert.equal(mayPlayGeneral(), true);

// A session's transcript as idlePressPlan reads it.
const R = (o = {}) => ({ unheard: false, quiet: false, ...o });
const ME = { mine: true };

// 1. Paused, then he sends, then Play (or a press): nothing old plays. The paused reply was ended by
// his send (app.js messageEndsReply), so it is unheard; it sits above his message.
{
  const items = [R(), R({ unheard: true }), ME];
  assert.equal(idlePressPlan(items), null, "a press: the thud, never the old reply again");
  const f = { active: false, hasUnheard: false, hasReplies: true, hasLatest: false };
  assert.equal(playAction(f), null, "the bar's Play has nothing to play");
  const v = transportView(f);
  assert.equal(v.visible, true, "the bar stays (Previous still reaches old replies)");
  assert.equal(v.play.enabled, false);
  assert.equal(v.play.label, "Nothing new to play");
  // A resume of a reply that kept its pause through a send made elsewhere: refused.
  const SENT = 10_000;
  assert.equal(mayPlayGeneral({ at: SENT - 4000 }, SENT), false, "started before his message: not resumed");
}

// 2. Paused, no send, then Play: it resumes, as before.
{
  assert.equal(playAction({ active: true, paused: true }), "resume");
  assert.equal(mayPlayGeneral({ at: 6000 }, 2000), true, "started after his last message: goes on");
  assert.deepEqual(idlePressPlan([ME, R(), R({ unheard: true })]), { kind: "unheard", indices: [2], skipped: 0 });
}

// 3. He sends, then the new reply arrives: it plays (auto and by Play or a press).
{
  const items = [R(), ME, R({ unheard: true })];
  assert.deepEqual(idlePressPlan(items), { kind: "unheard", indices: [2], skipped: 0 });
  assert.deepEqual(idlePressPlan([R(), ME, R()]), { kind: "latest", indices: [2], skipped: 0 }, "heard already: again, it is newer");
  assert.equal(playAction({ active: false, hasUnheard: true, hasReplies: true, hasLatest: true }), "play-unheard");
  assert.equal(playAction({ active: false, hasUnheard: false, hasReplies: true, hasLatest: true }), "play-last");
  const { speak, skip } = splitByMarker([{ meta: { turn_id: "old", at: 900 } }, { meta: { turn_id: "new", at: 1500 } }], 1000, markerAt);
  assert.deepEqual(speak.map((x) => x.meta.turn_id), ["new"]);
  assert.deepEqual(skip.map((x) => x.meta.turn_id), ["old"]);
}

// 4. An old reply's own play button plays it: that path (readFrom with force) never asks the rule.
// A resume of a reply he chose himself after his message (its own button, then paused) goes on:
// it started after the marker.
{
  assert.equal(mayPlayGeneral({ at: 12_000 }, 10_000), true);
}

// 5. Another session is unaffected: the marker is per session.
{
  const T = 1_764_800_000_000; // ms (ReadStore takes a small number as seconds)
  const store = new Map();
  const prefs = { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) };
  const rs = new ReadStore(prefs, () => T);
  rs.noteSent("A", T + 5000);
  assert.equal(mayPlayGeneral({ at: T + 3000 }, rs.sentAt("A")), false, "A: before his message there");
  assert.equal(mayPlayGeneral({ at: T + 3000 }, rs.sentAt("B")), true, "B: he sent nothing there");
  // A quiet reply alone after his message is still the latest; quiet ones before it are not.
  assert.equal(idlePressPlan([R({ quiet: true }), ME]), null);
  assert.deepEqual(idlePressPlan([R(), ME, R({ quiet: true })]), { kind: "latest", indices: [2], skipped: 0 });

  // 6. A reload keeps the marker (localStorage): a reopen does not replay an old reply.
  const again = new ReadStore(prefs, () => T + 99_000);
  assert.equal(again.sentAt("A"), T + 5000, "the marker survives the reload");
  assert.equal(again.autoSpeakable("A", T + 4000), false, "an old reply caught up after a reopen: silent");
  assert.equal(again.autoSpeakable("A", T + 6000), true);
  assert.equal(again.noteSent("A", T + 4000), false, "the marker only moves forward");
}

// 7. The one named exception (Casey, 2026-11-12, kept until he decides): a reply he has not heard
// at all that came while he was recording (heldNeverHeard) is said once after his message. Any
// other held reply from before his message is old. One caught up after an outage is judged by
// catchUpPlan (his messages sent while away, this phone's clock), so the marker here leaves it alone.
{
  assert.equal(mayPlayGeneral({ at: 900, heldNeverHeard: true }, 1000), true, "the exception: came while recording, never heard");
  assert.equal(mayPlayGeneral({ at: 900, heldNeverHeard: false }, 1000), false, "without it: old");
  assert.equal(mayPlayGeneral({ at: 900 }, 1000), false, "general controls never pass it");
  const held = { meta: { turn_id: "h", at: 900, whileTalking: true, heldNeverHeard: true } };
  assert.equal(splitByMarker([held], 1000, markerAt).speak.length, 1, "said after his message");
  const onScreen = { meta: { turn_id: "p", at: 900, whileTalking: true } }; // there before his talk, or it had started playing
  assert.equal(splitByMarker([onScreen], 1000, markerAt).speak.length, 0, "the boundary: old");
  assert.equal(splitByMarker([onScreen], 800, markerAt).speak.length, 1, "nothing sent since: said");
  const cut = { meta: { turn_id: "c", at: 950, outage: true } };
  assert.equal(splitByMarker([cut], 1000, markerAt).speak.length, 1, "catchUpPlan decided it");
  // The speak backstop and a reopen ask the same rule.
  const T = 1_764_800_000_000;
  const store = new Map();
  const rs = new ReadStore({ get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) }, () => T);
  rs.noteSent("A", T + 5000);
  assert.equal(rs.autoSpeakable("A", T + 4000), false);
  assert.equal(rs.autoSpeakable("A", T + 4000, true), true, "the backstop lets the exception through");
  // A press over the same reply on screen: it sits above his message, so it is old (the
  // exception is never asked for by idlePressPlan).
  assert.equal(idlePressPlan([R({ unheard: true }), ME]), null);
}

// 7b. Where app.js sets the exception (it cannot be imported here): decided at the reply's first
// sentence on this page (came while recording: a talk open or dictating, so a reply already on
// screen when he started is not), and only while nothing of it was spoken or queued here (a reply
// that had started playing, paused or interrupted, is not). Every held push asks it.
{
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.match(app, /function noteTurnArrival\(tid\) \{\n(?:\s*(?:state\.lastSentenceAt = Date\.now\(\)|noteBusyStretch\(\));[^\n]*\n)*\s*if \(tid == null \|\| bornWhileRecording\.has\(String\(tid\)\)\) return;\n\s*bornWhileRecording\.set\(String\(tid\), dictating\(\) \|\| talkOpen\(\)\);/, "first sight only, recording only");
  assert.match(app, /function heldNeverHeardNow\(tid\) \{\n\s*return tid != null && bornWhileRecording\.get\(String\(tid\)\) === true && !turnSpokenHere\(tid\);/, "never heard here");
  assert.equal((app.match(/case "sentence":(?: \{)?\n\s*noteTurnArrival\(ev\.turn_id\);/g) || []).length, 2, "both streams note the first sentence");
  const pushes = app.match(/state\.held\.push\(\{[^\n]*whileTalking: true[^\n]*/g) || [];
  assert.ok(pushes.length >= 2 && pushes.every((l) => /heldNeverHeardNow\(ev\.turn_id\)/.test(l)), "every held push asks it");
  assert.match(app, /meta = \{ \.\.\.meta, whileTalking: true, \.\.\.\(heldNeverHeardNow\(meta\.turn_id\)/, "held for a talk in speak()");
  assert.match(app, /readStore\.autoSpeakable\(sessionId, meta\.at, Boolean\(meta\.heldNeverHeard\)\)/, "the backstop honors it");
  assert.match(app, /const todo = list\.filter\(\(x\) => !x\.heard && x\.meta\?\.turn_id != null && mayPlayGeneral\(\{ at: x\.meta\.at \?\? null \}, marker\)\);/, "a press over a parked reply never passes it");
}

// 8. The way back from an outage: a reply he had started hearing (cut mid-speech) is not gone on
// with once he sent a message while away; one that started before that message and had a sentence
// heard is not caught up. A reply he has not heard at all that came while away is caught up once
// (the exception), as before 2026-12-03.
{
  const OUT = 1_764_800_000_000;
  const sec = (ms) => ms / 1000;
  const cuts = [{ sid: "A", turn_id: "r1", index: 3, text: "Cut.", at: OUT - 20000, t: OUT + 1000 }];
  const receipts = [
    { turn_id: "r1", texts: ["a", "b", "c", "Cut."], unheard_index: [3], t0: sec(OUT - 20000), ended: true },
    { turn_id: "r2", texts: ["Before his message."], unheard_index: [0], t0: sec(OUT + 5000), ended: true },
    { turn_id: "r3", texts: ["After his message."], unheard_index: [0], t0: sec(OUT + 20000), ended: true },
    { turn_id: "r4", texts: ["Heard elsewhere.", "Part two."], unheard_index: [1], t0: sec(OUT + 6000), ended: true },
  ];
  const sent = catchUpPlan({ cuts, receipts, outageAt: OUT, markerAtDrop: OUT - 60000, sentDuring: OUT + 10000 });
  assert.deepEqual(sent.items.map((x) => x.text), ["Before his message.", "After his message."], "never heard, came while away: caught up; the cut one and the half-heard one: not");
  assert.equal(sent.items[0].meta.lead, undefined, "no From earlier: no cut reply is gone on with");
  const none = catchUpPlan({ cuts, receipts, outageAt: OUT, markerAtDrop: OUT - 60000 });
  assert.deepEqual(none.items.map((x) => x.text), ["Cut.", "Before his message.", "Part two.", "After his message."], "nothing sent while away: as before");
  // A reply cut at its first sentence (its audio never came, nothing of it heard): still his to hear.
  const fresh = catchUpPlan({
    cuts: [{ sid: "A", turn_id: "f", index: 0, text: "Never heard.", at: OUT - 1000, t: OUT + 500 }],
    receipts: [{ turn_id: "f", texts: ["Never heard.", "Its rest."], unheard_index: [0, 1], t0: sec(OUT - 1000), ended: true }],
    outageAt: OUT, markerAtDrop: OUT - 60000, sentDuring: OUT + 10000,
  });
  assert.deepEqual(fresh.items.map((x) => x.text), ["Never heard.", "Its rest."]);
  assert.equal(fresh.items[0].meta.lead, "From earlier:");
  // The boundary: the same cut, but its first sentence was heard on another device: over.
  const half = catchUpPlan({
    cuts: [{ sid: "A", turn_id: "f", index: 0, text: "Never heard.", at: OUT - 1000, t: OUT + 500 }],
    receipts: [{ turn_id: "f", texts: ["Never heard.", "Its rest."], unheard_index: [0], t0: sec(OUT - 1000), ended: true }],
    outageAt: OUT, markerAtDrop: OUT - 60000, sentDuring: OUT + 10000,
  });
  assert.deepEqual(half.items.map((x) => x.text), []);
  // Older than his last message at the drop: still not caught up (unchanged since 2026-11-13).
  const before = catchUpPlan({ receipts: [{ turn_id: "b", texts: ["B."], unheard_index: [0], t0: sec(OUT - 10000), ended: true }], outageAt: OUT, markerAtDrop: OUT - 5000 });
  assert.deepEqual(before.items.map((x) => x.text), []);
}

console.log("oldreplies ok");
