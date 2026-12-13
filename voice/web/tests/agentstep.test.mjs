// agentstep.test.mjs: "Next agent" / "Previous agent" (B-066). Casey, 2026-12-07, about his
// multi-button remote: while a reply speaks Left and Right skip within it as now; with nothing
// speaking they go through agents: Lightning round's next and previous when it is on, else the
// side list's own order.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { agentStepPlan, AGENT_NEXT, AGENT_PREV, AGENT_STEP } from "../agentstep.js";
import { sortSessions, rosterShows } from "../roster.js";
import { applyPins, pinEntry } from "../pins.js";
import { CATALOGUE, action, allowed, pickerGroups } from "../buttonactions.js";
import { mountButtonMap, withDevices, assign } from "../buttonmap.js";

const here = dirname(fileURLToPath(import.meta.url));
let failed = 0;
let passed = 0;
async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log("ok  ", name);
  } catch (e) {
    failed++;
    console.log("FAIL", name, "\n   ", e?.message || e);
  }
}

// The side list as app.js visibleSorted builds it: rosterShows, sortSessions, applyPins.
const rows = [
  { session_id: "old", name: "Old", last_active: 100, machine: "m", dir: "/x/old" },
  { session_id: "new", name: "New", last_active: 900, machine: "m", dir: "/x/new" },
  { session_id: "mid", name: "Mid", last_active: 500, machine: "m", dir: "/x/mid" },
  { session_id: "gone", name: "Gone", last_active: 950, machine: "m", internal: true }, // hidden from the list
  { session_id: "pinned", name: "Pinned", last_active: 50, machine: "m", persona: "Pinned" },
];
const side = (activeId = null) => applyPins(sortSessions(rows.filter((s) => rosterShows(s, { activeId })), "recent", "m"), [pinEntry(rows[4])]);
const ids = (l) => l.map((s) => s.session_id);

await test("the side list here is the sidebar's own order: pins first, then his sort, hidden rows out", () => {
  assert.deepEqual(ids(side()), ["pinned", "new", "mid", "old"]);
});

await test("sorted by open loops: next and previous follow that order (V-147)", () => {
  const loops = new Map([["old", 2], ["mid", 1]]);
  const list = applyPins(sortSessions(rows.filter((s) => rosterShows(s, {})), "loops", "m", loops), [pinEntry(rows[4])]);
  assert.deepEqual(ids(list), ["pinned", "old", "mid", "new"]);
  assert.deepEqual(agentStepPlan("next", { list, activeId: "pinned" }), { how: "list", sid: "old" });
  assert.deepEqual(agentStepPlan("next", { list, activeId: "old" }), { how: "list", sid: "mid" });
  assert.deepEqual(agentStepPlan("prev", { list, activeId: "new" }), { how: "list", sid: "mid" });
});

await test("off Lightning round: next and previous walk the side list from the one on screen", () => {
  const list = side();
  assert.deepEqual(agentStepPlan("next", { list, activeId: "pinned" }), { how: "list", sid: "new" });
  assert.deepEqual(agentStepPlan("next", { list, activeId: "new" }), { how: "list", sid: "mid" });
  assert.deepEqual(agentStepPlan("prev", { list, activeId: "mid" }), { how: "list", sid: "new" });
  assert.deepEqual(agentStepPlan("prev", { list, activeId: "new" }), { how: "list", sid: "pinned" });
});

await test("no wrap at the ends (as the edge swipes): nothing past the last or before the first", () => {
  const list = side();
  assert.deepEqual(agentStepPlan("next", { list, activeId: "old" }), { how: "none", why: "end-of-list" });
  assert.deepEqual(agentStepPlan("prev", { list, activeId: "pinned" }), { how: "none", why: "end-of-list" });
  assert.deepEqual(agentStepPlan("next", { list: [], activeId: "x" }), { how: "none", why: "empty-list" });
});

await test("rows he cannot talk to are passed over; none on screen: the first (next) or last (prev)", () => {
  const list = side();
  const ok = (s) => s.session_id !== "new";
  assert.deepEqual(agentStepPlan("next", { list, activeId: "pinned", ok }), { how: "list", sid: "mid" });
  assert.deepEqual(agentStepPlan("next", { list, activeId: "" }), { how: "list", sid: "pinned" });
  assert.deepEqual(agentStepPlan("prev", { list, activeId: "" }), { how: "list", sid: "old" });
});

await test("Lightning round on: the round's own next and back, never the side list", () => {
  const list = side();
  const roundNext = { sid: "mid", kind: "needs" };
  const roundBack = { sid: "old", trail: [] };
  assert.deepEqual(agentStepPlan("next", { round: true, roundNext, list, activeId: "new" }), { how: "round-next", to: roundNext });
  assert.deepEqual(agentStepPlan("prev", { round: true, roundBack, list, activeId: "new" }), { how: "round-back", to: roundBack });
  assert.deepEqual(agentStepPlan("next", { round: true, roundNext: null, list, activeId: "new" }), { how: "none", why: "round-nobody-waiting" });
  assert.deepEqual(agentStepPlan("prev", { round: true, roundBack: null, list, activeId: "new" }), { how: "none", why: "round-nobody-before" });
});

await test("never over his words or away from a prompt holding his message", () => {
  const list = side();
  assert.deepEqual(agentStepPlan("next", { list, activeId: "new", talking: true }), { how: "none", why: "talking" });
  assert.deepEqual(agentStepPlan("next", { round: true, roundNext: { sid: "x" }, promptHeld: true }), { how: "none", why: "prompt-holds-message" });
});

await test("catalogue: Next agent and Previous agent, on a press or a hold, need the app open", () => {
  for (const id of [AGENT_NEXT, AGENT_PREV]) {
    const a = action(id);
    assert.ok(a, id);
    assert.equal(a.group, "Who to talk to");
    assert.equal(a.locked, "no");
    assert.ok(allowed(id, "press") && allowed(id, "hold"));
    assert.ok(pickerGroups("press").find((g) => g.group === "Who to talk to").items.some((x) => x.id === id));
  }
  assert.equal(action(AGENT_NEXT).label, "Next agent");
  assert.equal(action(AGENT_PREV).label, "Previous agent");
  assert.deepEqual([...AGENT_STEP].sort(), ["agentNext", "agentPrev"]);
  assert.ok(CATALOGUE.actions.some((a) => a.id === "next" && a.label === "Next pinned agent"), "the pinned walk stays as it was");
});

await test("app.js: the actions use the sidebar's own order and the round's own targets (no second sort)", () => {
  const src = readFileSync(join(here, "..", "app.js"), "utf8");
  const fn = src.slice(src.indexOf("function buttonStepAgent("), src.indexOf("/** \"operator\" or \"lastSpoke\""));
  assert.match(fn, /visibleSorted\(\)/);
  assert.match(fn, /rapidSkipTarget\(\)/);
  assert.match(fn, /rapidBackTarget\(\)/);
  assert.match(fn, /rapidSkip\(null, "button"\)/);
  assert.match(fn, /rapidBack\(p\.to\)/);
  assert.match(fn, /buttonPick\(p\.sid\)/);
  assert.doesNotMatch(fn, /sortSessions|\.sort\(/);
  assert.match(src, /agentNext: \(o\) => buttonStepAgent\("next", o\)/);
  assert.match(src, /agentPrev: \(o\) => buttonStepAgent\("prev", o\)/);
});

// --- through the button map, his Pryme's Left (ch_up) and Right (ch_down) ---
const SMART = [
  { key: "ptt", label: "Talk", main: true },
  { key: "ch_up", label: "Channel up" },
  { key: "ch_down", label: "Channel down" },
];
globalThis.localStorage = { _: {}, getItem(k) { return this._[k] ?? null; }, setItem(k, v) { this._[k] = String(v); } };
globalThis.document = { visibilityState: "visible", addEventListener() {} };
function fakePlugin(status) {
  const listeners = {};
  return { listeners, status: async () => status, setMap: async () => {}, addListener: (name, fn) => (listeners[name] = fn) };
}
/** His map as on Dec 7 (press: Previous / Next pinned agent, hold: slower / faster, double: a
 *  message back / on), with the presses changed to Previous / Next agent. */
function rig() {
  let m = withDevices(null, [{ id: "d1", buttons: SMART }]);
  m = assign(assign(m, "d1", "ch_up", "press", AGENT_PREV), "d1", "ch_down", "press", AGENT_NEXT);
  localStorage._ = { "fleetvoice.buttonMap": JSON.stringify(m), "fleetvoice.buttonDefaultsV": "3" };
  const P = fakePlugin({ supported: true, devices: [{ id: "d1", name: "PTT-MA28", connected: true, buttons: SMART }] });
  const calls = [];
  let clock = 0;
  const pending = [];
  let speech = "none";
  const act = (name, r = "moved") => () => (calls.push(name), r);
  const ctx = {
    activeId: () => "a", sessions: () => [{ session_id: "a" }], lastSentTo: () => null, isOperator: () => false, nameOf: (s) => s, settingsCard: () => null,
    speech: () => speech,
    sounds: { nothing: (why) => calls.push(`nothing:${why}`), up() {}, down() {} },
    actions: { talkBegin() {}, talkEnd() {}, talkCancel() {}, stop: act("stop"),
      playPrev: act("playPrev", "back"), playNext: act("playNext", "skipped"), msgPrev: act("msgPrev"), msgNext: act("msgNext"),
      agentPrev: act("agentPrev"), agentNext: act("agentNext"), next: act("next"), prev: act("prev") },
  };
  const flush = () => {
    for (let i = 0; i < 10 && pending.length; i++) {
      pending.sort((x, y) => x[0] - y[0]);
      const [at, fn] = pending.shift();
      clock = Math.max(clock, at);
      fn();
    }
  };
  return { P, ctx, calls, pending, flush, setSpeech: (s) => (speech = s), clock: () => clock, setClock: (t) => (clock = t), mount: async () => {
    const bm = mountButtonMap(ctx, P, { now: () => clock, timer: (fn, ms) => pending.push([clock + ms, fn]) });
    await bm.refresh();
    return bm;
  } };
}
async function tap(r, key, t) {
  r.setClock(t);
  r.P.listeners.button({ device: "d1", button: key, phase: "down", t });
  r.setClock(t + 100);
  r.P.listeners.button({ device: "d1", button: key, phase: "up", t: t + 100 });
  r.flush();
  await new Promise((res) => setTimeout(res, 0));
}

await test("Left / Right with a reply speaking or paused: a sentence back / on, as now", async () => {
  const r = rig();
  await r.mount();
  r.setSpeech("playing");
  await tap(r, "ch_up", 0);
  await tap(r, "ch_down", 5000);
  r.setSpeech("paused");
  await tap(r, "ch_down", 10000);
  assert.deepEqual(r.calls, ["playPrev", "playNext", "playNext"]);
});

await test("Left / Right with nothing speaking: Previous / Next agent", async () => {
  const r = rig();
  await r.mount();
  await tap(r, "ch_up", 0);
  await tap(r, "ch_down", 5000);
  assert.deepEqual(r.calls, ["agentPrev", "agentNext"]);
});

await test("a talk button's press count set to Next agent over a reply: not stopped first; nobody there: it goes on", async () => {
  const stub = { status: async () => ({ supported: false, devices: [] }), addListener: () => {} };
  localStorage._ = { "fleetvoice.buttonMap": JSON.stringify({ target: "screen", gapMs: 500, devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk", presses: { 2: AGENT_NEXT, 3: AGENT_PREV } } } } } }) };
  const calls = [];
  let answer = "moved";
  const ctx = { activeId: () => "a", sessions: () => [{ session_id: "a" }], lastSentTo: () => null, isOperator: () => false, nameOf: (s) => s, settingsCard: () => null,
    sounds: { nothing: (why) => calls.push(["nothing", why]) },
    actions: { stop: () => calls.push(["stop"]), resumeSpeech: () => calls.push(["resume"]),
      agentNext: () => (calls.push(["agentNext"]), answer), agentPrev: () => (calls.push(["agentPrev"]), Promise.resolve(answer)) } };
  const bm = mountButtonMap(ctx, stub, { now: () => 1000, timer: () => {} });
  await bm.refresh();
  bm.micPresses(2, "playing");
  assert.deepEqual(calls, [["agentNext"]], "moved: no stop, no resume (the switch parks the reply)");
  calls.length = 0;
  answer = "none";
  bm.micPresses(2, "playing");
  bm.micPresses(3, "playing");
  await new Promise((res) => setTimeout(res, 0));
  assert.deepEqual(calls, [["agentNext"], ["resume"], ["nothing", "agent step: nobody there"], ["agentPrev"], ["resume"], ["nothing", "agent step: nobody there"]]);
});
// H-046 (Dec 8): in Lightning round at its end, Next agent answers "round-end" (it played the
// round's end sound itself): the reply the press paused goes on, and no thud is added.
await test("Next agent at Lightning round's end: the reply goes on, no thud (the end sound played)", async () => {
  const stub = { status: async () => ({ supported: false, devices: [] }), addListener: () => {} };
  localStorage._ = { "fleetvoice.buttonMap": JSON.stringify({ target: "screen", gapMs: 500, devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk", presses: { 2: AGENT_NEXT } } } } } }) };
  const calls = [];
  const ctx = { activeId: () => "a", sessions: () => [{ session_id: "a" }], lastSentTo: () => null, isOperator: () => false, nameOf: (s) => s, settingsCard: () => null,
    sounds: { nothing: (why) => calls.push(["nothing", why]) },
    actions: { stop: () => calls.push(["stop"]), resumeSpeech: () => calls.push(["resume"]), agentNext: () => (calls.push(["agentNext"]), "round-end") } };
  const bm = mountButtonMap(ctx, stub, { now: () => 1000, timer: () => {} });
  await bm.refresh();
  bm.micPresses(2, "playing");
  bm.micPresses(2, "none");
  await new Promise((res) => setTimeout(res, 0));
  assert.deepEqual(calls, [["agentNext"], ["resume"], ["agentNext"]]);
});

console.log(failed ? `\n${failed} failed, ${passed} passed` : `\nall ${passed} passed`);
if (failed) process.exit(1);
