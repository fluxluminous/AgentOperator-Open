// Run: node web/tests/pinewatch.test.mjs
// What a PineTime shows (web/pinewatch.js): states from the state sounds' inputs, one cue per
// change, the hold until the reply, nothing sent twice, older shells.
import assert from "node:assert/strict";
import { HOLD_MS, PineWatch, nextStatus } from "../pinewatch.js";

let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log("ok  ", name);
  } catch (e) {
    failed++;
    console.log("FAIL", name, "\n   ", e?.message || e);
  }
}

function rig() {
  let t = 1000;
  const out = [];
  const w = new PineWatch({ send: (m) => (out.push(m), Promise.resolve({ ok: true })), now: () => t });
  return { w, out, tick: (ms) => (t += ms) };
}
const A = { name: "Operator" };

await test("a talk: listening (cue), sending (sent), thinking (no cue), replied (cue, preview)", () => {
  const { w, out, tick } = rig();
  w.sync({ ...A });
  w.sync({ ...A, listening: true });
  tick(2000);
  w.sync({ ...A, sending: true });
  w.sync({ ...A, sending: true, thinking: true });
  w.sync({ ...A, thinking: true });
  w.sync({ ...A }); // the first sentence plays: the thinking sound stops
  w.replied("Operator", "All done.\n  Tests pass.");
  assert.deepEqual(out, [
    { name: "Operator", state: "idle" },
    { name: "Operator", state: "listening", cue: "listening" },
    { name: "Operator", state: "sending", cue: "sent" },
    { name: "Operator", state: "thinking" },
    { name: "Operator", state: "replied", cue: "replied", preview: "All done. Tests pass." },
  ]);
});

await test("unchanged inputs send nothing; a held reply stays until new activity", () => {
  const { w, out } = rig();
  w.replied("Operator", "Hi");
  for (let i = 0; i < 20; i++) w.sync({ ...A });
  assert.equal(out.length, 1);
  w.sync({ ...A, listening: true });
  assert.deepEqual(out.at(-1), { name: "Operator", state: "listening", cue: "listening" });
});

await test("listening straight to thinking is a send; let go with nothing sent is idle, no cue", () => {
  let s = nextStatus(null, { ...A, listening: true }, 0);
  s = nextStatus(s, { ...A, thinking: true }, 10);
  assert.equal(s.state, "thinking");
  assert.equal(s.cue, "sent");
  let c = nextStatus(null, { ...A, listening: true }, 0);
  c = nextStatus(c, { ...A }, 10);
  assert.equal(c.state, "idle");
  assert.equal(c.cue, "");
});

await test("thinking is held for HOLD_MS with no reply, then idle", () => {
  const s = nextStatus(null, { ...A, thinking: true }, 0);
  assert.equal(nextStatus(s, { ...A }, HOLD_MS - 1).state, "thinking");
  assert.equal(nextStatus(s, { ...A }, HOLD_MS + 1).state, "idle");
});

await test("switching agent starts over at idle; each reply buzzes", () => {
  const { w, out } = rig();
  w.replied("Operator", "x");
  w.sync({ name: "OperatorLab" });
  assert.deepEqual(out.at(-1), { name: "OperatorLab", state: "idle" });
  w.replied("OperatorLab", "y");
  w.replied("OperatorLab", "y");
  assert.equal(out.filter((m) => m.cue === "replied").length, 3);
});

await test("turnEnded: a reply only while waiting on his message, for that agent", () => {
  const { w, out } = rig();
  w.sync({ ...A });
  assert.equal(w.turnEnded("Operator", "a background turn"), false); // idle: not his reply
  w.sync({ ...A, thinking: true });
  assert.equal(w.turnEnded("OperatorLab", "x"), false); // another agent
  w.sync({ ...A }); // the first sentence stopped the thinking sound
  assert.equal(w.turnEnded("Operator", "Done."), true);
  assert.deepEqual(out.at(-1), { name: "Operator", state: "replied", cue: "replied", preview: "Done." });
  assert.equal(w.turnEnded("Operator", "again"), false); // replied already
});

await test("failed: state and cue", () => {
  const { w, out } = rig();
  w.failed("Operator");
  assert.deepEqual(out, [{ name: "Operator", state: "failed", cue: "failed" }]);
});

await test("an older shell or no plugin: turns itself off", async () => {
  const none = new PineWatch({ send: () => undefined });
  none.sync({ ...A, listening: true });
  assert.equal(none.off, true);
  const old = new PineWatch({ send: () => Promise.reject({ code: "UNIMPLEMENTED" }) });
  old.sync({ ...A });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(old.off, true);
  old.sync({ ...A, listening: true });
  assert.equal(old.sent, 1);
  const flaky = new PineWatch({ send: () => Promise.reject(new Error("timeout")) });
  flaky.sync({ ...A });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(flaky.off, false);
});

if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
