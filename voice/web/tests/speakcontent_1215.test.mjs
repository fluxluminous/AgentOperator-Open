// Dec 15, 2026, 10:27 to 10:28 AM, phone, round 7110a61d.
// (a) The Courier (1e0c0528) wrote "[quiet]", "Opening ready." and then
//     in one reply
//     (turn c1f4d8211c5f). The first sentence silenced the whole turn (prepare-ack-silent), and the
//     question was skipped three times as quiet (speak-skipped-quiet). His ruling: a bare
//     acknowledgement stays silent;
// (c) He tapped The Courier's row, then The Surveyor's row (10:27:12.0), pressed 1.1 s later and
//     said for The Surveyor. It went to The Courier:
//     afterthought-route why "window", startMs 77751 (a round move from 77 s earlier was re-armed by
//     his own row back to The Surveyor, and the row's name started the 1 s buffer).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as RK from "../replykind.js";
import { createAfterthought, decide, armsWindow } from "../afterthought.js";
import { latencyAfterMove } from "../rapidfire.js";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");

const COURIER = ["Opening ready.", "Okay, I'll ignore that last one.", "The Tracer question is still open: do you still want them to do the rework?"];

test("(a) text after the prepare line is a normal reply: The Courier's question needs him", () => {
  assert.equal(RK.prepareOnly(COURIER.slice(0, 1)), true);
  assert.equal(RK.prepareOnly(COURIER.slice(0, 2)), false);
  assert.deepEqual(RK.withoutPrepare(COURIER), COURIER.slice(1));
  assert.deepEqual(RK.withoutPrepare(["[quiet]\nOpening ready.\n\nOkay, I'll ignore that last one."]), ["Okay, I'll ignore that last one."]);
  assert.equal(RK.replyKind({ texts: COURIER }).kind, "needs");
  // The rest is judged alone: a bare acknowledgement after the line is still an acknowledgement.
  assert.equal(RK.replyKind({ texts: ["Opening ready.", "Got it."] }).kind, "ack");
  // The line alone (any form) stays quiet, as since Dec 9.
  for (const t of ["Opening ready.", "[quiet]\nOpening ready.", "[quiet] Nothing for him."]) assert.equal(RK.replyKind({ texts: [t] }).why, "prepare", t);
  // Nothing about other replies changes.
  assert.deepEqual(RK.withoutPrepare(["Got it.", "Will do."]), ["Got it.", "Will do."]);
});

test("(a) in app.js: more words after the prepare line lift the turn's silence; the line itself is never said or owed", () => {
  const fn = app.slice(app.indexOf("function rapidAckSentence("), app.indexOf("function rapidAckHeld("));
  assert.match(fn, /prepareTurns\.add\(ev\.turn_id\)/);
  assert.match(fn, /prepareTurns\.has\(ev\.turn_id\) && !prepareOnly\(/);
  assert.match(fn, /ackTurns\.delete\(ev\.turn_id\);\s*unmarkQuietTurn\(ev\.turn_id\);/);
  const sp = app.slice(app.indexOf("function speak(text, sessionId"), app.indexOf("speak-skipped-quiet"));
  assert.match(sp, /prepareAck\(\[text\]\)\) return speakNot\("prepare-line"/);
  assert.match(app, /out\[i\] = prepareAck\(\[t\]\) \? "" : t/); // owedTexts: never owed
});

test("(c) a return by his own row never re-opens the window of an old move", () => {
  const A = "1e0c0528", B = "03d1154a", T = 1_797_355_555_000;
  // The round moved him A -> B after his send at A: the record is stamped, the window opens.
  const lat = { from: A, at: T - 400 };
  const moved = latencyAfterMove(lat, { left: { sid: A, sentAt: T - 400 }, to: B, by: "rapid", now: T });
  assert.equal(armsWindow(lat, moved, B), true);
  // He went to A by row, then back to B by row 77 s later: the record is kept for its latency log...
  const toA = latencyAfterMove(moved, { left: { sid: B }, to: A, by: "row", now: T + 61_000 });
  const toB = latencyAfterMove(toA, { left: { sid: A }, to: B, by: "row", now: T + 77_000 });
  assert.equal(toB, moved);
  // ...but that return does not arm the window again.
  assert.equal(armsWindow(toA, toB, B), false);
  // Before the fix: armed with the old move, the row's name at +77.1 s, his press at +77.75 s: sent to A.
  const a = createAfterthought();
  a.moved({ from: A, to: B, at: T });
  a.spoke(B, T + 76_795);
  assert.equal(decide(a.last, { startAt: T + 77_751, startSid: B, activeId: B })?.to, A);
  // After: the switch cleared it (app.js rapidSwitched), so his words stay with B.
  a.clear();
  assert.equal(decide(a.last, { startAt: T + 77_751, startSid: B, activeId: B }), null);
  const fn = app.slice(app.indexOf("function rapidSwitched("), app.indexOf("r.autoMove = null;", app.indexOf("function rapidSwitched(")));
  assert.match(fn, /const lat0 = r\.lat;/);
  assert.match(fn, /if \(afterthoughtArms\(lat0, r\.lat, id\)\)/);
});
