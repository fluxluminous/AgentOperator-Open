// Run: node web/tests/blockedvoice.test.mjs
// The blocked line (blockedvoice.js, a trial 2026-11-28): once per block, again only after an
// unblock or a new ask, one line for several, only in a gap, the setting off says nothing.
import assert from "node:assert/strict";
import { BlockedWatch, blockKey, blockedLine, inGap, SETTLE_MS, SEEN_KEY, promptStopLine, describedFollowLine, SPEAK_MAX } from "../blockedvoice.js";

const store = (init = {}) => {
  const m = { ...init };
  return { m, get: (k, d) => (k in m ? JSON.parse(JSON.stringify(m[k])) : d), set: (k, v) => (m[k] = JSON.parse(JSON.stringify(v))) };
};
const row = (sid, state, extra = {}) => ({ session_id: sid, name: sid.toUpperCase(), state, ...extra });
const nameOf = (r) => r.name;
let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok ${name}`); };

t("blockKey: needs_attention only; need_at tells asks apart", () => {
  assert.equal(blockKey(row("a", "idle")), null);
  assert.equal(blockKey(row("a", "blocked")), null);
  assert.equal(blockKey(row("a", "needs_attention")), "on");
  assert.equal(blockKey(row("a", "needs_attention", { need_at: 12.5 })), "12.5");
});

t("blockedLine: one, two, three", () => {
  assert.equal(blockedLine(["Sketch2CNC"]), "Sketch2CNC is blocked and needs you.");
  assert.equal(blockedLine(["A", "B"]), "Two sessions are blocked: A and B.");
  assert.equal(blockedLine(["A", "B", "C"]), "Three sessions are blocked: A, B and C.");
  assert.equal(blockedLine([]), "");
});

t("once per block, kept across a reload", () => {
  const s = store();
  const w = new BlockedWatch(s);
  assert.deepEqual(w.observe([row("a", "needs_attention", { need_at: 1 }), row("b", "idle")], nameOf), ["a"]);
  assert.deepEqual(w.take(), { line: "A is blocked and needs you.", sids: ["a"] });
  assert.deepEqual(w.observe([row("a", "needs_attention", { need_at: 1 })], nameOf), []);
  assert.equal(w.take(), null);
  const w2 = new BlockedWatch(s); // a reload
  assert.deepEqual(w2.observe([row("a", "needs_attention", { need_at: 1 })], nameOf), []);
  assert.ok(s.m[SEEN_KEY].a === "1");
});

t("again after an unblock, or for a new ask", () => {
  const w = new BlockedWatch(store());
  w.observe([row("a", "needs_attention")], nameOf);
  w.take();
  w.observe([row("a", "working")], nameOf);
  assert.deepEqual(w.observe([row("a", "needs_attention")], nameOf), ["a"]);
  w.take();
  w.observe([row("a", "needs_attention", { need_at: 5 })], nameOf); // the bridge now sends need_at
  w.take();
  assert.deepEqual(w.observe([row("a", "needs_attention", { need_at: 9 })], nameOf), ["a"]);
});

t("a missing row changes nothing; unblocked before the gap is not said", () => {
  const w = new BlockedWatch(store());
  w.observe([row("a", "needs_attention", { need_at: 1 })], nameOf);
  w.observe([], nameOf);
  assert.equal(w.pending.size, 1);
  w.observe([row("a", "idle")], nameOf);
  assert.equal(w.take(), null);
});

t("one session with its prompt in plain words: one short sentence; else the plain line (2026-11-29)", () => {
  assert.equal(blockedLine(["CoinProjects"], "wants to query a database"), "CoinProjects needs you: it wants to query a database.");
  assert.equal(blockedLine(["A"], "wants to edit app.py"), "A needs you: it wants to edit app.py.");
  assert.equal(blockedLine(["A"], "wants to " + "x".repeat(80)), "A is blocked and needs you."); // too long to hear
  assert.equal(blockedLine(["A"], "rm -rf /"), "A is blocked and needs you."); // not a plain "wants to"
  assert.equal(blockedLine(["A"], "wants this. And that"), "A is blocked and needs you."); // one sentence only
  assert.equal(blockedLine(["A", "B"], "wants to query a database"), "Two sessions are blocked: A and B.");
  const w = new BlockedWatch(store());
  w.observe([row("a", "needs_attention", { need_at: 1 })], nameOf);
  assert.equal(w.take((sid) => (sid === "a" ? "wants to push code to a remote" : "")).line, "A needs a permission."); // who, not what (Dec 13)
  const w2 = new BlockedWatch(store());
  w2.observe([row("a", "needs_attention", { need_at: 1 })], nameOf);
  assert.equal(w2.take(() => { throw new Error("not ready"); }).line, "A is blocked and needs you.");
});

t("several waiting: one line", () => {
  const w = new BlockedWatch(store());
  w.observe([row("a", "needs_attention"), row("b", "needs_attention")], nameOf);
  assert.equal(w.take().line, "Two sessions are blocked: A and B.");
});

t("off: nothing waits, and the block counts as handled", () => {
  const w = new BlockedWatch(store());
  assert.deepEqual(w.observe([row("a", "needs_attention", { need_at: 1 })], nameOf, false), []);
  assert.equal(w.take(), null);
  assert.deepEqual(w.observe([row("a", "needs_attention", { need_at: 1 })], nameOf, true), []);
  assert.deepEqual(w.observe([row("a", "needs_attention", { need_at: 2 })], nameOf, true), ["a"]);
});

t("inGap: never over speech, a talk, waiting lines, the shell's voice, or a reply in progress", () => {
  const now = 100000;
  const base = { now, replyAt: 0, playEnd: 0 };
  assert.equal(inGap(base), true);
  for (const k of ["speaking", "talking", "waiting", "away", "quiet"]) assert.equal(inGap({ ...base, [k]: true }), false, k);
  assert.equal(inGap({ ...base, replyAt: now - 100 }), false);
  assert.equal(inGap({ ...base, playEnd: now - 100 }), false);
  assert.equal(inGap({ ...base, playEnd: now - SETTLE_MS }), true);
});

const DESC = "It wants to rewrite a comment in its YouTube filter file and then search that file. It is in the middle of building the off-topic button.";

t("a prompt's stop says only who needs him, never the request's details (Casey, Dec 13, 9:36 PM)", () => {
  assert.equal(promptStopLine("AntiChat", "", "is asking for permission"), "AntiChat needs a permission.");
  assert.equal(promptStopLine("AntiChat", "", "wants to query a database"), "AntiChat needs a permission.");
  assert.equal(promptStopLine("AntiChat", DESC, "is asking for permission"), "AntiChat needs a permission.");
  assert.equal(promptStopLine("AntiChat", "It wants to go", ""), "AntiChat needs a permission.");
  assert.equal(promptStopLine("AntiChat", "x".repeat(SPEAK_MAX + 1), ""), "AntiChat needs a permission.");
  assert.equal(promptStopLine("AntiChat", "", ""), "AntiChat is blocked and needs you.");
  assert.ok(!promptStopLine("The Surveyor", DESC, "wants to run a command").includes("wants"));
  assert.equal(promptStopLine("", DESC, ""), "");
  assert.equal(describedFollowLine("AntiChat", DESC), `AntiChat: ${DESC}`);
  assert.equal(describedFollowLine("AntiChat", ""), "");
  assert.ok(!/[\u2014\u2013]/.test(promptStopLine("A", DESC) + describedFollowLine("A", DESC)));
});

t("take: one blocked session says who needs him, not the description; several by name", () => {
  const w = new BlockedWatch(store());
  w.observe([row("a", "needs_attention", { need_at: 1 })], nameOf, true);
  assert.deepEqual(w.take(() => "is asking for permission", () => DESC), { line: "A needs a permission.", sids: ["a"] });
  const w2 = new BlockedWatch(store());
  w2.observe([row("a", "needs_attention", { need_at: 1 }), row("b", "needs_attention", { need_at: 1 })], nameOf, true);
  assert.deepEqual(w2.take(() => "x", () => DESC), { line: "Two sessions are blocked: A and B.", sids: ["a", "b"] });
});

console.log(`${n} passed`);

// Dec 15, 9:05 PM: a block stop shows the menu and its buttons, or it is not a stop.
import { promptMissPlan } from "../blockedvoice.js";
{
  assert.deepEqual(promptMissPlan("none", "ZestFX", true), { drop: true, line: "ZestFX's menu was just handled." });
  assert.deepEqual(promptMissPlan("none", "ZestFX", false), { drop: true, line: "" });
  assert.equal(promptMissPlan("unread", "ZestFX", true).drop, true);
  assert.match(promptMissPlan("unread", "ZestFX", true).line, /could not be read/);
  for (const why of ["busy", "", undefined]) assert.deepEqual(promptMissPlan(why, "ZestFX", true), { drop: false, line: "" }, String(why));
  console.log("ok   a prompt stop with no card is dropped");
}
