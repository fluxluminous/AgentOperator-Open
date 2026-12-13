// Run: node web/tests/trace.test.mjs
import assert from "node:assert/strict";
import { classifyGesture, describeTarget, holdFor, init, action, state, currentGesture, watch, LOST_MS } from "../trace.js";

// A fake clock for trace.js (performance.now and setTimeout). With real timers the test raced
// under load: a gesture is logged one timer hop after it ends, and a "lost" one ends at
// LOST_MS, so a test waiting LOST_MS + 30 ms read nothing whenever the process was not
// scheduled for 30 ms (8 parallel runs failed 4 of 32; a deploy at 00:36 on 2026-11-11).
let clock = 0;
let timerSeq = 0;
const timers = [];
Object.defineProperty(globalThis, "performance", { value: { now: () => clock }, configurable: true, writable: true });
globalThis.setTimeout = (f, ms = 0) => (timers.push({ at: clock + Math.max(1, ms), n: ++timerSeq, f }), timerSeq);
globalThis.clearTimeout = (id) => {
  const i = timers.findIndex((t) => t.n === id);
  if (i >= 0) timers.splice(i, 1);
};
/** Move the clock ms forward, firing due timers in order (timers they add included). */
const advance = (ms) => {
  const end = clock + ms;
  for (;;) {
    const due = timers.filter((t) => t.at <= end).sort((a, b) => a.at - b.at || a.n - b.n)[0];
    if (!due) break;
    timers.splice(timers.indexOf(due), 1);
    clock = due.at;
    due.f();
  }
  clock = end;
};

const c = (o) => classifyGesture({ durationMs: 100, ...o });
assert.equal(c({}), "tap");
assert.equal(c({ durationMs: 249 }), "tap");
assert.equal(c({ durationMs: 500 }), "hold");
assert.equal(c({ durationMs: 520, holdMs: holdFor("#play replay") }), "tap"); // play buttons need 550
assert.equal(c({ durationMs: 560, holdMs: holdFor("#talkBtn") }), "hold");
assert.equal(c({ dx: -60, dy: 5 }), "drag-left");
assert.equal(c({ dx: 60, dy: 5 }), "drag-right");
assert.equal(c({ dx: 4, dy: -70 }), "drag-vertical");
assert.equal(c({ dx: 10, dy: 10, durationMs: 900 }), "hold");
assert.equal(c({ canceled: true, durationMs: 900 }), "cancel");
assert.equal(c({ durationMs: 900, dx: -80 }), "drag-left"); // a long slide is a drag, not a hold

// describeTarget walks up to the nearest id, data-action or aria-label
const el = (attrs, parent = null, tag = "div", className = "") => ({
  nodeType: 1, tagName: tag.toUpperCase(), parentElement: parent, className, id: attrs.id || "",
  getAttribute: (k) => attrs[k] ?? null,
});
const mic = el({ id: "micBtn" }, null, "button", "mic big");
const svg = el({}, mic, "svg");
assert.deepEqual(describeTarget(svg), { target: "#micBtn", role: "button", cls: "mic" });
assert.equal(describeTarget(el({ "aria-label": "Play" }, null, "button")).target, "[aria-label=Play]");
assert.equal(describeTarget(el({ "data-action": "skip" })).target, "[data-action=skip]");

// end to end with a fake document: tap, then an action credited to it
const out = [];
const handlers = {};
const doc = { hidden: true, addEventListener: (t, f) => (handlers[t] = f) };
init((ev, d) => out.push({ ev, ...d }), doc);
const ev = (type, x, y) => ({ type, pointerId: 1, clientX: x, clientY: y, target: mic, pointerType: "touch", defaultPrevented: true });
handlers.pointerdown(ev("pointerdown", 100, 100));
action("mic-press");
advance(30);
handlers.pointermove(ev("pointermove", 40, 102));
handlers.pointerup(ev("pointerup", 40, 102));
advance(10);
action("after", { x: 1 });
state("micState", "off", "starting", "tap");
state("same", 1, 1);
const gest = out.find((o) => o.ev === "ui-gesture");
assert.equal(gest.gesture, "drag-left");
assert.equal(gest.target, "#micBtn");
assert.equal(gest.prevented, true);
assert.equal(gest.dx, -60);
const acts = out.filter((o) => o.ev === "action");
assert.equal(acts[0].g, gest.g);
assert.equal(acts[1].g, gest.g); // right after the release: still credited
assert.equal(out.find((o) => o.ev === "state").g, gest.g);
assert.ok(!out.some((o) => o.name === "same"));
assert.ok(currentGesture());

// A finger iOS never ended (no pointerup or pointercancel): once no touch is on the glass it
// ends as "lost", so the next press is a new gesture rather than a "second finger".
const ev2 = (type, id) => ({ type, pointerId: id, clientX: 10, clientY: 10, target: mic, pointerType: "touch", defaultPrevented: false });
handlers.pointerdown(ev2("pointerdown", 7));
const lostG = out.length;
handlers.touchend({ touches: [] });
advance(LOST_MS + 30);
const lost = out.slice(lostG).find((o) => o.ev === "ui-gesture");
assert.equal(lost?.end, "lost");
assert.equal(lost.canceled, true);
handlers.pointerdown(ev2("pointerdown", 8));
handlers.pointerup(ev2("pointerup", 8));
advance(10);
assert.ok(out.some((o) => o.ev === "ui-gesture" && o.g === lost.g + 1), "the next press is its own gesture");
// a normal release just after the last finger lifts is not "lost"
handlers.pointerdown(ev2("pointerdown", 9));
handlers.touchend({ touches: [] });
handlers.pointerup(ev2("pointerup", 9));
advance(LOST_MS + 30);
assert.ok(!out.some((o) => o.ev === "ui-gesture" && o.g === lost.g + 2 && o.end === "lost"));
console.log("trace.test.mjs ok");
process.exit(0);
