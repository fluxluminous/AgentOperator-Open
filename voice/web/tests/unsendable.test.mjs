// ZESTFX, Dec 13, 9:30 AM: a session the bridge does not know is no Lightning round stop.
import test from "node:test";
import assert from "node:assert/strict";
import { makeUnsendable, unknownSession, refusedUnknown, unsendableLine, UNSENDABLE_MS } from "../unsendable.js";

test("only a 404 unknown session counts", () => {
  assert.equal(unknownSession(404, "POST api/sessions/x/attach failed (404): unknown session 8b0351a6"), true);
  assert.equal(unknownSession(404, "not found"), false);
  assert.equal(unknownSession(409, "unknown session"), false);
  assert.equal(refusedUnknown({ code: "refused", reason: "unknown session 8b0351a6" }), true);
  assert.equal(refusedUnknown({ code: "gone", reason: "unknown session" }), false);
  assert.equal(refusedUnknown(null), false);
});

test("marked, told once, lapses, cleared", () => {
  let t = 1000;
  const u = makeUnsendable({ now: () => t });
  assert.equal(u.has("a"), false);
  assert.equal(u.mark("a"), true);
  assert.equal(u.mark("a"), false, "marked again: not new");
  assert.equal(u.has("a"), true);
  assert.equal(u.tell("a"), true);
  assert.equal(u.tell("a"), false, "told once");
  u.mark("a");
  assert.equal(u.tell("a"), false, "a second failure in the same spell is not told again");
  t += UNSENDABLE_MS + 1;
  assert.equal(u.has("a"), false, "lapses: the round tries it again");
  u.mark("b");
  u.clear("b");
  assert.equal(u.has("b"), false);
  assert.equal(u.mark(""), false);
});

test("the line is plain: no ids, no Sessions errand", () => {
  for (const l of [unsendableLine("ZESTFX"), unsendableLine("ZESTFX", { lost: true })]) {
    assert.match(l, /ZESTFX can't be reached right now/);
    assert.doesNotMatch(l, /session|Mac|Open/);
  }
});
