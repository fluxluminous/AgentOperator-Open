// Dec 16, 2026: the blocked cue in One. While he is in One, one soft bell (the Flow bell) when an agent
// he spoke with in the last two hours is fully stopped on him (a permission or menu card, or
// blocked_on_owner), once per agent per block, after the bell's minute of silence, never while muted.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { blockedCue, BLOCKED_RECENT_MS } from "../flow.js";

const NOW = 10_000_000_000;
const spoke = (m) => (sid) => m[sid] || 0;
const recent = spoke({ a: NOW - 60_000, b: NOW - 60_000, old: NOW - BLOCKED_RECENT_MS - 1 });

test("a recent agent's permission card rings once, at a quiet moment", () => {
  const q = [{ sid: "a", kind: "prompt", key: "prompt:a:1" }];
  let st = blockedCue(null, [], { spokeAt: recent, now: NOW }).cued;
  let r = blockedCue(st, q, { spokeAt: recent, now: NOW, quiet: false });
  assert.deepEqual(r.ring, []);
  r = blockedCue(r.cued, q, { spokeAt: recent, now: NOW, quiet: true });
  assert.deepEqual(r.ring.map((x) => x.sid), ["a"]);
  r = blockedCue(r.cued, q, { spokeAt: recent, now: NOW, quiet: true });
  assert.deepEqual(r.ring, [], "once per block");
});

test("a new block of the same agent rings again; a hard block (blocked_on_owner) rings", () => {
  let st = blockedCue(null, [], { spokeAt: recent, now: NOW }).cued;
  let r = blockedCue(st, [{ sid: "a", kind: "prompt", key: "prompt:a:1" }], { spokeAt: recent, now: NOW });
  r = blockedCue(r.cued, [], { spokeAt: recent, now: NOW });
  r = blockedCue(r.cued, [{ sid: "a", kind: "prompt", key: "prompt:a:2" }], { spokeAt: recent, now: NOW });
  assert.equal(r.ring.length, 1);
  r = blockedCue(r.cued, [{ sid: "b", kind: "block", key: "ask:9" }], { spokeAt: recent, now: NOW });
  assert.deepEqual(r.ring.map((x) => x.sid), ["b"]);
});

test("never for questions or news, the agent on screen, or an agent not spoken with in two hours", () => {
  const st = blockedCue(null, [], { now: NOW }).cued;
  const q = [{ sid: "a", kind: "ask", key: "ask:1" }, { sid: "b", kind: "unseen", key: "u" }, { sid: "a", kind: "reply", key: "r" },
    { sid: "me", kind: "prompt", key: "prompt:me:1" }, { sid: "old", kind: "prompt", key: "prompt:old:1" }, { sid: "never", kind: "block", key: "ask:2" }];
  assert.deepEqual(blockedCue(st, q, { activeId: "me", spokeAt: spoke({ me: NOW, a: NOW, b: NOW, old: NOW - BLOCKED_RECENT_MS - 1 }), now: NOW }).ring, []);
});

test("the first look only learns: a block already waiting when he comes to One does not ring", () => {
  const q = [{ sid: "a", kind: "prompt", key: "prompt:a:1" }];
  const r0 = blockedCue(null, q, { spokeAt: recent, now: NOW });
  assert.deepEqual(r0.ring, []);
  assert.deepEqual(blockedCue(r0.cued, q, { spokeAt: recent, now: NOW }).ring, []);
});

test("app.js rings the Flow bell for it only in One, after the bell's quiet and never muted", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  // Dec 17 (L-299): who may ring is the interrupt rule (interrupt.js), not "spoke with in two hours".
  assert.match(src, /flowBlockedCue\(one \? flowSt\.blockCued : null, all, \{ activeId: me, spokeAt: \(sid\) => \(mayInterruptSid\(sid\)\.ok \? Date\.now\(\) : 0\), quiet: quiet && !mutedBlocks\(state\.talkMuted\) \}\)/);
  assert.match(src, /const ring = b\.ring\.filter\(\(sid\) => mayInterruptSid\(sid\)\.ok\)/, "the Flow bell: the same rule");
  assert.match(src, /flowBell\(bc\.ring\.map/);
  assert.match(src, /if \(inFlow\(\)\) d = flowTick\(q, f, d, q0\);/);
});
