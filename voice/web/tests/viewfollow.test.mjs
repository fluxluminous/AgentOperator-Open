import assert from "node:assert/strict";
import { decide, isManualScroll, scrollTarget, holdMsFrom, bandTarget, bandFollower, moveMs, ease, clampReturnSec, HOLD_MS, HOLD_KEY, RETURN_KEY, WHEEL_MS, MOMENTUM_GAP_MS, BAND_TOP, BAND_BOTTOM, FOLLOW_STEP_PX, FAR_SCREENS } from "../viewfollow.js";

let n = 0;
const test = (name, fn) => (fn(), n++, console.log(`ok - ${name}`));

// A fake clock: every decision takes `now` as an input.
const clock = { t: 100000 };
const at = (s = {}) => decide({ now: clock.t, holdMs: HOLD_MS, manualAt: 0, ...s });

test("the spoken reply wins over everything but a hold, with or without a highlight", () => {
  assert.equal(at({ speaking: true, mark: true, dictating: true, due: true, pinned: true }).go, "speaking");
  // Between two sentences, or a sentence with no highlight: still the follower's (which does
  // nothing), never the bottom (that was the page-sized jump).
  assert.equal(at({ speaking: true, mark: false, pinned: true, due: true }).go, "speaking");
});
test("dictating or just sent: the bottom", () => {
  assert.equal(at({ dictating: true }).go, "bottom");
  assert.equal(at({ due: true }).go, "bottom");
});
test("nothing spoken: stay at the bottom if the view sat there, else do not move", () => {
  assert.equal(at({ pinned: true }).go, "bottom");
  const d = at({});
  assert.equal(d.go, "leave");
  assert.equal(d.why, "idle");
});
test("his scroll holds the view for HOLD_MS, then a spoken reply comes back", () => {
  const manualAt = clock.t;
  clock.t += 5000;
  let d = at({ manualAt, speaking: true, mark: true });
  assert.deepEqual([d.go, d.held, d.left], ["leave", true, HOLD_MS - 5000]);
  clock.t += HOLD_MS - 5000 - 1;
  assert.equal(at({ manualAt, due: true }).go, "leave");
  clock.t += 1;
  d = at({ manualAt, speaking: true, mark: true });
  assert.deepEqual([d.go, d.held, d.ended], ["speaking", false, true]);
  assert.equal(at({ manualAt, dictating: true }).go, "bottom");
  assert.equal(at({ manualAt }).go, "leave"); // ran out with nothing happening: stays, no yank
});
test("a gesture under way never scrolls, held or not", () => {
  assert.equal(at({ gesture: true, speaking: true, mark: true }).go, "leave");
  assert.equal(at({ gesture: true, dictating: true }).go, "leave");
});
test("a selection or an open sheet extends the hold until it ends", () => {
  const manualAt = clock.t - HOLD_MS - 30000;
  let d = at({ manualAt, extend: true, speaking: true, mark: true });
  assert.deepEqual([d.go, d.held, d.why], ["leave", true, "extended"]);
  d = at({ manualAt, extend: false, speaking: true, mark: true });
  assert.equal(d.go, "speaking");
  // Without a hold, a sheet alone does not stop following (nothing of the user's to protect).
  assert.equal(at({ extend: true, due: true }).go, "bottom");
});
test("the hold length: the Reading along setting (20 s default), a test override in ms", () => {
  const st = (o) => ({ getItem: (k) => (k in o ? o[k] : null) });
  assert.equal(holdMsFrom(null), HOLD_MS);
  assert.equal(HOLD_MS, 20000);
  assert.equal(holdMsFrom(st({ [HOLD_KEY]: "1500" })), 1500);
  assert.equal(holdMsFrom(st({ ["fleetvoice." + RETURN_KEY]: "30" })), 30000);
  assert.equal(holdMsFrom(st({ ["fleetvoice." + RETURN_KEY]: "1" })), 3000, "clamped");
  assert.equal(holdMsFrom(st({ ["fleetvoice." + RETURN_KEY]: "nonsense" })), HOLD_MS);
  assert.equal(holdMsFrom({ getItem: () => { throw new Error("private mode"); } }), HOLD_MS);
  assert.equal(clampReturnSec("x"), 20);
  assert.equal(clampReturnSec(500), 120);
  const manualAt = clock.t;
  clock.t += 1600;
  assert.equal(decide({ now: clock.t, holdMs: 1500, manualAt, due: true }).go, "bottom");
});

test("manual: a finger down, the scrollbar held, a wheel or paging key just now", () => {
  const now = clock.t;
  assert.equal(isManualScroll({ now, touching: true, progUntil: now + 500 }), true);
  assert.equal(isManualScroll({ now, scrollbar: true }), true);
  assert.equal(isManualScroll({ now, wheelAt: now - WHEEL_MS + 1 }), true);
  assert.equal(isManualScroll({ now, wheelAt: now - WHEEL_MS - 1 }), false);
});
test("not manual: our own scrolls, layout shifts, the keyboard (no gesture at all)", () => {
  const now = clock.t;
  assert.equal(isManualScroll({ now }), false);
  assert.equal(isManualScroll({ now, progUntil: now + 300, progAt: now - 10 }), false);
});
test("iOS momentum after a flick is his until it settles; a scroll of ours ends it", () => {
  const end = clock.t;
  assert.equal(isManualScroll({ now: end + 50, touchEndAt: end }), true);
  assert.equal(isManualScroll({ now: end + 900, touchEndAt: end, lastManualAt: end + 850 }), true);
  assert.equal(isManualScroll({ now: end + 900, touchEndAt: end, lastManualAt: end + 600 }), false); // settled
  assert.equal(isManualScroll({ now: end + 60, touchEndAt: end, progAt: end + 40, progUntil: end + 940 }), false);
  assert.equal(isManualScroll({ now: end + 1000, touchEndAt: end, progAt: end + 40, progUntil: end + 940 }), false);
});

const geo = (o = {}) => ({ scrollTop: 1000, max: 3000, top: 112, bottom: 788, ...o });
test("bottom: jump while following, glide on a return, never when already there", () => {
  assert.deepEqual(scrollTarget("bottom", geo()), { top: 3000, behavior: "instant" });
  assert.deepEqual(scrollTarget("bottom", geo({ glide: true })), { top: 3000, behavior: "smooth" });
  assert.deepEqual(scrollTarget("bottom", geo({ glide: true, reduce: true })), { top: 3000, behavior: "instant" });
  assert.equal(scrollTarget("bottom", geo({ scrollTop: 3000 })), null);
  assert.equal(scrollTarget("leave", geo()), null);
});

// ---------- the spoken sentence kept in a band (fake clock, simulated page) ----------
const AREA = { top: 100, bottom: 900 }; // h 800: band 300 to 580
const LO = AREA.top + BAND_TOP * 800;
const HI = AREA.top + BAND_BOTTOM * 800;
test("band target: inside, no move; out, the smallest move back; clamped at the edges", () => {
  const m = (top, h = 40) => ({ top, bottom: top + h, height: h });
  assert.equal(bandTarget({ scrollTop: 1000, max: 9000, ...AREA, mark: m(400) }), 1000, "inside: nothing");
  assert.equal(bandTarget({ scrollTop: 1000, max: 9000, ...AREA, mark: m(LO) }), 1000, "at the top edge: nothing");
  assert.equal(bandTarget({ scrollTop: 1000, max: 9000, ...AREA, mark: m(HI - 40) }), 1000, "at the bottom edge: nothing");
  assert.equal(bandTarget({ scrollTop: 1000, max: 9000, ...AREA, mark: m(HI - 30) }), 1010, "10 px below: 10 px");
  assert.equal(bandTarget({ scrollTop: 1000, max: 9000, ...AREA, mark: m(LO - 25) }), 975, "25 px above: 25 px up");
  assert.equal(bandTarget({ scrollTop: 1000, max: 9000, ...AREA, mark: m(1500) }), 1000 + 1540 - HI, "far below: bottom edge of the band");
  assert.equal(bandTarget({ scrollTop: 1000, max: 9000, ...AREA, mark: m(HI - 20, 400) }), 1000 + (HI - 20) - LO, "taller than the band: its top at the band's top");
  assert.equal(bandTarget({ scrollTop: 10, max: 9000, ...AREA, mark: m(150) }), 0, "the very top");
  assert.equal(bandTarget({ scrollTop: 1000, max: 1005, ...AREA, mark: m(HI + 100) }), 1005, "the very bottom");
});

/** A page: the sentence at content y markY (height mh); run the follower frame by frame. */
function sim({ markY = 1000, mh = 40, s = 0, max = 20000, reduce = false, chase = false } = {}) {
  const f = bandFollower();
  const page = { s, markY, mh, max, key: "a", t: 0, tops: [s], glide: false, chase };
  page.frame = (dtMs = 16.67) => {
    page.t += dtMs;
    const mt = AREA.top + page.markY - page.s;
    const r = f.frame({ now: page.t, scrollTop: page.s, max: page.max, ...AREA, key: page.key, reduce, glide: page.glide, chase: page.chase,
      mark: page.key ? { top: mt, bottom: mt + page.mh, height: page.mh } : null });
    page.glide = false;
    if (r.top != null) page.s = Math.round(r.top * 3) / 3; // device pixels (DPR 3)
    page.tops.push(page.s);
    return r;
  };
  page.run = (ms, dt = 16.67) => { let r; for (let i = 0; i < ms / dt; i++) r = page.frame(dt); return r; };
  page.onScreen = () => AREA.top + page.markY - page.s;
  return page;
}
const steps = (tops) => tops.slice(1).map((v, i) => v - tops[i]);

test("reading down a reply: each next sentence is a small, smooth move, never more than needed", () => {
  // Sentences 28 px apart starting inside the band; the view moves only once one leaves it.
  const p = sim({ markY: 300, s: 0 });
  p.run(200);
  assert.equal(p.s, 0, "inside the band: no motion at all");
  for (let i = 1; i <= 30; i++) {
    p.markY = 300 + i * 28;
    p.key = `s${i}`;
    p.run(1500);
    const y = p.onScreen();
    assert.ok(y >= LO - 1 && y + p.mh <= HI + 1, `sentence ${i} in the band (${y})`);
  }
  const d = steps(p.tops);
  assert.ok(d.every((x) => x >= 0), "monotonic with the speech");
  assert.ok(Math.max(...d) <= FOLLOW_STEP_PX, `max step ${Math.max(...d)}`);
  assert.ok(Math.max(...d) <= 8, `micro: max step at 60 fps ${Math.max(...d).toFixed(2)} px`);
  // total motion equals what the sentences needed (no overshoot, no extra)
  assert.ok(Math.abs(p.s - (300 + 30 * 28 + 40 - (HI - AREA.top))) <= 1, `total ${p.s}`);
});

test("slow frames (headless under load): still capped per frame, still lands", () => {
  const p = sim({ markY: 500 });
  p.markY = 900; // 220 px below the band
  p.key = "b";
  p.run(3000, 120);
  const d = steps(p.tops);
  assert.ok(Math.max(...d.map(Math.abs)) <= FOLLOW_STEP_PX + 0.5, `cap ${Math.max(...d)}`);
  assert.ok(Math.abs(p.onScreen() + p.mh - HI) <= 1, `landed (${p.onScreen()})`);
});

test("no highlight (between two sentences, or not found): no move at all", () => {
  const p = sim({ markY: 3000 });
  p.key = null;
  p.run(1000);
  assert.equal(p.s, 0);
});

test("a longer follow move (under a screen): still capped per frame, eased, monotonic", () => {
  const p = sim({ markY: 1200 });
  p.run(3000);
  const want = 1200 + 40 - (HI - AREA.top);
  assert.ok(Math.abs(p.s - want) <= 1, `landed ${p.s} vs ${want}`);
  const d = steps(p.tops).filter((x) => x !== 0);
  assert.ok(d.every((x) => x > 0), "monotonic");
  assert.ok(Math.max(...d) <= FOLLOW_STEP_PX + 0.5, `cap ${Math.max(...d)}`);
  assert.ok(d[0] < 5 && d[d.length - 1] < 5, `eased in and out (${d[0].toFixed(1)}, ${d[d.length - 1].toFixed(1)})`);
});

test("his return, or a sentence over a screen away (a catch-up): a glide, eased, monotonic, at most 1.2 s, never instant", () => {
  const p = sim({ markY: 6000 }); // no glide flag: far is enough
  p.run(1400);
  const want = 6000 + 40 - (HI - AREA.top);
  assert.ok(Math.abs(p.s - want) <= 1, `landed ${p.s} vs ${want}`);
  const d = steps(p.tops).filter((x) => x !== 0);
  assert.ok(d.every((x) => x > 0), "monotonic");
  assert.ok(d.length >= 40, `spread over frames (${d.length})`);
  assert.ok(d[0] < 40 && d[d.length - 1] < 40, `eased in and out (${d[0].toFixed(1)}, ${d[d.length - 1].toFixed(1)})`);
});

test("the next sentence mid-glide: the same glide lands there, no restart from rest", () => {
  const p = sim({ markY: 6000 });
  p.run(400);
  p.markY += 40;
  p.key = "next";
  p.run(900);
  const d = steps(p.tops).filter((x, i, a) => i > 0 && i < a.length - 1 && x !== 0);
  assert.ok(d.every((x) => x > 0), "monotonic");
  assert.ok(Math.abs(p.onScreen() + p.mh - HI) <= 1, "landed in the band");
  const mid = steps(p.tops).slice(20, 30);
  assert.ok(mid.every((x) => x > 5), `still moving at speed where it retargeted (${mid.map((x) => x.toFixed(0))})`);
});

test("content above changes (a re-render, an image): the sentence stays still on screen, same frame", () => {
  const p = sim({ markY: 500 });
  p.run(600);
  const y0 = p.onScreen();
  p.markY += 120; // the bubble above grew by 120 px
  p.frame();
  assert.equal(p.onScreen(), y0);
  p.run(500);
  assert.equal(p.onScreen(), y0, "and nothing else moves");
});

test("a re-render that drops the highlight for a frame and places it again lower: still held still", () => {
  const p = sim({ markY: 500 });
  p.run(600);
  const y0 = p.onScreen();
  const key = p.key;
  p.key = null; // unwrapped by the re-render
  p.frame();
  p.markY += 69; // placed again, the content above it grew
  p.key = key;
  p.frame();
  assert.equal(p.onScreen(), y0);
});

// Scrubbing: the sentence changes many times a second, both ways.
const scrubSim = (p, from, to, perSentence = 50, frames = 3) => {
  for (let i = from; i !== to; i += Math.sign(to - from)) {
    p.markY = 400 + i * perSentence;
    p.key = `s${i}`;
    for (let k = 0; k < frames; k++) p.frame();
    const y = p.onScreen();
    assert.ok(y >= AREA.top - 1 && y + p.mh <= AREA.bottom + 1, `sentence ${i} on screen while scrubbing (${y.toFixed(0)})`);
  }
};
test("scrubbing: the view chases the sentence both ways, capped per frame, then settles in the band", () => {
  const p = sim({ markY: 400, chase: true });
  scrubSim(p, 0, 40); // 40 sentences ahead, one every 3 frames (about 20 a second)
  p.run(800);
  assert.ok(p.onScreen() >= LO - 1 && p.onScreen() + p.mh <= HI + 1, `ahead: settled in the band (${p.onScreen()})`);
  const down = p.s;
  scrubSim(p, 40, 0); // and back
  p.run(800);
  assert.ok(p.onScreen() >= LO - 1 && p.onScreen() + p.mh <= HI + 1, `back: settled in the band (${p.onScreen()})`);
  assert.ok(p.s < down - 1000, "it went up with him");
  const d = steps(p.tops);
  assert.ok(Math.max(...d.map(Math.abs)) <= FOLLOW_STEP_PX + 0.5, `cap ${Math.max(...d.map(Math.abs))}`);
  assert.ok(Math.max(...d.map(Math.abs)) > 5, "and it does move (not a crawl)");
});
test("scrubbing faster than the cap: never more than a screen behind", () => {
  const p = sim({ markY: 400, chase: true });
  for (let i = 1; i <= 60; i++) {
    p.markY = 400 + i * 120; // 120 px a frame, far over the cap
    p.key = `f${i}`;
    p.frame();
    assert.ok(p.onScreen() <= AREA.bottom + FAR_SCREENS * 800 + 1, `at most a screen behind (${p.onScreen()})`);
  }
});
test("a scrub that starts more than a screen away: one eased glide there first, then the chase", () => {
  const p = sim({ markY: 3000, chase: true });
  p.frame();
  const first = p.s;
  assert.ok(first < 40, `no page-sized first step (${first})`);
  p.run(1400);
  assert.ok(p.onScreen() >= LO - 1 && p.onScreen() + p.mh <= HI + 1, `landed in the band (${p.onScreen()})`);
  const d = steps(p.tops).filter((x) => x !== 0);
  assert.ok(d.every((x) => x > 0) && d.length >= 30, `eased over frames (${d.length})`);
  scrubSim(p, 52, 70); // then the chase follows the scrub
  const c = steps(p.tops.slice(-60));
  assert.ok(Math.max(...c.map(Math.abs)) <= FOLLOW_STEP_PX + 0.5);
});
test("scrubbing with Reduce Motion: straight to the band, no animation", () => {
  const p = sim({ markY: 400, chase: true, reduce: true });
  p.markY = 1400;
  p.key = "r";
  p.frame();
  assert.ok(Math.abs(p.onScreen() + p.mh - HI) <= 1);
});
test("the finger lifts mid-chase: the follow pace lands it, no jump", () => {
  const p = sim({ markY: 400, chase: true });
  scrubSim(p, 0, 20);
  p.chase = false;
  p.run(1500);
  assert.ok(p.onScreen() >= LO - 1 && p.onScreen() + p.mh <= HI + 1);
  assert.ok(Math.max(...steps(p.tops).map(Math.abs)) <= FOLLOW_STEP_PX + 0.5);
});

test("a return (end of his hold, Jump) glides even when near; Reduce Motion goes straight there", () => {
  const p = sim({ markY: 500, s: 0 });
  p.markY = 700;
  p.glide = true;
  p.run(1000);
  assert.ok(Math.abs(p.onScreen() + p.mh - HI) <= 1);
  const r = sim({ markY: 500, reduce: true });
  r.markY = 1500;
  r.key = "c";
  r.frame();
  assert.ok(Math.abs(r.onScreen() + r.mh - HI) <= 1, "one step");
});

// WebKit (Safari, the iOS shell) stores scrollTop as an integer and truncates a write: 100.7
// reads back 100 (measured in WebKit 18.2). The symptom: a fast jitter that made the whole
// message display look like it was vibrating. The follower used to write
// fractions, read the truncation as a layout shift and correct it, +1 -1 +1 every frame.
test("WebKit truncates scrollTop: no up-and-down, whole-pixel writes, at rest inside the band", () => {
  const f = bandFollower();
  let s = 0, now = 0, lastDir = 0, reversals = 0, writes = 0, frac = 0, restWrites = 0;
  for (let i = 0; i < 60 * 30; i++) {
    now += 16.67;
    const k = Math.floor(now / 3000); // a new sentence every 3 s, 60 px further down
    const y = 300 + k * 60;
    const r = f.frame({ now, scrollTop: s, max: 20000, ...AREA, key: k,
      mark: { top: AREA.top + y - s, bottom: AREA.top + y + 40 - s, height: 40 } });
    if (r.top == null) continue;
    writes++;
    if (r.top !== Math.trunc(r.top)) frac++;
    if (now % 3000 > 2000) restWrites++; // the last second of each sentence: it sits in the band
    const ns = Math.trunc(r.top);
    if (ns !== s) {
      const dir = Math.sign(ns - s);
      if (lastDir && dir !== lastDir) reversals++;
      lastDir = dir;
    }
    s = ns;
  }
  assert.equal(reversals, 0, "no direction reversals");
  assert.equal(frac, 0, "whole pixels only");
  assert.equal(restWrites, 0, "nothing written while the sentence sits in the band");
  assert.ok(writes > 50, `and it does follow (${writes} writes)`);
});

test("at the very bottom: as close as allowed, no fighting the clamp", () => {
  const p = sim({ markY: 1000, max: 400 });
  p.run(1500);
  assert.equal(p.s, 400);
  const r = p.run(200);
  assert.ok(r.done);
});

test("ease and durations: gentle ends, short for small moves", () => {
  assert.equal(ease(0), 0);
  assert.equal(ease(1), 1);
  assert.ok(ease(0.1) < 0.03 && ease(0.9) > 0.97);
  assert.ok(moveMs(20, false) >= 200 && moveMs(20, false) <= 320);
  assert.ok(moveMs(5000, true) <= 1200);
});
console.log(`${n} passed`);
