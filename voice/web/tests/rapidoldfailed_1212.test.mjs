// rapidoldfailed_1212.test.mjs: a failed send never holds him at a Lightning round stop.
// Casey, Dec 12, about 5:19 PM: [the owner's words, omitted]
// client.log: delivery 44a5cd1b to DeskBot
// (5cf21aea) failed about 1:58 PM during its move between Macs and was never dismissed; at 5:17:32 PM
// his round send there was delivered, yet rapid-decide said {stay, sending} (5:17:33, 5:18:38, 5:18:46).
// Then, about 5:24 PM: [the owner's words, omitted]
// The facts are read from app.js rapidFacts itself (its committed and
// sending lines), so the test fails on the code before the fix (where both read `failed`).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { decide, committedNow, withFailed } from "../rapidfire.js";

const SID = "5cf21aea-0000-c12d-be11-af969e7e13d9";
const SENT = 1797121052674; // 5:17:32.674 PM, rapid-sent
const queue = [{ sid: SID, kind: "reply" }, { sid: "c0534d48", kind: "reply" }];
const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const body = src.slice(src.indexOf("function rapidFacts("), src.indexOf("function roundAutoFacts("));

test("rapidFacts: no kept failed send in committed or sending", () => {
  const committed = body.match(/^\s*committed: (.*)$/m)[1];
  const sending = body.match(/^\s*sending: (.*)$/m)[1];
  assert.doesNotMatch(committed, /failed/);
  assert.doesNotMatch(sending.split("//")[0], /failed/);
  assert.doesNotMatch(body, /state === "failed"/);
});

function facts(v, now) {
  return {
    on: true, visible: true, here: true, settled: true, queue, activeId: SID, visit: v,
    committed: Boolean(v && v.sid === SID) && committedNow(v, now),
    sending: false, // his send is delivered (or failed): nothing of it is pending
    now,
  };
}

test("5:17:32 PM, an hours-old failed send at DeskBot: his new send moves him at once", () => {
  const v = { sid: SID, by: "rapid", at: SENT - 40000, answeredAt: 0, sentAt: SENT };
  assert.deepEqual(decide(facts(v, SENT + 500)), { act: "move", to: "c0534d48" });
});

test("a send that fails in this visit: he still moves on", () => {
  const v = { sid: SID, by: "rapid", at: SENT - 40000, answeredAt: 0, sentAt: SENT };
  assert.deepEqual(decide(facts(v, SENT + 3000)), { act: "move", to: "c0534d48" });
});

test("a send that failed after he left brings him back to it first, once", () => {
  const q = [{ sid: "c0534d48", kind: "reply" }];
  const back = withFailed(q, [{ sid: SID, text: "Not sent" }], "c0534d48");
  assert.equal(back[0].sid, SID);
  assert.equal(back[0].kind, "failed");
  // On arrival app.js drops it from r.failed (rapidArrive), so the next queue has it no more.
  assert.deepEqual(withFailed(q, [], SID), q);
});
