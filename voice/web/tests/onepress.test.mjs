// Run: node web/tests/onepress.test.mjs
// One press closes a prompt (onepress.js, Casey, Dec 6, 2026) and a fleet verdict stops pulling
// him once he has been in its session for it (rapidfire.js verdictRetire).
import assert from "node:assert/strict";
import { OnePress, afterAnswer, logId, KEEP_MS } from "../onepress.js";
import { openItems, verdictRetire, verdictKey } from "../rapidfire.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("the first tap answers; a double tap or a second button sends nothing", () => {
  const o = new OnePress();
  assert.equal(o.answer("5797b4392ee5", "allow"), true);
  assert.equal(o.answer("5797b4392ee5", "allow"), false);
  assert.equal(o.answer("5797b4392ee5", "deny"), false);
  assert.equal(o.answered("5797b4392ee5"), true);
  assert.equal(o.answer("other", "deny"), true);
  assert.equal(o.answer("", "allow"), false);
});

test("an answered request stays put away across polls until the answer is known lost", () => {
  let t = 1000;
  const o = new OnePress({ now: () => t });
  o.answer("a", "allow");
  t += 15000; // the next poll still lists it (the Mac had not caught up)
  assert.equal(o.answered("a"), true);
  o.failed("a"); // the answer did not land: it may be shown and answered again
  assert.equal(o.answered("a"), false);
  assert.equal(o.answer("a", "allow"), true);
});

test("an answer is forgotten after the keep window (a request id reused much later shows)", () => {
  let t = 0;
  const o = new OnePress({ now: () => t });
  o.answer("a");
  t = KEEP_MS + 1;
  assert.equal(o.answered("a"), false);
});

test("the store keeps at most max answers", () => {
  const o = new OnePress({ max: 3 });
  for (const id of ["a", "b", "c", "d"]) o.answer(id);
  assert.equal(o.answered("a"), false);
  assert.equal(o.answered("d"), true);
});

test("after the answer: landed clears, already settled clears with a line, lost comes back", () => {
  assert.equal(afterAnswer(200), "cleared");
  assert.equal(afterAnswer(200, { taken: false }), "restore");
  assert.equal(afterAnswer(409), "settled");
  assert.equal(afterAnswer(401), "unpaired");
  assert.equal(afterAnswer(404), "restore");
  assert.equal(afterAnswer(0), "restore");
  assert.equal(afterAnswer(500), "restore");
});

test("log ids carry no words", () => {
  assert.equal(logId("5797b4392ee5abcdef"), "5797b4392ee5");
  assert.equal(logId(null), null);
});

// His case (Dec 6, 1:12 AM): OPERATOR's verdict "press Enter in TideOS's terminal ..." stood for
// over an hour and every Lightning round pass and notice took him back to it.
const OP = "57a5d867-0000-c7f2-9251-dabcd8031786";
const NEED = "press Enter in TideOS's terminal on bluemac (or send it a message) to continue";
const row = (need = NEED) => ({ session_id: OP, state: "blocked", need, status: "idle", status_at: 1796540994000, last_active: 1796540994000, last_user_active: "" });

test("a verdict for him is open until he has been there for it", () => {
  const items = openItems({ rows: [row()], activeId: "other", now: 1796544731000 });
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "verdict");
  assert.equal(items[0].key, verdictKey(row()));
});

test("one visit retires it: out of the open list (the rotation and the notices read it)", () => {
  const got = verdictRetire([row()], OP, []);
  assert.ok(got);
  assert.deepEqual(got.list, [verdictKey(row())]);
  const items = openItems({ rows: [row()], activeId: "other", retired: new Set(got.list), now: 1796544731000 });
  assert.equal(items.length, 0);
});

test("the same words never bring it back; a new verdict (other words) does", () => {
  const retired = verdictRetire([row()], OP, []).list;
  assert.equal(verdictRetire([row()], OP, retired), null); // already retired: nothing to log again
  const fresh = row("choose JWT or session cookies for auth");
  const items = openItems({ rows: [fresh], activeId: "other", retired: new Set(retired) });
  assert.equal(items.length, 1);
  assert.equal(items[0].kind, "verdict");
});

test("no verdict for him: nothing is retired (an agent's need, his later message)", () => {
  assert.equal(verdictRetire([row("agent: lead must review")], OP, []), null);
  // A busy session (background work) still has a verdict for him since H-028, so it is retired.
  assert.ok(verdictRetire([{ ...row(), status: "busy" }], OP, []));
  assert.equal(verdictRetire([row()], OP, [], { answeredAt: 1796541000000 }), null);
  assert.equal(verdictRetire([row()], "nobody", []), null);
});

test("the retired list keeps the newest max keys", () => {
  const many = Array.from({ length: 5 }, (_, i) => `verdict:x:${i}`);
  const got = verdictRetire([row()], OP, many, { max: 3 });
  assert.equal(got.list.length, 3);
  assert.equal(got.list[2], verdictKey(row()));
});

console.log(`\n${passed} passed`);
