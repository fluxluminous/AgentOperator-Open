import assert from "node:assert/strict";
import { DismissStore, replyId, dragAxis, dismissDecision } from "../notices.js";

let n = 0;
const test = (name, fn) => (fn(), n++, console.log(`ok - ${name}`));
const mem = () => {
  const m = {};
  return { m, get: (k, d) => (k in m ? JSON.parse(m[k]) : d), set: (k, v) => (m[k] = JSON.stringify(v)) };
};
const it = (turn_id, index = 0, text = "hi") => ({ text, meta: { turn_id, index } });

test("a reply's id is its turn, or its words without one", () => {
  assert.equal(replyId(it("t1", 0)), "t:t1");
  assert.equal(replyId(it("t1", 3)), "t:t1"); // later sentences of the same turn: same reply
  assert.equal(replyId({ text: "no turn" }), "x:no turn");
});
test("dismissing hides those replies only, per session", () => {
  const s = new DismissStore(mem());
  s.dismiss("A", [it("t1"), it("t2")]);
  assert.ok(s.isDismissed("A", it("t1", 4)));
  assert.ok(!s.isDismissed("B", it("t1")));
  assert.deepEqual(s.visible("A", [it("t1"), it("t2"), it("t3")]), [it("t3")]); // a new reply shows
});
test("it survives a reload (a new store on the same storage)", () => {
  const st = mem();
  new DismissStore(st).dismiss("A", [it("t1")]);
  assert.ok(new DismissStore(st).isDismissed("A", it("t1")));
});
test("bounded: the oldest are dropped", () => {
  const s = new DismissStore(mem(), 3);
  s.dismiss("A", [it(1), it(2), it(3), it(4)]);
  assert.ok(!s.isDismissed("A", it(1)));
  assert.ok(s.isDismissed("A", it(4)));
  assert.equal(s.keys.length, 3);
});
test("bad stored data is ignored", () => {
  const st = mem();
  st.set("noticeDismissed", { junk: 1 });
  assert.deepEqual(new DismissStore(st).visible("A", [it(1)]), [it(1)]);
});
test("drag axis: small is undecided, mostly sideways is x, steep is y", () => {
  assert.equal(dragAxis(4, 3), null);
  assert.equal(dragAxis(30, 10), "x");
  assert.equal(dragAxis(-30, 10), "x");
  assert.equal(dragAxis(10, 30), "y");
  assert.equal(dragAxis(20, 20), "y");
});
test("release: past 35% of the width either way goes, short springs back", () => {
  assert.ok(dismissDecision({ dx: 120, width: 300 }));
  assert.ok(dismissDecision({ dx: -120, width: 300 }));
  assert.ok(!dismissDecision({ dx: 60, width: 300 }));
  assert.ok(!dismissDecision({ dx: 60, width: 0 }));
});
test("release: a quick flick goes, but not against its travel", () => {
  assert.ok(dismissDecision({ dx: -40, v: -0.8, width: 300 }));
  assert.ok(!dismissDecision({ dx: 40, v: -0.8, width: 300 }));
  assert.ok(!dismissDecision({ dx: 10, v: 1, width: 300 }));
});
console.log(`${n} passed`);
