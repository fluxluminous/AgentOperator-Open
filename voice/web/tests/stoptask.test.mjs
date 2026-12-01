// Run: node web/tests/stoptask.test.mjs
import assert from "node:assert/strict";
import { showStop, stopEndsWait, stopResult } from "../stoptask.js";
import { action, allowed, pickerGroups } from "../buttonactions.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}
const refused = (status, body) => Object.assign(new Error(`POST api/x failed (${status})`), { status, body, detail: body?.detail });

test("the button shows only while the open session works", () => {
  assert.equal(showStop({ pill: "thinking" }), true);
  assert.equal(showStop({ pill: "queued" }), true);
  assert.equal(showStop({ pill: "speaking", working: true }), true); // speaking while it still works
  for (const pill of ["idle", "listening", "waiting", "sending", "speaking", "recording"]) assert.equal(showStop({ pill }), false, pill);
  assert.equal(showStop({ pill: "thinking", offline: true }), false);
  assert.equal(showStop({ pill: "thinking", hasSession: false }), false);
});

test("the pill says what happened in a few words; the bridge's sentence is kept", () => {
  assert.deepEqual(stopResult({ outcome: "stopped", stopped: true, queued: 0, message: "Stopped." }),
    { text: "Stopped", full: "Stopped.", stopped: true, long: false });
  const q = stopResult({ outcome: "stopped", stopped: true, queued: 1, message: "Stopped. Your queued message goes in next." });
  assert.equal(q.text, "Stopped. Yours goes next");
  assert.equal(q.full, "Stopped. Your queued message goes in next.");
  assert.equal(stopResult({ outcome: "stopped", stopped: true, queued: 2 }).text, "Stopped. Yours goes next");
  assert.equal(stopResult({ outcome: "not_running", stopped: false, message: "Nothing was running." }).text, "Nothing was running");
  assert.equal(stopResult({ outcome: "not_confirmed", stopped: false, message: "Escape was pressed, but it still shows as working." }).text, "It still shows working");
});

test("every short word fits the pill on a phone (the playback bar steps aside)", () => {
  const all = ["stopped", "not_running", "just_stopped", "not_confirmed"].map((o) => stopResult({ outcome: o, stopped: o === "stopped" }).text)
    .concat(["question", "menu", "typing", "in_progress", "unknown", "unreadable", "unreachable", "no_pane", "rate"].map((code) => stopResult(null, refused(409, { code, detail: "x" })).text))
    .concat([stopResult({ outcome: "stopped", stopped: true, queued: 3 }).text]);
  for (const t of all) assert.ok(t.length <= 26, t);
});

test("a refusal gives its plain reason, never a status code", () => {
  const r = stopResult(null, refused(409, { detail: "The agent is waiting on a question, not working. Nothing was pressed.", code: "question" }));
  assert.equal(r.text, "It's asking you a question");
  assert.equal(r.full, "The agent is waiting on a question, not working. Nothing was pressed.");
  assert.equal(r.stopped, false);
  assert.equal(stopResult(null, refused(409, { detail: "x", code: "typing" })).text, "Still typing your message");
  assert.match(stopResult(null, refused(404, { detail: "Not Found" })).text, /needs an update/);
  assert.match(stopResult(null, new TypeError("Failed to fetch")).text, /Couldn't reach the Mac/);
  for (const r of [stopResult(null, refused(502, null)), stopResult(null, refused(500, { detail: "Internal Server Error" }))]) {
    assert.doesNotMatch(r.text, /\d{3}/);
    assert.ok(r.text.length <= 26, r.text); // fits the pill on a phone
  }
});

test("a confirmed stop ends the wait for the reply, unless a new turn came meanwhile", () => {
  assert.equal(stopEndsWait(true, 4, 4), true); // no "Thinking" after "Stopped"
  assert.equal(stopEndsWait(true, 4, 5), false); // the owner's queued message already started its turn
  assert.equal(stopEndsWait(false, 4, 4), false); // not stopped: it still works
});

test("a button can be mapped to it (press or hold; needs the app open)", () => {
  const a = action("stopTask");
  assert.equal(a.label, "Stop the agent's task");
  assert.ok(allowed("stopTask", "press") && allowed("stopTask", "hold"));
  assert.equal(a.locked, "no");
  assert.equal(a.slot, null); // not an Action button slot: that needs the native app
  assert.ok(pickerGroups("press").find((g) => g.group === "Voice").items.some((x) => x.id === "stopTask"));
});

console.log(`\n${passed} passed`);
