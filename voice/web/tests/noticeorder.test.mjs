// noticeorder.test.mjs: the notices at the top most recent first, only the newest shown (Casey,
// Dec 6, 11:30 PM: [the owner's words, omitted]
// ), against the priority order kept as it was.
//   node web/tests/noticeorder.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { ORDER_SETTING, ORDERS, ORDER_DEFAULT, RECENT_SHOWN, orderOf, recentAt, recentOrder, shownChanges, foldOf, foldPress, FEWER_LABEL } from "../noticeorder.js";
import { freshOrder, FRESH_SEC } from "../noticemotion.js";
import { openItems, byPriority } from "../rapidfire.js";
import { SYNCED } from "../settings.js";

const T0 = 1_800_000_000_000;
const S = 1000;
const held = (turn, texts, at) => texts.map((text, index) => ({ text, meta: { turn_id: turn, index, at }, heard: false }));
const LONG_NEWS = "The quarterly numbers are in and revenue is up eleven percent on last quarter, mostly from the two new storefronts. Returns fell to under two percent. The full table is in the sheet under the December tab, with a chart per store.";

test("the setting: recent by default, synced for every device, anything else reads as recent", () => {
  assert.equal(ORDER_SETTING, "noticeOrder");
  assert.deepEqual(ORDERS, ["recent", "priority"]);
  assert.equal(ORDER_DEFAULT, "recent");
  assert.equal(SYNCED.noticeOrder, "global");
  assert.equal(RECENT_SHOWN, 1);
  for (const v of [undefined, null, "", "newest", true, 3]) assert.equal(orderOf(v), "recent");
  assert.equal(orderOf("priority"), "priority");
  assert.equal(orderOf("recent"), "recent");
});

test("recent: newest first whatever the kind; priority: needs first, as before", () => {
  const items = [
    { sid: "BLOCK", kind: "block", needs: true, rank: 0, at: T0 - 300 * S },
    { sid: "ASK", kind: "reply", needs: true, rank: 3, at: T0 - 100 * S },
    { sid: "NEWS", kind: "unseen", needs: false, rank: 4, at: T0 - 10 * S },
  ];
  const pri = [...items].sort(byPriority);
  assert.deepEqual(recentOrder(pri).map((c) => c.sid), ["NEWS", "ASK", "BLOCK"]);
  // Priority mode is the untouched freshOrder: nothing fresh, the priority order given.
  assert.deepEqual(freshOrder(pri, () => 0, T0, FRESH_SEC * 1000).list.map((c) => c.sid), pri.map((c) => c.sid));
  assert.equal(pri[0].sid, "BLOCK");
});

test("recent: a session's newest reason counts (keyAt), and one seen first with no time of its own dates by the page's clock", () => {
  const a = { sid: "A", kind: "ask", at: 0, keyAt: { "ask:1": 0, "reply:A:t1": T0 - 50 * S } };
  const b = { sid: "B", kind: "reply", at: T0 - 60 * S, keyAt: { "reply:B:t2": T0 - 60 * S } };
  const c = { sid: "C", kind: "ask", at: 0, keyAt: { "ask:2": 0 } };
  const start = (sid) => (sid === "C" ? T0 - 5 * S : 0);
  assert.equal(recentAt(a), T0 - 50 * S);
  assert.equal(recentAt(c, start), T0 - 5 * S);
  assert.deepEqual(recentOrder([b, a, c], start).map((x) => x.sid), ["C", "A", "B"]);
  // A newer one arriving takes the top place.
  const d = { sid: "D", kind: "unseen", at: T0 };
  assert.equal(recentOrder([b, a, c, d], start)[0].sid, "D");
});

test("recent: ties keep the priority order; unknown times go last", () => {
  const items = [
    { sid: "X", kind: "prompt", at: T0 },
    { sid: "Y", kind: "reply", at: T0 },
    { sid: "Z", kind: "unseen", at: 0 },
    { sid: "W", kind: "reply", at: T0 },
  ];
  assert.deepEqual(recentOrder(items).map((c) => c.sid), ["X", "Y", "W", "Z"]);
});

test("recent: one notice per session (its newest), never an acknowledgement, never the session on screen", () => {
  const items = [
    { sid: "A", kind: "reply", at: T0 - 30 * S },
    { sid: "B", kind: "reply", at: T0 - 20 * S },
    { sid: "A", kind: "unseen", at: T0 - 10 * S },
    { sid: "K", kind: "ack", at: T0 },
    { sid: "V", kind: "reply", at: T0 + S },
  ];
  const out = recentOrder(items, () => 0, "V");
  assert.deepEqual(out.map((c) => c.sid), ["A", "B"]);
  assert.equal(out[0].kind, "unseen");
});

test("from openItems: an acknowledgement makes no notice, the viewed session none, the rest newest first", () => {
  const open = openItems({
    activeId: "HERE",
    now: T0,
    held: {
      ACK: held("t1", ["Deployed."], T0 - 5 * S),
      HERE: held("t2", ["Should I ship it?"], T0 - 2 * S),
      Q: held("t3", ["Done.", "Should I deploy it?"], T0 - 60 * S),
      N: held("t4", [LONG_NEWS], T0 - 20 * S),
    },
  });
  assert.deepEqual(open.map((c) => c.sid), ["Q", "N"], "priority: the question first");
  assert.deepEqual(recentOrder(open, () => 0, "HERE").map((c) => c.sid), ["N", "Q"], "recent: the newest first");
});

test("notice-shown: logged when a notice is drawn at a new place, with its age", () => {
  const prev = new Map();
  const a = { sid: "A", at: T0 - 12 * S };
  const b = { sid: "B", at: 0 };
  assert.deepEqual(shownChanges(prev, [a], () => 0, T0), [{ sid: "A", pos: 0, ageS: 12 }]);
  assert.deepEqual(shownChanges(prev, [a], () => 0, T0 + S), []);
  assert.deepEqual(shownChanges(prev, [b, a], () => 0, T0), [{ sid: "B", pos: 0, ageS: null }, { sid: "A", pos: 1, ageS: 12 }]);
  shownChanges(prev, [b], () => 0, T0);
  assert.ok(!prev.has("A"), "a notice no longer drawn is forgotten, so it logs again when it comes back");
});

test("+N more and Show fewer: one control, a toggle; folding back dismisses, reorders and marks nothing (Casey, Dec 8)", () => {
  const items = [{ sid: "A", at: T0 }, { sid: "B", at: T0 - S }, { sid: "C", at: T0 - 2 * S }];
  const snapshot = JSON.stringify(items);
  let all = false;
  const before = foldOf(items.length, RECENT_SHOWN, all);
  assert.deepEqual(before, { shown: 1, more: 2, fewer: false }, "folded: the newest, then +2 more");
  all = foldPress(before); // he presses "+2 more"
  const open = foldOf(items.length, RECENT_SHOWN, all);
  assert.deepEqual(open, { shown: 3, more: 0, fewer: true }, "expanded: all three, the control reads Show fewer");
  assert.equal(FEWER_LABEL, "Show fewer");
  // A re-render meanwhile (a list refresh) keeps it expanded: only his press changes all.
  assert.deepEqual(foldOf(items.length, RECENT_SHOWN, all), open);
  // A new notice while expanded: still expanded, it shows too.
  assert.deepEqual(foldOf(items.length + 1, RECENT_SHOWN, all), { shown: 4, more: 0, fewer: true });
  all = foldPress(open); // he presses "Show fewer"
  assert.equal(all, false);
  assert.deepEqual(foldOf(items.length, RECENT_SHOWN, all), before, "back exactly as before he expanded");
  assert.equal(JSON.stringify(items), snapshot, "nothing dismissed, reordered or marked");
  // Nothing to fold: no control either way (as before: no "+0 more").
  assert.deepEqual(foldOf(1, RECENT_SHOWN, true), { shown: 1, more: 0, fewer: false });
  assert.deepEqual(foldOf(2, 2, false), { shown: 2, more: 0, fewer: false });
  assert.deepEqual(foldOf(0, 2, true), { shown: 0, more: 0, fewer: false });
  // The priority order's cap of two folds the same way.
  assert.deepEqual(foldOf(3, 2, false), { shown: 2, more: 1, fewer: false });
  assert.deepEqual(foldOf(3, 2, true), { shown: 3, more: 0, fewer: true });
});
