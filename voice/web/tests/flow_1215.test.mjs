// Flow, the default behaviour (flow.js, Dec 15, 2026): the tap cycle, the wall, the ready order, the
// bell once per agent, the one-minute carry and its holds, the 30 minute fallback of a narrowing.
import test from "node:test";
import assert from "node:assert/strict";
import { nextFace, faceOf, wall, order, bells, carry, narrowed, narrowExpired, iconOf, renderBell, CARRY_MS, NARROW_IDLE_MS, CARRY_OVER, swipeSkips, swipeBackTrail, BOLT_D, WAVE_D, ONE_D, faceTap, settled, BOLT_SETTLE_MS } from "../flow.js";
import { backFrom, trailAdd } from "../rapidfire.js";
import { encodePick, ALL as PICK_ALL } from "../roundpick.js";

const T = new Date(2026, 11, 15, 12).getTime();
const it = (sid, extra = {}) => ({ sid, kind: "reply", key: `r:${sid}`, keys: [`r:${sid}`], at: T, needs: true, ...extra });

test("a tap cycles Flow, Lightning round, One, then Flow", () => {
  assert.equal(nextFace("flow"), "lightning");
  assert.equal(nextFace("lightning"), "one");
  assert.equal(nextFace("one"), "flow");
  assert.equal(nextFace("anything"), "lightning"); // unknown reads as Flow
  assert.equal(faceOf({ round: true, face: "one" }), "lightning"); // a running round is the bolt
  assert.equal(faceOf({ round: false, face: "one" }), "one");
  assert.equal(faceOf({}), "flow");
  assert.equal(iconOf("flow"), WAVE_D);
  assert.equal(iconOf("lightning"), BOLT_D);
  assert.equal(iconOf("one"), ONE_D);
});

test("the wall: only picked agents ring or pull him; One is the agent on screen only", () => {
  const q = [it("a"), it("b", { kind: "block" }), it("c")];
  assert.deepEqual(wall(q, {}).map((c) => c.sid), ["a", "b", "c"]);
  assert.deepEqual(wall(q, { has: (sid) => sid === "c" }).map((c) => c.sid), ["c"]); // b is blocked on him, still outside
  assert.deepEqual(wall(q, { face: "one", activeId: "a" }).map((c) => c.sid), ["a"]);
  assert.deepEqual(wall(q, { face: "one", activeId: "z" }), []);
});

test("ready order: stopped on him before news, then longest waiting first", () => {
  const q = [it("news1", { kind: "unseen", needs: false, at: T - 9000 }), it("young", { at: T - 1000 }), it("old", { at: T - 5000 }), it("blocked", { kind: "block", needs: false, at: T - 2000 }), it("nodate", { at: 0 })];
  assert.deepEqual(order(q).map((c) => c.sid), ["old", "blocked", "young", "nodate", "news1"]);
});

test("the bell rings once per agent that becomes ready, only while he is busy, never on first look", () => {
  let st = bells({}, [it("a")], "me", { busy: true });
  assert.deepEqual(st.ring, []); // the page just opened: what already waited does not ring
  st = bells(st, [it("a"), it("b")], "me", { busy: true });
  assert.deepEqual(st.ring, ["b"]);
  st = bells(st, [it("a"), it("b")], "me", { busy: true });
  assert.deepEqual(st.ring, []); // never repeated
  st = bells(st, [it("a"), it("b"), it("b", { key: "q:b", keys: ["q:b"] })], "me", { busy: true });
  assert.deepEqual(st.ring, []); // already ready: a second item does not ring again
  st = bells(st, [it("a")], "me", { busy: true }); // b flickers out
  st = bells(st, [it("a"), it("b")], "me", { busy: true });
  assert.deepEqual(st.ring, []); // and back with nothing new: no ring
  st = bells(st, [it("a"), it("c")], "me", { busy: false });
  assert.deepEqual(st.ring, []); // idle: carried over instead of a bell
  assert.deepEqual(st.fresh, ["c"]);
  st = bells(st, [it("me", { key: "n:me", keys: ["n:me"] }), it("a"), it("c")], "me", { busy: true });
  assert.deepEqual(st.ring, []); // the agent he is at never rings
});

test("the carry: one minute of silence with nothing playing, held while he talks or audio plays", () => {
  let s = null;
  let r;
  let now = T;
  const step = (f, ms = 1000) => ((now += ms), (r = carry(s, { to: "b", ...f }, now)), (s = r.st), r);
  step({}, 0);
  for (let i = 0; i < 30; i++) step({});
  assert.equal(r.go, false);
  for (let i = 0; i < 40; i++) step({ talking: true }); // he talks: the minute holds
  assert.equal(r.why, "held");
  for (let i = 0; i < 40; i++) step({ playing: true }); // a reply plays: holds
  assert.equal(r.go, false);
  assert.equal(s.quietMs, 30000);
  for (let i = 0; i < 29; i++) step({});
  assert.equal(r.go, false);
  step({});
  assert.equal(r.go, true);
  assert.equal(r.why, "minute");
  assert.ok(s.quietMs >= CARRY_MS);
});

test("the carry: a hidden gap does not count; fully idle goes at once; nobody ready resets", () => {
  let r = carry(null, { to: "b" }, T);
  r = carry(r.st, { to: "b" }, T + 10 * 60 * 1000);
  assert.equal(r.st.quietMs, 2000);
  assert.equal(r.go, false);
  assert.deepEqual(carry(r.st, { to: "b", idle: true }, T + 10 * 60 * 1000 + 100).go, true);
  assert.equal(carry(r.st, { to: "" }, T).st, null);
  assert.equal(carry(null, { to: "b", idle: true, playing: true }, T).go, false); // never over a sound
  assert.ok(CARRY_OVER.has("waiting-answer") && !CARRY_OVER.has("first-action") && !CARRY_OVER.has("hidden"));
});

test("a narrowing falls back to Flow with everyone after 30 minutes without his action", () => {
  assert.equal(NARROW_IDLE_MS, 30 * 60 * 1000);
  assert.equal(narrowed({ face: "one" }), true);
  assert.equal(narrowed({ face: "flow", mode: "only", in: 3, of: 8 }), true);
  assert.equal(narrowed({ face: "flow", mode: "only", in: 8, of: 8 }), false);
  assert.equal(narrowed({ face: "flow", mode: "all", in: 8, of: 8 }), false);
  assert.equal(narrowExpired(T, T + NARROW_IDLE_MS - 1), false);
  assert.equal(narrowExpired(T, T + NARROW_IDLE_MS), true);
  assert.equal(narrowExpired(T + 20 * 60 * 1000, T + NARROW_IDLE_MS), false); // activity restarts the 30 minutes
});

test("the bell is short, soft and never clips", () => {
  const b = renderBell(22050);
  assert.ok(b.samples.length / b.rate <= 0.85);
  let peak = 0;
  for (const v of b.samples) peak = Math.max(peak, Math.abs(v));
  assert.ok(peak > 0.2 && peak <= 0.2501);
  assert.ok(Math.abs(b.samples[b.samples.length - 1]) < 0.01); // dies away, no click at the end
});

test("a swipe forward keeps its meaning in Flow and One: the next agent in his sorted list", () => {
  assert.equal(swipeSkips({ round: false, on: true }), false); // Flow (and One): the hand swipe, ready or not
  assert.equal(swipeSkips({ round: false, on: false }), false); // Flow turned off: as before
  assert.equal(swipeSkips({ round: true, on: true }), true); // a Lightning round: its skip and back, unchanged
});

// Flow's swipe back read the sorted list
// (the neighbour above), not his trail. Sorted A, B, C; he spoke with C, Flow carried him to B.
test("swipe back goes to the agent he just spoke with, in Flow and in Lightning round", () => {
  const sorted = ["A", "B", "C"];
  let trail = [];
  for (const sid of ["A", "C", "B"]) trail = trailAdd(trail, sid); // his switch to C, then a carry to B
  const listPrev = sorted[sorted.indexOf("B") - 1];
  assert.equal(listPrev, "A"); // what Flow's swipe back went to before the fix
  for (const mode of [{ round: false, on: true }, { round: true, on: true }]) {
    assert.equal(swipeBackTrail(mode), true);
    assert.equal(backFrom(trail, "B").to, "C");
  }
  assert.equal(swipeBackTrail({ round: false, on: false }), false); // off: the sorted list, as before
  // Back, then back again: the one before that (the trail ends at the one he is on).
  const b = backFrom(trail, "B");
  assert.equal(backFrom(b.trail, "C").to, "A");
});

test("passing over the bolt starts no round; resting on it starts one, once", () => {
  assert.equal(BOLT_SETTLE_MS, 3000);
  // Flow, a tap: the bolt shows at once, settling, no round yet
  let t = faceTap({ face: "one", home: "flow", arrivedAt: T - 1000 }, T); // a quick tap in One reached from Flow (the Dec 16 fix)
  assert.equal(t.to, "lightning");
  assert.equal(t.settleAt, T);
  assert.equal(faceOf({ face: "flow", settling: true }), "lightning"); // the bolt face (unlit: no round)
  // a second tap inside the settle time: One (always, since the Dec 16 fix), nothing settling, so no round ever starts
  const t2 = faceTap({ face: "flow", settleAt: t.settleAt, arrivedAt: t.arrivedAt }, T + 1200);
  assert.equal(t2.to, "one");
  assert.equal(t2.settleAt, 0);
  assert.equal(t2.passed, true);
  assert.equal(settled(t2.settleAt, T + 10 * 1000), false);
  // rested on it: settled once the time has passed, not before
  assert.equal(settled(t.settleAt, T + BOLT_SETTLE_MS - 1), false);
  assert.equal(settled(t.settleAt, T + BOLT_SETTLE_MS), true);
  let starts = 0;
  let at = t.settleAt;
  for (let now = T; now <= T + 6000; now += 250) if (settled(at, now)) (starts++, (at = 0)); // the app clears it on start
  assert.equal(starts, 1);
  // a running round, a tap: One, as before (the round ends as any round ends)
  assert.equal(faceTap({ round: true, face: "flow" }, T).to, "one"); // since Dec 16 a side step that pauses it (flow_1216)
  assert.equal(faceTap({ face: "one" }, T).to, "flow");
  // the 30 minute fallback and the wall are untouched
  assert.equal(NARROW_IDLE_MS, 30 * 60 * 1000);
  assert.deepEqual(wall([it("a"), it("b")], { face: "one", activeId: "a" }).map((c) => c.sid), ["a"]);
});

test("nothing sits beside the button: the narrowing is the pill under it, everyone is in the picker", async () => {
  const { readFile } = await import("node:fs/promises");
  const html = await readFile(new URL("../index.html", import.meta.url), "utf8");
  const css = await readFile(new URL("../styles.css", import.meta.url), "utf8");
  // the button is followed directly by the mirror button, as before Flow (no chip, no text that comes and goes)
  assert.match(html, /<button id="rapidFireBtn"[^\n]*<\/button>\n\s*<button id="mirrorBtn"/);
  assert.doesNotMatch(html + css, /flowChip|flow-chip/);
  assert.match(html, /id="roundPickEveryone"[^>]*>Everyone</);
  // the three faces share one box: one svg size, no face-specific width
  assert.doesNotMatch(css, /rapid-btn\[data-face[^{]*\{[^}]*[{;]\s*(width|height|margin|padding|font-size)\s*:/);
  for (const d of [BOLT_D, WAVE_D, ONE_D]) assert.equal(typeof d, "string");
});

test("the bell waits for quiet: never over playback or his voice, then once", () => {
  const first = bells({}, [], "me");
  // ready during playback: no bell until quiet, then one
  let st = bells(first, [it("a")], "me", { busy: true, quiet: false });
  assert.deepEqual(st.ring, []);
  st = bells(st, [it("a")], "me", { busy: true, quiet: false });
  assert.deepEqual(st.ring, []);
  st = bells(st, [it("a")], "me", { busy: true, quiet: true });
  assert.deepEqual(st.ring, ["a"]);
  st = bells(st, [it("a")], "me", { busy: true, quiet: true });
  assert.deepEqual(st.ring, []); // once
  // ready while he speaks: two agents, one ring for both at the first quiet moment
  st = bells(st, [it("a"), it("b")], "me", { busy: true, quiet: false });
  st = bells(st, [it("a"), it("b"), it("c")], "me", { busy: true, quiet: false });
  assert.deepEqual(st.ring, []);
  st = bells(st, [it("a"), it("b"), it("c")], "me", { busy: true, quiet: true });
  assert.deepEqual(st.ring, ["b", "c"]);
  // ready when quiet: the bell at once
  st = bells(st, [it("a"), it("b"), it("c"), it("d")], "me", { busy: true, quiet: true });
  assert.deepEqual(st.ring, ["d"]);
  // reached before quiet: no bell for it
  st = bells(st, [it("e")], "me", { busy: true, quiet: false });
  st = bells(st, [it("e")], "e", { busy: true, quiet: false });
  st = bells(st, [it("e")], "me", { busy: true, quiet: true });
  assert.deepEqual(st.ring, []);
  // gone from the queue before quiet: no bell either
  st = bells(st, [it("f")], "me", { busy: true, quiet: false });
  st = bells(st, [], "me", { busy: true, quiet: true });
  assert.deepEqual(st.ring, []);
});

test("every agent selected is not narrowed: no count, no wall, nothing to fall back from", () => {
  const all = ["a", "b", "c"];
  assert.equal(encodePick(all, all), PICK_ALL); // picked one by one or through Everyone
  assert.equal(narrowed({ face: "flow", mode: "all", in: 3, of: 3 }), false);
  assert.equal(narrowed({ face: "flow", mode: "only", in: 3, of: 3 }), false);
  assert.equal(narrowed({ face: "flow", mode: "only", in: 2, of: 3 }), true);
  assert.deepEqual(wall([it("a"), it("b"), it("c")], { face: "flow", activeId: "a", has: null }).map((c) => c.sid), ["a", "b", "c"]);
});
