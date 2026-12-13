// Run: node --test web/tests/clipbind.test.mjs
// Casey, Dec 6, 2026, about 4:00 PM (OperatorLab): [the owner's words, omitted]
//
// client.log: 4:02:32.157 PM reply f1da1e388b66 began
// (notice entry); 4:02:32.968 the pile bubble (headlines, summary still being made) was drawn with
// f1da1e388b66 folded under it; it played on unlit (and again at 4:02:49). Also 3:58:40 PM
// (ext-e7326ca6ec, Lightning round). Fails on the old code: clipbind.js does not exist, and the pile
// bubble folded its replies whatever was playing (pileview.js had no busyTurns).
import { test } from "node:test";
import assert from "node:assert/strict";
import { bindDecision, clipKind, isNeeded } from "../clipbind.js";
import { mountPileView } from "../pileview.js";

// Superseded Dec 6, about 6:25 PM ([the owner's words, omitted]): the two
// tests that said the summary instead of a covered reply, or opened the bubble for it ("expand because
// no summary yet"), now pin the opposite. A covered reply is never said and never opens the bubble;
// only his press opens it (arrival.js never plans a covered reply: this is an assertion).
test("a raw reply folded under the bubble is not said, and the bubble does not open for it", () => {
  for (const f of [{ covered: true }, { covered: true, summary: true }, { covered: true, summary: false, started: true }]) {
    assert.deepEqual(bindDecision({ turn_id: "f1da1e388b66", index: 0 }, f), { act: "covered", why: "under-the-bubble", kind: "reply" });
  }
});

test("his own press on a covered reply opens it (his hand), and it plays lit", () => {
  assert.deepEqual(bindDecision({ turn_id: "x", force: true }, { covered: true }), { act: "expand", why: "his-press", kind: "reply" });
  assert.equal(bindDecision({ turn_id: "x", replay: { el: {} } }, { covered: true }).act, "expand");
});

test("no element to light: logged; said only when owed or needed, never his answers dropped", () => {
  assert.equal(bindDecision({ turn_id: "x", heldNeverHeard: true }, { visible: false }).act, "play-unbound");
  assert.equal(bindDecision({ turn_id: "x", live: true }, { visible: false }).act, "play-unbound");
  assert.equal(bindDecision({ rapidText: true }, { visible: false }).act, "play-unbound");
  assert.equal(bindDecision({ turn_id: "x", earlier: true }, { visible: false }).act, "drop-unbound");
  assert.equal(bindDecision({ turn_id: "x" }, { visible: true }).act, "play");
});

test("names and status lines are not messages: nothing to light", () => {
  assert.equal(clipKind({ system: true, agentName: true }), "name");
  assert.equal(clipKind({ system: true }), "system");
  assert.equal(bindDecision({ system: true }, { visible: false }).act, "play");
  assert.equal(clipKind({ pile: "h" }), "summary");
  assert.equal(clipKind({ ackEl: {} }), "quick");
  assert.equal(clipKind({ rapidText: true }), "line");
  assert.ok(isNeeded({ pile: "h" }));
});

// -- the bubble never folds a reply that plays or waits (pileview.js apply with busyTurns) ----------

test("facts without a drawn bubble (the page-level fold is checked in arrival.check.mjs)", async () => {
  const SID = "56e90419-0000-ca48-2430-2e7c823bac77";
  const pile = { hash: "hF", count: 3, state: "making", turns: [{ turn_id: "a" }, { turn_id: "b" }, { turn_id: "f1da1e388b66" }] };
  const v = mountPileView({ transcript: () => null, activeId: () => SID, speak: () => {}, fetchImpl: async () => ({ ok: true, json: async () => ({ pile }) }) });
  await v.refresh(SID);
  assert.equal(v.facts(SID, "f1da1e388b66").covered, false, "not drawn: nothing covered on the page");
  assert.equal(v.facts(SID, "zzz").covered, false);
  assert.equal(v.covers(SID, "f1da1e388b66"), true, "but its reply is the bubble's: not said by itself");
  assert.equal(typeof v.sayInstead, "undefined", "no summary said in place of a reply any more");
});
