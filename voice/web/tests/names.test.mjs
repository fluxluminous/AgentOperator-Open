// Run: node web/tests/names.test.mjs
// Names and nicknames: the sound key and similarity rule (same pairs as the bridge), the
// nicknames form's state (the real name read-only), wake targets, and the "Test it" verdict.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { norm, phonKey, compare, cleanNicknames, nicknamesOf, conflicts, warnings, warningText, formState, testVerdict, nameSourceHint } from "../names.js";
import { wakeTargets } from "../wake.js";

const FIX = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../../bridge/tests/fixtures/name_pairs.json"), "utf8"));
let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("pairs agree with the bridge", () => {
  for (const [a, b, why] of FIX.pairs) {
    assert.equal(compare(a, b), why, `${a} / ${b}`);
    assert.equal(compare(b, a), why, `${b} / ${a}`);
  }
});

test("sound keys agree with the bridge", () => {
  for (const [w, k] of Object.entries(FIX.keys)) assert.equal(phonKey(w), k, w);
});

test("command and everyday word warnings agree with the bridge", () => {
  for (const [name, kind, against] of FIX.words) {
    const w = warnings(name, []);
    if (kind === null) assert.deepEqual(w, [], name);
    else assert.ok(w.some((x) => x.kind === kind && x.against === against), `${name}: ${JSON.stringify(w)}`);
  }
});

const ROWS = [
  { session_id: "a", name: "AtlasBot", nicknames: [], live: true },
  { session_id: "b", name: "writerbot-b4", nicknames: ["Bram", "brahm"], live: true },
  { session_id: "c", name: "Operator", nicknames: [], live: true },
  { session_id: "d", name: "Gone", nicknames: ["ghost"], live: false },
];

test("conflicts: nicknames of other live sessions, any case or punctuation", () => {
  assert.deepEqual(conflicts(["B-R-A-M"], ROWS, "a"), [{ word: "B-R-A-M", session: "writerbot-b4" }]);
  assert.deepEqual(conflicts(["Zed", "BRAHM"], ROWS, "a"), [{ word: "BRAHM", session: "writerbot-b4" }]);
  assert.deepEqual(conflicts(["writerbot-b4"], ROWS, "a"), []); // a real name: a warning, not a conflict
  assert.deepEqual(conflicts(["ghost"], ROWS, "a"), []); // not live
});

test("warnings: the real name and nicknames; close names, prefixes, another session's real name", () => {
  const w = warnings("AtlasBot", ["AtlasBox"], ROWS, "c");
  assert.ok(w.some((x) => x.word === "AtlasBox" && x.against === "AtlasBot" && x.why === "close"));
  const p = warnings("Zed", ["OperatorBot"], ROWS, "a").find((x) => x.why === "prefix");
  assert.ok(p);
  assert.match(warningText(p), /"Operator" is the start of "OperatorBot": if the end is misheard, it goes to Operator\./);
  const same = warnings("Zed", ["operator"], ROWS, "a").find((x) => x.why === "same");
  assert.equal(same.session, "Operator");
  assert.match(warningText(same), /"operator" is Operator's name/);
  assert.match(warningText({ word: "Bramm", against: "brahm", session: "Bram", kind: "session", why: "sounds the same" }), /Bram's "brahm"/);
  assert.match(warningText({ word: "Over", against: "over", kind: "command", why: "same" }), /a word the app listens for/);
  assert.ok(warnings("Over", [], ROWS, "a").some((x) => x.kind === "command")); // the real name is checked too
});

test("form state: the real name read-only, optional cleaned nicknames, save only when changed and free", () => {
  const cur = ROWS[0];
  let f = formState(cur, ["", "", "", "", ""], ROWS);
  assert.equal(f.name, "AtlasBot");
  assert.deepEqual(f.nicknames, []);
  assert.equal(f.canSave, false); // nothing changed, and none is required
  f = formState(cur, ["  Juniper ", "juno purr", "Juniper", "juno-purr", "AtlasBot", "jun"], ROWS);
  assert.equal(f.name, "AtlasBot");
  assert.deepEqual(f.nicknames, ["Juniper", "juno purr", "jun"]);
  assert.equal(f.canSave, true);
  f = formState(cur, ["Bram"], ROWS);
  assert.equal(f.canSave, false);
  assert.equal(f.conflicts[0].session, "writerbot-b4");
  f = formState(cur, ["Ox"], ROWS);
  assert.equal(f.tooShort, true);
  assert.equal(f.canSave, false);
  f = formState({ ...ROWS[1] }, [], ROWS);
  assert.equal(f.canSave, true); // removing every nickname is a change
  assert.deepEqual(cleanNicknames(["a", "bb", "ccc", "ddd", "eee", "fff", "ggg", "hhh"]), ["ccc", "ddd", "eee", "fff", "ggg"]);
  assert.deepEqual(nicknamesOf({ alternates: ["old"] }), ["old"]); // an older bridge
});

test("wake targets: the real name, nicknames and aliases from the row", () => {
  const row = { session_id: "a", name: "writerbot-b4", aliases: ["WriterBot", "writerbot"], nicknames: ["juno purr"], live: true, mode: "relay", attachable: true };
  const t = wakeTargets([row]).find((x) => x.id === "a");
  assert.ok(t);
  const got = t.names.map((n) => n.toLowerCase());
  for (const n of ["writerbot-b4", "writerbot", "juno purr"]) assert.ok(got.includes(n), n);
  const nick = wakeTargets([{ ...row, aliases: [] }]).find((x) => x.id === "a"); // nicknames alone count too
  assert.ok(nick.names.includes("juno purr"));
});

test("Test it verdict: match, near miss with a nickname to add, someone else", () => {
  const s = { session_id: "a", name: "Juniper", nicknames: [] };
  assert.deepEqual(testVerdict({ text: "Hey Juniper.", wake: { id: "a", name: "Juniper" } }, s),
    { heard: "Hey Juniper.", matched: true, other: null, close: false, suggest: null });
  let v = testVerdict({ text: "Hey Junipur.", wake: null }, s);
  assert.equal(v.matched, false);
  assert.equal(v.suggest, "Junipur");
  v = testVerdict({ text: "hey june pear", wake: null, near: { candidates: [{ id: "a", score: 0.7 }] } }, s);
  assert.equal(v.suggest, "june pear");
  v = testVerdict({ text: "Hey operator", wake: { id: "c", name: "Operator" } }, s);
  assert.equal(v.other, "Operator");
  assert.equal(v.suggest, null);
  v = testVerdict({ text: "the weather is nice today", wake: null }, s);
  assert.equal(v.close, false);
  assert.equal(norm("Hey-There"), "heythere");
});

console.log(`\n${passed} passed`);

test("the sheet says where the name came from", () => {
  assert.equal(nameSourceHint("claude"), "Name from Claude. Rename changes it there too; add nicknames here.");
  assert.equal(nameSourceHint("persona"), "Name from fleet. Rename sets it in Claude; add nicknames here.");
  assert.equal(nameSourceHint("default"), "Rename sets it in Claude; add nicknames here.");
  assert.equal(nameSourceHint(undefined), "Rename sets it in Claude; add nicknames here."); // an older bridge
});
