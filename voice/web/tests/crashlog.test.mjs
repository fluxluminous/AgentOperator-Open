// Run: node web/tests/crashlog.test.mjs
import assert from "node:assert/strict";
import { createCrashLog, KEY, stackTop } from "../crashlog.js";
let passed = 0;
const test = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };

function rig(storage = new Map(), t0 = 1_000_000) {
  let t = t0;
  const sent = [];
  const timers = [];
  const listeners = {};
  const win = { addEventListener: (n, f) => (listeners[n] ||= []).push(f), performance: { memory: { usedJSHeapSize: 5 * 1048576, totalJSHeapSize: 9 * 1048576, jsHeapSizeLimit: 100 * 1048576 } } };
  const doc = { visibilityState: "visible", addEventListener: (n, f) => (listeners["doc:" + n] ||= []).push(f) };
  const store = { getItem: (k) => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, v) };
  const c = createCrashLog({ send: (ev, d) => sent.push({ ev, ...d }), storage: store, win, doc, now: () => t, setIntervalFn: (f, ms) => timers.push({ f, ms }), version: "v1", shellBuild: () => 7 });
  c.install();
  return { c, sent, storage, win, doc, listeners, advance: (ms) => (t += ms), timers };
}
const evs = (r, name) => r.sent.filter((e) => e.ev === name);

test("watchdog: late tick logs longtask, small delay does not", () => {
  const r = rig();
  r.advance(1100); r.c.tick();
  assert.equal(evs(r, "longtask").length, 0);
  r.advance(1000 + 2500); r.c.tick();
  const l = evs(r, "longtask");
  assert.equal(l.length, 1);
  assert.equal(l[0].delayMs, 2500);
});
test("watchdog: gap over 10 s logs freeze-recovered (not longtask)", () => {
  const r = rig();
  r.advance(15000); r.c.tick();
  assert.equal(evs(r, "freeze-recovered")[0].gapMs, 15000);
  assert.equal(evs(r, "longtask").length, 0);
});
test("watchdog: gap while hidden is flagged, no longtask", () => {
  const r = rig();
  r.doc.visibilityState = "hidden";
  r.listeners["doc:visibilitychange"][0]();
  r.advance(5000); r.c.tick();
  assert.equal(evs(r, "longtask").length, 0);
  r.advance(60000); r.c.tick();
  assert.equal(evs(r, "freeze-recovered")[0].whileHidden, true);
});
test("memory sample", () => {
  const r = rig(); r.c.memory();
  assert.deepEqual([evs(r, "memory")[0].usedMB, evs(r, "memory")[0].limitMB], [5, 100]);
});
test("unclean buffer is sent on the next boot with last 20 events and gap", () => {
  const storage = new Map();
  const a = rig(storage);
  for (let i = 0; i < 30; i++) { a.advance(10); a.c.note("tick-" + i, { i }); }
  a.c.tick(); // persists
  a.advance(4000);
  a.c.tick();
  // process killed: no pagehide. Next boot 90 s later.
  const b = rig(storage, 1_000_000 + 30 * 10 + 4000 + 90000);
  const rep = evs(b, "crash-report-prev")[0];
  assert.ok(rep, "report sent");
  assert.equal(rep.events.length, 20);
  assert.ok(rep.gapMs >= 89000 && rep.gapMs <= 91000, "gap " + rep.gapMs);
  assert.equal(rep.shellBuild, 7);
});
test("clean pagehide: no crash report next boot", () => {
  const storage = new Map();
  const a = rig(storage);
  a.listeners.pagehide[0]({ persisted: false });
  const b = rig(storage);
  assert.equal(evs(b, "crash-report-prev").length, 0);
});
test("bfcache pagehide is not clean", () => {
  const storage = new Map();
  const a = rig(storage);
  a.listeners.pagehide[0]({ persisted: true });
  assert.equal(evs(rig(storage), "crash-report-prev").length, 1);
});
test("report carries last lifecycle events and hidden-at-death", () => {
  const storage = new Map();
  const a = rig(storage);
  a.doc.visibilityState = "hidden";
  a.listeners["doc:visibilitychange"][0]();
  a.advance(1000); a.c.tick();
  const rep = evs(rig(storage), "crash-report-prev")[0];
  assert.equal(rep.hiddenAtDeath, true);
  assert.ok(rep.lifecycle.some((e) => e.state === "hidden"));
});
test("visible return logs awayMs", () => {
  const r = rig();
  r.doc.visibilityState = "hidden"; r.listeners["doc:visibilitychange"][0]();
  r.advance(42000);
  r.doc.visibilityState = "visible"; r.listeners["doc:visibilitychange"][0]();
  const v = r.sent.filter((e) => e.ev === "app-lifecycle" && e.state === "visible").pop();
  assert.equal(v.awayMs, 42000);
});
test("ws-closed extra: code, reason, wasClean, last 3 events", () => {
  const r = rig();
  ["a", "b", "c", "d"].forEach((n) => r.c.note(n));
  const x = r.c.wsClosedExtra({ code: 1006, reason: "", wasClean: false });
  assert.equal(x.code, 1006);
  assert.equal(x.wasClean, false);
  assert.equal(x.prev.length, 3);
  assert.ok(x.prev[2].startsWith("d@"));
});
test("errors: onerror and unhandledrejection with top 3 frames", () => {
  const r = rig();
  const stack = "Error: x\n at a (f.js:1:1)\n at b (f.js:2:2)\n at c (f.js:3:3)\n at d";
  r.listeners.error[0]({ message: "boom", filename: "https://h/app.js", lineno: 9, error: { stack } });
  r.listeners.unhandledrejection[0]({ reason: { message: "nope", stack } });
  const e = evs(r, "js-error")[0], u = evs(r, "unhandled-rejection")[0];
  assert.equal(e.stack.length, 3);
  assert.equal(e.version, "v1"); assert.equal(e.shellBuild, 7);
  assert.equal(u.message, "nope");
  assert.deepEqual(stackTop("a\nb\nc\nd"), ["a", "b", "c"]);
});
test("own events are not double buffered when logged through clog", () => {
  const storage = new Map();
  let r;
  const t = () => 1;
  const sent = [];
  const c = createCrashLog({ storage: { getItem: () => null, setItem: (k, v) => storage.set(k, v) }, now: t, win: { addEventListener() {} }, doc: { addEventListener() {} }, setIntervalFn() {} });
  c.emit = c.emit; // eslint noop
  c.note("x");
  assert.equal(c._buf().events.length, 1);
});
// Who restarted the app (2026-12-06): boot-cause carries the previous run's last state.
test("boot-cause: first boot says first", () => {
  const b = evs(rig(), "boot-cause")[0];
  assert.equal(b.first, true);
});
test("boot-cause: his Update now press, then a clean reload, is his reload", () => {
  const storage = new Map();
  const a = rig(storage);
  a.c.note("state", { name: "playback", to: "playing" });
  a.c.note("send", {}); // one send not landed yet
  a.c.note("reload-now-waiting", { why: "button" });
  a.advance(4000); a.c.tick();
  a.listeners.pagehide[0]({ persisted: false });
  const b = evs(rig(storage, 1_000_000 + 5000), "boot-cause")[0];
  assert.equal(b.prevClean, true);
  assert.equal(b.by, "him");
  assert.equal(b.reloadWhy, "update-now");
  assert.equal(b.speaking, true);
  assert.equal(b.sending, true);
  assert.equal(b.updatePending, true);
  assert.equal(b.prevVisible, true);
});
test("boot-cause: the app's own dead-link reload is the app's", () => {
  const storage = new Map();
  const a = rig(storage);
  a.c.note("ws-dead-reload", { why: "foreground-probe" });
  a.listeners.pagehide[0]({ persisted: false });
  const b = evs(rig(storage), "boot-cause")[0];
  assert.equal(b.by, "app");
  assert.equal(b.reloadWhy, "dead-link:foreground-probe");
});
test("boot-cause: a death says died, with visibility, time since alive and the stuck mic", () => {
  const storage = new Map();
  const a = rig(storage);
  a.c.note("mic-label-long", { ms: 10001 });
  a.c.note("action", { name: "session-switch", to: "5cbd9147-c4e4-468c" });
  a.c.note("rapid-entered", {});
  a.c.note("ui-error", { where: "attach", err: "never kept" });
  a.advance(1000); a.c.tick();
  // killed: no pagehide; reopened 3 s later
  const b = evs(rig(storage, 1_000_000 + 4000), "boot-cause")[0];
  assert.equal(b.prevClean, false);
  assert.equal(b.by, "died");
  assert.equal(b.prevVisible, true);
  assert.equal(b.sinceAliveMs, 3000);
  assert.equal(b.micStuckAgoMs, 4000);
  assert.equal(b.sid, "5cbd9147");
  assert.equal(b.rapid, true);
  assert.equal(b.err, "attach");
  assert.ok(!JSON.stringify(b).includes("never kept"), "no error text");
});
test("boot-cause: a reload reason older than 10 min is not the reload's", () => {
  const storage = new Map();
  const a = rig(storage);
  a.c.note("update-gap", {});
  a.advance(11 * 60000); a.c.tick();
  a.listeners.pagehide[0]({ persisted: false });
  const b = evs(rig(storage, 1_000_000 + 11 * 60000 + 500), "boot-cause")[0];
  assert.equal(b.by, "navigation");
});
console.log(`${passed} passed`);
