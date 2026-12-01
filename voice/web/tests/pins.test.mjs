// Run: node web/tests/pins.test.mjs
// Pinned agents: on top in the owner's order, survive a new session id, persist and sync.
import assert from "node:assert/strict";
import { sortSessions } from "../roster.js";
import { applyPins, pinMap, pinIndexOf, addPin, removePin, movePin, refreshPins, resolvePins, dirKey, MAX_PINS, isOperatorRow, operatorFirstPin, pinnedAgents, dropPos, dropPin, pinNumbers } from "../pins.js";
import { parseVoiceCommand } from "../commands.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}
const now = 1_000_000_000;
const row = (id, name, extra = {}) => ({ session_id: id, name, machine: "studiomac", cwd: `/h/code/${name}`, live: true, state: "idle", last_active: now, ...extra });
const S = [
  row("1", "Zed", { last_active: now - 60_000 }),
  row("2", "alpha", { state: "blocked", last_active: now - 3_600_000, persona: "alpha" }),
  row("3", "Mid", { state: "working", last_active: now - 10_000, persona: "midbot" }),
  row("4", "Bee", { state: "needs_attention", last_active: now - 5_000 }),
  row("5", "Old", { state: "closed", live: false, last_active: now - 86_400_000 }),
];
const ids = (l) => l.map((s) => s.session_id).join("");
const by = (id, rows = S) => rows.find((s) => s.session_id === id);

test("no pins: the list keeps its sort", () => {
  assert.equal(ids(applyPins(sortSessions(S, "attention"), [])), "42315");
});

test("pinned rows go first in pin order; the rest keep the current sort", () => {
  let pins = addPin([], by("1"), S);
  pins = addPin(pins, by("5"), S); // a second pin goes to the bottom of the pinned group
  pins = addPin(pins, by("3"), S);
  assert.equal(pins.length, 3);
  assert.equal(ids(applyPins(sortSessions(S, "attention"), pins)), "15342");
  assert.equal(ids(applyPins(sortSessions(S, "name"), pins)), "15324".slice(0, 3) + ids(sortSessions(S, "name").filter((s) => !"153".includes(s.session_id))));
  assert.equal(ids(applyPins(sortSessions(S, "recent"), pins)), "153" + "42");
});

test("pinning twice is a no-op; unpin removes it", () => {
  const pins = addPin(addPin([], by("4"), S), by("4"), S);
  assert.equal(pins.length, 1);
  assert.equal(pinIndexOf(by("4"), S, pins), 0);
  assert.equal(pinIndexOf(by("4"), S, removePin(pins, 0)), -1);
});

test("reorder: move up and down, ends stay put, hidden pins are stepped over", () => {
  let pins = [by("1"), by("5"), by("3")].reduce((p, s) => addPin(p, s, S), []);
  pins = movePin(pins, 2, -1); // Mid up
  assert.equal(ids(applyPins(sortSessions(S, "attention"), pins)), "13542");
  pins = movePin(pins, 0, -1); // top cannot go higher
  assert.equal(ids(applyPins(S, pins)).slice(0, 3), "135");
  pins = movePin(pins, 0, +1);
  assert.equal(ids(applyPins(S, pins)).slice(0, 3), "315");
  pins = movePin(pins, 2, +1); // bottom cannot go lower
  assert.equal(ids(applyPins(S, pins)).slice(0, 3), "315");
  // A pin whose agent is not listed keeps its slot; moves step over it.
  const ghost = { persona: "gone", dir: "studiomac:/h/code/Gone", name: "Gone" };
  const withGhost = [pins[0], ghost, pins[1], pins[2]];
  const shown = new Set(pinMap(S, withGhost).values());
  const moved = movePin(withGhost, 2, -1, shown);
  assert.equal(ids(applyPins(S, moved)).slice(0, 3), "135");
});

test("identity: a new session id for the same persona stays pinned (and in its slot)", () => {
  const pins = [by("3"), by("1")].reduce((p, s) => addPin(p, s, S), []);
  const cleared = S.map((s) => (s.session_id === "3" ? { ...s, session_id: "3b", name: "Mid 2", cwd: "/elsewhere" } : s));
  assert.equal(ids(applyPins(sortSessions(cleared, "attention"), pins)).slice(0, 3), "3b1");
});

test("identity: no persona falls back to machine plus project dir", () => {
  const pins = addPin([], by("4"), S);
  assert.equal(pins[0].dir, "studiomac:/h/code/Bee");
  const restarted = S.map((s) => (s.session_id === "4" ? { ...s, session_id: "4b" } : s));
  assert.equal(applyPins(restarted, pins)[0].session_id, "4b");
  const otherMac = S.map((s) => (s.session_id === "4" ? { ...s, session_id: "4c", machine: "kitchenmac" } : s));
  assert.notEqual(applyPins(otherMac, pins)[0].session_id, "4c");
});

test("a different persona in the same folder is not the pinned agent", () => {
  const twin = row("9", "Mid", { persona: "otherbot" });
  const rows = [...S, twin];
  const pins = addPin([], by("3"), rows);
  assert.equal(pinIndexOf(twin, rows, pins), -1);
  assert.equal(pinIndexOf(by("3"), rows, pins), 0);
});

test("down agent: its most recent row stays on top, older transcripts do not", () => {
  const pins = addPin([], by("4"), S);
  const old = row("4old", "Bee", { live: false, last_active: now - 9e6 });
  const recent = row("4new", "Bee", { live: false, last_active: now - 1e6 });
  const rows = [...S.filter((s) => s.session_id !== "4"), old, recent];
  const m = pinMap(rows, pins);
  assert.deepEqual([...m.keys()], ["4new"]);
});

test("refresh: a dir pin learns the persona; a persona pin follows a failover", () => {
  const p0 = addPin([], by("1"), S);
  const r1 = refreshPins(p0, S.map((s) => (s.session_id === "1" ? { ...s, persona: "zedbot" } : s)));
  assert.equal(r1.changed, true);
  assert.equal(r1.pins[0].persona, "zedbot");
  const moved = S.map((s) => (s.session_id === "1" ? { ...s, session_id: "1x", persona: "zedbot", machine: "kitchenmac" } : s));
  const r2 = refreshPins(r1.pins, moved);
  assert.equal(r2.pins[0].dir, "kitchenmac:/h/code/Zed");
  assert.equal(refreshPins(r2.pins, moved).changed, false);
});

test("persistence: bridge wins; local while unreachable; local seeds a never-set bridge", () => {
  const local = [{ persona: "a", dir: null, name: "A" }];
  const bridge = [{ persona: "b", dir: null, name: "B" }];
  assert.deepEqual(resolvePins({ bridge: { pins: bridge, updated: 5 }, local }), { pins: bridge, push: false });
  assert.deepEqual(resolvePins({ bridge: null, local }), { pins: local, push: false });
  assert.deepEqual(resolvePins({ bridge: { pins: [], updated: null }, local }), { pins: local, push: true });
  assert.deepEqual(resolvePins({ bridge: { pins: [], updated: 9 }, local }), { pins: [], push: false }); // unpinned elsewhere
  assert.deepEqual(resolvePins({ local: "junk" }), { pins: [], push: false });
  // the order survives the round trip as plain JSON
  const order = movePin([by("1"), by("3")].reduce((p, s) => addPin(p, s, S), []), 1, -1);
  const back = resolvePins({ bridge: JSON.parse(JSON.stringify({ pins: order, updated: 1 })) }).pins;
  assert.equal(ids(applyPins(S, back)).slice(0, 2), "31");
});

test("limits and odd rows", () => {
  assert.equal(dirKey({ machine: "m", cwd: "/a/b/" }), "m:/a/b");
  assert.equal(dirKey({ machine: "m" }), null);
  assert.equal(addPin([], { session_id: "x" }, []).length, 0); // nothing to key it by
  let many = [];
  for (let i = 0; i < MAX_PINS + 5; i++) many = addPin(many, row(`r${i}`, `n${i}`), []);
  assert.equal(many.length, MAX_PINS);
});

test("voice: pin <name>, unpin <name>", () => {
  assert.deepEqual(parseVoiceCommand("pin writerbot"), { kind: "pin", name: "writerbot", on: true });
  assert.deepEqual(parseVoiceCommand("Pin AtlasBot to the top."), { kind: "pin", name: "atlasbot", on: true });
  assert.deepEqual(parseVoiceCommand("okay unpin the operator"), { kind: "pin", name: "operator", on: false });
  assert.equal(parseVoiceCommand("pin it"), null);
  assert.equal(parseVoiceCommand("pin the version of react to eighteen please"), null);
});

// --- first run: the operator is pinned once (pins never set for this account) ---
const opRow = row("op1", "Agent Operator", { persona: "operator", cwd: "/Users/x/.agentoperator/operator", last_active: now - 1000 });
test("operator by role: persona or its home folder, never its display name", () => {
  assert.equal(isOperatorRow(opRow), true);
  assert.equal(isOperatorRow({ ...opRow, name: "Ops HQ" }), true, "renamed: still the operator");
  assert.equal(isOperatorRow(row("x", "Agent Operator")), false, "the name alone is not the role");
  assert.equal(isOperatorRow({ session_id: "y", cwd: "/home/robin/.agentoperator/operator/" }), true, "another user's operator");
});
test("never set: the operator is pinned first, once", () => {
  const out = operatorFirstPin({ bridge: { pins: [], updated: null }, pins: [], rows: [...S, opRow], name: (s) => s.name });
  assert.deepEqual(out, [{ persona: "operator", dir: "studiomac:/Users/x/.agentoperator/operator", name: "Agent Operator" }]);
});
test("cleared by him (the bridge recorded a change): stays empty", () => {
  assert.equal(operatorFirstPin({ bridge: { pins: [], updated: 1700000000000 }, pins: [], rows: [opRow] }), null);
});
test("existing pins (bridge or this device): no change", () => {
  assert.equal(operatorFirstPin({ bridge: { pins: [{ persona: "alpha" }], updated: 5 }, pins: [{ persona: "alpha" }], rows: [opRow] }), null);
  assert.equal(operatorFirstPin({ bridge: { pins: [], updated: null }, pins: [{ persona: "alpha" }], rows: [opRow] }), null);
});
test("operator not listed yet: nothing now, pinned when it appears", () => {
  const bridge = { pins: [], updated: null };
  assert.equal(operatorFirstPin({ bridge, pins: [], rows: S }), null);
  assert.equal(operatorFirstPin({ bridge, pins: [], rows: [...S, opRow] })?.[0].persona, "operator");
});
test("bridge unreachable: never seeds from a guess", () => {
  assert.equal(operatorFirstPin({ bridge: null, pins: [], rows: [opRow] }), null);
});
test("the seeded pin puts the operator on top", () => {
  const pins = operatorFirstPin({ bridge: { pins: [], updated: null }, pins: [], rows: [...S, opRow], name: (s) => s.name });
  assert.equal(applyPins(sortSessions([...S, opRow], "attention"), pins)[0].session_id, "op1");
});
test("pinnedAgents: one session per pin, in pin order, newest live row; pins with no row skipped", () => {
  const rows = [...S, row("6", "Mid", { persona: "midbot", last_active: now - 1 }), opRow];
  const pins = [{ persona: "ghost" }, { persona: "midbot" }, { persona: "operator" }, { persona: "alpha" }];
  assert.deepEqual(pinnedAgents(rows, pins).map((s) => s.session_id), ["6", "op1", "2"]);
  assert.deepEqual(pinnedAgents(rows, []), []);
});

test("dropPos counts the other pins above the dragged row's center", () => {
  assert.equal(dropPos([10, 50, 90], 5), 0);
  assert.equal(dropPos([10, 50, 90], 60), 2);
  assert.equal(dropPos([10, 50, 90], 200), 3);
  assert.equal(dropPos([], 20), 0);
});

test("dropPin moves a pin to a display position", () => {
  const P = ["a", "b", "c", "d"].map((n) => ({ persona: n, dir: null, name: n }));
  const names = (l) => l.map((e) => e.persona).join("");
  const all = [0, 1, 2, 3];
  assert.equal(names(dropPin(P, 3, 0, all)), "dabc"); // last to first
  assert.equal(names(dropPin(P, 0, 3, all)), "bcda"); // first to last
  assert.equal(names(dropPin(P, 1, 2, all)), "acbd"); // down one
  assert.equal(names(dropPin(P, 2, 1, all)), "acbd"); // up one
  assert.equal(names(dropPin(P, 1, 1, all)), "abcd"); // same place
  assert.equal(names(dropPin(P, 0, 99, all)), "bcda"); // clamped
  assert.equal(names(dropPin(P, 9, 0, all)), "abcd"); // no such pin
  assert.equal(names(dropPin(P, 0, 0, [0])), "abcd"); // only pin on screen
  // c is not listed: it keeps its place after b
  assert.equal(names(dropPin(P, 3, 0, [0, 1, 3])), "dabc");
  assert.equal(names(dropPin(P, 0, 2, [0, 1, 3])), "bcda");
  assert.equal(names(dropPin(P, 0, 1, [0, 1, 3])), "bcad"); // between b and d: before d
  assert.equal(names(P), "abcd"); // the input is not changed
});

test("pinNumbers: the button's count for each pin on screen", () => {
  const rows = [row("1", "A", { persona: "a" }), row("2", "B", { persona: "b" }), row("3", "C", { persona: "c" })];
  const pins = ["c", "gone", "a"].map((n) => ({ persona: n, dir: null, name: n }));
  const m = pinNumbers(rows, pins);
  assert.equal(m.get(0), 1);
  assert.equal(m.get(2), 2); // the pin with no row is skipped, as the button skips it
  assert.equal(m.has(1), false);
  // after a drag the numbers follow the new order
  const m2 = pinNumbers(rows, dropPin(pins, 2, 0, [0, 2]));
  assert.equal(m2.get(0), 1); // a, now first
  assert.equal(m2.get(1), 2); // c
  assert.deepEqual(pinnedAgents(rows, dropPin(pins, 2, 0, [0, 2])).map((s) => s.session_id), ["1", "3"]);
});

console.log(`${passed} passed`);
