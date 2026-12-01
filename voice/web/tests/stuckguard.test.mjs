// Run: node web/tests/stuckguard.test.mjs
// A failing Bluetooth button (stuckguard.js, buttonmap.js silentCheck): a logged fault pattern
// (client.log, native times) replayed, and normal use left alone.
import assert from "node:assert/strict";
import { ButtonGuard, holdIsSilent, SILENT_HOLD_MS, QUIET_AFTER_STUCK_MS } from "../stuckguard.js";
import { mountButtonMap } from "../buttonmap.js";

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

/** Replays "D449 U90 D180 ..." (state, how long it lasted) from a down at 0, one button;
 *  returns the times (ms) at which its multi-presses were off. */
function replay(seq, g = new ButtonGuard(), k = "d1|b1") {
  let t = 0;
  let phase = "down";
  const off = [];
  g.event(k, phase, t);
  for (const tok of seq.split(" ")) {
    t += Number(tok.slice(1));
    phase = phase === "down" ? "up" : "down";
    const r = g.event(k, phase, t);
    if (r.ignore || g.multiOff(k, t)) off.push(t);
  }
  return off;
}

/** Every real multi-press of three or more presses in the raw Bluetooth log before the fault
 *  (voice/bridge/config/ble-log.jsonl, two weeks of use, state changes with how
 *  long each state lasted, from the run's first down), and the two double presses a flip-timing
 *  rule (three flips of 20 to 120 ms in a row) tripped on. That rule tripped on 4 of these runs,
 *  so it was removed. [count, run label, device id prefix, sequence] */
const REAL_RUNS = [
  ["n3", "run 1", "1A2B3C4D", "D0 U1 D0 U388 D0"],
  ["n4", "run 2", "1A2B3C4D", "D389 U1 D0 U0 D389 U0 D0"],
  ["n4", "run 3", "1A2B3C4D", "D0 U0 D389 U1 D0 U390 D0"],
  ["n4", "run 4", "0000BEEF", "D0 U1 D0 U0 D0 U113 D62"],
  ["n3", "run 5", "0000BEEF", "D193 U99 D194 U98 D97"],
  ["n7", "run 6", "0000BEEF", "D291 U0 D98 U97 D98 U98 D97 U97 D97 U0 D98 U200 D0"],
  ["n3", "run 7", "0000BEEF", "D596 U0 D7 U86 D0"],
  ["n3", "run 8", "0000BEEF", "D179 U91 D179 U92 D178"],
  ["n3", "run 9", "0000BEEF", "D6 U1 D0 U0 D299"],
  ["n3", "run 10", "0000BEEF", "D291 U115 D232 U43 D1"],
  ["n3", "run 11", "0000BEEF", "D179 U91 D180 U89 D270"],
  ["n3", "run 12", "0000BEEF", "D209 U90 D209 U61 D120"],
  ["n3", "run 13", "0000BEEF", "D0 U0 D0 U0 D0"],
  ["n3", "run 14", "0000BEEF", "D1 U0 D0 U0 D0"],
  ["n4", "run 15", "0000BEEF", "D0 U0 D0 U0 D0 U0 D0"],
  ["n3", "run 16", "1A2B3C4D", "D384 U395 D384 U0 D2"],
  ["n3", "run 17", "1A2B3C4D", "D73 U1 D14 U2 D7"],
  ["n3", "run 18", "0000BEEF", "D178 U180 D181 U179 D271"],
  ["n3", "run 19", "0000BEEF", "D359 U90 D270 U89 D180"],
  ["n3", "run 20", "0000BEEF", "D179 U183 D178 U182 D87"],
  ["n3", "run 21", "0000BEEF", "D157 U367 D355 U365 D176"],
  ["n3", "run 22", "0000BEEF", "D86 U181 D270 U181 D89"],
  ["n5", "run 23", "0000BEEF", "D179 U180 D180 U90 D180 U184 D85 U181 D180"],
  ["n4", "run 24", "0000BEEF", "D180 U179 D179 U92 D179 U181 D179"],
  ["n3", "run 25", "0000BEEF", "D178 U90 D180 U180 D0"],
  ["n3", "run 26", "0000BEEF", "D178 U180 D179 U182 D268"],
  ["n3", "run 27", "0000BEEF", "D359 U0 D180 U182 D179"],
  ["n6", "run 28", "0000BEEF", "D0 U0 D0 U0 D0 U0 D0 U0 D77 U88 D178"],
  ["n3", "run 29", "0000BEEF", "D38 U89 D182 U180 D179"],
  ["n3", "run 30", "0000BEEF", "D268 U90 D271 U89 D180"],
  ["n4", "run 31", "0000BEEF", "D178 U180 D180 U90 D270 U111 D70"],
  ["n3", "run 32", "0000BEEF", "D176 U91 D269 U0 D270"],
  ["n3", "run 33", "0000BEEF", "D179 U181 D179 U179 D272"],
  ["n3", "run 34", "0000BEEF", "D209 U210 D120 U181 D149"],
  ["n3", "run 35", "0000BEEF", "D192 U98 D292 U99 D194"],
  ["n3", "run 36", "0000BEEF", "D179 U120 D240 U60 D210"],
  ["n4", "run 37", "0000BEEF", "D178 U271 D179 U181 D179 U361 D179"],
  ["n3", "run 38", "0000BEEF", "D261 U88 D181 U89 D180"],
  ["n3", "run 39", "0000BEEF", "D206 U152 D208 U124 D206"],
  ["n4", "run 40", "0000BEEF", "D290 U198 D192 U199 D191 U200 D190"],
  ["n4", "run 41", "0000BEEF", "D192 U1 D96 U99 D96 U0 D195"],
  ["n3", "run 42", "0000BEEF", "D193 U98 D195 U99 D96"],
  ["n3", "run 43", "0000BEEF", "D196 U95 D196 U97 D195"],
  ["n4", "run 44", "0000BEEF", "D194 U98 D195 U2 D192 U98 D97"],
  ["n4", "run 45", "0000BEEF", "D194 U98 D295 U95 D194 U98 D195"],
  ["n3", "run 46", "0000BEEF", "D193 U97 D194 U100 D95"],
  ["n3", "run 47", "0000BEEF", "D195 U97 D195 U98 D97"],
  ["n3", "run 48", "0000BEEF", "D191 U98 D196 U194 D97"],
  ["n3", "run 49", "0000BEEF", "D267 U0 D180 U92 D179"],
  ["n4", "run 50", "0000BEEF", "D179 U89 D180 U91 D179 U91 D89"],
  ["n2", "run 51", "0000BEEF", "D98 U97 D195"],
  ["n2", "run 52", "0000BEEF", "D95 U99 D96"],
];

// --- pure rules ---
await test("silent: under 1 s of voiced audio since the down (the phantom holds: 0 and 448 ms)", () => {
  assert.equal(holdIsSilent({ voicedMs: 0 }), true);
  assert.equal(holdIsSilent({ voicedMs: 448 }), true, "the 92.8 s phantom's one blip at 1.8 s");
  assert.equal(holdIsSilent({ voicedMs: 1000 }), false);
  assert.equal(holdIsSilent({ voicedMs: 15000 }), false, "a dictation, pauses or not");
  assert.equal(holdIsSilent({ rmsDb: -63.1, minRmsDb: -55 }), true, "the 43 s phantom's level");
  assert.equal(holdIsSilent({ rmsDb: -28, minRmsDb: -55 }), false);
  assert.equal(holdIsSilent(null), false, "nothing to judge by: never cut");
  assert.equal(holdIsSilent({}), false);
});
await test(`replay: none of the ${REAL_RUNS.length} real multi-press runs (${REAL_RUNS.filter((r) => r[0] !== "n2").length} triple or more) turns multi-presses off`, () => {
  for (const [n, when, dev, seq] of REAL_RUNS) assert.deepEqual(replay(seq, new ButtonGuard(), `${dev}|1`), [], `${n} at ${when}: ${seq}`);
  assert.ok(REAL_RUNS.some((r) => r[0] === "n7") && REAL_RUNS.filter((r) => r[0] === "n4").length >= 12);
});
await test("replay: the fault's two flips and a deliberate pin 1 then pin 3 alike: timing alone never acts", () => {
  for (const seq of [
    "D1259 U359 D179 U90 D90 U181 D899", // the first flip, the phantom double press
    "D1000 U90 D89 U89", // the second flip
    "D449 U90 D180 U1441 D181 U88 D180 U91 D180 U90 D90 U1801", // deliberate
  ]) assert.deepEqual(replay(seq), [], seq);
});
await test("stuck: ignored until an up; that up ends it and quiets multi-presses 30 s; the next down is fresh", () => {
  const g = new ButtonGuard();
  g.event("d1|b1", "down", 0);
  g.stuck("d1|b1");
  assert.deepEqual(g.event("d1|b1", "down", 100), { ignore: true, released: false });
  const up = g.event("d1|b1", "up", 42600);
  assert.equal(up.ignore, true);
  assert.equal(up.released, true);
  assert.equal(g.multiOff("d1|b1", 42600 + 29000), true);
  assert.equal(g.event("d1|b1", "down", 43229).ignore, false);
  assert.equal(g.isStuck("d1|b1"), false);
});

// --- the page (buttonmap.js) with a fake ButtonLink ---
function clock() {
  let t = 0;
  const q = [];
  return {
    now: () => t,
    timer: (fn, ms) => q.push({ at: t + Math.max(0, ms), fn }),
    until(to) {
      for (;;) {
        q.sort((a, b) => a.at - b.at);
        if (!q.length || q[0].at > to) break;
        const e = q.shift();
        t = Math.max(t, e.at);
        e.fn();
      }
      t = Math.max(t, to);
    },
  };
}
globalThis.localStorage = { _: {}, getItem(k) { return this._[k] ?? null; }, setItem(k, v) { this._[k] = String(v); } };
globalThis.document = { visibilityState: "visible", addEventListener() {} };
const TALK = [{ key: "b1", label: "Talk", main: true }];
async function rig({ silence = () => ({ via: "vad", voicedMs: 0 }) } = {}) {
  localStorage._ = {};
  const listeners = {};
  const P = {
    listeners,
    status: async () => ({ supported: true, multipress: { gapMs: 450, grammar: 2, plan: 1 }, devices: [{ id: "d1", buttons: TALK }, { id: "d2", buttons: TALK }] }),
    setMap: async () => {},
    setPins: async () => {},
    addListener: (n, fn) => (listeners[n] = fn),
  };
  const c = clock();
  const calls = [];
  let speech = "none";
  let measure = silence;
  const ctx = {
    activeId: () => "a",
    sessions: () => [{ session_id: "a" }, { session_id: "op" }],
    nameOf: (s) => s,
    settingsCard: () => null,
    clog: (ev, d) => calls.push(["log", ev, d]),
    flash: (t) => calls.push(["flash", t]),
    pinnedAgents: () => [{ sid: "op", name: "Operator" }],
    agentInfo: (sid) => ({ sid, name: sid }),
    speech: () => speech,
    holdSilence: () => measure(),
    actions: {
      talkBegin: () => calls.push(["begin"]),
      talkEnd: () => calls.push(["end"]),
      talkCancel: () => calls.push(["drop"]),
      talkStuck: () => (calls.push(["stuck"]), "cancelled"),
      select: (o) => calls.push(["select", o]),
      pauseSpeech: () => ((speech = "paused"), calls.push(["pause"])),
      resumeSpeech: () => ((speech = "playing"), calls.push(["resume"])),
      msgNext: () => (calls.push(["msgNext"]), "skipped"),
      stop: () => calls.push(["stop"]),
    },
  };
  const bm = mountButtonMap(ctx, P, { now: c.now, timer: c.timer });
  await bm.refresh();
  const ev = (phase, t, device = "d1") => {
    c.until(t);
    listeners.button({ device, button: "b1", phase, t });
  };
  return {
    c, calls, ev, listeners,
    set speech(v) { speech = v; },
    set measure(fn) { measure = fn; },
    did: (k) => calls.filter((x) => x[0] === k).length,
    guardLogs: () => calls.filter((x) => x[1] === "button-guard").map((x) => x[2]),
  };
}

await test("the 43, 93 and 69 s phantom holds: each ended 20 s in, nothing sent, the unit ignored until its up, said once", async () => {
  const r = await rig();
  r.speech = "playing";
  // down, up 42.6 s later; down 323 ms after; up 92.8 s later; down again, never up.
  let t = 0;
  for (const [held, gap, voiced] of [[42614, 323, 0], [92751, 1000, 448], [69022, 0, 0]]) {
    r.measure = () => ({ via: "vad", voicedMs: voiced });
    r.ev("down", t);
    const before = r.did("stuck");
    r.c.until(t + SILENT_HOLD_MS - 1);
    assert.equal(r.did("stuck"), before, "not before 20 s");
    r.c.until(t + SILENT_HOLD_MS);
    assert.equal(r.did("stuck"), before + 1, `ended at 20 s (hold of ${held} ms)`);
    r.ev("down", t + 30000); // the unit's repeated down while stuck: ignored
    if (gap) r.ev("up", t + held); // its real up ends the stuck state
    t += held + gap;
  }
  assert.equal(r.did("stuck"), 3);
  assert.equal(r.did("end"), 0, "nothing sent");
  assert.equal(r.did("begin"), 3, "only the three downs after a release talked");
  assert.equal(r.calls.filter((x) => x[0] === "flash").length, 1, "said once");
  assert.match(r.calls.find((x) => x[0] === "flash")[1], /looks stuck/);
  const ended = r.guardLogs().filter((l) => l.act === "ended");
  assert.equal(ended.length, 3);
  assert.deepEqual(ended.map((l) => [l.guard, l.key, l.heldMs, l.voicedMs]), [["silent-hold", "b1", 20000, 0], ["silent-hold", "b1", 20000, 448], ["silent-hold", "b1", 20000, 0]]);
  assert.ok(r.guardLogs().some((l) => l.act === "ignored"));
  assert.ok(r.guardLogs().some((l) => l.act === "released"));
});
await test("a real 30 s dictation with a 5 s pause is not cut; its release sends", async () => {
  const r = await rig({ silence: () => ({ via: "vad", voicedMs: 13000 }) });
  r.ev("down", 0);
  r.c.until(25000); // the pause, 20 to 25 s in
  r.ev("up", 30000);
  assert.equal(r.did("stuck"), 0);
  assert.equal(r.did("end"), 1, "sent at his release");
  assert.ok(r.guardLogs().some((l) => l.act === "kept" && l.voicedMs === 13000));
});
await test("recording without the detector: judged by its level, the silent-hold-dropped measure", async () => {
  const r = await rig({ silence: () => ({ via: "level", rmsDb: -40, minRmsDb: -55 }) });
  r.ev("down", 0);
  r.ev("up", 30000);
  assert.equal(r.did("stuck"), 0);
  const q = await rig({ silence: () => ({ via: "level", rmsDb: -63.1, minRmsDb: -55 }) });
  q.ev("down", 0);
  q.c.until(SILENT_HOLD_MS);
  assert.equal(q.did("stuck"), 1);
});
await test("nothing to judge (a finger holds it too, no measure): never cut", async () => {
  const r = await rig({ silence: () => null });
  r.ev("down", 0);
  r.ev("up", 60000);
  assert.equal(r.did("stuck"), 0);
  assert.equal(r.did("end"), 1);
});
await test("after the stuck release: the phantom double press 450 ms on does not switch agents (app's presses and pick ignored)", async () => {
  const r = await rig();
  r.speech = "playing";
  r.ev("down", 0);
  r.c.until(SILENT_HOLD_MS);
  r.ev("up", 42614);
  // 450 ms later: down, up, down, up: the app counts a double press and picks pinned agent 1.
  r.ev("down", 43064);
  r.ev("up", 43154);
  r.ev("down", 43334);
  r.ev("up", 43424);
  r.c.until(43900);
  r.listeners.presses({ device: "d1", button: "b1", n: 2 });
  r.listeners.select({ sid: "op", name: "Operator", index: 0, n: 2, say: true });
  assert.equal(r.did("select"), 0, "no agent switch");
  assert.equal(r.did("msgNext"), 0, "no next message");
  assert.ok(r.guardLogs().some((l) => l.act === "presses ignored" && l.n === 2));
  // A hold still talks.
  const b = r.did("begin");
  r.ev("down", 45000);
  assert.equal(r.did("begin"), b + 1, "hold to talk still works");
  r.ev("up", 47000);
  assert.equal(r.did("end"), 1);
  // 30 s after the release, double presses work again (nothing speaking: pinned agent 1).
  r.speech = "none";
  r.ev("down", 80000);
  r.ev("up", 80090);
  r.ev("down", 80300);
  r.ev("up", 80390);
  r.c.until(81000);
  r.listeners.presses({ device: "d1", button: "b1", n: 2 });
  assert.ok(r.calls.some((x) => x[0] === "select" && x[1].sid === "op"), "pinned agent 1 again");
});
await test("a stuck button quiets only itself; a real fast quadruple press on another button still picks", async () => {
  const r = await rig();
  r.ev("down", 0);
  r.c.until(SILENT_HOLD_MS);
  r.ev("up", 21000); // d1 released: its multi-presses off for 30 s
  r.listeners.presses({ device: "d1", button: "b1", n: 2 });
  assert.equal(r.did("select"), 0, "the stuck button picks nothing");
  // The other button, the owner's real quadruple press timings: D192 U1 D96 U99 D96 U0 D195 U99 D100.
  let t = 25000;
  let phase = "down";
  r.ev(phase, t, "d2");
  for (const tok of "D192 U1 D96 U99 D96 U0 D195 U99 D100".split(" ")) {
    t += Number(tok.slice(1));
    phase = phase === "down" ? "up" : "down";
    r.ev(phase, t, "d2");
  }
  r.c.until(t + 500);
  r.listeners.presses({ device: "d2", button: "b1", n: 4 });
  assert.ok(r.guardLogs().every((l) => l.key !== "b1" || l.act !== "presses ignored" || l.n !== 4), "not ignored");
  assert.ok(r.calls.some((x) => x[1] === "button-presses" && x[2].n === 4), "his quadruple press ran");
});

console.log(failed ? `${failed} FAILED` : "all passed");
process.exit(failed ? 1 : 0);
