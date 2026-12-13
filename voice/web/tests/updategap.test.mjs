import assert from "node:assert/strict";
import { GAP_MS, MOVE_QUIET_MS, REPLY_QUIET_MS, REPLAY_MAX_AGE_MS, updateBlock, updateTick, reloadReplay,
  CAP_MS, PENDING_LOG_MS, WAKE_WINDOW_MS, SHOW_AFTER_MS, recordingNow, versionDiffers, UpdatePending, resumeRecord, restorePlan,
  CONVO_HEARD_MS, CONVO_SENT_MS, inConversation, updateKnown, RESTART_KNOWN_MS } from "../updategap.js";
import { readFileSync } from "node:fs";

// Blocking reasons, in order.
assert.equal(updateBlock({}), null);
assert.equal(updateBlock({ hidden: true, recording: true }), "hidden");
assert.equal(updateBlock({ recording: true, playing: true }), "recording");
assert.equal(updateBlock({ sending: true }), "sending");
assert.equal(updateBlock({ playing: true }), "playing");
assert.equal(updateBlock({ uploading: true }), "uploading");
assert.equal(updateBlock({ files: true }), "files");
assert.equal(updateBlock({ typing: true }), "typing");
assert.equal(updateBlock({ speechAgoMs: 1000 }), "speech");
assert.equal(updateBlock({ speechAgoMs: GAP_MS }), null, "a pause of GAP_MS is a pause");
// Dec 5: "speech in the last minute" no longer holds it (that held cc7f9198a2 for 13+ minutes).
assert.equal(updateBlock({ speechAgoMs: 30000 }), null);

// A pause of 3 s reloads; 2.9 s does not.
const t0 = 1_000_000;
let s = updateTick({}, 0, t0);
assert.deepEqual(s, { go: false, quietSince: t0, block: null });
assert.equal(updateTick({}, s.quietSince, t0 + 2900).go, false);
assert.equal(updateTick({}, s.quietSince, t0 + GAP_MS).go, true);

// Anything in the way restarts the pause.
s = updateTick({ playing: true }, t0, t0 + 2000);
assert.deepEqual(s, { go: false, quietSince: 0, block: "playing" });
s = updateTick({}, s.quietSince, t0 + 2500);
assert.equal(s.quietSince, t0 + 2500);
assert.equal(updateTick({}, s.quietSince, t0 + 5000).go, false);
assert.equal(updateTick({}, s.quietSince, t0 + 5500).go, true);

// Voice activity inside the pause counts from its end.
assert.equal(updateTick({}, t0, t0 + 4000, { lastActivityAt: t0 + 2000 }).go, false);
assert.equal(updateTick({}, t0, t0 + 5000, { lastActivityAt: t0 + 2000 }).go, true);

// Coming back to the front: at once, unless something blocks.
assert.equal(updateTick({}, 0, t0, { foreground: true }).go, true);
assert.equal(updateTick({ recording: true }, 0, t0, { foreground: true }).go, false);
assert.equal(updateTick({ hidden: true }, 0, t0, { foreground: true }).go, false, "never while hidden");

// Never mid-speech or mid-recording, however long it has waited.
assert.equal(updateTick({ recording: true }, t0, t0 + 3_600_000).go, false);
assert.equal(updateTick({ speechAgoMs: 500 }, t0, t0 + 3_600_000).go, false);

// Dec 6: never mid-arrival, never just after a move, never while a reply is coming in.
assert.equal(updateBlock({ arriving: true }), "arriving");
assert.equal(updateBlock({ arriving: true, playing: true }), "arriving");
assert.equal(updateBlock({ movedAgoMs: 1000 }), "moved");
assert.equal(updateBlock({ movedAgoMs: MOVE_QUIET_MS }), null);
assert.equal(updateBlock({ replyAgoMs: 500 }), "reply-arriving");
assert.equal(updateBlock({ replyAgoMs: REPLY_QUIET_MS }), null);
// The 1:57 AM case (client.log): Lightning round moved him at 1:57:00.69; the page found its 3 s
// gap and reloaded at 1:57:09.77, 9.08 s after the move, while he was taking in where he was.
{
  const moved = 1_000_000, gapAt = moved + 9080;
  assert.equal(updateTick({ movedAgoMs: 9080 }, moved + 6000, gapAt).go, false, "9 s after a move: waits");
  assert.equal(updateTick({ movedAgoMs: 9080 }, moved + 6000, gapAt).block, "moved");
  let q = updateTick({ movedAgoMs: MOVE_QUIET_MS }, 0, moved + MOVE_QUIET_MS);
  assert.equal(q.go, false, "then a fresh 3 s pause");
  assert.equal(updateTick({ movedAgoMs: MOVE_QUIET_MS + GAP_MS }, q.quietSince, moved + MOVE_QUIET_MS + GAP_MS).go, true);
}

// After the reload: the reply that was playing here.
{
  const now = 2_000_000;
  const base = { sid: "A", turn: "t1", startedAt: now - 20000, at: now - 4000, n: 6, done: [0, 1, 2], stopped: false };
  assert.deepEqual(reloadReplay(base, { activeId: "A", now }), { play: false, why: "cut-silent" }, "cut before its end: silent until his press (Dec 10 ruling; was from its first sentence)");
  assert.equal(reloadReplay({ ...base, done: [0, 1, 2, 3, 4, 5] }, { activeId: "A", now }).why, "heard", "heard to the end: never from the top");
  assert.equal(reloadReplay(base, { activeId: "A", now, answeredAt: now - 10000 }).why, "answered", "a question he answered is not asked again");
  assert.equal(reloadReplay(base, { activeId: "A", now, answeredAt: now - 30000 }).why, "cut-silent", "a message before it began does not answer it (still cut, and silent)");
  assert.equal(reloadReplay({ ...base, stopped: true }, { activeId: "A", now }).why, "his-stop");
  assert.equal(reloadReplay(base, { activeId: "B", now }).why, "other-session");
  assert.equal(reloadReplay({ ...base, at: now - REPLAY_MAX_AGE_MS - 1 }, { activeId: "A", now }).why, "old");
  assert.equal(reloadReplay(null, { activeId: "A", now }).why, "none");
}

// ---------- Dec 6: bounded delivery (his phone stayed on dd57add352 for an hour) ----------

// A Waiting for Hey clip is his talk only while it can still be his wake.
{
  const noise = { standby: true, ageMs: 40_700, early: { probes: 8, done: false } }; // 19:34:59 speech-end sec 40.7, standby
  assert.equal(recordingNow({ seg: noise }), false, "road noise past the wake window is not a recording");
  assert.equal(recordingNow({ seg: { ...noise, ageMs: 223_100 } }), false, "the 223 s clip of 19:38:55 either");
  assert.equal(recordingNow({ seg: { ...noise, ageMs: 1000 } }), true, "its first seconds may be \"Hey <name>\"");
  assert.equal(recordingNow({ seg: { ...noise, ageMs: WAKE_WINDOW_MS - 1 } }), true);
  assert.equal(recordingNow({ seg: { ...noise, early: { inflight: true } } }), true, "an early wake check out");
  assert.equal(recordingNow({ seg: { ...noise, early: { matched: true } } }), true, "a wake heard: his message");
  assert.equal(recordingNow({ seg: noise, wakeChecks: 1 }), true, "a finished clip still being checked for a wake");
  assert.equal(recordingNow({ seg: { standby: false, ageMs: 60_000 } }), true, "hands-free: every clip is a message");
  assert.equal(recordingNow({ dict: {} }), true);
  assert.equal(recordingNow({ hold: {} }), true);
  assert.equal(recordingNow({ talk: true }), true);
  assert.equal(recordingNow({ pipeline: 1 }), true);
  assert.equal(recordingNow({}), false);
}

// Lightning round on, Waiting for Hey and driving mode: the 7:27 to 7:55 PM trace no longer waits.
// The old page logged update-deferred recording / playing / recording ... and never reloaded. Here
// the same moments: replies play (the round), a noise clip stays open between them.
{
  const t0 = 10_000_000;
  const p = new UpdatePending({ pageVersion: "dd57add352" });
  assert.equal(p.seen("c1bc998da4", "reconnect", t0), true);
  const noiseSeg = (age) => recordingNow({ seg: { standby: true, ageMs: age, early: { probes: 8 } } });
  let r = p.tick({ playing: true, midSentence: true, recording: noiseSeg(500) }, t0 + 1000);
  assert.equal(r.go, false);
  r = p.tick({ playing: true, recording: noiseSeg(20_000) }, t0 + 20_000);
  assert.equal(r.block, "playing", "a reply of the round playing waits (before the cap)");
  r = p.tick({ recording: noiseSeg(25_000) }, t0 + 25_000); // the reply ended, the noise clip goes on
  assert.equal(r.go, false, "a pause starts");
  assert.equal(r.block, null, "the noise clip does not hold it");
  r = p.tick({ recording: noiseSeg(28_000) }, t0 + 28_000);
  assert.equal(r.go, true, "3 s later it reloads, with Waiting for Hey on");
  assert.equal(r.log.ev, "update-applied");
  assert.equal(r.log.data.waitedMs, 28_000);
  assert.equal(r.log.data.capped, false);
  assert.equal(r.log.data.why, "reconnect");
}

// Driving with the round: no 3 s pause ever comes. The cap reloads at the next sentence boundary.
{
  const t0 = 20_000_000;
  const p = new UpdatePending({ pageVersion: "dd57add352" });
  p.seen("409fa29b68", "health", t0);
  const logs = [];
  let applied = null;
  for (let t = t0; t <= t0 + CAP_MS + 60_000 && !applied; t += 250) {
    const k = Math.floor((t - t0) / 4000);
    const mid = (t - t0) % 4000 < 3750; // sentences of 3.75 s, 250 ms between them
    const f = { playing: true, midSentence: mid, movedAgoMs: (t - t0) % 60_000, arriving: k % 15 === 0, keyRecent: false };
    const r = p.tick(f, t);
    if (r.log) logs.push(r.log);
    if (r.go) applied = { t, r };
  }
  assert.ok(applied, "it reloads");
  assert.ok(applied.t - t0 >= CAP_MS && applied.t - t0 < CAP_MS + 4000, `at the first boundary past the cap (${applied.t - t0} ms)`);
  assert.equal(applied.r.capped, true);
  assert.equal(applied.r.log.data.waitedMs, applied.t - t0);
  const pend = logs.filter((l) => l.ev === "update-pending");
  assert.equal(pend.length, Math.floor(CAP_MS / PENDING_LOG_MS) + 1, "update-pending every 30 s while it waits");
  assert.equal(pend[0].data.reason, "arriving");
  assert.equal(pend[1].data.reason, "playing");
  assert.ok(pend.every((l) => typeof l.data.waitedMs === "number"));
}

// Past the cap: never mid-sentence, never hidden, never mid-recording or mid-send; the soft waits are passed over.
{
  assert.equal(updateBlock({ playing: true, midSentence: true }, { capped: true }), "mid-sentence");
  assert.equal(updateBlock({ playing: true, midSentence: false, arriving: true, movedAgoMs: 100, replyAgoMs: 100, typing: true, speechAgoMs: 100 }, { capped: true }), null);
  assert.equal(updateBlock({ hidden: true }, { capped: true }), "hidden");
  assert.equal(updateBlock({ recording: true }, { capped: true }), "recording");
  assert.equal(updateBlock({ sending: true }, { capped: true }), "sending");
  assert.equal(updateBlock({ files: true }, { capped: true }), "files");
  assert.equal(updateBlock({ keyRecent: true }, { capped: true }), "typing");
  const t0 = 30_000_000;
  const p = new UpdatePending({ pageVersion: "a" });
  p.seen("b", "health", t0);
  assert.equal(p.tick({ recording: true }, t0 + CAP_MS + 1).go, false, "his talk is never cut");
  assert.equal(p.tick({ hidden: true }, t0 + CAP_MS + 2).go, false, "never in the background");
  assert.equal(p.tick({ playing: true, midSentence: false }, t0 + CAP_MS + 3).go, true);
}

// The version on reconnect: a different build starts the wait; the same one, or none, does not.
{
  const p = new UpdatePending({ pageVersion: "dd57add352" });
  assert.equal(versionDiffers("dd57add352", "02f1e282e3"), true);
  assert.equal(versionDiffers("dd57add352", "dd57add352"), false);
  assert.equal(versionDiffers("dd57add352", null), false);
  assert.equal(versionDiffers(null, "x"), false);
  assert.equal(p.seen("dd57add352", "reconnect", 1), false);
  assert.equal(p.pending, false);
  assert.equal(p.seen("02f1e282e3", "reconnect", 1000), true, "the 7:13:41 PM deploy, seen on reconnect");
  assert.equal(p.pending, true);
  assert.equal(p.seen("c1bc998da4", "reconnect", 5000), false, "a later deploy joins the same wait");
  assert.equal(p.target, "c1bc998da4");
  assert.equal(p.since, 1000);
  assert.equal(p.show(1000 + SHOW_AFTER_MS - 1), false);
  assert.equal(p.show(1000 + SHOW_AFTER_MS), true, "the Update now pill once it has waited");
  const r = p.tick({}, 1000);
  assert.equal(r.log.ev, "update-pending");
  assert.equal(r.log.data.reason, "gap");
  assert.equal(p.tick({}, 1000 + GAP_MS).go, true);
  assert.equal(p.pending, false);
  // His Update now: at once at a boundary, no cap to wait for.
  const q = new UpdatePending({ pageVersion: "a" });
  q.hurry(5, "button");
  assert.equal(q.tick({ playing: true, midSentence: true }, 6).go, false);
  assert.equal(q.tick({ playing: true, midSentence: false, movedAgoMs: 10 }, 7).go, true);
}

// What the reload keeps: hands-free, its lapse clock, the moment's speed, the round's stop, his words.
{
  const now = 40_000_000;
  const visit = { sid: "S1", by: "rapid", at: now - 30_000, answeredAt: 0, kind: "needs", asks: true, said: true, saidAt: now - 25_000, soundedAt: now - 24_000, draft0: "" };
  const rec = JSON.parse(JSON.stringify(resumeRecord({
    micOn: true, standby: false, handsFreeSentAt: now - 60_000, activeId: "S1", typed: "half a thought", partial: "",
    lastPlay: { sid: "S1", turn: "t9", done: [0, 1] }, tempSpeed: 1.6,
    rapid: { on: true, firstAction: null, visit, trail: ["S0", "S1"], visited: [{ sid: "S0", at: now - 90_000 }], skipped: [], cycle: [{ sid: "S1", at: now - 30_000 }] },
  }, now)));
  assert.equal(rec.update, true);
  assert.equal(rec.typed, "half a thought", "unsent text");
  assert.deepEqual(rec.lastPlay, { sid: "S1", turn: "t9", done: [0, 1] }, "the reply's place");
  const back = restorePlan(rec, { now: now + 2000, activeId: "S1", rapidOn: true });
  assert.equal(back.handsFree, true, "hands-free comes back");
  assert.equal(back.handsFreeSentAt, now - 60_000, "with its lapse clock");
  assert.equal(back.tempSpeed, 1.6, "the moment's speed");
  assert.deepEqual(back.rapid.visit, visit, "the round's current stop");
  assert.equal(back.rapid.firstActionDone, true, "he had acted: the round goes on moving him");
  assert.deepEqual(back.rapid.trail, ["S0", "S1"]);
  assert.equal(restorePlan(rec, { now: now + 2000, activeId: "S2", rapidOn: true }).rapid.visit, null, "another session on screen: not its stop");
  assert.equal(restorePlan(rec, { now: now + 2000, activeId: "S1", rapidOn: false }).rapid, null, "round off now: nothing of it");
  assert.equal(restorePlan(rec, { now: now + 6 * 60_000, activeId: "S1" }), null, "an old record is not this reload's");
  assert.equal(restorePlan({ ...rec, update: undefined }, { now: now + 2000, activeId: "S1" }), null, "another reload's record");
  const wait = JSON.parse(JSON.stringify(resumeRecord({ micOn: true, standby: true, rapid: { on: true, firstAction: { why: "open" } } }, now)));
  const b2 = restorePlan(wait, { now, activeId: null, rapidOn: true });
  assert.equal(b2.handsFree, false, "Waiting for Hey stays Waiting for Hey");
  assert.equal(b2.rapid.firstActionDone, false, "opened and untouched: still waits for his first action");
  assert.equal(JSON.parse(JSON.stringify(resumeRecord({ micOn: false }, now))).rapid, null);
}

// A conversation he is having (Casey, Dec 12, 2:32 AM, driving): no reload in the 45 s after a reply
// he heard while he sent a message in the last 3 minutes; the cap passes over it; a round keeps 3 s.
{
  assert.equal(CONVO_HEARD_MS, 45000);
  assert.equal(CONVO_SENT_MS, 180000);
  const talk = { heardAgoMs: 35000, sentAgoMs: 60000 }; // the 2:31:45 reply end, his 2:31:13 send
  assert.equal(inConversation(talk), true);
  assert.equal(updateBlock(talk), "conversation");
  assert.equal(updateBlock(talk, { capped: true }), null, "the cap passes over it");
  assert.equal(updateBlock({ ...talk, round: true }), null, "a Lightning round keeps its own gap");
  assert.equal(updateBlock({ heardAgoMs: CONVO_HEARD_MS, sentAgoMs: 1000 }), null, "45 s after: a true pause");
  assert.equal(updateBlock({ heardAgoMs: 1000, sentAgoMs: CONVO_SENT_MS }), null, "no message of his lately");
  assert.equal(updateBlock({ heardAgoMs: null, sentAgoMs: 1000 }), null, "nothing heard: as before");
  assert.equal(updateBlock({ playing: true, ...talk }), "playing", "harder holds come first");
  const t1 = 5_000_000;
  assert.equal(updateTick(talk, t1 - 10000, t1).go, false);
}

// During a known update a failed load says nothing of its own (Dec 12: the red "Couldn't load the sessions").
{
  const now = 9_000_000;
  assert.equal(updateKnown({}, now), false);
  assert.equal(updateKnown({ restartingAt: now - 9000 }, now), true, "the bridge said it is restarting");
  assert.equal(updateKnown({ restartingAt: now - RESTART_KNOWN_MS - 1 }, now), false, "long ago: a real failure");
  assert.equal(updateKnown({ updateGoing: true }, now), true);
  assert.equal(updateKnown({ deployReleased: true }, now), true);
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const f = app.indexOf("async function loadSessions(");
  const body = app.slice(f, app.indexOf("\n}\n", f));
  assert.ok(body.indexOf("updateUnderWay()") > 0 && body.indexOf("updateUnderWay()") < body.indexOf("Couldn't load the sessions"));
}

console.log("updategap.test.mjs: ok");
