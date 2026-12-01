// Run: node web/tests/drafts.test.mjs
import assert from "node:assert/strict";
import { createDrafts, landWords, DRAFT_MAX_AGE_MS, NO_SESSION } from "../drafts.js";
import { migrateSidKeys, resolveSid } from "../rebind.js";

let passed = 0;
const test = (name, fn) => (fn(), passed++, console.log(`ok - ${name}`));
const store = () => {
  const box = { raw: null };
  return { box, load: () => (box.raw ? JSON.parse(box.raw) : null), save: (m) => (box.raw = JSON.stringify(m)) };
};

test("each session keeps its own draft", () => {
  const st = store();
  const d = createDrafts(st);
  d.set("A", "hello A");
  d.set("B", "hello B");
  assert.equal(d.get("A"), "hello A");
  assert.equal(d.get("B"), "hello B");
  assert.equal(d.get("C"), "");
  assert.ok(d.has("A") && !d.has("C"));
});
test("survives a new store over the same storage (a reload)", () => {
  const st = store();
  createDrafts(st).set("A", "kept");
  assert.equal(createDrafts(st).get("A"), "kept");
});
test("sending clears only that session", () => {
  const st = store();
  const d = createDrafts(st);
  d.set("A", "a");
  d.set("B", "b");
  d.clear("A");
  assert.equal(d.get("A"), "");
  assert.equal(d.get("B"), "b");
  assert.deepEqual(d.keys(), ["B"]);
});
test("blank text is no draft", () => {
  const d = createDrafts(store());
  d.set("A", "   ");
  assert.ok(!d.has("A"));
  assert.deepEqual(d.keys(), []);
});
test("no session has its own slot", () => {
  const st = store();
  const d = createDrafts(st);
  d.set(null, "loose");
  assert.equal(d.get(null), "loose");
  assert.equal(d.get(""), "loose");
  assert.ok(NO_SESSION in JSON.parse(st.box.raw));
});
test("append adds with a space", () => {
  const d = createDrafts(store());
  assert.equal(d.append("A", "one"), "one");
  assert.equal(d.append("A", " two "), "one two");
  assert.equal(d.append("A", ""), "one two");
});
test("old drafts expire, a missing session's draft stays until then", () => {
  let t = 1000;
  const st = store();
  const d = createDrafts({ ...st, now: () => t });
  d.set("gone", "still here");
  t += DRAFT_MAX_AGE_MS - 10;
  assert.equal(d.get("gone"), "still here");
  t += 20;
  assert.equal(d.get("gone"), "");
  d.set("x", "y"); // a write prunes it from storage
  assert.deepEqual(Object.keys(JSON.parse(st.box.raw)), ["x"]);
});
test("bounded: the oldest beyond the cap go", () => {
  let t = 0;
  const d = createDrafts({ ...store(), now: () => ++t, max: 3 });
  for (const k of ["a", "b", "c", "d"]) d.set(k, k);
  assert.deepEqual(d.keys().sort(), ["b", "c", "d"]);
});
test("a rebound session keeps its draft (resolve and migrate)", () => {
  const st = store();
  const map = {};
  const d = createDrafts({ ...st, resolve: (s) => resolveSid(map, s) });
  d.set("old", "mine");
  map.old = "new";
  // the app's prefs-backed migration moves the map key
  const prefs = { get: (k, dv) => (k === "drafts" ? st.load() ?? dv : dv), set: (k, v) => k === "drafts" && st.save(v) };
  migrateSidKeys(prefs, "old", "new");
  assert.equal(d.get("new"), "mine");
  assert.equal(d.get("old"), "mine"); // the old id resolves to the new one
  d.rename("new", "newer");
  assert.equal(d.get("newer"), "mine");
});
test("rename never overwrites the new id's draft", () => {
  const d = createDrafts(store());
  d.set("a", "A");
  d.set("b", "B");
  d.rename("a", "b");
  assert.equal(d.get("b"), "B");
  assert.equal(d.get("a"), "");
});
test("storage that throws is survived", () => {
  const d = createDrafts({ load: () => { throw new Error("blocked"); }, save: () => { throw new Error("blocked"); } });
  d.set("A", "x");
  assert.equal(d.get("A"), "");
});
test("landWords: final replaces live words, appends with none, leaves an edit alone", () => {
  assert.equal(landWords("base live", { base: "base", placed: "base live" }, "final"), "base final");
  assert.equal(landWords("live", { base: "", placed: "live" }, "final"), "final");
  assert.equal(landWords("typed", { base: "typed", placed: "" }, "final"), "typed final");
  assert.equal(landWords("", null, "final"), "final");
  assert.equal(landWords("edited", { base: "", placed: "live" }, "final"), "edited");
});

console.log(`${passed} passed`);
