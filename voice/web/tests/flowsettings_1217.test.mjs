// flowsettings_1217.test.mjs: Flow's timing and switches are app settings (Dec 17, L-299)
// The app reads them at each use, so a value changed in
// Settings, on another device or by an agent counts at the next tick, with no reload.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tuning, TUNING, SWITCHES, stayAfterSend, quietHolds, bellQuiet, carry, faceTap, STAY_WAIT_MS, STAY_QUIET_MS, BELL_QUIET_MS, ONE_QUICK_MS } from "../flow.js";
import { SYNCED } from "../settings.js";
import { mayInterrupt, STARTED_MS } from "../interrupt.js";

const T = 1_800_000_000_000;
const read = (p) => readFileSync(new URL(p, import.meta.url), "utf8");
const app = read("../app.js");
const html = read("../index.html");
const bridge = read("../../bridge/app/settings.py");

// A live store, as prefs.get reads localStorage at each call.
const store = {};
const get = (k) => store[k];

test("the defaults are today's constants, and every key is a synced global setting the bridge knows with the same range", () => {
  assert.deepEqual(tuning(), { waitMs: STAY_WAIT_MS, quietMs: STAY_QUIET_MS, bellMs: BELL_QUIET_MS, oneQuickMs: ONE_QUICK_MS, startedMs: STARTED_MS, olderEvery: 10, bell: true, carry: true, holdQuestion: true });
  for (const [k, t] of Object.entries(TUNING)) {
    assert.equal(SYNCED[k], "global", k);
    const m = bridge.match(new RegExp(`"${k}": \\{"scope": "global", "type": "number", "min": ([\\d.]+), "max": ([\\d.]+), "step": ([\\d.]+), "default": ([\\d.]+)`));
    assert.ok(m, k);
    assert.deepEqual(m.slice(1).map(Number), [t.min, t.max, t.step, t.def], k);
  }
  for (const k of Object.keys(SWITCHES)) {
    assert.equal(SYNCED[k], "global", k);
    assert.match(bridge, new RegExp(`"${k}": \\{"scope": "global", "type": "bool", "default": True`));
  }
  assert.deepEqual([TUNING.flowStayWaitSec.def, TUNING.flowStayQuietSec.def, TUNING.flowBellQuietSec.def, TUNING.flowOneQuickSec.def], [8, 2, 60, 3]);
});

test("out of range is clamped, anything not a number is the default", () => {
  assert.equal(tuning((k) => ({ flowStayWaitSec: 999 })[k]).waitMs, 60000);
  assert.equal(tuning((k) => ({ flowBellQuietSec: -1 })[k]).bellMs, 0);
  assert.equal(tuning((k) => ({ flowStayQuietSec: "x" })[k]).quietMs, STAY_QUIET_MS);
  assert.equal(tuning((k) => ({ flowBell: "off" })[k]).bell, true);
});

test("1. the wait for his reply: a changed value counts at the next tick, 0 is no wait", () => {
  const at = (now) => stayAfterSend(null, { sid: "A", sentAt: T }, now, tuning(get));
  assert.equal(at(T + 9000).hold, false); // 8 s by default
  store.flowStayWaitSec = 20;
  assert.equal(at(T + 9000).hold, true);
  assert.equal(at(T + 9000).why, "flow-wait");
  store.flowStayWaitSec = 0;
  assert.equal(at(T + 1).hold, false);
  delete store.flowStayWaitSec;
});

test("2. the quiet after any reply ends: a changed value counts at the next tick, 0 is none", () => {
  const end = T + 5000;
  assert.equal(quietHolds(end, end + 3000, tuning(get).quietMs), false); // 2 s by default
  store.flowStayQuietSec = 5;
  assert.equal(quietHolds(end, end + 3000, tuning(get).quietMs), true);
  store.flowStayQuietSec = 0;
  assert.equal(quietHolds(end, end + 1, tuning(get).quietMs), false);
  delete store.flowStayQuietSec;
  // and in the hold after his send
  const st = { sid: "A", sentAt: T, beganAt: T + 1000, engaged: false };
  store.flowStayQuietSec = 10;
  assert.equal(stayAfterSend(st, { sid: "A", sentAt: T, lastEnd: T + 4000 }, T + 9000, tuning(get)).why, "flow-quiet");
  delete store.flowStayQuietSec;
});

test("3. the silence before the bell and the move: a changed value counts at the next tick, for both", () => {
  const spoke = T;
  assert.equal(bellQuiet({ lastSpeechAt: spoke }, T + 20000, tuning(get).bellMs), false); // 60 s by default
  store.flowBellQuietSec = 15;
  assert.equal(bellQuiet({ lastSpeechAt: spoke }, T + 20000, tuning(get).bellMs), true);
  // the carry counts the same seconds
  let st = null;
  let go = false;
  for (let t = T; t <= T + 16000 && !go; t += 1000) ({ st, go } = carry(st, { to: "B" }, t, { ms: tuning(get).bellMs, on: tuning(get).carry }));
  assert.equal(go, true);
  delete store.flowBellQuietSec;
});

test("5. Flow may move him by itself, off: never carried, not even when fully idle", () => {
  store.flowCarry = false;
  const t = tuning(get);
  assert.equal(t.carry, false);
  assert.deepEqual(carry(null, { to: "B", idle: true }, T, { ms: t.bellMs, on: t.carry }), { st: null, go: false, why: "off" });
  let st = null;
  let go = false;
  for (let now = T; now <= T + 10 * 60 * 1000; now += 1000) ({ st, go } = carry(st, { to: "B" }, now, { ms: t.bellMs, on: t.carry }) || {}), assert.equal(go, false);
  store.flowCarry = true;
  assert.equal(carry(null, { to: "B", idle: true }, T, { on: tuning(get).carry }).go, true);
  delete store.flowCarry;
});

test("6. the quick second tap in One follows the setting", () => {
  const arrivedAt = T;
  const tap = (now) => faceTap({ face: "one", arrivedAt, home: "flow" }, now, tuning(get).oneQuickMs).to;
  const quick = tap(T + 2000);
  store.flowOneQuickSec = 1;
  assert.notEqual(tap(T + 2000), quick);
  delete store.flowOneQuickSec;
});

test("the hour for agents he started with follows the setting, 0: only important ones", () => {
  const at = T - 45 * 60 * 1000;
  assert.equal(mayInterrupt({ startedAt: at }, T, tuning(get).startedMs).ok, true); // 60 min by default
  store.flowStartedMin = 30;
  assert.equal(mayInterrupt({ startedAt: at }, T, tuning(get).startedMs).ok, false);
  store.flowStartedMin = 0;
  assert.equal(mayInterrupt({ startedAt: T - 1000 }, T, tuning(get).startedMs).ok, false);
  assert.equal(mayInterrupt({ important: "high" }, T, tuning(get).startedMs).ok, true);
  delete store.flowStartedMin;
  assert.match(app, /interruptRule\(\{ important, startedAt: startedBy\.at\(sid\) \}, Date\.now\(\), flowTune\(\)\.startedMs\)/);
});

test("the app reads them at each use, and Settings shows them under one Flow heading in plain words", () => {
  assert.match(app, /function flowTune\(\) \{\n  return flowTuning\(\(k\) => prefs\.get\(k\)\);/);
  assert.match(app, /flowStayAfterSend\(flowSt\.stay, \{[\s\S]*?\}, Date\.now\(\), flowTune\(\)\);/);
  assert.match(app, /flowBellQuiet\(\{[^\n]*\}, Date\.now\(\), tune\.bellMs\);/);
  assert.match(app, /flowCarry\(flowSt\.carry, \{[^\n]*\}, Date\.now\(\), \{ ms: tune\.bellMs, on: tune\.carry \}\);/);
  assert.match(app, /if \(!flowTune\(\)\.bell\) return clog\("flow-bell-off"/);
  assert.match(app, /home: flowSt\.home \}, now, flowTune\(\)\.oneQuickMs\);/);
  assert.match(app, /Date\.now\(\) - v\.sentAt < flowTune\(\)\.waitMs;/);
  assert.match(app, /renderFlowSettings\(\); \/\/ Settings > Flow follows/);
  const sec = html.slice(html.indexOf('<section id="flowSection">'), html.indexOf("</section>", html.indexOf('<section id="flowSection">')));
  assert.match(sec, /<h3>Flow<\/h3>/);
  for (const id of ["flowCarryToggle", "flowBellToggle", "flowStayWaitRange", "flowStayQuietRange", "flowBellQuietRange", "flowOneQuickRange", "flowStartedRange"]) assert.ok(sec.includes(`id="${id}"`), id);
  assert.ok(!/flowStayWaitSec|_MS|ms\b/.test(sec.replace(/id="[^"]*"/g, "")), "no technical words on the page");
  const ag = html.slice(html.indexOf('<details id="sgAgents"'), html.indexOf('<details id="sgButtons"'));
  assert.ok(ag.includes('<section id="flowSection">'), "in Agents and you");
});

test("flowBellQuietSec 0 (Dec 17, 1:38 PM: drop it to zero): the bell and the move as soon as he is quiet and the reply settled, never over him or a reply", () => {
  const ms = tuning((k) => ({ flowBellQuietSec: 0 })[k]).bellMs;
  assert.equal(ms, 0);
  assert.equal(bellQuiet({ quietNow: true, lastSpeechAt: T, settled: true }, T, ms), true); // at once
  assert.equal(bellQuiet({ quietNow: false, lastSpeechAt: 0 }, T, ms), false); // he talks, records or a reply plays
  assert.equal(bellQuiet({ quietNow: true, lastSpeechAt: T, settled: false }, T, ms), false); // a gap between a reply's sentences
  assert.equal(bellQuiet({ quietNow: true, lastSpeechAt: T, settled: false }, T + 60000, BELL_QUIET_MS), true); // 5 s and up: as before
  const go = (f) => carry(null, { to: "B", settled: true, ...f }, T, { ms });
  assert.equal(go({}).go, true);
  assert.equal(go({}).why, "minute");
  for (const f of [{ talking: true }, { playing: true }, { held: true }, { settled: false }]) assert.equal(go(f).go, false, JSON.stringify(f));
  assert.equal(carry(null, { to: "", settled: true }, T, { ms }).go, false); // nobody else ready: nothing
  assert.match(html, /id="flowBellQuietRange" type="range" min="0"/);
});
