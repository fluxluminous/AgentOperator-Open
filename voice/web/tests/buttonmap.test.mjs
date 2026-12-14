// Run: node web/tests/buttonmap.test.mjs
// Bluetooth push-to-talk buttons (web/buttonmap.js): the map, the press versus hold rule, the
// talk target, and the page side against a fake ButtonLink plugin (hidden without it).
import assert from "node:assert/strict";
import {
  ACTIONS, normalizeMap, defaultButtons, withDevices, assign, resolveTarget, nextSession, PressTracker,
  lockedNote, pickerNote, deviceLine, mountButtonMap, MIN_TALK_MS, HOLD_MS, GAP_MS, grammarLines, PressGrammar, releaseOutcome, buttonLabel, migrateSideDefaults,
  assignPress, cleanPresses, resolvePick, pressPlan, refusalWords, singlePressAct, talkPressAction, pressDefaultsMap, explicitPresses, PRESS_DEFAULTS_V, CHORD_MS, migrateSideHolds, migrationsDue,
} from "../buttonmap.js";
import { readFileSync } from "node:fs";
import { defaultPress, pressFor, PRESS_COUNTS, pressCountLabel, okPress } from "../buttonactions.js";
import { touchRecent } from "../recentagents.js";
import { HoldBack } from "../holdback.js";

let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log("ok  ", name);
  } catch (e) {
    failed++;
    console.log("FAIL", name, "\n   ", e?.message || e);
  }
}

const SMART = [
  { key: "ptt", label: "Talk", main: true },
  { key: "ch_up", label: "Channel up" },
  { key: "ch_down", label: "Channel down" },
];

// --- map ---
await test("default: main holds to talk, the second goes back (hold: slower), the third skips forward (hold: faster) (2026-11-19)", () => {
  assert.deepEqual(defaultButtons(SMART), {
    ptt: { press: null, hold: "talk" },
    ch_up: { press: "playPrev", hold: "speedDown", presses: { 2: "msgPrev" } },
    ch_down: { press: "playNext", hold: "speedUp", presses: { 2: "msgNext" } },
  });
});
await test("default: a fourth button does nothing; main not first still talks; one button as before", () => {
  const four = defaultButtons([{ key: "a" }, { key: "m", main: true }, { key: "b" }, { key: "c" }]);
  assert.deepEqual(four, { a: { press: "playPrev", hold: "speedDown", presses: { 2: "msgPrev" } }, m: { press: null, hold: "talk" }, b: { press: "playNext", hold: "speedUp", presses: { 2: "msgNext" } }, c: { press: null, hold: null } });
  assert.deepEqual(defaultButtons([{ key: "ptt", main: true }]), { ptt: { press: null, hold: "talk" } });
});
await test("default: no button marked main, the first one talks", () => {
  assert.equal(defaultButtons([{ key: "b1" }, { key: "b2" }]).b1.hold, "talk");
  assert.equal(defaultButtons([{ key: "b1" }, { key: "b2" }]).b2.hold, "speedDown");
  assert.equal(defaultButtons([{ key: "b1" }, { key: "b2" }]).b2.press, "playPrev");
});
await test("normalizeMap drops unknown actions, wrong slots and targets", () => {
  const m = normalizeMap({ target: "nope", devices: { d: { name: "X", buttons: { a: { press: "talk", hold: "fly" }, b: { press: "next", hold: "quiet" } } } } });
  assert.equal(m.target, "screen");
  assert.deepEqual(m.devices.d.buttons.a, { press: null, hold: null }); // talk is hold only
  assert.deepEqual(m.devices.d.buttons.b, { press: "next", hold: "quiet" });
  assert.deepEqual(normalizeMap(null), { target: "screen", gapMs: 450, devices: {} });
});
await test("withDevices keeps his choices and defaults new devices", () => {
  let m = withDevices(null, [{ id: "d1", name: "SMART", buttons: SMART }]);
  m = assign(m, "d1", "ch_up", "press", "next");
  m = withDevices(m, [{ id: "d1", name: "SMART", buttons: SMART }, { id: "d2", name: "Ring", buttons: [{ key: "ptt", main: true }] }]);
  assert.equal(m.devices.d1.buttons.ch_up.press, "next");
  assert.equal(m.devices.d2.buttons.ptt.hold, "talk");
});
await test("a newly learned button does not talk when another button on it already does", () => {
  let m = withDevices(null, [{ id: "d1", buttons: [{ key: "b1" }] }]);
  m = withDevices(m, [{ id: "d1", buttons: [{ key: "b1" }, { key: "b2" }] }]);
  assert.equal(m.devices.d1.buttons.b1.hold, "talk");
  assert.deepEqual(m.devices.d1.buttons.b2, { press: "playPrev", hold: "speedDown", presses: { 2: "msgPrev" } }); // its defaults, never a second talk
  m = withDevices(null, [{ id: "d2", buttons: [{ key: "x" }] }]);
  m = assign(m, "d2", "x", "hold", "stop");
  m = withDevices(m, [{ id: "d2", buttons: [{ key: "x" }, { key: "y", main: true }] }]);
  assert.deepEqual(m.devices.d2.buttons.y, { press: null, hold: "talk" }, "nothing talks yet: the learned main button does");
});
await test("assign refuses talk on the press slot, clears with null", () => {
  let m = assign(null, "d", "k", "press", "talk");
  assert.equal(m.devices.d.buttons.k.press, null);
  m = assign(m, "d", "k", "hold", "stop");
  assert.equal(m.devices.d.buttons.k.hold, "stop");
  m = assign(m, "d", "k", "hold", null);
  assert.equal(m.devices.d.buttons.k.hold, null);
});
await test("every action says whether it works locked, and says why not in plain words", () => {
  for (const [k, a] of Object.entries(ACTIONS)) {
    assert.ok(["yes", "switch", "no"].includes(a.locked), k);
    if (a.locked !== "yes") assert.ok(a.note.length > 20, `${k} explains itself`);
  }
  const base = withDevices(null, [{ id: "d", buttons: SMART }]);
  assert.equal(lockedNote(base), "With the phone locked, talking needs lock screen talk (Settings > Lock screen).");
  assert.match(lockedNote(assign(base, "d", "ch_up", "press", "handsfree")), /Only with the app open: Hands-free on or off\./);
  assert.equal(lockedNote(assign(assign(base, "d", "ptt", "hold", null), "d", "ch_up", "press", "next")), "", "next pinned agent works locked");
  assert.match(pickerNote("text"), /Needs the app open/);
  assert.equal(pickerNote("cancel"), "");
  assert.equal(pickerNote(null), "");
});

// --- target ---
const sessions = [{ session_id: "a" }, { session_id: "op", aliases: ["operator"] }, { session_id: "c" }];
const isOp = (s) => (s.aliases || []).includes("operator");
await test("target: screen, operator, last spoken to, with fallbacks", () => {
  assert.equal(resolveTarget("screen", { activeId: "a", sessions }), "a");
  assert.equal(resolveTarget("operator", { activeId: "a", sessions, isOperator: isOp }), "op");
  assert.equal(resolveTarget("operator", { activeId: "a", sessions: [{ session_id: "a" }], isOperator: isOp }), "a");
  assert.equal(resolveTarget("last", { activeId: "a", sessions, lastSentTo: "c" }), "c");
  assert.equal(resolveTarget("last", { activeId: "a", sessions, lastSentTo: "gone" }), "a");
  assert.equal(resolveTarget("screen", { sessions }), null);
});
await test("next agent wraps round and skips unusable sessions", () => {
  const list = [{ session_id: "a" }, { session_id: "b", dead: true }, { session_id: "c" }];
  const ok = (s) => !s.dead;
  assert.equal(nextSession(list, "a", ok).session_id, "c");
  assert.equal(nextSession(list, "c", ok).session_id, "a");
  assert.equal(nextSession(list, null, ok).session_id, "a");
  assert.equal(nextSession([], "a"), null);
});

// --- press versus hold ---
const TALK = { press: null, hold: "talk" };
await test("hold to talk: begins on down, sends on a long enough release", () => {
  const p = new PressTracker();
  assert.deepEqual(p.onDown("ptt", 0, TALK), [{ do: "talk-begin", action: "talk" }]);
  assert.deepEqual(p.onUp("ptt", 2000, TALK), [{ do: "talk-end" }]);
});
await test("hold to talk: a quick press is dropped silently", () => {
  const p = new PressTracker();
  p.onDown("ptt", 0, TALK);
  assert.deepEqual(p.onUp("ptt", MIN_TALK_MS - 1, TALK), [{ do: "talk-cancel" }]);
});
await test("a learned button on a faster link (BTECH BS-PTT, 195 ms grid, his phone Nov 16): quick taps never talk, 0.88 s does", () => {
  const p = new PressTracker();
  for (const [down, up] of [[0, 0], [0, 195], [0, 390]]) {
    p.onDown("b1", down, TALK);
    assert.deepEqual(p.onUp("b1", up, TALK), [{ do: "talk-cancel" }]);
  }
  p.onDown("b1", 1794851304013, TALK); // 10:48:24: 0100 at .013, 0000 at .893 (native times)
  assert.deepEqual(p.onUp("b1", 1794851304893, TALK), [{ do: "talk-end" }]);
});
await test("press stop, hold talk on one button", () => {
  const b = { press: "stop", hold: "talk" };
  const p = new PressTracker();
  p.onDown("k", 0, b);
  assert.deepEqual(p.onUp("k", 120, b), [{ do: "talk-cancel" }, { do: "run", action: "stop" }]);
  p.onDown("k", 1000, b);
  assert.deepEqual(p.onUp("k", 1000 + MIN_TALK_MS, b), [{ do: "talk-end" }]);
});
await test("silent send is a talk with action quiet", () => {
  const p = new PressTracker();
  assert.deepEqual(p.onDown("k", 0, { hold: "quiet" }), [{ do: "talk-begin", action: "quiet" }]);
});
await test("press next, hold hands-free: the tick fires the hold once, release adds nothing", () => {
  const b = { press: "next", hold: "handsfree" };
  const p = new PressTracker();
  assert.deepEqual(p.onDown("k", 0, b), [{ do: "tick", at: HOLD_MS }]);
  assert.deepEqual(p.tick("k", HOLD_MS - 10, b), []);
  assert.deepEqual(p.tick("k", HOLD_MS, b), [{ do: "run", action: "handsfree" }]);
  assert.deepEqual(p.tick("k", HOLD_MS + 50, b), []);
  assert.deepEqual(p.onUp("k", 900, b), []);
  p.onDown("k", 2000, b);
  assert.deepEqual(p.onUp("k", 2100, b), [{ do: "run", action: "next" }]);
});
await test("a late tick: the release still runs the hold action once", () => {
  const b = { press: "next", hold: "repeat" };
  const p = new PressTracker();
  p.onDown("k", 0, b);
  assert.deepEqual(p.onUp("k", HOLD_MS + 5, b), [{ do: "run", action: "repeat" }]);
});
await test("press only: fires on release whatever the length", () => {
  const p = new PressTracker();
  p.onDown("k", 0, { press: "next" });
  assert.deepEqual(p.onUp("k", 3000, { press: "next" }), [{ do: "run", action: "next" }]);
});
await test("unassigned buttons, repeated downs and stray ups do nothing", () => {
  const p = new PressTracker();
  assert.deepEqual(p.onDown("k", 0, {}), []);
  assert.deepEqual(p.onUp("k", 100, {}), []);
  assert.deepEqual(p.onUp("x", 100, TALK), []);
  p.onDown("ptt", 0, TALK);
  assert.deepEqual(p.onDown("ptt", 10, TALK), []);
});
await test("two buttons at once are tracked apart", () => {
  const p = new PressTracker();
  p.onDown("ptt", 0, TALK);
  p.onDown("ch_up", 100, { press: "stop" });
  assert.deepEqual(p.onUp("ch_up", 200, { press: "stop" }), [{ do: "run", action: "stop" }]);
  assert.deepEqual(p.onUp("ptt", 1500, TALK), [{ do: "talk-end" }]);
});
await test("link lost mid-talk: the talk ends and keeps its words", () => {
  const p = new PressTracker();
  p.onDown("ptt", 0, TALK);
  p.onDown("ch_up", 0, { press: "stop" });
  assert.deepEqual(p.reset(), [{ do: "talk-end" }]);
  assert.deepEqual(p.onUp("ptt", 1000, TALK), []);
});
await test("the Pryme's small buttons are Left and Right in Settings, whatever the shell calls them", () => {
  assert.equal(buttonLabel({ key: "ch_up", label: "Channel up" }), "Left");
  assert.equal(buttonLabel({ key: "ch_down", label: "Channel down" }), "Right");
  assert.equal(buttonLabel({ key: "ch_down", label: "Right" }), "Right");
  assert.equal(buttonLabel({ key: "b1" }), "b1");
});
await test("deviceLine says connected and how it was recognised", () => {
  assert.equal(deviceLine({ connected: true, confidence: "guessed" }), "Connected. Recognised (untested profile).");
  assert.match(deviceLine({ connected: false }), /learn its buttons/);
});

// --- page side against a fake plugin ---
/** Storage with Left = Cancel and Right = Send silently chosen (and the defaults move done). */
const noDoubles = (m, dev = "d1") => assignPress(assignPress(m, dev, "ch_up", 2, null), dev, "ch_down", 2, null);
const SIDE_UNDO = () => ({
  // The side keys' default double (a message skip) cleared: these presses act at their release.
  "fleetvoice.buttonMap": JSON.stringify(noDoubles(assign(assign(withDevices(null, [{ id: "d1", buttons: SMART }]), "d1", "ch_up", "press", "cancel"), "d1", "ch_down", "press", "sendQuiet"))),
  "fleetvoice.buttonDefaultsV": "2",
});
function fakePlugin(status) {
  const listeners = {};
  const sent = [];
  return {
    listeners,
    sent,
    status: async () => status,
    setMap: async (m) => sent.push(m),
    addListener: (name, fn) => (listeners[name] = fn),
  };
}
globalThis.localStorage = { _: {}, getItem(k) { return this._[k] ?? null; }, setItem(k, v) { this._[k] = String(v); } };
globalThis.document = { visibilityState: "visible", addEventListener() {} };

await test("a down and a failed press tell the page (lock screen talk left: the press rejoins it)", async () => {
  localStorage._ = {};
  const P = fakePlugin({ supported: true, devices: [{ id: "d1", name: "SMART", connected: true, confidence: "guessed", buttons: SMART }] });
  const pressed = [];
  const ctx = { activeId: () => "a", sessions: () => sessions, lastSentTo: () => null, isOperator: isOp, nameOf: (s) => s, settingsCard: () => null,
    flash: () => {}, buttonPressed: (why) => pressed.push(why), actions: { talkBegin() {}, talkEnd() {}, talkCancel() {} } };
  const bm = mountButtonMap(ctx, P, { now: () => 0, timer: () => {} });
  await bm.refresh();
  P.listeners.failed({ reason: "lock screen talk is off (left from the Lock Screen, or not allowed); open the app" });
  P.listeners.button({ device: "d1", button: "ptt", phase: "down", t: 0 });
  P.listeners.button({ device: "d1", button: "ptt", phase: "up", t: 1500 });
  assert.deepEqual(pressed, ["failed", "down"]);
  const quiet = mountButtonMap({ ...ctx, buttonPressed: () => { throw new Error("x"); } }, P, { now: () => 0, timer: () => {} });
  await quiet.refresh();
  P.listeners.button({ device: "d1", button: "ptt", phase: "down", t: 0 }); // a throwing hook never stops the press
});
await test("no plugin, or no status: nothing mounts", () => {
  assert.equal(mountButtonMap({}, undefined), null);
  assert.equal(mountButtonMap({}, {}), null);
});
await test("page: a hold talks to the target, a press of another button runs its action, the app gets the map", async () => {
  localStorage._ = {};
  const P = fakePlugin({ supported: true, devices: [{ id: "d1", name: "SMART", connected: true, confidence: "guessed", buttons: SMART }] });
  const calls = [];
  let clock = 0;
  const pending = [];
  const ctx = {
    activeId: () => "a",
    sessions: () => sessions,
    lastSentTo: () => null,
    isOperator: isOp,
    nameOf: (s) => s.toUpperCase(),
    settingsCard: () => null,
    actions: {
      talkBegin: (o) => calls.push(["begin", o]),
      talkEnd: () => calls.push(["end"]),
      talkCancel: () => calls.push(["drop"]),
      next: () => calls.push(["next"]),
      stop: () => calls.push(["stop"]),
    },
  };
  const bm = mountButtonMap(ctx, P, { now: () => clock, timer: (fn, ms) => pending.push([clock + ms, fn]) });
  await bm.refresh();
  assert.equal(bm.map.devices.d1.buttons.ptt.hold, "talk");
  assert.deepEqual(P.sent.at(-1).talkTo, { mode: "screen", sid: "a", name: "A" });
  P.listeners.button({ device: "d1", button: "ptt", phase: "down", t: 0 });
  P.listeners.button({ device: "d1", button: "ptt", phase: "up", t: 1500 });
  assert.deepEqual(calls, [["begin", { quiet: false, to: "a", undo: false }], ["end"]], "an old shell (no multi-press), no Cancel on a side button: no hold-back");
  // He maps channel up: press = next, and the talk target to the operator.
  localStorage._["fleetvoice.buttonMap"] = JSON.stringify({ ...noDoubles(assign(bm.map, "d1", "ch_up", "press", "next")), target: "operator" });
  const bm2 = mountButtonMap(ctx, P, { now: () => clock, timer: (fn, ms) => pending.push([clock + ms, fn]) });
  await bm2.refresh();
  assert.equal(P.sent.at(-1).talkTo.sid, "op");
  calls.length = 0;
  P.listeners.button({ device: "d1", button: "ch_up", phase: "down", t: 0 });
  P.listeners.button({ device: "d1", button: "ch_up", phase: "up", t: 100 });
  P.listeners.button({ device: "d1", button: "ptt", phase: "down", t: 200 });
  P.listeners.button({ device: "d1", button: "ptt", phase: "up", t: 300 });
  assert.deepEqual(calls, [["next"], ["begin", { quiet: false, to: "op", undo: false }], ["drop"]]);
  // A hold action on a timer.
  localStorage._["fleetvoice.buttonMap"] = JSON.stringify(assign(bm2.map, "d1", "ch_down", "hold", "stop"));
  const bm3 = mountButtonMap(ctx, P, { now: () => clock, timer: (fn, ms) => pending.push([clock + ms, fn]) });
  await bm3.refresh();
  calls.length = 0;
  P.listeners.button({ device: "d1", button: "ch_down", phase: "down", t: 0 });
  clock = HOLD_MS;
  for (const [, fn] of pending.splice(0)) fn();
  P.listeners.button({ device: "d1", button: "ch_down", phase: "up", t: 1000 });
  assert.deepEqual(calls, [["stop"]]);
});
await test("page: a fresh web view takes the app's copy of the map", async () => {
  localStorage._ = {};
  const saved = assign(withDevices(null, [{ id: "d1", buttons: SMART }]), "d1", "ch_up", "press", "repeat");
  const P = fakePlugin({ supported: true, devices: [{ id: "d1", buttons: SMART }], map: saved });
  const bm = mountButtonMap({ activeId: () => "a", sessions: () => [], settingsCard: () => null, actions: {} }, P);
  await bm.refresh();
  assert.equal(bm.map.devices.d1.buttons.ch_up.press, "repeat");
});

// --- multi-press (the shell decides the presses; the page shows, syncs and applies picks) ---
await test("gap setting: kept, clamped to 450..800 (a 390 ms link step and a margin), default 450", () => {
  assert.equal(normalizeMap({ gapMs: 500 }).gapMs, 500);
  assert.equal(normalizeMap({ gapMs: 5 }).gapMs, 450);
  assert.equal(normalizeMap({ gapMs: 400 }).gapMs, 450, "his saved 400 rises to the floor");
  assert.equal(GAP_MS, 450);
  assert.equal(normalizeMap({ gapMs: 9000 }).gapMs, 800);
  assert.equal(normalizeMap({ gapMs: "x" }).gapMs, GAP_MS);
});
await test("Pinned agent K actions exist for press and hold, natively", () => {
  assert.equal(ACTIONS.pin1.label, "Talk to pinned agent 1");
  assert.equal(ACTIONS.pin9.locked, "yes");
  assert.deepEqual(normalizeMap({ devices: { d: { buttons: { a: { press: "pin2", hold: "pin3" } } } } }).devices.d.buttons.a, { press: "pin2", hold: "pin3" });
});
await test("grammarLines: the rule and the numbered pins", () => {
  const g = grammarLines([{ name: "Operator" }, { name: "FitBot" }, { name: "SproutBot" }]);
  assert.match(g.rule, /^Hold: talk\. One press: unless you change it \(Single above\), pause the agent speaking, or resume it, otherwise play the latest message\. More presses: as set above \(unless you change them, a double press picks pinned agent 1, a triple press picks pinned agent 2, and so on\)\. While an agent is speaking \(not paused\), a double press goes to the next message instead \(the switch below\)\./);
  assert.doesNotMatch(grammarLines([], { next: false }).rule, /next message/, "the switch off: the rule does not claim it");
  assert.match(g.rule, /In Lightning round a double press goes to its next agent and a triple press leaves the round\./, "the round's presses (Dec 10)");
  assert.deepEqual(g.pins, ["Pinned agent 1: Operator", "Pinned agent 2: FitBot", "Pinned agent 3: SproutBot"]);
  assert.match(grammarLines([]).pins[0], /No pinned agents/);
});
await test("multipress: a quick press of the talk button runs nothing on the page", () => {
  const p = new PressTracker({ multipress: true });
  const b = { press: "stop", hold: "talk" };
  p.onDown("ptt", 0, b);
  assert.deepEqual(p.onUp("ptt", 100, b), [{ do: "talk-cancel" }]);
  const old = new PressTracker();
  old.onDown("ptt", 0, b);
  assert.deepEqual(old.onUp("ptt", 100, b), [{ do: "talk-cancel" }, { do: "run", action: "stop" }]);
});
function mpCtx(calls, agents) {
  return {
    activeId: () => "a",
    sessions: () => sessions,
    lastSentTo: () => null,
    isOperator: isOp,
    nameOf: (s) => s.toUpperCase(),
    settingsCard: () => null,
    flash: (t) => calls.push(["flash", t]),
    pinnedAgents: () => agents,
    recent: () => [{ sid: "a", name: "A" }, { sid: "op", name: "Operator" }],
    agentInfo: (sid) => agents.find((x) => x.sid === sid) || (sessions.some((x) => x.session_id === sid) ? { sid, name: sid.toUpperCase() } : null),
    actions: {
      talkBegin: (o) => calls.push(["begin", o]),
      talkEnd: () => calls.push(["end"]),
      talkCancel: () => calls.push(["drop"]),
      select: (o) => calls.push(["select", o]),
    },
  };
}
await test("multipress shell: pins sent once per change; a pick selects and says; none flashes", async () => {
  localStorage._ = {};
  const P = fakePlugin({ supported: true, multipress: { gapMs: 400 }, devices: [{ id: "d1", buttons: SMART }] });
  P.pinsSent = [];
  P.setPins = async (o) => P.pinsSent.push(o.pins);
  const calls = [];
  const agents = [{ sid: "op", name: "Operator", voice: "v1", speed: 1 }, { sid: "c", name: "Cee" }];
  const bm = mountButtonMap(mpCtx(calls, agents), P, { now: () => 0 });
  await bm.refresh();
  assert.deepEqual(P.pinsSent.at(-1), [{ sid: "op", name: "Operator", voice: "v1", speed: 1 }, { sid: "c", name: "Cee", voice: "", speed: 1 }]);
  const n = P.pinsSent.length;
  bm.syncPins();
  assert.equal(P.pinsSent.length, n, "unchanged pins are not sent again");
  agents.reverse();
  bm.syncPins();
  assert.equal(P.pinsSent.at(-1)[1].sid, "op", "a reorder is sent (a triple press: pinned agent 2)");
  assert.equal(P.pinsSent.at(-1)[0].sid, "c", "a double press: pinned agent 1 (a fresh install's default)");
  await P.listeners.select({ sid: "op", name: "Operator", index: 0, n: 2, say: true });
  assert.deepEqual(calls.at(-1), ["select", { sid: "op", say: true }]);
  assert.equal(P.sent.at(-1).talkTo.sid, "op", "the app's talk target follows the pick");
  await P.listeners.select({ sid: "c", provisional: true, say: false });
  assert.deepEqual(calls.at(-1), ["select", { sid: "c", say: false, provisional: true }], "a provisional pick switches silently");
  P.listeners.button({ device: "d1", button: "ptt", phase: "down", t: 0 });
  assert.deepEqual(calls.at(-1), ["begin", { quiet: false, to: "c", undo: true }], "a hold right after a pick talks to it");
  await P.listeners.select({ none: true, n: 5 });
  assert.deepEqual(calls.at(-1), ["flash", "No pinned agent 4."]);
});
await test("a pick made while frozen is applied on wake, once", async () => {
  localStorage._ = { "fleetvoice.buttonPickAt": "100" };
  const P = fakePlugin({ supported: true, multipress: {}, devices: [], selection: { sid: "b", index: 1, at: 200 } });
  P.setPins = async () => {};
  const calls = [];
  const bm = mountButtonMap(mpCtx(calls, []), P, { now: () => 1000 });
  await bm.refresh();
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls.filter((c) => c[0] === "select"), [["select", { sid: "b", say: false }]]);
  await bm.refresh();
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(calls.filter((c) => c[0] === "select").length, 1, "not again");
});
await test("old shell (no multipress): no pins sent, the grammar is not assumed", async () => {
  localStorage._ = {};
  const P = fakePlugin({ supported: true, devices: [{ id: "d1", buttons: SMART }] });
  const calls = [];
  const bm = mountButtonMap(mpCtx(calls, [{ sid: "op", name: "Operator" }]), P);
  const r = await bm.refresh();
  assert.equal(r.multipress, false);
});

// --- the shared catalogue's actions on the page ---
await test("defaults on a fresh device: hold talks, Left goes back, Right skips; a side key while talk is held acts on the talk", async () => {
  localStorage._ = {};
  const P = fakePlugin({ supported: true, devices: [{ id: "d1", buttons: SMART }] });
  const fresh = mountButtonMap({ activeId: () => "a", sessions: () => sessions, settingsCard: () => null, actions: {} }, P);
  await fresh.refresh();
  assert.deepEqual(fresh.map.devices.d1.buttons, { ptt: { press: null, hold: "talk" }, ch_up: { press: "playPrev", hold: "speedDown", presses: { 2: "msgPrev" } }, ch_down: { press: "playNext", hold: "speedUp", presses: { 2: "msgNext" } } });
  localStorage._ = { "fleetvoice.buttonMap": JSON.stringify(noDoubles(assign(assign(fresh.map, "d1", "ch_up", "press", "cancel"), "d1", "ch_down", "press", "sendQuiet"))), "fleetvoice.buttonDefaultsV": "3" };
  const calls = [];
  let saved = 0;
  const act = (name) => (o) => calls.push([name, o?.fromApp || false]);
  const ctx = {
    activeId: () => "a", sessions: () => sessions, isOperator: isOp, nameOf: (s) => s, settingsCard: () => null,
    saved: () => saved++,
    roleAgent: (role) => (role === "operator" ? { sid: "op", name: "Operator", voice: "v1", speed: 1.1 } : null),
    actions: { talkBegin: (o) => calls.push(["begin", o.quiet]), talkEnd: () => calls.push(["end"]), talkCancel: () => calls.push(["drop"]),
      cancel: act("cancel"), sendQuiet: act("sendQuiet"), send: act("send"), toggle: act("toggle"), operator: act("operator") },
  };
  const bm = mountButtonMap(ctx, P);
  await bm.refresh();
  assert.ok(saved >= 0);
  assert.deepEqual(P.sent.at(-1).agents, { operator: { sid: "op", name: "Operator", voice: "v1", speed: 1.1 } }, "the app learns the operator for a locked press");
  // Talk with the main button; the second button cancels it mid-talk (another button acts on it).
  P.listeners.button({ device: "d1", button: "ptt", phase: "down", t: 0 });
  P.listeners.button({ device: "d1", button: "ch_up", phase: "down", t: 800 });
  P.listeners.button({ device: "d1", button: "ch_up", phase: "up", t: 900 });
  P.listeners.button({ device: "d1", button: "ptt", phase: "up", t: 2000 });
  assert.deepEqual(calls, [["begin", false], ["sendQuiet", false], ["end"]], "Left while talk is held sends silently, whatever Left is set to (decision 10); the hold's own end comes after (the page finds nothing left to send)");
  calls.length = 0;
  P.listeners.button({ device: "d1", button: "ch_down", phase: "down", t: 3000 });
  P.listeners.button({ device: "d1", button: "ch_down", phase: "up", t: 3100 });
  assert.deepEqual(calls, [["sendQuiet", false]]);
  // The app already cancelled its own recording: the page is told, with fromApp.
  calls.length = 0;
  P.listeners.action({ action: "cancel", device: "d1", button: "ch_up" });
  assert.deepEqual(calls, [["cancel", true]]);
});
await test("tap to start, tap to send: a press action, each press runs it once with the talk target", async () => {
  localStorage._ = {};
  const P = fakePlugin({ supported: true, devices: [{ id: "d1", buttons: SMART }] });
  const calls = [];
  const ctx = { activeId: () => "a", sessions: () => sessions, isOperator: isOp, nameOf: (s) => s, settingsCard: () => null,
    actions: { toggle: (o) => calls.push(["toggle", o.to]) } };
  localStorage._["fleetvoice.buttonMap"] = JSON.stringify(noDoubles(assign(withDevices(null, [{ id: "d1", buttons: SMART }]), "d1", "ch_up", "press", "toggle")));
  const bm = mountButtonMap(ctx, P);
  await bm.refresh();
  for (const t of [0, 2000]) {
    P.listeners.button({ device: "d1", button: "ch_up", phase: "down", t });
    P.listeners.button({ device: "d1", button: "ch_up", phase: "up", t: t + 120 });
  }
  assert.deepEqual(calls, [["toggle", "a"], ["toggle", "a"]]);
  assert.equal(assign(null, "d", "k", "hold", "toggle").devices.d.buttons.k.hold, null, "toggle is a press action only");
});
await test("reload: a map changed through the bridge (an agent) is read again and goes to the app", async () => {
  localStorage._ = {};
  const P = fakePlugin({ supported: true, devices: [{ id: "d1", buttons: SMART }] });
  const bm = mountButtonMap({ activeId: () => "a", sessions: () => sessions, settingsCard: () => null, actions: {} }, P);
  await bm.refresh();
  localStorage._["fleetvoice.buttonMap"] = JSON.stringify(assign(bm.map, "d1", "ch_down", "press", "stop"));
  const n = P.sent.length;
  bm.reload();
  assert.equal(bm.map.devices.d1.buttons.ch_down.press, "stop");
  assert.equal(P.sent.length, n + 1);
  assert.equal(P.sent.at(-1).map.devices.d1.buttons.ch_down.press, "stop");
});

// --- his Pryme (2026-11-12): presses reach the phone on a 390 ms grid ---
// Native receive times from his log: every quick press measured 0 or 390 ms, every gap 390 ms.
await test("a 390 ms press (one link step) is a press, never a talk; two steps talk", () => {
  assert.equal(MIN_TALK_MS, 600);
  const p = new PressTracker();
  p.onDown("ptt", 0, TALK);
  assert.deepEqual(p.onUp("ptt", 390, TALK), [{ do: "talk-cancel" }], "12:24:34: this one was sent as a 6 character message");
  p.onDown("ptt", 1000, TALK);
  assert.deepEqual(p.onUp("ptt", 1000 + 780, TALK), [{ do: "talk-end" }]);
});
await test("PressGrammar (page port): his double presses from the log select; 0 ms presses count", () => {
  const runG = (steps, gapMs = 450) => {
    const g = new PressGrammar({ gapMs });
    const out = [];
    for (const [k, t] of steps) {
      while (g.deadline != null && g.deadline <= t) out.push(...g.tick(g.deadline));
      out.push(...(k === "d" ? g.down(t) : g.up(t)));
    }
    while (g.deadline != null) out.push(...g.tick(g.deadline));
    return out;
  };
  const presses = (evs) => evs.filter((e) => e.presses != null).map((e) => e.presses);
  // 12:31:59.929 down, .930 up, 12:32:00.320 down, .321 up (both 1 ms, gap 390)
  assert.deepEqual(presses(runG([["d", 0], ["u", 1], ["d", 391], ["u", 392]])), [2]);
  // 12:32:08.900 down, 09.290 up (390 ms), 09.680 down, 09.681 up
  assert.deepEqual(presses(runG([["d", 0], ["u", 390], ["d", 780], ["u", 781]])), [2]);
  // 12:33:10.815 a lone 0 ms press: one press, nothing
  assert.deepEqual(presses(runG([["d", 0], ["u", 0]])), [1]);
  // a hold: 12:32:15.827 for 23 s
  const hold = runG([["d", 0], ["u", 23011]]);
  assert.ok(hold.some((e) => e.hold && e.prior === 0) && hold.some((e) => e.holdEnd) && !presses(hold).length);
  // two presses then a hold: the hold knows its 2 prior presses
  assert.ok(runG([["d", 0], ["u", 1], ["d", 391], ["u", 392], ["d", 782], ["u", 3000]]).some((e) => e.holdEnd && e.prior === 2));
  assert.equal(PressGrammar.pinIndex(2), 0);
});
await test("releaseOutcome: taken or nothing, from the effects and the answers", async () => {
  const end = { do: "talk-end" };
  assert.equal(releaseOutcome([end], [{ e: end, r: true }]), "release");
  assert.equal(releaseOutcome([end], [{ e: end, r: false }]), "nothing", "no talk was open");
  assert.equal(releaseOutcome([{ do: "talk-cancel" }], []), "nothing", "a quick press that does nothing");
  assert.equal(releaseOutcome([{ do: "talk-cancel" }], [], { counted: true }), "release", "counted toward a multi-press");
  const run = { do: "run", action: "cancel" };
  assert.equal(releaseOutcome([run], [{ e: run, r: "" }]), "nothing", "nothing to cancel");
  assert.equal(releaseOutcome([run], [{ e: run, r: undefined }]), "release");
  assert.equal(await releaseOutcome([run], [{ e: run, r: Promise.resolve("") }]), "nothing");
  assert.equal(await releaseOutcome([run], [{ e: run, r: Promise.resolve("hold") }]), "release");
  assert.equal(releaseOutcome([], []), "nothing", "an unassigned button");
  assert.equal(releaseOutcome([], [], { held: true }), "release", "its hold action ran at 0.6 s");
});
function soundRec() {
  const heard = [];
  return {
    heard,
    down: (k) => heard.push(["down", k]),
    up: (k, o) => (typeof o?.then === "function" ? o.then((v) => heard.push(["up", k, v])) : heard.push(["up", k, o])),
    nothing: (why) => heard.push(["nothing", why]),
  };
}
function clockCtx() {
  const c = { t: 0, pending: [] };
  c.timer = (fn, ms) => c.pending.push([c.t + ms, fn]);
  c.now = () => c.t;
  c.until = (t) => {
    for (;;) {
      c.pending.sort((a, b) => a[0] - b[0]);
      if (!c.pending.length || c.pending[0][0] > t) break;
      const [at, fn] = c.pending.shift();
      c.t = Math.max(c.t, at);
      fn();
    }
    c.t = t;
  };
  return c;
}
await test("old shell (build 2611120258): the page counts his double press and picks pinned agent 1, said; sounds for each", async () => {
  localStorage._ = {};
  const P = fakePlugin({ supported: true, multipress: { gapMs: 400, pins: 2 }, devices: [{ id: "d1", buttons: SMART }] });
  P.setPins = async () => {};
  const calls = [];
  const c = clockCtx();
  const sounds = soundRec();
  const ctx = { ...mpCtx(calls, [{ sid: "op", name: "Operator" }, { sid: "b", name: "Bee" }]), sounds, clog: (ev, d) => calls.push(["log", ev, d]) };
  const bm = mountButtonMap(ctx, P, { now: c.now, timer: c.timer });
  await bm.refresh();
  const press = (t0, ms) => {
    c.until(t0);
    P.listeners.button({ device: "d1", button: "ptt", phase: "down", t: t0 });
    c.until(t0 + ms);
    P.listeners.button({ device: "d1", button: "ptt", phase: "up", t: t0 + ms });
  };
  press(0, 1);
  press(391, 1);
  c.until(2000);
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls.filter((x) => x[0] === "select"), [["select", { sid: "op", say: true }]]);
  assert.ok(calls.some((x) => x[0] === "log" && x[1] === "button-multipress" && x[2].n === 2 && x[2].by === "page"));
  assert.deepEqual(calls.filter((x) => x[0] === "begin" || x[0] === "drop" || x[0] === "end").map((x) => x[0]), ["begin", "drop", "begin", "drop"], "each press is a dropped capture, never a sent talk");
  assert.deepEqual(sounds.heard, [["down", "d1|ptt"], ["up", "d1|ptt", "release"], ["down", "d1|ptt"], ["up", "d1|ptt", "release"]]);
  // The old shell's own pick of the same agent a moment later is not applied twice.
  await P.listeners.select({ sid: "op", name: "Operator", index: 0, n: 2, say: true });
  assert.equal(calls.filter((x) => x[0] === "select").length, 1);
  // A single quick press: taken at release, then the soft thud when the run ends at one.
  sounds.heard.length = 0;
  press(5000, 390);
  c.until(7000);
  assert.deepEqual(sounds.heard, [["down", "d1|ptt"], ["up", "d1|ptt", "release"], ["nothing", "single press"]]);
  // Two presses then a hold: the talk goes to pinned agent 1 from its first word.
  calls.length = 0;
  press(10000, 1);
  press(10391, 1);
  c.until(10782);
  P.listeners.button({ device: "d1", button: "ptt", phase: "down", t: 10782 });
  assert.deepEqual(calls.filter((x) => x[0] === "begin").at(-1), ["begin", { quiet: false, to: "op", undo: true }]);
  c.until(14000);
  P.listeners.button({ device: "d1", button: "ptt", phase: "up", t: 14000 });
  assert.deepEqual(calls.filter((x) => x[0] === "end").length, 1, "the hold is sent");
});
await test("new shell (grammar 2): the app counts; the page does not, and still sounds each press", async () => {
  localStorage._ = {};
  const P = fakePlugin({ supported: true, multipress: { gapMs: 450, grammar: 2 }, devices: [{ id: "d1", buttons: SMART }] });
  P.setPins = async () => {};
  const calls = [];
  const c = clockCtx();
  const sounds = soundRec();
  const bm = mountButtonMap({ ...mpCtx(calls, [{ sid: "op", name: "Operator" }]), sounds }, P, { now: c.now, timer: c.timer });
  await bm.refresh();
  for (const t of [0, 391]) {
    P.listeners.button({ device: "d1", button: "ptt", phase: "down", t });
    P.listeners.button({ device: "d1", button: "ptt", phase: "up", t: t + 1 });
  }
  c.until(3000);
  assert.equal(calls.filter((x) => x[0] === "select").length, 0);
  assert.equal(sounds.heard.length, 4);
});
await test("sounds: a quick tap with no multi-press is the thud at once; an action with nothing to act on too; the setting goes to the app", async () => {
  localStorage._ = SIDE_UNDO();
  const P = fakePlugin({ supported: true, devices: [{ id: "d1", buttons: SMART }] });
  const sounds = soundRec();
  let on = true;
  const ctx = { activeId: () => "a", sessions: () => sessions, isOperator: isOp, nameOf: (s) => s, settingsCard: () => null, sounds,
    pressSounds: () => on, setPressSounds: (v) => (on = v),
    actions: { talkBegin() {}, talkEnd: () => true, talkCancel() {}, cancel: async () => "", sendQuiet: () => "message" } };
  const bm = mountButtonMap(ctx, P);
  await bm.refresh();
  assert.equal(P.sent.at(-1).pressSounds, true);
  const tap = (key, ms) => {
    P.listeners.button({ device: "d1", button: key, phase: "down", t: 0 });
    P.listeners.button({ device: "d1", button: key, phase: "up", t: ms });
  };
  tap("ptt", 100);
  tap("ptt", 2000);
  tap("ch_up", 100); // cancel, with nothing being dictated
  tap("ch_down", 100); // send silently, taken
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(sounds.heard.filter((h) => h[0] === "up").map((h) => `${h[1]}:${h[2]}`),
    ["d1|ptt:nothing", "d1|ptt:release", "d1|ch_down:release", "d1|ch_up:nothing"], "cancel answers later (a promise): heard last");
  on = false;
  bm.soundsChanged();
  assert.equal(P.sent.at(-1).pressSounds, false);
});

// --- the single tap (Casey, 2026-11-12): pause a reply being spoken, resume a paused one, else nothing ---
async function tapRig(status, agents = [{ sid: "op", name: "Operator" }], { map = null, next = "skipped", nextOn = null } = {}) {
  localStorage._ = map ? { "fleetvoice.buttonMap": JSON.stringify(map) } : {};
  const P = fakePlugin({ supported: true, devices: [{ id: "d1", buttons: SMART }], ...status });
  P.setPins = async () => {};
  const calls = [];
  const c = clockCtx();
  const sounds = soundRec();
  let speech = "none";
  let listening = false;
  const base = mpCtx(calls, agents);
  let dpn = nextOn;
  const ctx = { ...base, sounds, speech: () => speech, listening: () => listening, clog: (ev, d) => calls.push(["log", ev, d]),
    ...(dpn == null ? {} : { doublePressNext: () => dpn }),
    actions: { ...base.actions, pauseSpeech: () => ((speech = "paused"), calls.push(["pause"])), resumeSpeech: () => ((speech = "playing"), calls.push(["resume"])),
      stop: () => ((speech = "none"), calls.push(["stop"])),
      // The play bar's Next (app.js messageSkip): "skipped" plays the next message; "" none after it.
      msgNext: () => (calls.push(["msgNext"]), next === "skipped" && (speech = "playing"), next) } };
  const bm = mountButtonMap(ctx, P, { now: c.now, timer: c.timer });
  await bm.refresh();
  const r = {
    P, calls, c, sounds, bm,
    set speech(v) { speech = v; },
    get speech() { return speech; },
    set listening(v) { listening = v; },
    setNext(v) { dpn = v; },
    press(t0, ms) {
      c.until(t0);
      P.listeners.button({ device: "d1", button: "ptt", phase: "down", t: t0 });
      c.until(t0 + ms);
      P.listeners.button({ device: "d1", button: "ptt", phase: "up", t: t0 + ms });
    },
    speechCalls: () => calls.filter((x) => ["pause", "resume", "stop"].includes(x[0])).map((x) => x[0]),
    installTalkOver(fn) {
      ctx.actions.talkOver = fn; // read at each hold (runHeld)
    },
    installPlayTop(fn) {
      ctx.actions.playTop = fn;
    },
  };
  return r;
}
const OLD = { multipress: { gapMs: 400 } }; // build 2611120258: the page counts
await test("single tap while a reply speaks: paused at the down (at once), kept paused, never stopped; no thud", async () => {
  const r = await tapRig(OLD);
  r.speech = "playing";
  r.P.listeners.action({ action: "stop", device: "d1", button: "ptt" }); // the old shell's stop at the down
  r.press(0, 1);
  assert.deepEqual(r.speechCalls(), ["pause"], "paused at the down, the shell's stop skipped");
  r.c.until(2000);
  assert.deepEqual(r.speechCalls(), ["pause"]);
  assert.equal(r.speech, "paused");
  assert.ok(r.calls.some((x) => x[1] === "button-tap" && x[2].act === "pause"));
  assert.ok(!r.sounds.heard.some((h) => h[0] === "nothing"), "it acted: no thud");
});
await test("single tap while paused: resumes (after the gap); a tap with nothing playing does nothing but the thud", async () => {
  const r = await tapRig(OLD);
  r.speech = "paused";
  r.press(0, 390);
  assert.deepEqual(r.speechCalls(), []);
  r.c.until(2000);
  assert.deepEqual(r.speechCalls(), ["resume"]);
  r.speech = "none";
  r.sounds.heard.length = 0;
  r.press(5000, 1);
  r.c.until(7000);
  assert.deepEqual(r.speechCalls(), ["resume"], "nothing new");
  assert.deepEqual(r.sounds.heard.at(-1), ["nothing", "single press"]);
});
await test("triple press while speaking: paused at once, not stopped when the agent is picked (the switch parks it, 2026-11-19); a hold stops it as talking starts", async () => {
  const r = await tapRig(OLD, [{ sid: "op", name: "Operator" }, { sid: "b", name: "B" }]);
  r.speech = "playing";
  r.press(0, 1);
  r.press(391, 1);
  r.press(782, 1);
  r.c.until(2000);
  assert.deepEqual(r.speechCalls(), ["pause"]);
  assert.ok(r.calls.some((x) => x[0] === "select" && x[1].sid === "b"), "a triple press: pinned agent 2, as before");
  assert.ok(!r.calls.some((x) => x[0] === "msgNext"), "only the double press is the next message");
  r.calls.length = 0;
  r.speech = "playing";
  r.c.until(5000);
  r.P.listeners.button({ device: "d1", button: "ptt", phase: "down", t: 5000 });
  assert.deepEqual(r.speechCalls(), ["pause"]);
  r.c.until(5600);
  assert.deepEqual(r.speechCalls(), ["pause", "stop"], "held 0.6 s: talking, the reply stops");
  r.c.until(8000);
  r.P.listeners.button({ device: "d1", button: "ptt", phase: "up", t: 8000 });
  r.c.until(9000);
  assert.deepEqual(r.speechCalls(), ["pause", "stop"]);
  assert.ok(r.calls.some((x) => x[0] === "end"), "the hold is sent");
});
// and that afternoon: "Paused should count as not speaking" (a double press while paused did
// nothing: it ran msgNext, which had no message after the newest reply he had paused, and a
// paused reply is not resumed, so nothing happened at all).
await test("talkPressAction: a double press while a reply plays is the next message, whatever is set; paused or the setting off: as set", () => {
  assert.equal(talkPressAction(null, 2, "playing"), "msgNext");
  assert.equal(talkPressAction(null, 2, "paused"), "pin1", "paused counts as not speaking: the double press as set (default pinned agent 1)");
  assert.equal(talkPressAction(null, 2, "none"), "pin1", "nothing speaking: pinned agent 1, as before");
  assert.equal(talkPressAction(undefined, 2, undefined), "pin1");
  assert.equal(talkPressAction(null, 3, "playing"), "pin2", "a triple press: unchanged");
  assert.equal(talkPressAction(null, 4, "paused"), "pin3");
  assert.equal(talkPressAction({ 2: "swap" }, 2, "playing"), "msgNext", "set to swap, a reply playing: the next message all the same");
  assert.equal(talkPressAction({ 2: "swap" }, 2, "paused"), "swap", "set to swap, paused: the swap");
  assert.equal(talkPressAction({ 2: "swap" }, 2, "none"), "swap");
  assert.equal(talkPressAction({ 2: null }, 2, "playing"), "msgNext", "set to Nothing, playing: still the next message");
  assert.equal(talkPressAction({ 2: null }, 2, "paused"), null, "set to Nothing, paused: Nothing");
  assert.equal(talkPressAction({ 2: "swap" }, 2, "playing", { next: false }), "swap", "the setting off: as set, always");
  assert.equal(talkPressAction(null, 2, "playing", { next: false }), "pin1");
  const his = { 2: "swap", 3: "pin1", 4: "pin2", 5: "pin3", 6: "pin4", 7: "pin5", 8: "pin6", 9: "pin7", 10: "pin8" };
  for (const speech of ["playing", "paused", "none"]) for (let n = 3; n <= 10; n++) assert.equal(talkPressAction(his, n, speech), `pin${n - 2}`, `his map, ${n} presses (${speech})`);
});
await test("his personal map: double swap, triple pinned agent 1 ... 10 presses pinned agent 8; kept exactly", () => {
  const his = { 2: "swap", 3: "pin1", 4: "pin2", 5: "pin3", 6: "pin4", 7: "pin5", 8: "pin6", 9: "pin7", 10: "pin8" };
  const m = normalizeMap({ target: "screen", gapMs: 450, pv: 2, devices: { d1: { name: "PTT-1", buttons: { b1: { press: null, hold: "talk", presses: his } } } } });
  assert.deepEqual(m.devices.d1.buttons.b1.presses, his, "every count kept (none equals its default)");
  for (const [k, v] of Object.entries(his)) assert.ok(okPress(v), `${k}: ${v} may go on a press count`);
});
await test("swap alternates on repeated double presses (the agent before this one; again goes back)", () => {
  let recent = touchRecent(touchRecent([], "a", "A"), "b", "B"); // talked to A, then B (B now)
  let current = "b";
  const seen = [];
  for (let i = 0; i < 4; i++) {
    const p = resolvePick("swap", { recent, current, info: (sid) => ({ sid, name: sid.toUpperCase() }) });
    seen.push(p.sid);
    current = p.sid;
    recent = touchRecent(recent, p.sid, p.name); // app.js select: noteTalkedTo after the pick
  }
  assert.deepEqual(seen, ["a", "b", "a", "b"]);
});
for (const [label, status, app] of [["page counts", OLD, false], ["app counts (grammar 2)", { multipress: { gapMs: 450, grammar: 2, plan: 1 } }, true]]) {
  const end = (r, n) => app && r.P.listeners.presses({ device: "d1", button: "ptt", n });
  const SWAP_MAP = { target: "screen", gapMs: 450, pv: 2, devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk", presses: { 2: "swap", 3: "pin1", 4: "pin2" } }, ch_up: { press: "playPrev", hold: null }, ch_down: { press: "playNext", hold: null } } } } };
  const dbl = (r) => (r.press(0, 1), r.press(391, 1), end(r, 2), r.c.until(2000));
  const acts = (r) => r.calls.filter((x) => ["pause", "resume", "stop", "msgNext", "select", "swap"].includes(x[0])).map((x) => x[0]);
  await test(`double press while a reply plays, switch on (${label}): the next message plays; paused at the first down, never stopped, no agent picked`, async () => {
    const r = await tapRig(status, undefined, { nextOn: true });
    r.speech = "playing";
    dbl(r);
    assert.deepEqual(acts(r), ["pause", "msgNext"]);
    assert.equal(r.speech, "playing", "the next message is playing, not left paused");
    assert.ok(r.calls.some((x) => x[1] === "button-presses" && x[2].action === "msgNext" && x[2].speaking));
  });
  await test(`double press while a reply plays, set to swap, switch on (${label}): the next message all the same`, async () => {
    const r = await tapRig(status, undefined, { map: SWAP_MAP, nextOn: true });
    r.speech = "playing";
    dbl(r);
    assert.deepEqual(acts(r), ["pause", "msgNext"]);
  });
  await test(`double press while paused, no next message (${label}): pinned agent 1, not a no-op (the reported bug)`, async () => {
    const r = await tapRig(status, undefined, { next: "" }); // the reply he paused is the newest: msgNext would find nothing
    r.speech = "paused";
    dbl(r);
    assert.deepEqual(acts(r), ["select"], "pinned agent 1 picked; no msgNext, no resume of his pause");
    assert.equal(r.calls.find((x) => x[0] === "select")[1].sid, "op");
    assert.ok(r.calls.some((x) => x[1] === "button-presses" && x[2].action === "pin1" && !x[2].speaking));
  });
  await test(`double press while paused, set to swap (${label}): the swap`, async () => {
    const r = await tapRig(status, [{ sid: "op", name: "Operator" }, { sid: "b", name: "B" }], { map: SWAP_MAP, next: "" });
    r.speech = "paused";
    dbl(r);
    assert.ok(!r.calls.some((x) => x[0] === "msgNext"), "not the next message");
    assert.ok(r.calls.some((x) => x[0] === "select" && x[1].sid === "op"), "swapped to the agent before this one (A -> Operator)");
    assert.ok(r.calls.some((x) => x[1] === "button-presses" && x[2].action === "swap"));
  });
  await test(`double press while a reply plays, no next message, switch on (${label}): msgNext's own answer, the reply goes on where it was`, async () => {
    const r = await tapRig(status, undefined, { next: "", nextOn: true });
    r.speech = "playing";
    dbl(r);
    assert.deepEqual(acts(r), ["pause", "msgNext", "resume"]);
  });
  await test(`double press with nothing speaking (${label}): pinned agent 1, as before`, async () => {
    const r = await tapRig(status);
    dbl(r);
    assert.ok(r.calls.some((x) => x[0] === "select" && x[1].sid === "op"));
    assert.ok(!r.calls.some((x) => x[0] === "msgNext"));
  });
  // Off by default since 2026-12-06 (B-053).
  await test(`by default, nothing set (${label}): a double press while a reply plays does what it is set to`, async () => {
    const r = await tapRig(status, [{ sid: "op", name: "Operator" }, { sid: "b", name: "B" }]);
    r.speech = "playing";
    dbl(r);
    assert.ok(r.calls.some((x) => x[0] === "select" && x[1].sid === "op"), "pinned agent 1, not the next message");
    assert.ok(!r.calls.some((x) => x[0] === "msgNext"));
    assert.ok(r.calls.some((x) => x[1] === "button-presses" && x[2].action === "pin1" && x[2].nextSwitch === false), "logged with the switch off");
  });
  await test(`the setting off (${label}): a double press while a reply plays does what it is set to`, async () => {
    const r = await tapRig(status, [{ sid: "op", name: "Operator" }, { sid: "b", name: "B" }], { nextOn: false });
    r.speech = "playing";
    dbl(r);
    assert.ok(r.calls.some((x) => x[0] === "select" && x[1].sid === "op"), "pinned agent 1");
    assert.ok(!r.calls.some((x) => x[0] === "msgNext"));
  });
  await test(`triple press while a reply plays (${label}): unchanged, pinned agent 2`, async () => {
    const r = await tapRig(status, [{ sid: "op", name: "Operator" }, { sid: "b", name: "B" }]);
    r.speech = "playing";
    r.press(0, 1);
    r.press(391, 1);
    r.press(782, 1);
    end(r, 3);
    r.c.until(2000);
    assert.ok(r.calls.some((x) => x[0] === "select" && x[1].sid === "b"));
    assert.ok(!r.calls.some((x) => x[0] === "msgNext"));
  });
}
await test("double press next: the app learns the setting with the map; a change through the bridge follows", async () => {
  const r = await tapRig({ multipress: { gapMs: 450, grammar: 2, plan: 1 } }, undefined, { nextOn: true });
  assert.equal(r.P.sent.at(-1)?.doublePressNext, true, "the app learns it with the map");
  r.setNext(false);
  r.bm.nextChanged();
  assert.equal(r.P.sent.at(-1).doublePressNext, false, "the app's copy follows a change through the bridge");
});
await test("mic button, switch on: two taps while a reply plays are the next message too (the talk button's counts); paused or nothing speaking: pinned agent 1", async () => {
  const r = await tapRig({ multipress: { gapMs: 450, grammar: 2, plan: 1 } }, undefined, { nextOn: true });
  r.speech = "paused"; // the first tap paused it (app.js micTap)
  r.bm.micPresses(2, "playing");
  assert.deepEqual(r.calls.filter((x) => ["select", "msgNext", "stop"].includes(x[0])).map((x) => x[0]), ["msgNext"]);
  r.calls.length = 0;
  r.bm.micPresses(2, "paused");
  assert.ok(r.calls.some((x) => x[0] === "select" && x[1].sid === "op"), "paused before the taps: pinned agent 1");
  r.calls.length = 0;
  r.bm.micPresses(2, "none");
  assert.ok(r.calls.some((x) => x[0] === "select" && x[1].sid === "op"));
  assert.ok(!r.calls.some((x) => x[0] === "msgNext"));
});
await test("mic button, by default: two taps while a reply plays do what the double press is set to (2026-12-06)", async () => {
  const r = await tapRig({ multipress: { gapMs: 450, grammar: 2, plan: 1 } });
  r.speech = "paused";
  r.bm.micPresses(2, "playing");
  assert.ok(r.calls.some((x) => x[0] === "select" && x[1].sid === "op"), "pinned agent 1");
  assert.ok(!r.calls.some((x) => x[0] === "msgNext"));
  assert.equal(r.P.sent.at(-1)?.doublePressNext, false, "the iPhone app is told off too");
});
await test("new shell (grammar 2): the app's run end decides the tap; a hold stops; the page pauses at the down", async () => {
  const r = await tapRig({ multipress: { gapMs: 450, grammar: 2 } });
  r.speech = "playing";
  r.press(0, 1);
  assert.deepEqual(r.speechCalls(), ["pause"]);
  r.P.listeners.presses({ device: "d1", button: "ptt", n: 1 });
  assert.equal(r.speech, "paused");
  r.press(1000, 1);
  r.P.listeners.presses({ device: "d1", button: "ptt", n: 1 });
  assert.deepEqual(r.speechCalls(), ["pause", "resume"]);
  r.press(3000, 2000);
  assert.deepEqual(r.speechCalls(), ["pause", "resume", "pause", "stop"]);
  r.sounds.heard.length = 0;
  r.press(9000, 1);
  r.P.listeners.presses({ device: "d1", button: "ptt", n: 1 });
  assert.deepEqual(r.sounds.heard.at(-1), ["nothing", "single press"], "nothing speaking: the thud");
});

// 2026-11-18 (Casey): with the page's
// talkOver, a hold over a playing reply pauses it for the talk instead of stopping it (the talk's
// outcome decides, talkpause.js); one he had paused before the press still stops.
for (const [label, status] of [["page counts", OLD], ["app counts (grammar 2)", { multipress: { gapMs: 450, grammar: 2 } }]]) {
  await test(`talkOver (${label}): a hold over a playing reply hands it to the talk, never Stop; paused before: talkOver("paused")`, async () => {
    const r = await tapRig(status);
    const over = [];
    r.installTalkOver((s) => over.push(s));
    r.speech = "playing";
    r.press(0, 2000);
    r.c.until(3000);
    assert.deepEqual(r.speechCalls(), ["pause"], "paused at the down, never stopped");
    assert.deepEqual(over, ["playing"], "the hold handed the playing reply to the talk");
    r.calls.length = 0;
    r.speech = "paused"; // he paused it himself (a single tap earlier)
    r.press(5000, 2000);
    r.c.until(8000);
    assert.deepEqual(r.speechCalls(), [], "nothing paused or stopped by the run itself");
    assert.deepEqual(over, ["playing", "paused"], "talkOver is told it was paused: the page stops it");
  });
}

// --- after a talk's release: the hold-back window (holdback.js), the one finger gestures ---
const HIS_SIDES = { target: "screen", gapMs: 450, pv: 2, devices: { d1: { name: "PTT-M", buttons: { ptt: { press: null, hold: "talk", presses: { 2: "swap" } }, ch_up: { press: "prev", hold: null }, ch_down: { press: "next", hold: null } } } } };
async function afterRig(status = OLD, { windowMs = 500, actions = {}, map = null } = {}) {
  localStorage._ = map ? { "fleetvoice.buttonMap": JSON.stringify(map), "fleetvoice.buttonDefaultsV": "3" } : SIDE_UNDO(); // Left cancels, Right sends silently (his choice; the defaults go back and forward)
  const P = fakePlugin({ supported: true, devices: [{ id: "d1", buttons: SMART }], ...status });
  P.setPins = async () => {};
  const calls = [];
  const c = clockCtx();
  const hb = new HoldBack({ now: c.now, timer: c.timer });
  let token = 0;
  let live = false; // a talk recording now (the app's hold)
  const verdicts = [];
  const watch = (w) => hb.wait(w).then((v) => verdicts.push([w.token, hb.outcome(w)]));
  const base = mpCtx(calls, [{ sid: "op", name: "Operator" }]);
  const ctx = { ...base, sounds: soundRec(), speech: () => "none", clog: (ev, d) => calls.push(["log", ev, d]),
    dictating: () => live || hb.reachable,
    holdBack: { windowOpen: () => hb.windowOpen, extend: () => hb.extend(), act: (k) => hb.act(k) },
    actions: { ...base.actions,
      talkBegin: (o) => ((live = true), calls.push(["begin", o])),
      talkEnd: () => {
        if (!live) return calls.push(["end-nothing"]), false;
        live = false;
        const w = hb.open(++token, windowMs);
        if (w) watch(w);
        calls.push(["end"]);
        return true;
      },
      talkCancel: () => ((live = false), calls.push(["drop"])),
      cancel: () => (live ? ((live = false), calls.push(["cancel-live"]), "hold") : hb.act("cancel") ? (calls.push(["cancel-held"]), "held") : ""),
      sendQuiet: () => (live ? ((live = false), calls.push(["quiet-live"]), "hold") : hb.act("quiet") ? (calls.push(["quiet-held"]), "held") : ""),
      ...actions,
    } };
  const bm = mountButtonMap(ctx, P, { now: c.now, timer: c.timer });
  await bm.refresh();
  const ev = (button, phase, t) => {
    c.until(Math.max(c.t, t));
    P.listeners.button({ device: "d1", button, phase, t });
  };
  return { P, calls, c, hb, verdicts, ev, flush: async (t) => (c.until(t), await new Promise((r) => setTimeout(r, 0))) };
}
await test("release only: it goes when the 0.5 s window closes", async () => {
  const r = await afterRig();
  r.ev("ptt", "down", 0);
  r.ev("ptt", "up", 3000);
  await r.flush(3499);
  assert.deepEqual(r.verdicts, []);
  await r.flush(3500);
  assert.deepEqual(r.verdicts, [[1, "send"]]);
});
await test("release, then one tap inside the window: sent silently once the gap passes with no second tap", async () => {
  const r = await afterRig();
  r.ev("ptt", "down", 0);
  r.ev("ptt", "up", 3000);
  r.ev("ptt", "down", 3390); // 0.39 s after release: inside the window
  r.ev("ptt", "up", 3391);
  await r.flush(3800);
  assert.deepEqual(r.verdicts, [], "held past the window while the tap may become a double");
  await r.flush(3391 + 450);
  assert.deepEqual(r.verdicts, [[1, "quiet"]]);
  assert.ok(!r.calls.some((x) => x[0] === "select"), "no pinned agent");
});
await test("release, then a double tap: cancelled, nothing sent, no agent picked", async () => {
  const r = await afterRig();
  r.ev("ptt", "down", 0);
  r.ev("ptt", "up", 3000);
  r.ev("ptt", "down", 3390);
  r.ev("ptt", "up", 3391);
  r.ev("ptt", "down", 3780);
  r.ev("ptt", "up", 3781);
  await r.flush(6000);
  assert.deepEqual(r.verdicts, [[1, "cancel"]]);
  assert.ok(!r.calls.some((x) => x[0] === "select"));
  await r.P.listeners.select({ sid: "op", name: "Operator", index: 0, n: 2, say: true }); // an older shell's own count
  assert.ok(!r.calls.some((x) => x[0] === "select"), "its pick for the same taps is not applied");
});
await test("release, then three or five quick taps (mashing): cancelled, nothing sent, no agent picked", async () => {
  for (const n of [3, 5]) {
    const r = await afterRig();
    r.ev("ptt", "down", 0);
    r.ev("ptt", "up", 3000);
    let t = 3300;
    for (let i = 0; i < n; i++) {
      r.ev("ptt", "down", t);
      r.ev("ptt", "up", t + 1);
      t += 390;
    }
    await r.flush(t + 3000);
    assert.deepEqual(r.verdicts, [[1, "cancel"]], `${n} taps`);
    assert.ok(!r.calls.some((x) => x[0] === "select"), `${n} taps pick no agent`);
  }
});
await test("a tap after the window: not about that message (it went); the usual tap rule", async () => {
  const r = await afterRig();
  r.ev("ptt", "down", 0);
  r.ev("ptt", "up", 3000);
  r.ev("ptt", "down", 3600);
  r.ev("ptt", "up", 3601);
  await r.flush(6000);
  assert.deepEqual(r.verdicts, [[1, "send"]]);
  assert.ok(r.calls.some((x) => x[1] === "button-tap" && x[2].act === "nothing"));
});
await test("a new hold inside the window (a slipped finger): the same message goes on, one send at the final release", async () => {
  const r = await afterRig();
  r.ev("ptt", "down", 0);
  r.ev("ptt", "up", 3000);
  r.ev("ptt", "down", 3390);
  await r.flush(3390 + 600);
  assert.deepEqual(r.verdicts, [[1, "join"]], "at 0.6 s it is a hold: joined, never sent alone");
  assert.ok(r.calls.some((x) => x[1] === "button-after" && x[2].act === "join"));
  r.ev("ptt", "up", 6000);
  await r.flush(6499);
  assert.deepEqual(r.verdicts, [[1, "join"]], "the joined message waits its own window");
  await r.flush(6500);
  assert.deepEqual(r.verdicts, [[1, "join"], [2, "send"]], "one message goes");
});
await test("his 7:17 PM log (2026-11-22, BTECH b1): a 51 ms release after a 19 s hold, held 1.7 s more: one message", async () => {
  const r = await afterRig();
  // 19:17:29.107 down; 19:17:48.263 up (lag 44 ms); 19:17:48.314 down; 19:17:50.015 up.
  r.ev("ptt", "down", 29107);
  r.ev("ptt", "up", 48263);
  r.ev("ptt", "down", 48314);
  await r.flush(48914);
  assert.deepEqual(r.verdicts, [[1, "join"]], "it used to send the first 171 chars here");
  r.ev("ptt", "up", 50015);
  await r.flush(50515);
  assert.deepEqual(r.verdicts, [[1, "join"], [2, "send"]]);
  assert.equal(r.calls.filter((x) => x[0] === "end").length, 2, "two releases, one message: the first carried into the second");
  assert.ok(!r.calls.some((x) => x[0] === "select" || x[0] === "drop"), "no agent, nothing dropped");
});
await test("his 4:35 PM log: a 223 ms release after a 5.3 s hold, held 0.94 s talking: one message", async () => {
  const r = await afterRig();
  r.ev("ptt", "down", 22529);
  r.ev("ptt", "up", 27794);
  r.ev("ptt", "down", 28017);
  r.ev("ptt", "up", 28960);
  await r.flush(29460);
  assert.deepEqual(r.verdicts, [[1, "join"], [2, "send"]]);
});
await test("his 5:29 PM log: a 503 ms press 0.5 s after a release (no speech): still a tap, sent silently", async () => {
  const r = await afterRig();
  r.ev("ptt", "down", 54050);
  r.ev("ptt", "up", 64980);
  r.ev("ptt", "down", 65477);
  r.ev("ptt", "up", 65976);
  await r.flush(65976 + 450);
  assert.deepEqual(r.verdicts, [[1, "quiet"]]);
});
await test("the app counts (grammar 2, as on his phone): the 7:17 PM slip joins; one tap still sends silently; two cancel", async () => {
  const G2 = { multipress: { gapMs: 450, grammar: 2, plan: 1 } };
  const r = await afterRig(G2);
  r.ev("ptt", "down", 29107);
  r.ev("ptt", "up", 48263);
  r.ev("ptt", "down", 48314);
  await r.flush(48914);
  assert.deepEqual(r.verdicts, [[1, "join"]]);
  r.ev("ptt", "up", 50015);
  await r.flush(50515);
  assert.deepEqual(r.verdicts, [[1, "join"], [2, "send"]]);
  const q = await afterRig(G2);
  q.ev("ptt", "down", 0);
  q.ev("ptt", "up", 3000);
  q.ev("ptt", "down", 3390);
  q.ev("ptt", "up", 3600);
  await q.P.listeners.presses({ device: "d1", button: "ptt", n: 1 });
  await q.flush(4000);
  assert.deepEqual(q.verdicts, [[1, "quiet"]]);
  const c2 = await afterRig(G2);
  c2.ev("ptt", "down", 0);
  c2.ev("ptt", "up", 3000);
  c2.ev("ptt", "down", 3200);
  c2.ev("ptt", "up", 3330);
  c2.ev("ptt", "down", 3480);
  c2.ev("ptt", "up", 3620);
  await c2.P.listeners.presses({ device: "d1", button: "ptt", n: 2 });
  await c2.flush(4500);
  assert.deepEqual(c2.verdicts, [[1, "cancel"]]);
  assert.ok(!c2.calls.some((x) => x[0] === "select"), "no pinned agent");
});
await test("taps first, then a hold inside the window: the held message goes at once, the new talk records", async () => {
  const r = await afterRig();
  r.ev("ptt", "down", 0);
  r.ev("ptt", "up", 3000);
  r.ev("ptt", "down", 3200);
  r.ev("ptt", "up", 3330);
  r.ev("ptt", "down", 3500);
  await r.flush(3500 + 600);
  assert.deepEqual(r.verdicts, [[1, "send"]], "after a tap the hold is a new message, as before");
  r.ev("ptt", "up", 6000);
  await r.flush(6500);
  assert.deepEqual(r.verdicts, [[1, "send"], [2, "send"]]);
});
await test("Left and Right inside the window (the shared code): Left cancels at its down; Right sends silently", async () => {
  const r = await afterRig();
  r.ev("ptt", "down", 0);
  r.ev("ptt", "up", 3000);
  r.ev("ch_up", "down", 3390);
  await r.flush(3391);
  assert.deepEqual(r.verdicts, [[1, "cancel"]], "at Left's down, not its release");
  r.ev("ch_up", "up", 3500);
  r.ev("ptt", "down", 5000);
  r.ev("ptt", "up", 8000);
  r.ev("ch_down", "down", 8200);
  r.ev("ch_down", "up", 8300);
  await r.flush(9000);
  assert.deepEqual(r.verdicts, [[1, "cancel"], [2, "quiet"]]);
});
await test("his 1:05 PM log: holding talk, Left down comes with talk up (one button at a time): Left sends it silently, once", async () => {
  const r = await afterRig();
  // 13:05:14.190 talk down; 13:05:16.920 Left down and talk up in one delivery (the page gets the
  // up 40 ms after Left's down); 13:05:17.309 Left up. Left while holding talk: send silently
  // (decision 10, 2026-11-19), whatever Left is set to (here Cancel).
  r.ev("ptt", "down", 14190);
  r.ev("ch_up", "down", 16920);
  r.ev("ptt", "up", 16920);
  r.ev("ch_up", "up", 17309);
  await r.flush(20000);
  assert.ok(r.calls.some((x) => x[0] === "quiet-live"), "Left sent the live talk silently");
  assert.ok(!r.calls.some((x) => x[0] === "end" || x[0] === "cancel-live"), "no second send, nothing else");
  // 13:05:31.739 talk down; 13:05:50.850 Left down, talk up, 13:05:50.851 Left up; then the
  // device reports talk down again (he still holds it): no new talk.
  r.calls.length = 0;
  r.ev("ptt", "down", 31739);
  r.ev("ch_up", "down", 50850);
  r.ev("ptt", "up", 50850);
  r.ev("ch_up", "up", 50851);
  r.ev("ptt", "down", 50852);
  r.ev("ptt", "up", 52000);
  await r.flush(55000);
  assert.deepEqual(r.calls.filter((x) => ["begin", "quiet-live", "cancel-live", "end", "drop"].includes(x[0])).map((x) => x[0]), ["begin", "quiet-live"]);
  assert.ok(r.calls.some((x) => x[1] === "button-ghost" && x[2].act === "re-down ignored"));
});
await test("decision 10, Right while holding talk cancels it; both orders of arrival; Left and Right alone keep their actions", async () => {
  const own = [];
  const r = await afterRig(OLD, { map: HIS_SIDES, actions: { prev: () => own.push("prev"), next: () => own.push("next") } });
  // Side down first, then the talk's phantom up.
  r.ev("ptt", "down", 1000);
  r.ev("ch_down", "down", 3000);
  r.ev("ptt", "up", 3040);
  r.ev("ch_down", "up", 3300);
  r.ev("ptt", "down", 3301); // he still holds talk: the device says so again
  r.ev("ptt", "up", 4000);
  await r.flush(6000);
  assert.deepEqual(r.calls.filter((x) => ["begin", "quiet-live", "cancel-live", "end", "drop", "cancel-held", "quiet-held"].includes(x[0])).map((x) => x[0]), ["begin", "cancel-live"], "cancelled once, no second release");
  // The talk's phantom up first, then Right (2 ms later): the up opened the hold-back moment, Right decides it.
  r.calls.length = 0;
  r.verdicts.length = 0;
  r.ev("ptt", "down", 10000);
  r.ev("ptt", "up", 12000);
  r.ev("ch_down", "down", 12002);
  r.ev("ch_down", "up", 12300);
  r.ev("ptt", "down", 12301); // still held: starts nothing
  r.ev("ptt", "up", 13000);
  await r.flush(16000);
  assert.deepEqual(r.calls.filter((x) => ["begin", "end", "cancel-held", "quiet-held", "drop"].includes(x[0])).map((x) => x[0]), ["begin", "end", "cancel-held"], "cancelled in its moment, no new talk");
  assert.deepEqual(r.verdicts.map((v) => v[1]), ["cancel"]);
  // Left the same way: sent silently.
  r.calls.length = 0;
  r.verdicts.length = 0;
  r.ev("ptt", "down", 20000);
  r.ev("ptt", "up", 22000);
  r.ev("ch_up", "down", 22001);
  r.ev("ch_up", "up", 22300);
  await r.flush(25000);
  assert.deepEqual(r.verdicts.map((v) => v[1]), ["quiet"]);
  assert.deepEqual(own, [], "never their own Go back or Skip");
  // Alone, no talk held: their own actions.
  r.ev("ch_up", "down", 30000);
  r.ev("ch_up", "up", 30390);
  r.ev("ch_down", "down", 31000);
  r.ev("ch_down", "up", 31390);
  await r.flush(33000);
  assert.deepEqual(own, ["prev", "next"]);
});
await test("the defaults move: his paired Pryme with the old Left = Cancel, Right = Send silently goes to Go back and Skip forward, once; a choice of his stays", async () => {
  const old = { target: "screen", gapMs: 450, devices: { d1: { name: "PTT-M", buttons: { ptt: { press: null, hold: "talk" }, ch_up: { press: "cancel", hold: null }, ch_down: { press: "sendQuiet", hold: null } } } } };
  const r = migrateSideDefaults(old, [{ id: "d1", buttons: SMART }]);
  assert.deepEqual(r.map.devices.d1.buttons.ch_up, { press: "playPrev", hold: null });
  assert.deepEqual(r.map.devices.d1.buttons.ch_down, { press: "playNext", hold: null }); // the holds are the next step (migrateSideHolds)
  const mine = JSON.parse(JSON.stringify(old));
  mine.devices.d1.buttons.ch_down.press = "stop";
  assert.deepEqual(migrateSideDefaults(mine, [{ id: "d1", buttons: SMART }]).moved, [], "he changed one: both stay");
  localStorage._ = { "fleetvoice.buttonMap": JSON.stringify(old) };
  const P = fakePlugin({ supported: true, devices: [{ id: "d1", buttons: SMART }] });
  let saved = 0;
  const bm = mountButtonMap({ activeId: () => "a", sessions: () => sessions, settingsCard: () => null, saved: () => saved++, actions: {} }, P);
  await bm.refresh();
  assert.equal(bm.map.devices.d1.buttons.ch_up.press, "playPrev");
  assert.equal(P.sent.at(-1).map.devices.d1.buttons.ch_down.press, "playNext", "the app's copy follows");
  assert.ok(saved >= 1, "and the bridge's (agents see it)");
  assert.equal(localStorage._["fleetvoice.buttonDefaultsV"], "3");
  assert.equal(bm.map.devices.d1.buttons.ch_up.hold, "speedDown", "and the hold step ran after it");
  // He sets Cancel back himself: not moved again.
  localStorage._["fleetvoice.buttonMap"] = JSON.stringify(old);
  const bm2 = mountButtonMap({ activeId: () => "a", sessions: () => sessions, settingsCard: () => null, actions: {} }, P);
  await bm2.refresh();
  assert.equal(bm2.map.devices.d1.buttons.ch_up.press, "cancel");
});

// --- press counts (Casey, 2026-11-19): a double press swaps to the previous agent; each count settable ---
await test("default press counts (version 2): double = pinned agent 1, triple = pinned agent 2, then 3 ... 9", () => {
  assert.equal(defaultPress(2), "pin1");
  assert.equal(pressFor(undefined, 2), "pin1");
  assert.equal(pressFor(null, 3), "pin2");
  assert.equal(pressFor({}, 4), "pin3");
  assert.equal(pressFor({}, 10), "pin9");
  assert.equal(pressFor({}, 11), null);
  assert.deepEqual(PRESS_COUNTS, [2, 3, 4, 5]);
  assert.equal(pressCountLabel(2), "Double press");
  assert.equal(pressCountLabel(4), "4 presses");
  assert.ok(ACTIONS.swap && ACTIONS.swap.label === "Swap to the previous agent" && ACTIONS.swap.slots.includes("press"));
});
await test("manual assignment: a count set, Nothing, one agent, back to the default; bad ones dropped", () => {
  let m = withDevices(null, [{ id: "d1", name: "SMART", buttons: SMART }]);
  m = assignPress(m, "d1", "ptt", 2, "swap");
  assert.deepEqual(m.devices.d1.buttons.ptt, { press: null, hold: "talk", presses: { 2: "swap" } });
  m = assignPress(m, "d1", "ptt", 3, "stop");
  m = assignPress(m, "d1", "ptt", 4, null);
  m = assignPress(m, "d1", "ptt", 5, "agent:flow-123");
  assert.deepEqual(m.devices.d1.buttons.ptt.presses, { 2: "swap", 3: "stop", 4: null, 5: "agent:flow-123" });
  assert.equal(pressFor(m.devices.d1.buttons.ptt.presses, 4), null, "Nothing");
  m = assignPress(m, "d1", "ptt", 2, "pin1");
  assert.ok(!("2" in m.devices.d1.buttons.ptt.presses), "the default again: not stored");
  m = assignPress(m, "d1", "ptt", 3, "talk"); // a hold only action: refused
  m = assignPress(m, "d1", "ptt", 3, "agent:bad id");
  assert.equal(m.devices.d1.buttons.ptt.presses["3"], "stop");
  assert.deepEqual(cleanPresses({ 1: "stop", 11: "stop", 2: "fly", 3: "pin2", 6: "repeat" }), { 1: "stop", 6: "repeat" }, "11, unknown, and a default: dropped; 1 is the single press since B-022 (Dec 6)");
  assert.deepEqual(cleanPresses({ 1: "stop", 6: "repeat" }, "side"), { 6: "repeat" }, "a side key has no count 1");
  assert.deepEqual(normalizeMap(JSON.parse(JSON.stringify(m))), m, "the stored map round trips");
});
const plEnv = (over = {}) => ({
  pins: [{ sid: "p1", name: "Operator" }, { sid: "p2", name: "FitBot" }, { sid: "p3", name: "SproutBot" }],
  current: "flow",
  recent: [{ sid: "flow", name: "TideOS" }, { sid: "od", name: "Operator Lab" }],
  isHere: (sid) => sid !== "gone",
  info: (sid) => (sid === "gone" ? null : { sid, name: sid.toUpperCase(), voice: "", speed: 1 }),
  roleAgent: (r) => (r === "operator" ? { sid: "p1", name: "Operator" } : null),
  ...over,
});
await test("resolvePick: swap, a pinned agent, next, one agent, the operator; nobody", () => {
  assert.equal(resolvePick("swap", plEnv()).sid, "od");
  assert.equal(resolvePick("pin2", plEnv()).sid, "p2");
  assert.equal(resolvePick("pin4", plEnv()), null);
  assert.equal(resolvePick("next", plEnv({ current: "p1" })).sid, "p2");
  assert.equal(resolvePick("prev", plEnv({ current: "p1" })).sid, "p3");
  assert.equal(resolvePick("agent:x9", plEnv()).sid, "x9");
  assert.equal(resolvePick("agent:gone", plEnv()), null);
  assert.equal(resolvePick("operator", plEnv()).sid, "p1");
  assert.equal(resolvePick("lastSpoke", plEnv()), null);
  assert.equal(resolvePick("swap", plEnv({ recent: [{ sid: "flow" }] })), null, "no previous agent");
  assert.equal(resolvePick("swap", plEnv({ recent: [{ sid: "flow" }, { sid: "gone", name: "Old" }] })), null, "gone");
  assert.equal(refusalWords("swap", plEnv({ recent: [{ sid: "flow" }] })), "No previous agent.");
  assert.equal(refusalWords("swap", plEnv({ recent: [{ sid: "flow" }, { sid: "gone", name: "Old" }] })), "Old is not here now.");
  assert.equal(refusalWords("pin4", plEnv()), "No pinned agent 4.");
});
await test("pressPlan (the installed app's list): the pins by default, a swap where set; a count that picks nobody holds the current agent", () => {
  assert.deepEqual(pressPlan(null, plEnv()).map((p) => p.sid), ["p1", "p2", "p3"]);
  assert.deepEqual(pressPlan({ 2: "swap" }, plEnv()).map((p) => p.sid), ["od", "p2", "p3"], "double set to swap: the previous agent");
  assert.deepEqual(pressPlan({ 2: "swap" }, plEnv({ recent: [] })).map((p) => p.sid), ["flow", "p2", "p3"], "no previous agent yet: triple still picks pinned agent 2");
  assert.deepEqual(pressPlan({ 2: "pin1", 3: "stop" }, plEnv()).map((p) => p.sid), ["p1", "flow", "p3"]);
  assert.deepEqual(pressPlan({ 3: null, 4: null }, plEnv()).map((p) => p.sid), ["p1"], "trailing counts that pick nobody: left out");
  assert.deepEqual(pressPlan(null, plEnv({ pins: [], recent: [] })), []);
});
const SWAP_MAP = { target: "screen", gapMs: 450, pv: 2, devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk", presses: { 2: "swap" } }, ch_up: { press: "playPrev", hold: null }, ch_down: { press: "playNext", hold: null } } } } };
function swapRig({ plan = false, recent = [{ sid: "a", name: "A" }, { sid: "op", name: "Operator" }], map = SWAP_MAP } = {}) {
  localStorage._ = map ? { "fleetvoice.buttonMap": JSON.stringify(map) } : {};
  const P = fakePlugin({ supported: true, multipress: { gapMs: 450, grammar: 2, ...(plan ? { plan: 1 } : {}) }, devices: [{ id: "d1", buttons: SMART }] });
  P.pinsSent = [];
  P.setPins = async (o) => P.pinsSent.push(o);
  const calls = [];
  const agents = [{ sid: "op", name: "Operator" }, { sid: "c", name: "Cee" }];
  const base = mpCtx(calls, agents);
  const ctx = { ...base, recent: () => recent, clog: (ev, d) => calls.push(["log", ev, d]),
    actions: { ...base.actions, stop: () => calls.push(["stop"]), refuse: (w, o) => calls.push(["refuse", w, o]) } };
  const bm = mountButtonMap(ctx, P, { now: () => 1000, timer: () => {} });
  return { P, calls, bm, ctx };
}
await test("page awake (the app counts): a double press swaps to the previous agent, said; the app's own pick for it is not applied", async () => {
  const r = swapRig();
  await r.bm.refresh();
  assert.deepEqual(r.P.pinsSent.at(-1).pins.map((p) => p.sid), ["op", "c"], "the installed app's list: the previous agent, then pinned agent 2");
  r.P.listeners.presses({ device: "d1", button: "ptt", n: 2 });
  await new Promise((res) => setTimeout(res, 0));
  assert.deepEqual(r.calls.filter((x) => x[0] === "select"), [["select", { sid: "op", say: true }]]);
  await r.P.listeners.select({ sid: "op", name: "Operator", index: 0, n: 2, say: true }); // the app's pick, right after
  assert.equal(r.calls.filter((x) => x[0] === "select").length, 1, "applied once");
  assert.ok(!r.calls.some((x) => x[0] === "stop"), "nothing speaking: nothing stopped");
  r.P.listeners.presses({ device: "d1", button: "ptt", n: 3 });
  await new Promise((res) => setTimeout(res, 0));
  assert.deepEqual(r.calls.filter((x) => x[0] === "select").at(-1), ["select", { sid: "c", say: true }], "triple: pinned agent 2");
});
await test("no previous agent: said in a few words, nothing switched; the app's none or placeholder pick is not applied", async () => {
  const r = swapRig({ recent: [{ sid: "a" }] });
  await r.bm.refresh();
  r.P.listeners.presses({ device: "d1", button: "ptt", n: 2 });
  await r.P.listeners.select({ sid: "a", name: "A", index: 0, n: 2, say: true }); // the installed app's placeholder
  assert.deepEqual(r.calls.filter((x) => x[0] === "refuse"), [["refuse", "No previous agent.", { quiet: false }]]);
  assert.ok(!r.calls.some((x) => x[0] === "select"));
});
await test("a count set to another action runs it (Stop speaking on a triple press); Nothing does nothing", async () => {
  const map = { target: "screen", gapMs: 450, devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk", presses: { 3: "stop", 4: null } }, ch_up: { press: "playPrev", hold: null }, ch_down: { press: "playNext", hold: null } } } } };
  const r = swapRig({ map });
  await r.bm.refresh();
  r.P.listeners.presses({ device: "d1", button: "ptt", n: 3 });
  assert.ok(r.calls.some((x) => x[0] === "stop"));
  assert.deepEqual(r.P.pinsSent.at(-1).pins.map((p) => p.sid), ["op"], "the installed app's list: the double press only (3 and 4 pick nobody)");
  const n = r.calls.length;
  r.P.listeners.presses({ device: "d1", button: "ptt", n: 4 });
  assert.ok(!r.calls.slice(n).some((x) => ["select", "stop", "refuse"].includes(x[0])));
});
await test("a press-plan app (next build) gets the real pins, the recent agents and the named ones", async () => {
  const map = { target: "screen", gapMs: 450, devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk", presses: { 5: "agent:c" } } } } } };
  const r = swapRig({ plan: true, map });
  await r.bm.refresh();
  const last = r.P.pinsSent.at(-1);
  assert.deepEqual(last.pins.map((p) => p.sid), ["op", "c"]);
  assert.deepEqual(last.recent.map((p) => p.sid), ["a", "op"]);
  assert.deepEqual(last.agents.map((p) => p.sid), ["c"]);
});

// The mic button's single tap is the Bluetooth single press (2026-11-19): one decision
// (singlePressAct) and the same handlers, so the two inputs cannot drift.
await test("single press rule: playing pauses, paused resumes, otherwise nothing", () => {
  assert.equal(singlePressAct("playing"), "pause");
  assert.equal(singlePressAct("paused"), "resume");
  assert.equal(singlePressAct("none"), "nothing");
  assert.equal(singlePressAct(undefined), "nothing");
});
await test("the mic tap uses the button's rule and the button's own handlers", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const bm = readFileSync(new URL("../buttonmap.js", import.meta.url), "utf8");
  const fnOf = (src, head) => {
    const i = src.indexOf(head);
    assert.ok(i >= 0, head);
    return src.slice(i, src.indexOf("\n}\n", i));
  };
  const runEnd = fnOf(bm, "  function runEnd(");
  assert.match(runEnd, /singlePressAct\(r\.speech\)/, "the button's run end decides with singlePressAct");
  const tap = fnOf(app, "function micTap(");
  assert.match(tap, /singlePressAct\(speech\)/, "the mic tap decides with singlePressAct");
  assert.match(tap, /queue\.isActive \? \(queue\.paused \? "paused" : "playing"\) : "none"/, "with the button map's own speech reading");
  const doIt = fnOf(app, "function micTapDo(");
  assert.match(doIt, /buttonPauseSpeech\(\)/, "pause: the button's handler");
  assert.match(doIt, /buttonResumeSpeech\(\)/, "resume: the button's handler");
  assert.match(doIt, /pressSounds\.nothing\("single press"\)/, "nothing: the button's thud, the same words");
  assert.match(app, /pauseSpeech: buttonPauseSpeech,\s*resumeSpeech: buttonResumeSpeech,/, "the button map is given the same handlers");
  const action = fnOf(app, "function tapAction(");
  assert.doesNotMatch(action, /voiceOff\(|leaveHandsFree\(/, "a tap never turns the mic off or leaves hands-free");
});

// Press count defaults, version 2 (2026-11-19 evening): a fresh install gets double = pinned
// agent 1; a map saved before keeps its double press as it was (swap), written out.
await test("press defaults: a map saved before the change keeps swap; a fresh install gets the new defaults", () => {
  const old = { target: "screen", gapMs: 450, devices: { d1: { name: "PTT-Z", buttons: { ptt: { press: null, hold: "talk" }, ch_up: { press: "prev", hold: null } } } } };
  let r = pressDefaultsMap(old);
  assert.ok(r.migrated);
  assert.equal(r.map.pv, PRESS_DEFAULTS_V);
  assert.deepEqual(r.map.devices.d1.buttons.ptt.presses, { 2: "swap" }, "the old default, written out");
  assert.equal(pressFor(r.map.devices.d1.buttons.ptt.presses, 2), "swap");
  assert.equal(pressFor(r.map.devices.d1.buttons.ptt.presses, 3), "pin2", "every other count as it was");
  assert.ok(!("presses" in r.map.devices.d1.buttons.ch_up), "a side button has no counts");
  const set = JSON.parse(JSON.stringify(old));
  set.devices.d1.buttons.ptt.presses = { 2: "stop", 3: null };
  assert.deepEqual(pressDefaultsMap(set).map.devices.d1.buttons.ptt.presses, { 2: "stop", 3: null }, "a count he set stays his");
  set.devices.d1.buttons.ptt.presses = { 2: "pin1" };
  assert.equal(pressFor(pressDefaultsMap(set).map.devices.d1.buttons.ptt.presses, 2), "pin1", "pin1 he set under version 1 stays pin1 (now the default, not stored)");
  r = pressDefaultsMap(r.map);
  assert.ok(!r.migrated, "once only (pv)");
  assert.deepEqual(r.map.devices.d1.buttons.ptt.presses, { 2: "swap" });
  const later = assignPress(r.map, "d1", "ptt", 2, "pin1"); // he picks the new default later: not stored
  assert.equal(pressFor(pressDefaultsMap(later).map.devices.d1.buttons.ptt.presses, 2), "pin1", "never migrated again");
  r = pressDefaultsMap(null);
  assert.ok(!r.migrated);
  assert.equal(r.map.pv, PRESS_DEFAULTS_V);
  const fresh = withDevices(r.map, [{ id: "d1", name: "PTT-Z", buttons: SMART }]);
  assert.equal(pressFor(fresh.devices.d1.buttons.ptt.presses, 2), "pin1", "fresh install: double = pinned agent 1");
  assert.deepEqual(explicitPresses(null), { 2: "pin1", 3: "pin2", 4: "pin3", 5: "pin4", 6: "pin5", 7: "pin6", 8: "pin7", 9: "pin8", 10: "pin9" });
  assert.equal(explicitPresses({ 2: "swap", 4: null })["2"], "swap");
  assert.equal(explicitPresses({ 2: "swap", 4: null })["4"], null);
});
await test("press defaults: a stored map from before is migrated at load, saved, and the app gets every count written out", async () => {
  localStorage._ = { "fleetvoice.buttonMap": JSON.stringify({ target: "screen", gapMs: 450, devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk" }, ch_up: { press: "playPrev", hold: null }, ch_down: { press: "playNext", hold: null } } } } }) };
  const P = fakePlugin({ supported: true, multipress: { gapMs: 450, grammar: 2 }, devices: [{ id: "d1", buttons: SMART }] });
  P.setPins = async () => {};
  const bm = mountButtonMap(mpCtx([], [{ sid: "op", name: "Operator" }]), P, { now: () => 1000, timer: () => {} });
  await bm.refresh();
  const saved = JSON.parse(localStorage._["fleetvoice.buttonMap"]);
  assert.equal(saved.pv, PRESS_DEFAULTS_V);
  assert.deepEqual(saved.devices.d1.buttons.ptt.presses, { 2: "swap" }, "his double press stays swap");
  const sent = P.sent.at(-1).map.devices.d1.buttons.ptt.presses;
  assert.equal(sent["2"], "swap");
  assert.equal(sent["3"], "pin2");
  // A fresh install (nothing stored): the new defaults, also in the app's copy.
  localStorage._ = {};
  const P2 = fakePlugin({ supported: true, multipress: { gapMs: 450, grammar: 2 }, devices: [{ id: "d1", buttons: SMART }] });
  P2.setPins = async () => {};
  const bm2 = mountButtonMap(mpCtx([], [{ sid: "op", name: "Operator" }]), P2, { now: () => 1000, timer: () => {} });
  await bm2.refresh();
  assert.equal(P2.sent.at(-1).map.devices.d1.buttons.ptt.presses["2"], "pin1");
  assert.ok(!JSON.parse(localStorage._["fleetvoice.buttonMap"]).devices.d1.buttons.ptt.presses, "defaults are not stored");
  // A fresh web view whose app kept a copy from before: that copy keeps swap.
  localStorage._ = {};
  const P3 = fakePlugin({ supported: true, multipress: { gapMs: 450, grammar: 2 }, devices: [{ id: "d1", buttons: SMART }],
    map: { target: "screen", gapMs: 450, devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk" } } } } } });
  P3.setPins = async () => {};
  const bm3 = mountButtonMap(mpCtx([], [{ sid: "op", name: "Operator" }]), P3, { now: () => 1000, timer: () => {} });
  await bm3.refresh();
  assert.equal(JSON.parse(localStorage._["fleetvoice.buttonMap"]).devices.d1.buttons.ptt.presses["2"], "swap");
});

// The triple press leaves the round (was its back).
await test("Lightning round on: a double press is its skip, a triple press leaves it, whatever is set; off: as set", () => {
  assert.equal(talkPressAction({ 2: "swap", 3: "stop" }, 2, "none", { rapid: true }), "rapidNext");
  assert.equal(talkPressAction({ 2: "operator", 3: "swap" }, 2, "none", { rapid: true }), "rapidNext", "his own map (2 operator): the round's next, never the operator");
  assert.equal(talkPressAction({ 2: "swap", 3: "stop" }, 2, "playing", { rapid: true }), "rapidNext", "also while a reply plays (not the next message)");
  assert.equal(talkPressAction({ 2: "swap", 3: "stop" }, 3, "paused", { rapid: true }), "rapidExit");
  assert.equal(talkPressAction({ 2: "operator", 3: "swap" }, 3, "none", { rapid: true }), "rapidExit", "his own map (3 swap): leaves the round");
  assert.equal(talkPressAction({ 2: "operator", 3: "rapidFire" }, 3, "none", { rapid: false }), "rapidFire", "off, set to Lightning round: the triple press enters it");
  assert.equal(talkPressAction({ 2: "operator", 3: "swap" }, 3, "none", { rapid: false }), "swap", "off: his triple press as set");
  assert.equal(talkPressAction(null, 4, "none", { rapid: true }), "pin3", "four presses: as set");
  assert.equal(talkPressAction({ 2: "swap", 3: "stop" }, 2, "none", { rapid: false }), "swap", "off: his double press");
  assert.equal(talkPressAction({ 2: "swap", 3: "stop" }, 3, "none"), "stop", "off: his triple press");
  assert.equal(talkPressAction(null, 2, "playing"), "msgNext", "off: the next message while a reply plays, as before");
});
await test("Lightning round presses through the map: the button and the mic taps; nobody to go to: the nothing sound", async () => {
  const stub = { status: async () => ({ supported: false, devices: [] }), addListener: () => {} };
  localStorage._ = { "fleetvoice.buttonMap": JSON.stringify({ target: "screen", gapMs: 500, devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk", presses: { 2: "swap", 3: "stop" } } } } } }) };
  let on = true;
  let waiting = true;
  const calls = [];
  const base = mpCtx(calls, [{ sid: "op", name: "Operator" }]);
  const ctx = { ...base, rapidOn: () => on, sounds: { nothing: (why) => calls.push(["nothing", why]) },
    actions: { ...base.actions, stop: () => calls.push(["stop"]), resumeSpeech: () => calls.push(["resume"]),
      rapidNext: () => (calls.push(["rapidNext"]), waiting), rapidExit: (o) => (calls.push(["rapidExit", o]), on) } };
  const bm = mountButtonMap(ctx, stub, { now: () => 1000, timer: () => {} });
  await bm.refresh();
  bm.micPresses(2, "none");
  bm.micPresses(3, "playing");
  assert.deepEqual(calls, [["rapidNext"], ["rapidExit", { speech: "playing" }]], "skip, then leave (the paused reply is the exit's to resume); no swap, no stop");
  calls.length = 0;
  waiting = false;
  bm.micPresses(2, "playing");
  assert.deepEqual(calls, [["rapidNext"], ["resume"], ["nothing", "lightning round: nobody else waiting"]], "nobody else: the reply goes on, the nothing sound");
  calls.length = 0;
  on = false;
  bm.micPresses(3, "none");
  bm.micPresses(2, "none");
  await new Promise((r) => setTimeout(r, 0));
  assert.ok(calls.some((x) => x[0] === "stop"), "off: his triple press (Stop speaking)");
  assert.ok(calls.some((x) => x[0] === "select"), "off: his double press (swap)");
  assert.ok(!calls.some((x) => x[0] === "rapidNext" || x[0] === "rapidExit"));
});
await test("Lightning round's triple press with the round already off elsewhere: the reply goes on, the nothing sound", async () => {
  const stub = { status: async () => ({ supported: false, devices: [] }), addListener: () => {} };
  localStorage._ = { "fleetvoice.buttonMap": JSON.stringify({ target: "screen", gapMs: 500, devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk", presses: { 2: "operator", 3: "swap" } } } } } }) };
  const calls = [];
  const base = mpCtx(calls, [{ sid: "op", name: "Operator" }]);
  const ctx = { ...base, rapidOn: () => true, sounds: { nothing: (why) => calls.push(["nothing", why]) },
    actions: { ...base.actions, resumeSpeech: () => calls.push(["resume"]), rapidExit: () => (calls.push(["rapidExit"]), false) } };
  const bm = mountButtonMap(ctx, stub, { now: () => 1000, timer: () => {} });
  await bm.refresh();
  bm.micPresses(3, "playing");
  assert.deepEqual(calls, [["rapidExit"], ["resume"], ["nothing", "lightning round: already off"]]);
});
// H-046 (Dec 8): his next at the round's end answers with the round's end sound (actions.roundEnd
// true), never the thud as well; off or muted (roundEnd false): the thud as before. Back is unchanged.
await test("Lightning round's end: next with nobody to go to plays the end sound, not the thud", async () => {
  const stub = { status: async () => ({ supported: false, devices: [] }), addListener: () => {} };
  localStorage._ = { "fleetvoice.buttonMap": JSON.stringify({ target: "screen", gapMs: 500, devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk", presses: { 2: "swap", 3: "stop" } } } } } }) };
  let handled = true;
  const calls = [];
  const base = mpCtx(calls, [{ sid: "op", name: "Operator" }]);
  const ctx = { ...base, rapidOn: () => true, sounds: { nothing: (why) => calls.push(["nothing", why]) },
    actions: { ...base.actions, stop: () => calls.push(["stop"]), resumeSpeech: () => calls.push(["resume"]),
      rapidNext: () => (calls.push(["rapidNext"]), false), rapidExit: () => (calls.push(["rapidExit"]), true),
      roundEnd: (how) => (calls.push(["roundEnd", how]), handled) } };
  const bm = mountButtonMap(ctx, stub, { now: () => 1000, timer: () => {} });
  await bm.refresh();
  bm.micPresses(2, "playing");
  assert.deepEqual(calls, [["rapidNext"], ["resume"], ["roundEnd", "button-presses"]], "the reply goes on, the end sound, no thud");
  calls.length = 0;
  bm.micPresses(2, "none");
  assert.deepEqual(calls, [["rapidNext"], ["roundEnd", "button-presses"]], "every press");
  calls.length = 0;
  handled = false;
  bm.micPresses(2, "none");
  assert.deepEqual(calls, [["rapidNext"], ["roundEnd", "button-presses"], ["nothing", "lightning round: nobody else waiting"]], "off or muted: the thud as before");
  calls.length = 0;
  handled = true;
  bm.micPresses(3, "none");
  assert.deepEqual(calls, [["rapidExit"]], "the triple press at the end: leaves the round, no end sound, no thud (its own sound is the round's, app.js rapidSet)");
});
// The mic button's taps share the talk key's press counts (decision 2, 2026-11-19): one map, two inputs.
await test("mic taps: the talk button's counts, through runPress, also without the ButtonLink plugin", async () => {
  const stub = { status: async () => ({ supported: false, devices: [] }), addListener: () => {} };
  const ctxOf = (calls, agents) => {
    const base = mpCtx(calls, agents);
    return { ...base, recent: () => [{ sid: "a", name: "A" }, { sid: "op", name: "Operator" }], actions: { ...base.actions, stop: () => calls.push(["stop"]), refuse: (w, o) => calls.push(["refuse", w, o]), resumeSpeech: () => calls.push(["resume"]) } };
  };
  // His map (saved before the change: double = swap) on a browser with no plugin.
  localStorage._ = { "fleetvoice.buttonMap": JSON.stringify({ target: "screen", gapMs: 500, devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk", presses: { 3: "stop" } } } } } }) };
  let calls = [];
  let bm = mountButtonMap(ctxOf(calls, [{ sid: "op", name: "Operator" }, { sid: "c", name: "Cee" }]), stub, { now: () => 1000, timer: () => {} });
  await bm.refresh();
  assert.equal(bm.gapMs(), 500, "the same gap setting");
  bm.micPresses(2, "none");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls.filter((x) => x[0] === "select"), [["select", { sid: "op", say: true }]], "double tap: swap to the previous agent, its name said");
  bm.micPresses(3, "playing");
  assert.ok(calls.some((x) => x[0] === "stop"), "triple tap: his Stop speaking");
  // A fresh install: double tap = pinned agent 1.
  localStorage._ = {};
  calls = [];
  bm = mountButtonMap(ctxOf(calls, [{ sid: "c", name: "Cee" }, { sid: "op", name: "Operator" }]), stub, { now: () => 1000, timer: () => {} });
  await bm.refresh();
  bm.micPresses(2, "none");
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(calls.filter((x) => x[0] === "select"), [["select", { sid: "c", say: true }]], "fresh: pinned agent 1");
  calls.length = 0;
  bm.micPresses(5, "playing");
  assert.ok(calls.some((x) => x[0] === "flash" || x[0] === "refuse") || calls.some((x) => x[0] === "resume"), "no pinned agent 4: nothing switched");
});
// --- side keys (Casey, 2026-11-19): holds step the speed, migration, the page runs their gestures ---
await test("side holds move once: Left = slower, Right = faster where he never set a hold; his holds and presses stay", () => {
  const map = { target: "screen", gapMs: 450, devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk" }, ch_up: { press: "playPrev", hold: null }, ch_down: { press: "stop", hold: "repeat" } } } } };
  const r = migrateSideHolds(map, [{ id: "d1", buttons: SMART }]);
  assert.deepEqual(r.map.devices.d1.buttons.ch_up, { press: "playPrev", hold: "speedDown" });
  assert.deepEqual(r.map.devices.d1.buttons.ch_down, { press: "stop", hold: "repeat" }, "a hold of his stays");
  assert.deepEqual(r.map.devices.d1.buttons.ptt, { press: null, hold: "talk" });
  assert.deepEqual(r.moved, ["ch_up"]);
  assert.deepEqual(migrateSideHolds(map, [{ id: "d1", buttons: [{ key: "ptt", main: true }] }]).moved, [], "a one-button device: nothing");
  assert.deepEqual(migrationsDue(null), ["sides", "holds"]);
  assert.deepEqual(migrationsDue("2"), ["holds"]);
  assert.deepEqual(migrationsDue("3"), []);
});
await test("side keys keep their press counts (default Nothing) and a talk key its own", () => {
  let m = withDevices(null, [{ id: "d1", buttons: SMART }]);
  m = assignPress(m, "d1", "ch_up", 2, "stop");
  m = assignPress(m, "d1", "ch_up", 3, "swap");
  m = assignPress(m, "d1", "ch_up", 4, null);
  assert.deepEqual(m.devices.d1.buttons.ch_up.presses, { 2: "stop", 3: "swap" }, "Nothing is a side key's default: not stored");
  m = assignPress(m, "d1", "ptt", 2, "pin1");
  assert.equal(m.devices.d1.buttons.ptt.presses, undefined, "the talk key's default (pinned agent 1): not stored");
  assert.deepEqual(normalizeMap(m).devices.d1.buttons.ch_up.presses, { 2: "stop", 3: "swap" });
});
await test("page: Left and Right speaking skip and step the speed; a hold steps every 0.8 s; the release sounds as taken", async () => {
  localStorage._ = {};
  const P = fakePlugin({ supported: true, multipress: { grammar: 2, plan: 1 }, devices: [{ id: "d1", name: "SMART", connected: true, confidence: "confirmed", buttons: SMART }] });
  P.setPins = async () => {};
  let clock = 0;
  const pending = [];
  const calls = [];
  const ups = [];
  let speaking = true;
  const ctx = {
    activeId: () => "a", sessions: () => sessions, lastSentTo: () => null, isOperator: isOp, nameOf: (s) => s, settingsCard: () => null,
    speech: () => (speaking ? "playing" : "none"),
    sounds: { down() {}, up: (k, o) => ups.push(o), nothing() {} },
    actions: {
      talkBegin() {}, talkEnd() {}, talkCancel() {},
      playPrev: () => (calls.push("prev"), "back"),
      playNext: () => (calls.push("next"), "next"),
      speedUp: (o) => (calls.push(`up@${o.step}`), speaking ? "faster" : ""),
      speedDown: (o) => (calls.push(`down@${o.step}`), speaking ? "slower" : ""),
    },
  };
  const run = (ms) => {
    for (;;) {
      pending.sort((a, b) => a[0] - b[0]);
      if (!pending.length || pending[0][0] > ms) break;
      const [at, fn] = pending.shift();
      clock = at;
      fn();
    }
    clock = ms;
  };
  const bm = mountButtonMap(ctx, P, { now: () => clock, timer: (fn, ms) => pending.push([clock + ms, fn]) });
  await bm.refresh();
  assert.equal(bm.map.devices.d1.buttons.ch_down.hold, "speedUp");
  const ev = (button, phase, t) => (run(t), P.listeners.button({ device: "d1", button, phase, t }));
  ev("ch_up", "down", 0);
  ev("ch_up", "up", 100);
  ev("ch_down", "down", 300);
  ev("ch_down", "up", 400);
  assert.deepEqual(calls, ["prev", "next"], "single presses act at their release (no double set)");
  calls.length = 0;
  ev("ch_down", "down", 1000);
  run(1821);
  assert.deepEqual(calls, [], "821 ms down (a tap on his ring's grid): no step yet (side hold line 1 s)");
  run(2000);
  run(2800);
  ev("ch_down", "up", 2900);
  run(5000);
  assert.deepEqual(calls, ["up@0", "up@1"], "held 1.9 s: two steps (at 1 s, then 0.8 s on)");
  assert.equal(ups.at(-1), "release");
  calls.length = 0;
  speaking = false;
  ev("ch_up", "down", 6000);
  run(7100);
  ev("ch_up", "up", 7200);
  assert.deepEqual(calls, ["down@0"]);
  assert.equal(ups.at(-1), "nothing", "nothing speaking: the hold is heard as the thud");
});
await test("page: the grid (one Buttons line) shows Talk, Left and Right; a cell change stores the count", async () => {
  localStorage._ = {};
  const P = fakePlugin({ supported: true, multipress: { grammar: 2, plan: 1 }, devices: [{ id: "d1", name: "SMART", connected: true, confidence: "confirmed", buttons: SMART }] });
  P.setPins = async () => {};
  let html = "";
  const listeners = {};
  const sec = { id: "buttonsSection", addEventListener: (n, fn) => (listeners[n] = fn), set innerHTML(v) { html = v; }, get innerHTML() { return html; }, remove() {} };
  const card = { querySelector: () => (card.sec ? sec : null), appendChild: () => (card.sec = true) };
  globalThis.document.createElement = () => sec;
  const bm = mountButtonMap({ activeId: () => "a", sessions: () => sessions, settingsCard: () => card, saved() {}, pinnedAgents: () => [], actions: {} }, P);
  await bm.refresh();
  assert.match(html, /<details class="bgrid-wrap" id="buttonsGrid"><summary><span>Buttons<\/span>/);
  assert.match(html, /<div class="bg-col">Talk<\/div><div class="bg-col">Left<\/div><div class="bg-col">Right<\/div>/);
  assert.match(html, /Pause or resume/, "the talk key's single press: the single tap rule");
  assert.match(html, /aria-label="Left, Double" data-btn="d1\|ch_up" data-presses="2"/);
  assert.match(html, /speaking: a sentence back/);
  assert.match(html, /while speaking, \+0.5x/);
  assert.doesNotMatch(html, /data-presses="4"/, "4 and more: one line until opened");
  listeners.change({ target: { dataset: { btn: "d1|ch_up", presses: "2" }, value: "stop" } });
  assert.deepEqual(bm.map.devices.d1.buttons.ch_up.presses, { 2: "stop" });
  assert.equal(P.sent.at(-1).map.devices.d1.buttons.ch_up.presses[2], "stop", "the app's copy follows");
  listeners.click({ target: { closest: (sel) => (sel === ".bg-more" ? {} : null) } });
  assert.match(html, /data-presses="4"/, "opened: 4, 5 and 6 presses");
  delete globalThis.document.createElement;
});

// Left and Right together (decision 4, his 8:22 PM test): hands-free on or off; neither key's own
// gesture, nor the first key's phantom up 40 ms later.
await test("Left and Right together: hands-free toggles, neither key's action runs (the phantom up too)", async () => {
  const hf = [];
  const r = await afterRig(OLD, { map: HIS_SIDES, actions: { handsfree: () => hf.push("hf"), prev: () => hf.push("prev"), next: () => hf.push("next") } });
  r.ev("ch_down", "down", 1000);
  r.ev("ch_up", "down", 1002);
  r.ev("ch_down", "up", 1042); // the device drops one bit while both are held
  r.ev("ch_up", "up", 1600);
  await r.flush(3000);
  assert.deepEqual(hf, ["hf"]);
  assert.ok(r.calls.some((x) => x[1] === "button-chord"));
  r.ev("ch_up", "down", 5000);
  r.ev("ch_down", "down", 5060);
  r.ev("ch_up", "up", 5100);
  r.ev("ch_down", "up", 5500);
  await r.flush(7000);
  assert.deepEqual(hf, ["hf", "hf"], "the other way round, 60 ms apart");
  r.ev("ch_up", "down", 9000);
  r.ev("ch_down", "down", 9010);
  await r.flush(10500); // held together past the hold line: still only the chord
  r.ev("ch_up", "up", 10500);
  r.ev("ch_down", "up", 10510);
  await r.flush(12000);
  assert.deepEqual(hf, ["hf", "hf", "hf"], "held together: no Slower or Faster either");
});
await test("a lone Left or Right still runs its own action; a quick one waits at most the chord window", async () => {
  const hf = [];
  const r = await afterRig(OLD, { map: HIS_SIDES, actions: { handsfree: () => hf.push("hf"), prev: () => hf.push("prev"), next: () => hf.push("next") } });
  r.ev("ch_up", "down", 1000);
  r.ev("ch_up", "up", 1000); // 0 ms: down and up in one delivery
  assert.deepEqual(hf, [], "waits out the chord window");
  await r.flush(1000 + CHORD_MS);
  assert.deepEqual(hf, ["prev"]);
  r.ev("ch_down", "down", 2000);
  r.ev("ch_down", "up", 2390); // a normal 390 ms press: at once
  assert.deepEqual(hf, ["prev", "next"]);
  r.ev("ch_up", "down", 4000);
  r.ev("ch_down", "down", 4400); // 400 ms apart (his fourth try): two presses, no chord
  r.ev("ch_up", "up", 4790);
  r.ev("ch_down", "up", 4800);
  await r.flush(6000);
  assert.deepEqual(hf, ["prev", "next", "prev", "next"]);
});

// Decision 6 (2026-11-19): a single press with nothing speaking or paused plays the topmost reply on
// screen (app.js playTopVisible); none on screen: the thud.
await test("single press, nothing speaking: the topmost reply on screen plays; none there: the thud", async () => {
  const r = await tapRig({ multipress: { gapMs: 450, grammar: 2 } });
  let shown = true;
  const played = [];
  r.installPlayTop(() => (shown ? (played.push("top"), true) : false));
  r.sounds.heard.length = 0;
  r.press(1000, 1);
  r.P.listeners.presses({ device: "d1", button: "ptt", n: 1 });
  assert.deepEqual(played, ["top"]);
  assert.ok(!r.sounds.heard.some((x) => x[0] === "nothing"), "no thud when it plays");
  shown = false;
  r.press(3000, 1);
  r.P.listeners.presses({ device: "d1", button: "ptt", n: 1 });
  assert.deepEqual(r.sounds.heard.at(-1), ["nothing", "single press"]);
  r.speech = "paused"; // a reply paused: it resumes (decision 1), the topmost is not asked
  r.press(5000, 1);
  r.P.listeners.presses({ device: "d1", button: "ptt", n: 1 });
  assert.deepEqual(played, ["top"]);
  assert.deepEqual(r.speechCalls().at(-1), "resume");
});

// client.log 16:34:50: wake
// (FitBot) -> b1 down/up (talk-begin, talk-cancel: dictation-cancel "cancel button") ->
// button-multipress n 1 by app -> button-tap nothing -> play-top. A press that ends listening is
// consumed by the cancel.
await test("single press while listening (a Hey message): it cancels, and nothing plays or resumes", async () => {
  for (const speech of ["none", "paused", "playing"]) {
    const r = await tapRig({ multipress: { gapMs: 450, grammar: 2 } });
    const played = [];
    r.installPlayTop(() => (played.push("top"), true));
    r.speech = speech;
    r.listening = true; // the "Hey FitBot" message is being taken
    r.press(1000, 220);
    r.listening = false; // the talk cancel ended it
    r.P.listeners.presses({ device: "d1", button: "ptt", n: 1 });
    assert.ok(r.calls.some((x) => x[0] === "drop"), `${speech}: the talk cancel ran`);
    assert.deepEqual(played, [], `${speech}: no play`);
    assert.deepEqual(r.speechCalls(), [], `${speech}: the reply is left alone (no pause, no resume)`);
    assert.ok(r.calls.some((x) => x[1] === "button-tap" && x[2].act === "cancel"), `${speech}: logged as a cancel`);
    assert.ok(!r.sounds.heard.some((x) => x[0] === "nothing"), `${speech}: no thud`);
    // The next press, nothing listening: the usual rule again.
    r.press(3000, 1);
    r.P.listeners.presses({ device: "d1", button: "ptt", n: 1 });
    assert.ok(played.length === 1 || r.speechCalls().length === 1, `${speech}: the next press acts as before`);
  }
});
await test("listening, the page counts (older shell): a single press still only cancels", async () => {
  const r = await tapRig(OLD);
  const played = [];
  r.installPlayTop(() => (played.push("top"), true));
  r.listening = true;
  r.press(0, 1);
  r.listening = false;
  r.c.until(2000);
  assert.deepEqual(played, []);
  assert.ok(r.calls.some((x) => x[1] === "button-tap" && x[2].act === "cancel"));
});
await test("listening, two presses: the press count still acts (a pinned agent)", async () => {
  const r = await tapRig({ multipress: { gapMs: 450, grammar: 2 } });
  r.listening = true;
  r.press(1000, 1);
  r.press(1300, 1);
  r.listening = false;
  r.P.listeners.presses({ device: "d1", button: "ptt", n: 2 });
  assert.ok(!r.calls.some((x) => x[1] === "button-tap"), "not the single press rule");
  assert.ok(r.calls.some((x) => x[1] === "button-presses" && x[2].n === 2), "the count's own action");
});
await test("the app gets the page's listening (setMap listening), on change and renewed while on", async () => {
  localStorage._ = {};
  const P = fakePlugin({ supported: true, devices: [{ id: "d1", buttons: SMART }] });
  P.setPins = async () => {};
  let on = false;
  let t = 1000;
  const ctx = { ...mpCtx([], []), listening: () => on };
  const bm = mountButtonMap(ctx, P, { now: () => t, timer: () => {} });
  await bm.refresh();
  assert.equal(P.sent.at(-1).listening, false);
  const n0 = P.sent.length;
  bm.noteListening();
  assert.equal(P.sent.length, n0, "unchanged: nothing sent");
  on = true;
  bm.noteListening();
  assert.equal(P.sent.at(-1).listening, true);
  const n1 = P.sent.length;
  t += 5000;
  bm.noteListening();
  assert.equal(P.sent.length, n1, "still on, soon after: nothing sent");
  t += 20_000;
  bm.noteListening();
  assert.equal(P.sent.length, n1 + 1, "still on after 20 s: renewed");
  on = false;
  bm.noteListening();
  assert.equal(P.sent.at(-1).listening, false);
});

await test("the app gets the reply topmost on screen (top), for a single press away with nothing speaking", async () => {
  localStorage._ = {};
  const P = fakePlugin({ supported: true, devices: [{ id: "d1", buttons: SMART }] });
  P.setPins = async () => {};
  let top = { sid: "a", turn_id: "t1", texts: ["One.", "Two."], voice: "v", speed: 1, name: "A" };
  const ctx = { ...mpCtx([], []), topReply: () => top };
  const bm = mountButtonMap(ctx, P, { now: () => 1000, timer: () => {} });
  await bm.refresh();
  assert.deepEqual(P.sent.at(-1).top, top);
  top = null;
  bm.retarget();
  assert.ok(!("top" in P.sent.at(-1)), "none: not sent");
});

// The page's word is sent with no top too (topSid), so the app's own older reply never wins away.
await test("topSid: the session the word is about goes with every push, with a top or without", async () => {
  localStorage._ = {};
  const P = fakePlugin({ supported: true, devices: [{ id: "d1", buttons: SMART }] });
  P.setPins = async () => {};
  let top = { sid: "a", turn_id: "t1", texts: ["One."] };
  let sid = "a";
  const ctx = { ...mpCtx([], []), topReply: () => top, topSid: () => sid };
  const bm = mountButtonMap(ctx, P, { now: () => 1000, timer: () => {} });
  await bm.refresh();
  assert.equal(P.sent.at(-1).topSid, "a");
  top = null;
  bm.retarget();
  assert.ok(!("top" in P.sent.at(-1)) && P.sent.at(-1).topSid === "a", "nothing newer than his message: no top, the session still named");
  sid = null;
  bm.retarget();
  assert.ok(!("topSid" in P.sent.at(-1)), "no session: none");
  const old = mountButtonMap({ ...mpCtx([], []), topReply: () => ({ sid: "b", turn_id: "t2", texts: ["Two."] }) }, P, { now: () => 1000, timer: () => {} });
  await old.refresh();
  assert.equal(P.sent.at(-1).topSid, "b", "a page context without topSid: the top's own session");
});

// Loop L-114 (2026-12-03): away from the app a single tap pauses another app's media; the switch
// sits with the other button settings, on by default, shown only when the app can do it.
await test("pause other media: the app learns the switch with the map; shown only when the app has it", async () => {
  localStorage._ = {};
  const P = fakePlugin({ supported: true, multipress: { grammar: 2, plan: 1 }, away: { top: true, pauseOthers: true }, devices: [{ id: "d1", name: "SMART", connected: true, confidence: "confirmed", buttons: SMART }] });
  P.setPins = async () => {};
  let on = true;
  let html = "";
  const listeners = {};
  const sec = { id: "buttonsSection", addEventListener: (n, fn) => (listeners[n] = fn), set innerHTML(v) { html = v; }, get innerHTML() { return html; }, remove() {} };
  const card = { querySelector: () => (card.sec ? sec : null), appendChild: () => (card.sec = true) };
  globalThis.document.createElement = () => sec;
  const bm = mountButtonMap({ activeId: () => "a", sessions: () => sessions, settingsCard: () => card, saved() {}, pinnedAgents: () => [], actions: {},
    pauseOtherMedia: () => on, setPauseOtherMedia: (v) => (on = v) }, P);
  await bm.refresh();
  assert.equal(P.sent.at(-1).pauseOtherMedia, true, "on by default, sent with the map");
  assert.match(html, /id="buttonsPauseOthers" checked/);
  listeners.change({ target: { id: "buttonsPauseOthers", checked: false } });
  assert.equal(on, false);
  assert.equal(P.sent.at(-1).pauseOtherMedia, false, "the app's copy follows");
  on = true;
  bm.othersChanged();
  assert.equal(P.sent.at(-1).pauseOtherMedia, true, "a change through the bridge follows too");
  const P2 = fakePlugin({ supported: true, multipress: { grammar: 2, plan: 1 }, devices: [{ id: "d1", name: "SMART", connected: true, confidence: "confirmed", buttons: SMART }] });
  P2.setPins = async () => {};
  const bm2 = mountButtonMap({ activeId: () => "a", sessions: () => sessions, settingsCard: () => card, saved() {}, pinnedAgents: () => [], actions: {} }, P2);
  await bm2.refresh();
  assert.doesNotMatch(html, /buttonsPauseOthers/, "an older app: no switch");
  assert.equal(P2.sent.at(-1).pauseOtherMedia, true, "no context setting: on");
  delete globalThis.document.createElement;
});

// Decision 8 (2026-11-19): a reply the app set aside away (a switch) reaches the page's chip.
await test("parked replies from the app: taken from status() and events, then the app is told to forget them", async () => {
  localStorage._ = {};
  const P = fakePlugin({ supported: true, devices: [{ id: "d1", buttons: SMART }], parked: [{ sid: "a", turn_id: "t1", index: 2, at: 1, by: "swap" }] });
  P.setPins = async () => {};
  const got = [];
  const gone = [];
  const ctx = { ...mpCtx([], []), parked: (p) => got.push(p), unparked: (p) => gone.push(p) };
  const bm = mountButtonMap(ctx, P, { now: () => 1000, timer: () => {} });
  await bm.refresh();
  assert.deepEqual(got.map((p) => [p.sid, p.turn_id, p.index]), [["a", "t1", 2]]);
  assert.equal(P.sent.at(-1).clearParked, true, "the app forgets them once the page has them");
  bm.retarget();
  assert.ok(!("clearParked" in P.sent.at(-1)), "once");
  P.listeners.parked({ sid: "b", turn_id: "t2", index: 0 });
  assert.equal(got.length, 2);
  assert.equal(P.sent.at(-1).clearParked, true);
  P.listeners.unparked({ sid: "b", turn_id: "t2" });
  assert.deepEqual(gone.map((p) => p.sid), ["b"]);
});

// --- B-022 (Casey, Dec 5, 4:25 PM):
// the talk button's single press is his to set; only press and hold stays fixed. ---
await test("single press: stored as presses[\"1\"] on a talk button only; Nothing kept; default not stored", async () => {
  const m0 = normalizeMap({ target: "screen", devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk" }, ch_up: { press: "prev", hold: null } } } } });
  let m = assignPress(m0, "d1", "ptt", 1, "swap");
  assert.deepEqual(m.devices.d1.buttons.ptt.presses, { 1: "swap" });
  m = assignPress(m, "d1", "ptt", 1, null);
  assert.deepEqual(m.devices.d1.buttons.ptt.presses, { 1: null }, "Nothing is a choice, not the default");
  m = assignPress(m, "d1", "ptt", 1, "default");
  assert.ok(!m.devices.d1.buttons.ptt.presses, "back to the built-in rule");
  m = assignPress(m0, "d1", "ch_up", 1, "stop");
  assert.ok(!m.devices.d1.buttons.ch_up.presses, "a side key's single press is its press slot");
  assert.deepEqual(cleanPresses({ 1: "msgNext", 2: "pin1" }), { 1: "msgNext" }, "2 = pin1 is the default; 1 kept");
  assert.equal(cleanPresses({ 1: "talk" }), null, "a hold-only action cannot go on a press");
  assert.ok(!("1" in explicitPresses({ 1: "swap" })), "the app's copy (counts 2 up) is unchanged until its own build");
});
await test("single press set: the button runs it (as a press count), the mic tap follows it; unset: pause or resume as before", async () => {
  const map = { target: "screen", gapMs: 450, pv: PRESS_DEFAULTS_V, devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk", presses: { 1: "stop" } } } } } };
  const r = await tapRig(OLD, undefined, { map });
  r.speech = "none";
  r.press(0, 1);
  r.c.until(2000);
  assert.ok(r.calls.some((x) => x[1] === "button-tap" && x[2].act === "set" && x[2].action === "stop"), "logged as his own");
  assert.ok(r.calls.some((x) => x[1] === "button-presses" && x[2].n === 1 && x[2].action === "stop"));
  assert.ok(!r.sounds.heard.some((h) => h[0] === "nothing" && h[1] === "single press"), "not the built-in rule's thud");
  assert.equal(r.bm.singleSet(), true, "the mic tap asks this and goes through micPresses(1)");
  const r2 = await tapRig(OLD, undefined, { map: { ...map, devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk", presses: { 1: null } } } } } } });
  r2.speech = "playing";
  r2.press(0, 1);
  r2.c.until(2000);
  assert.deepEqual(r2.speechCalls(), ["pause", "resume"], "Nothing set: the reply paused at the down goes on");
  const r3 = await tapRig(OLD);
  assert.equal(r3.bm.singleSet(), false);
  r3.speech = "paused";
  r3.press(0, 1);
  r3.c.until(2000);
  assert.deepEqual(r3.speechCalls(), ["resume"], "unset: the built-in rule");
});

await test("Lightning round away from the app: the app's map carries the round's presses (Dec 13: a double press on the home screen went to the operator)", async () => {
  localStorage._ = { "fleetvoice.buttonMap": JSON.stringify({ target: "screen", gapMs: 450, devices: { d1: { name: "", buttons: { ptt: { press: null, hold: "talk", presses: { 2: "operator", 3: "pin2" } } } } } }) };
  const P = fakePlugin({ supported: true, multipress: { gapMs: 450, grammar: 2, plan: 1 }, devices: [{ id: "d1", name: "SMART", connected: true, confidence: "guessed", buttons: SMART }] });
  P.pinsSent = [];
  P.setPins = async (o) => P.pinsSent.push(o);
  let on = false;
  let next = "c";
  const calls = [];
  const base = mpCtx(calls, [{ sid: "op", name: "Operator" }]);
  const ctx = { ...base, rapidOn: () => on, rapidNextSid: () => next, doublePressNext: () => true, roleAgent: (r) => (r === "operator" ? { sid: "op", name: "Operator" } : null),
    sounds: { nothing: (why) => calls.push(["nothing", why]) },
    actions: { ...base.actions, rapidNext: () => (calls.push(["rapidNext"]), true), rapidExit: () => (calls.push(["rapidExit"]), true) } };
  const bm = mountButtonMap(ctx, P, { now: () => 1000, timer: () => {} });
  await bm.refresh();
  const ptt = () => P.sent.at(-1).map.devices.d1.buttons.ptt.presses;
  assert.equal(ptt()["2"], "operator", "round off: his double press (the operator), unchanged");
  assert.equal(ptt()["3"], "pin2", "round off: his triple press, unchanged");
  assert.equal(P.sent.at(-1).doublePressNext, true, "round off: his Next message switch, unchanged");
  on = true;
  const n = P.sent.length;
  bm.roundChanged();
  assert.equal(P.sent.length, n + 1, "the round on: the app's copy is sent at once");
  assert.equal(ptt()["2"], "agent:c", "round on (background, locked): a double press picks the round's next agent");
  assert.equal(ptt()["3"], "rapidFire", "round on: a triple press is the round's (the app's failure thud away), never pinned agent 2");
  assert.equal(P.sent.at(-1).doublePressNext, false, "round on: a double press over a reply is the round's skip, as in front");
  assert.ok(P.pinsSent.at(-1).agents.some((a) => a.sid === "c"), "the round's next agent is one the app may pick");
  bm.roundChanged();
  assert.equal(P.sent.length, n + 1, "unchanged: not sent again");
  next = "";
  bm.roundChanged();
  assert.equal(ptt()["2"], null, "nobody ready: Nothing (never the operator)");
  next = "c";
  bm.roundChanged();
  // In front the page decides the run (the app hands it over): the round's own skip and exit.
  P.listeners.presses({ device: "d1", button: "ptt", n: 2 });
  P.listeners.presses({ device: "d1", button: "ptt", n: 3 });
  assert.deepEqual(calls.filter((c) => c[0] === "rapidNext" || c[0] === "rapidExit" || c[0] === "select"), [["rapidNext"], ["rapidExit"]], "round on, in front: skip, then leave; no operator");
  on = false;
  bm.roundChanged();
  assert.equal(ptt()["2"], "operator", "round off again: his double press back");
  assert.equal(ptt()["3"], "pin2");
  assert.equal(P.sent.at(-1).doublePressNext, true);
});
if (failed) {
  console.log(`\n${failed} failed`);
  process.exit(1);
}
console.log("\nall passed");
