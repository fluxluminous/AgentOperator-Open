// Run: node web/tests/actionslots.test.mjs
// The Action button's slots (web/actionslots.js): the stored list and its edits, what the app
// gets (each slot with its session now), which slots a press can land on, and that the kinds,
// limits and defaults are the ones the app has (ActionSlotsPure.swift, read as text here;
// ios/scripts/test-actionslots.sh compares the compiled values too).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { KINDS, MAX_SLOTS, MAX_PIN, DEFAULT_SLOTS, normalizeSlots, resolveSlots, usableSlots, slotValue, slotFromValue, slotLabel, skipNote, agentKey, nextNewSlot, addSlot, removeSlot, moveSlot, setSlot } from "../actionslots.js";

let failed = 0;
const t = (name, fn) => {
  try {
    fn();
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + ": " + e.message);
  }
};
const ids = (l) => l.map(slotValue);

// ---- the same model as the app ----
const swift = readFileSync(new URL("../../ios/native/App/App/ActionSlotsPure.swift", import.meta.url), "utf8");
t("slot kinds: the same names, in the same order, as SlotKind in Swift", () => {
  const body = swift.match(/enum SlotKind: String, CaseIterable \{([\s\S]*?)var isAgent/)[1];
  const cases = [...body.matchAll(/case ([^\n/]+)/g)].flatMap((m) => m[1].split(",").map((x) => x.trim().replace(/`/g, ""))).filter(Boolean);
  assert.deepEqual(cases, Object.keys(KINDS));
});
t("agent kinds, shortcut-only kinds, labels and words agree with Swift", () => {
  const agents = swift.match(/var isAgent: Bool \{([^}]*)\}/)[1].match(/\.(\w+)/g).map((x) => x.slice(1));
  assert.deepEqual(agents.sort(), Object.keys(KINDS).filter((k) => KINDS[k].agent).sort());
  const only = swift.match(/var shortcutOnly: Bool \{([^}]*)\}/)[1].match(/\.(\w+)/g).map((x) => x.slice(1));
  assert.deepEqual(only, Object.keys(KINDS).filter((k) => KINDS[k].shortcutOnly));
  // Labels and words: both sides read them from the one catalogue (ButtonActionsPure.swift is the
  // same table as buttonactions.js: buttonactions.test.mjs), so here only that Swift does read them.
  assert.match(swift, /var label: String \{ ButtonActions\.slot\(rawValue\)\?\.label/);
  assert.match(swift, /var word: String \{ isAgent \? "" : ButtonActions\.slot\(rawValue\)\?\.word/);
  for (const k of Object.keys(KINDS)) assert.ok(KINDS[k].label && (KINDS[k].agent ? KINDS[k].word === "" : KINDS[k].word), k);
});
t("limits and defaults agree with Swift", () => {
  assert.equal(Number(swift.match(/static let maxSlots = (\d+)/)[1]), MAX_SLOTS);
  assert.equal(Number(swift.match(/static let maxPin = (\d+)/)[1]), MAX_PIN);
  const d = swift.match(/static let defaults: \[ActionSlot\] = \[(.*)\]/)[1];
  assert.equal(d.replace(/\s/g, ""), "ActionSlot(.current),ActionSlot(.pin,n:1),ActionSlot(.flashlight)");
  assert.deepEqual(DEFAULT_SLOTS, [{ kind: "current" }, { kind: "pin", n: 1 }, { kind: "flashlight" }]);
});

// ---- the stored list ----
t("never set: the defaults (a copy)", () => {
  const a = normalizeSlots(undefined);
  assert.deepEqual(a, DEFAULT_SLOTS);
  a[0].kind = "stop";
  assert.equal(DEFAULT_SLOTS[0].kind, "current");
});
t("cleaned: unknown kinds, bad pins and agents out, duplicates once, at most six", () => {
  const raw = [{ kind: "pin", n: 2 }, { kind: "x" }, { kind: "pin", n: 2 }, { kind: "pin", n: 0 }, { kind: "agent" }, { kind: "agent", key: "p:operator", name: "Operator" },
    { kind: "flashlight" }, { kind: "flashlight" }, { kind: "stop" }, { kind: "repeat" }, { kind: "cancel" }, { kind: "current" }];
  assert.deepEqual(ids(normalizeSlots(raw)), ["pin:2", "agent:p:operator", "flashlight", "stop", "repeat", "cancel"]);
});
t("nothing valid left: the defaults", () => assert.deepEqual(normalizeSlots([{ kind: "x" }]), DEFAULT_SLOTS));
t("picker values round trip", () => {
  for (const s of [{ kind: "current" }, { kind: "pin", n: 3 }, { kind: "agent", key: "d:mac:/x/y", name: "Y" }, { kind: "cancel" }]) {
    assert.deepEqual(slotFromValue(slotValue(s), { "d:mac:/x/y": "Y" }), s);
  }
  assert.equal(slotFromValue("pin:99"), null);
  assert.equal(slotFromValue("nope"), null);
});

// ---- edits ----
const base = normalizeSlots(undefined);
t("add: at the end, never a duplicate, never a seventh", () => {
  assert.deepEqual(ids(addSlot(base, { kind: "stop" })), ["current", "pin:1", "flashlight", "stop"]);
  assert.equal(addSlot(base, { kind: "flashlight" }), base);
  const full = normalizeSlots([{ kind: "current" }, { kind: "pin", n: 1 }, { kind: "pin", n: 2 }, { kind: "stop" }, { kind: "repeat" }, { kind: "cancel" }]);
  assert.equal(addSlot(full, { kind: "flashlight" }), full);
  assert.equal(nextNewSlot(full), null);
});
t("Add a slot offers the next thing not in the list", () => {
  assert.deepEqual(nextNewSlot(base, 3), { kind: "pin", n: 2 });
  assert.deepEqual(nextNewSlot(base, 1), { kind: "lastSpoke" });
  assert.deepEqual(nextNewSlot([{ kind: "stop" }], 0), { kind: "current" });
});
t("remove: the last slot stays", () => {
  assert.deepEqual(ids(removeSlot(base, 1)), ["current", "flashlight"]);
  const one = [{ kind: "current" }];
  assert.equal(removeSlot(one, 0), one);
  assert.equal(removeSlot(base, 9), base);
});
t("move up and down, ends stay", () => {
  assert.deepEqual(ids(moveSlot(base, 2, -1)), ["current", "flashlight", "pin:1"]);
  assert.deepEqual(ids(moveSlot(base, 0, 1)), ["pin:1", "current", "flashlight"]);
  assert.equal(moveSlot(base, 0, -1), base);
  assert.equal(moveSlot(base, 2, 1), base);
});
t("set: a new choice; one already in the list swaps places", () => {
  assert.deepEqual(ids(setSlot(base, 1, { kind: "repeat" })), ["current", "repeat", "flashlight"]);
  assert.deepEqual(ids(setSlot(base, 0, { kind: "flashlight" })), ["flashlight", "pin:1", "current"]);
  assert.equal(setSlot(base, 0, { kind: "x" }), base);
});

// ---- resolved for the app ----
const rows = [
  { session_id: "op1", name: "Operator", persona: "Operator", machine: "m", cwd: "/o", live: true, last_active: 5 },
  { session_id: "g-old", name: "WriterBot", machine: "m", cwd: "/code/WriterBot", live: false, last_active: 9 },
  { session_id: "g-new", name: "WriterBot", machine: "m", cwd: "/code/WriterBot/", live: true, last_active: 2 },
  { session_id: "h1", name: "AtlasBot", persona: "atlasbot", machine: "m", cwd: "/h", live: false, last_active: 1 },
];
const nameOf = (sid) => rows.find((r) => r.session_id === sid)?.name || "";
const voiceFor = (sid) => ({ voice: `v-${sid}`, speed: 1.1 });
const ctx = { current: "op1", pinned: [{ sid: "h1", name: "AtlasBot", voice: "vh", speed: 1 }], lastSpoke: "g-new", rows, nameOf, voiceFor };
t("stable identity: the persona, else machine and folder", () => {
  assert.equal(agentKey(rows[0]), "p:operator");
  assert.equal(agentKey(rows[1]), "d:m:/code/WriterBot");
  assert.equal(agentKey(rows[1]), agentKey(rows[2]));
  assert.equal(agentKey({ session_id: "x" }), null);
});
t("each agent slot gets its session, name and voice now", () => {
  const r = resolveSlots([{ kind: "current" }, { kind: "pin", n: 1 }, { kind: "lastSpoke" }, { kind: "agent", key: "d:m:/code/WriterBot", name: "Old name" }, { kind: "flashlight" }], ctx);
  assert.deepEqual(r[0], { kind: "current", sid: "op1", name: "Operator", voice: "v-op1", speed: 1.1 });
  assert.deepEqual(r[1], { kind: "pin", n: 1, sid: "h1", name: "AtlasBot", voice: "vh", speed: 1 });
  assert.equal(r[2].sid, "g-new");
  assert.equal(r[3].sid, "g-new", "the live session of that folder, not the newer dead one");
  assert.equal(r[3].name, "WriterBot");
  assert.deepEqual(r[4], { kind: "flashlight" });
});
t("an agent with no session now: empty sid, its stored name kept", () => {
  const r = resolveSlots([{ kind: "pin", n: 2 }, { kind: "agent", key: "p:gone", name: "Gone" }, { kind: "lastSpoke" }], { ...ctx, lastSpoke: "nope" });
  assert.deepEqual(r.map((x) => [x.sid, x.name]), [["", ""], ["", "Gone"], ["", ""]]);
});
t("a press lands on: sessions once each, the flashlight only with the Shortcut", () => {
  const r = resolveSlots([{ kind: "current" }, { kind: "agent", key: "p:operator", name: "Operator" }, { kind: "pin", n: 2 }, { kind: "pin", n: 1 }, { kind: "flashlight" }, { kind: "stop" }], ctx);
  assert.deepEqual(usableSlots(r).map((x) => x.index), [0, 3, 4, 5]);
  assert.deepEqual(usableSlots(r, { shortcut: false }).map((x) => x.index), [0, 3, 5]);
  assert.equal(skipNote(r, 0), "");
  assert.equal(skipNote(r, 1), "Same agent as a slot above: skipped.");
  assert.equal(skipNote(r, 2), "No pinned agent 2 yet: skipped.");
  assert.equal(skipNote(r, 4), "");
});
t("labels", () => {
  assert.equal(slotLabel({ kind: "pin", n: 1, name: "AtlasBot" }), "Pinned agent 1: AtlasBot");
  assert.equal(slotLabel({ kind: "pin", n: 4 }), "Pinned agent 4");
  assert.equal(slotLabel({ kind: "agent", key: "p:x", name: "X" }), "X");
  assert.equal(slotLabel({ kind: "current" }), "Current agent");
  assert.equal(slotLabel({ kind: "repeat" }), "Repeat last reply");
});

console.log(failed ? `FAILED ${failed}` : "PASS");
process.exit(failed ? 1 : 0);
