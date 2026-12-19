// Grouped on or off, sorted Recent or Manual, and pinning by drag (Dec 17, 2026; V-180).
import { test } from "node:test";
import assert from "node:assert/strict";
import { sortSessions, arrangeItems, arrangedRows, flatRows, snapshotOrder, placeFlat, placeRows, parseArrange, encodeArrange, typeOf, DEFAULT_SORT, SORTS } from "../roster.js";
import { pinAt, pinMap, applyPins } from "../pins.js";

const L = [
  { session_id: "s1", name: "2DBot", persona: "2DBot", agent_kind: "specialist", machine: "m", last_user_active: 50 },
  { session_id: "p", name: "Comets", persona: "Comets", agent_kind: "project", machine: "m", last_user_active: 10 },
  { session_id: "c1", name: "Web", persona: "Web", agent_kind: "codebase", project: "Comets", machine: "m", last_user_active: 90 },
  { session_id: "v", name: "FitBot", persona: "FitBot", agent_kind: "service", machine: "m", last_user_active: 70 },
  { session_id: "o", name: "Scratch", machine: "m", last_user_active: 30 },
  { session_id: "c2", name: "App", persona: "App", agent_kind: "codebase", project: "Comets", machine: "m" },
];
const draw = (items) => items.map((it) => (it.head ? `[${it.head}]` : `${it.under ? ">" : ""}${it.s.session_id}${it.proj ? `(${it.proj})` : ""}`)).join(" ");
const recent = sortSessions(L, "mine");

test("defaults: Recent (his own interaction) and flat", () => {
  assert.equal(DEFAULT_SORT, "mine");
  assert.equal(SORTS.mine, "Recent");
  assert.equal(SORTS.recent, "Agents' activity");
  assert.equal(SORTS.manual, "Manual");
  assert.equal(recent.map((s) => s.session_id).join(" "), "c1 v s1 o p c2");
  assert.equal(draw(arrangeItems(recent, {})), "c1(Comets) v s1 o p c2(Comets)", "flat: no headings, members name their project");
});

test("grouped: the sort applies inside each bucket", () => {
  assert.equal(draw(arrangeItems(recent, { grouped: true })), "[Projects] p >c1 >c2 [Specialists] s1 [Services] v [Other] o");
  const order = parseArrange("sections:service,project");
  assert.equal(draw(arrangeItems(recent, { grouped: true, order })), "[Services] v [Projects] p >c1 >c2 [Specialists] s1 [Other] o", "buckets keep their dragged order in any sort");
});

test("manual: rows by hand, separately for the flat list and the buckets", () => {
  const order = parseArrange("rows:app@m|web@m; flat:scratch@m|comets@m");
  assert.deepEqual(order.flat, ["scratch@m", "comets@m"]);
  assert.equal(encodeArrange(order), "rows:app@m|web@m; flat:scratch@m|comets@m");
  const man = sortSessions(L, "manual");
  assert.equal(man.map((s) => s.session_id).join(" "), recent.map((s) => s.session_id).join(" "), "unplaced rows follow Recent");
  assert.equal(draw(arrangeItems(man, { sort: "manual", order })), "o p c1(Comets) v s1 c2(Comets)");
  assert.equal(draw(arrangeItems(man, { sort: "manual", order, grouped: true })), "[Projects] p >c2 >c1 [Specialists] s1 [Services] v [Other] o");
  assert.equal(draw(arrangeItems(recent, { sort: "mine", order })), "c1(Comets) v s1 o p c2(Comets)", "Recent ignores the hand order");
});

test("a drag in Recent snapshots what he sees into Manual, so only the dragged row moves", () => {
  const empty = parseArrange("");
  const flatItems = arrangeItems(recent, {});
  const snap = snapshotOrder(empty, flatItems, true);
  assert.deepEqual(snap.flat, ["web@m", "fitbot@m", "2dbot@m", "scratch@m", "comets@m", "app@m"]);
  const moved = placeFlat(snap, ["fitbot@m", "web@m", "2dbot@m", "scratch@m", "comets@m", "app@m"]);
  assert.equal(draw(arrangeItems(sortSessions(L, "manual"), { sort: "manual", order: moved })), "v c1(Comets) s1 o p c2(Comets)");
  const gSnap = snapshotOrder(empty, arrangeItems(recent, { grouped: true }), false);
  const g = placeRows(gSnap, ["app@m", "web@m"]);
  assert.equal(draw(arrangeItems(sortSessions(L, "manual"), { grouped: true, sort: "manual", order: g })), "[Projects] p >c2 >c1 [Specialists] s1 [Services] v [Other] o");
  assert.deepEqual(gSnap.flat, [], "the flat list's own order is untouched");
});

test("pinned rows sit in their own area on top, in both views", () => {
  const pins = [{ persona: "FitBot" }, { persona: "Comets" }];
  const rows = applyPins(recent, pins);
  const pinned = pinMap(rows, pins);
  assert.equal(draw(arrangeItems(rows, { pinned })), "[Pinned] v p c1(Comets) s1 o c2(Comets)");
  assert.equal(draw(arrangeItems(rows, { pinned, grouped: true })), "[Pinned] v p [Code bases] c1(Comets) c2(Comets) [Specialists] s1 [Other] o");
  assert.equal(arrangedRows(rows, { pinned }).map((s) => s.session_id).join(" "), "v p c1 s1 o c2");
});

test("drag into the pinned area pins at that place; within it orders the pins", () => {
  const pins = [{ persona: "FitBot" }, { persona: "Comets" }];
  const s1 = L[0];
  assert.deepEqual(pinAt(pins, s1, L, 0, [0, 1]).map((e) => e.persona), ["2DBot", "FitBot", "Comets"]);
  assert.deepEqual(pinAt(pins, s1, L, 1, [0, 1]).map((e) => e.persona), ["FitBot", "2DBot", "Comets"]);
  assert.deepEqual(pinAt(pins, s1, L, 2, [0, 1]).map((e) => e.persona), ["FitBot", "Comets", "2DBot"]);
  assert.deepEqual(pinAt([], s1, L, 0, []).map((e) => e.persona), ["2DBot"], "the first pin");
  assert.deepEqual(pinAt(pins, L[1], L, 0, [0]).map((e) => e.persona), ["Comets", "FitBot"], "already pinned: moved");
});

test("every row knows its type for its icon", () => {
  assert.deepEqual(L.map(typeOf), ["specialist", "project", "codebase", "service", "", "codebase"]);
});
