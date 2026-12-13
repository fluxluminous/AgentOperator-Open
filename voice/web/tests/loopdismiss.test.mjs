// "No longer relevant" at a loop stop and the open loops list's swipes (loopdismiss.js; F-051, Casey,
// Dec 6, about 10:30 PM: [the owner's words, omitted]; 10:50 PM: [the owner's words, omitted]
// ).
import test from "node:test";
import assert from "node:assert/strict";
import { DISMISS_LABEL, LATER_LABEL, LATER_SWIPE, isDismissWords, dismissText, laterText, heldLabel, bodyOf, SWIPE, swipeStart, swipeMove, swipeEnd } from "../loopdismiss.js";
import { createLoopFeed } from "../loopfeed.js";

test("the label is one string, used in the agent's message", () => {
  assert.equal(DISMISS_LABEL, "No longer relevant");
  assert.equal(LATER_LABEL, "Later");
  assert.equal(typeof LATER_SWIPE, "boolean");
});

test("voice phrases match only as the whole utterance", () => {
  for (const t of ["no longer relevant", "No longer relevant.", "It's no longer relevant", "that's no longer relevant!", "not relevant anymore", "Not relevant any more", "drop it", "Drop it.", "that's done", "That’s done.", "already handled", "it's already handled"])
    assert.ok(isDismissWords(t), t);
  for (const t of ["", "done", "no", "drop it in the shared folder", "I think that's done but check the Asana task", "it's no longer relevant because Nora has it",
    "the old one is no longer relevant, use the new board", "already handled the invoice, now pay the next one", "relevant"])
    assert.ok(!isDismissWords(t), t);
});

test("the message is the one Casey approved and matches the fleet's own (fleet/loopfeed.py dismiss_text)", () => {
  const at = new Date(2026, 11, 6, 22, 31).getTime();
  assert.equal(dismissText("L-10", "Casey", at),
    "[loop L-10] No longer relevant (Casey, 10:31 PM). Close this loop, or correct who it waits on. Then recheck every other loop of yours that waits on Casey: close what is done, delegated or answered, and put a Deferred until date on what is parked.");
  const t = laterText("L-10", "Casey", at, new Date(2026, 11, 7, 12, 0).getTime());
  assert.match(t, /^\[loop L-10\] Later \(Casey, 10:31 PM\): until tomorrow 12:00 PM\. /);
  assert.match(t, /loop_defer for it with until 2026-12-07/);
});

test("held label names the agent and the reason", () => {
  assert.equal(heldLabel({ agent: "TideOS", held: { reason: "stale", fresh_days: 3 } }), "held: waiting for TideOS to confirm (nothing dated in 3 days)");
  assert.equal(heldLabel({ agent: "", heldAgent: "TideOS", held: { reason: "covered", covered_by: { id: "L-20" } } }), "held: waiting for TideOS to confirm (L-20 is newer, same subject)");
  assert.equal(heldLabel({ agent: "X", held: { reason: "parked" } }), "held: waiting for X to confirm (parked without a date)");
  assert.equal(heldLabel({ agent: "X" }), "");
});

test("bodyOf carries what the bridge needs", () => {
  const b = bodyOf({ ref: "TideOS@bluemac/L-10", sig: "abc", id: "L-10", agent: "TideOS", machine: "bluemac", sid: "s1", line: "Unlock the iPad?" }, { how: "voice", deliver: false });
  assert.deepEqual(b, { ref: "TideOS@bluemac/L-10", sig: "abc", id: "L-10", agent: "TideOS", machine: "bluemac", sid: "s1", how: "voice", line: "Unlock the iPad?", text: "", deliver: false });
});

test("swipe: the direction locks after about 10 px; a vertical scroll never swipes", () => {
  let s = swipeStart(100, 100);
  s = swipeMove(s, 104, 103);
  assert.equal(s.dir, null);
  assert.equal(s.dx, 0);
  s = swipeMove(s, 103, 112); // mostly down: a scroll
  assert.equal(s.dir, "v");
  s = swipeMove(s, 20, 112); // then sideways: still a scroll
  assert.equal(s.dir, "v");
  assert.equal(s.dx, 0);
  assert.equal(swipeEnd(s, 390), "none");
  let h = swipeMove(swipeStart(100, 100), 88, 102);
  assert.equal(h.dir, "h");
  h = swipeMove(h, 100, 160); // locked horizontal: vertical drift does not matter
  assert.equal(h.dir, "h");
});

test("swipe thresholds: a short one reveals, a long one commits, a tiny one is nothing", () => {
  const at = (dx) => swipeMove(swipeMove(swipeStart(200, 100), 200 + Math.sign(dx) * 12, 100), 200 + dx, 100);
  assert.equal(swipeEnd(at(-30), 390), "none");
  assert.equal(swipeEnd(at(-SWIPE.revealPx), 390), "reveal-left");
  assert.equal(swipeEnd(at(-SWIPE.commitPx), 390), "dismiss");
  assert.equal(swipeEnd(at(SWIPE.revealPx + 5), 390), "reveal-right");
  assert.equal(swipeEnd(at(200), 390), "later");
  // a narrow row commits sooner (45% of its width)
  assert.equal(swipeEnd(at(-100), 200), "dismiss");
  // with Later switched off, right does nothing
  const r = swipeMove(swipeMove(swipeStart(0, 0), 12, 0, { right: false }), 300, 0, { right: false });
  assert.equal(r.dx, 0);
  assert.equal(swipeEnd(r, 390, { right: false }), "none");
});

test("hide: the loop leaves this device's round and count at once; a read already on its way stays filtered; unhide brings it back", async () => {
  let t = 1000;
  const items = [{ ref: "TideOS@bluemac/L-10", sig: "a", id: "L-10", agent: "TideOS", machine: "bluemac", sid: "s1" }, { ref: "DeskBot@lm/L-3", sig: "b", id: "L-3", agent: "DeskBot", machine: "lm", sid: "s2" }];
  const fetcher = async () => ({ ok: true, json: async () => ({ items: items.map((x) => ({ ...x })) }) });
  const f = createLoopFeed({ on: () => true, round: () => true, fetcher, now: () => t });
  await f.tick(true);
  assert.equal(f.state.items.length, 2);
  assert.ok(f.hide("TideOS@bluemac/L-10", "a"));
  assert.deepEqual(f.state.items.map((x) => x.id), ["L-3"]);
  t += 60000;
  await f.tick(true); // the stale read still has it
  assert.deepEqual(f.state.items.map((x) => x.id), ["L-3"]);
  // a rewritten question (another sig) is not hidden
  items[0].sig = "a2";
  t += 60000;
  await f.tick(true);
  assert.deepEqual(f.state.items.map((x) => x.id).sort(), ["L-10", "L-3"]);
  // Later hides whatever the text; unhide brings it back
  f.hide("TideOS@bluemac/L-10", "", { any: true });
  assert.deepEqual(f.state.items.map((x) => x.id), ["L-3"]);
  assert.ok(f.unhide("TideOS@bluemac/L-10"));
  t += 60000;
  await f.tick(true);
  assert.equal(f.state.items.length, 2);
});
