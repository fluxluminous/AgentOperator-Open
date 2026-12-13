import assert from "node:assert/strict";
import * as tt from "../taptoggle.js";
const { idlePressPlan, UNHEARD_RUN_MAX } = tt;

// A tap on a reply's text plays nothing (Casey, 2026-12-06): the text-tap rules are gone.
for (const k of ["isQuickTap", "isSecondTap", "textTapAction", "NOT_A_TEXT_TAP"]) assert.equal(tt[k], undefined, k);

// A single press with nothing speaking and nothing paused: the latest message (2026-11-30).
{
  const me = { mine: true };
  const heard = { unheard: false };
  const fresh = { unheard: true };
  const bg = { unheard: false, quiet: true };
  const plan = (items) => idlePressPlan(items);
  assert.equal(plan([]), null, "an empty transcript: none (the thud)");
  assert.equal(plan([me, me]), null, "only his messages: none (the thud)");
  assert.deepEqual(plan([me, heard, me, heard]), { kind: "latest", indices: [3], skipped: 0 }, "all heard: the newest reply again");
  assert.deepEqual(plan([heard, me, heard, heard]), { kind: "latest", indices: [3], skipped: 0 }, "the newest, not the topmost");
  assert.deepEqual(plan([me, fresh]), { kind: "unheard", indices: [1], skipped: 0 }, "one unheard reply: it");
  assert.deepEqual(plan([me, heard, fresh, fresh]), { kind: "unheard", indices: [2, 3], skipped: 0 }, "unheard ones after the last heard: in order, oldest first");
  assert.deepEqual(plan([fresh, me, fresh]), { kind: "unheard", indices: [2], skipped: 0 }, "an unheard reply before his last message is not in the run");
  assert.deepEqual(plan([me, fresh, heard]), { kind: "latest", indices: [2], skipped: 0 }, "the newest was heard: only it, again (an older unheard one stays for its own play)");
  assert.deepEqual(plan([me, fresh, bg, fresh]), { kind: "unheard", indices: [1, 3], skipped: 0 }, "a folded background reply between them: left out, the run goes on");
  assert.deepEqual(plan([me, heard, bg]), { kind: "latest", indices: [1], skipped: 0 }, "a folded background reply is never the latest while a real one exists");
  assert.deepEqual(plan([me, bg, bg]), { kind: "latest", indices: [2], skipped: 0 }, "only background replies: the newest of them");
  const many = [me, ...Array.from({ length: UNHEARD_RUN_MAX + 3 }, () => fresh)];
  const r = plan(many);
  assert.equal(r.kind, "unheard");
  assert.equal(r.indices.length, UNHEARD_RUN_MAX, "capped");
  assert.equal(r.indices.at(-1), many.length - 1, "the newest ones, ending on the latest");
  assert.equal(r.skipped, 3, "the cap says how many it left out");
  // A cut reply (begun, not heard to the end) with a newer one after it (Casey, Dec 5: [the owner's words, omitted]
  // ): the newer plays, the cut one is left (Previous, a tap).
  const cut = { unheard: true, started: true, turn: "r1" };
  const r2 = { unheard: true, turn: "r2" };
  assert.deepEqual(plan([me, cut, r2]), { kind: "unheard", indices: [2], skipped: 0 }, "cut R1 and new R2: R2");
  assert.deepEqual(plan([me, fresh, fresh]), { kind: "unheard", indices: [1, 2], skipped: 0 }, "two never begun: oldest first, unchanged");
  assert.deepEqual(plan([me, cut]), { kind: "unheard", indices: [1], skipped: 0 }, "cut R1 alone: it plays (resume where it stopped)");
  assert.deepEqual(plan([me, fresh, cut, r2]), { kind: "unheard", indices: [1, 3], skipped: 0 }, "one never begun before the cut one: still heard, oldest first");
  assert.deepEqual(plan([me, cut, { unheard: true, turn: "r1" }]), { kind: "unheard", indices: [1, 2], skipped: 0 }, "a later bubble of the same turn is its own rest, not newer");
  assert.deepEqual(plan([me, cut, { unheard: true, started: true, turn: "r2" }]), { kind: "unheard", indices: [2], skipped: 0 }, "two cut: the newer one");
  assert.deepEqual(plan([me, cut, heard]), { kind: "latest", indices: [2], skipped: 0 }, "the newer one already heard: as before");
}

console.log("taptoggle: ok");
