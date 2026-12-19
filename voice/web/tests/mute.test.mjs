// mute.test.mjs: muted sessions (F-178, Dec 17, 2026). A muted session is kept quiet while he is
// not in it (no line, pills, bubbles, voice or pop-ups), except a hard block let through; its row
// word says "(muted)".   node --test web/tests/mute.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { isMuted, mutedAway, quietNow, attnAudible, alertAudible, muteLabel, muteNote } from "../mute.js";
import { rowWordOf, outOfLine } from "../nextline.js";

const rows = [{ session_id: "m", muted: true, mute_leader: "Thistle" }, { session_id: "q", muted: true }, { session_id: "a" }];

test("muted only when the record says so, and never the one he is in", () => {
  assert.equal(isMuted(rows[0]), true);
  assert.equal(isMuted({ muted: "yes" }), false);
  assert.equal(mutedAway("m", rows, ""), true);
  assert.equal(mutedAway("m", rows, "m"), false);
  assert.equal(mutedAway("a", rows, ""), false);
});

test("quiet unless a hard block is let through", () => {
  assert.equal(quietNow("m", { rows }), true);
  assert.equal(quietNow("m", { rows, attn: [{ sid: "m", hard_block: false }] }), true);
  assert.equal(quietNow("m", { rows, attn: [{ sid: "m", hard_block: true }] }), false);
  assert.equal(quietNow("m", { rows, activeId: "m" }), false);
});

test("no bubble or voice for a muted ask; a hard block stays", () => {
  const items = [{ id: "A-1", sid: "m" }, { id: "A-2", sid: "m", hard_block: true }, { id: "A-3", sid: "a" }];
  assert.deepEqual(attnAudible(items, rows, "").map((x) => x.id), ["A-2", "A-3"]);
  assert.deepEqual(attnAudible(items, rows, "m").map((x) => x.id), ["A-1", "A-2", "A-3"]);
});

test("never pulled over by a muted session below priority 3", () => {
  assert.equal(alertAudible({ source: "m", priority: 2 }, rows, ""), false);
  assert.equal(alertAudible({ source: "m", priority: 3 }, rows, ""), true);
  assert.equal(alertAudible({ source: "a", priority: 2 }, rows, ""), true);
});

test("row word and sheet words", () => {
  assert.equal(rowWordOf({ sid: "m", kind: "ask" }, "muted"), "needs you (muted)");
  assert.equal(rowWordOf({ sid: "m", kind: "reply" }, "muted"), "reply for you (muted)");
  assert.equal(rowWordOf({ sid: "a", kind: "ask" }, "group"), "needs you (left out)");
  assert.equal(outOfLine({ sid: "a" }), "");
  assert.equal(muteLabel(rows[0]), "Unmute");
  assert.equal(muteLabel(rows[2]), "Mute");
  assert.match(muteNote(rows[0]), /through Thistle/);
  assert.match(muteNote(rows[1]), /quietly on its row/);
});
