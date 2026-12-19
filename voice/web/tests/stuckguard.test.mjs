// Run: node web/tests/stuckguard.test.mjs
// A failing Bluetooth button (stuckguard.js, buttonmap.js capCheck): the real pattern of
// 2026-11-26 (client.log, native times) replayed, and normal use left alone. Since 2026-12-10 a
// held talk never ends on silence (he holds while he thinks); only the 30 minute cap ends it.
import assert from "node:assert/strict";
import { ButtonGuard, holdIsSilent, capEnd, stuckHoldMin, stuckHoldMs, STUCK_HOLD_MS, STUCK_HOLD_DEFAULT_MIN, QUIET_AFTER_STUCK_MS } from "../stuckguard.js";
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
 *  (voice/bridge/config/ble-log.jsonl, 2026-11-12 to 2026-11-26 1:26 PM, state changes with how
 *  long each state lasted, from the run's first down), and the two double presses a flip-timing
 *  rule (three flips of 20 to 120 ms in a row) tripped on. That rule tripped on 4 of these runs,
 *  so it was removed. [count, when, device id prefix, sequence] */
const REAL_RUNS = [
  ["n3", "11/12, 12:36:28 PM", "B4FAFAE4", "D0 U1 D0 U388 D0"],
  ["n4", "11/12, 12:36:32 PM", "B4FAFAE4", "D389 U1 D0 U0 D389 U0 D0"],
  ["n4", "11/12, 5:11:54 PM", "B4FAFAE4", "D0 U0 D389 U1 D0 U390 D0"],
  ["n4", "11/16, 1:37:55 PM", "834FED08", "D0 U1 D0 U0 D0 U113 D62"],
  ["n3", "11/16, 3:27:33 PM", "834FED08", "D193 U99 D194 U98 D97"],
  ["n7", "11/16, 3:27:44 PM", "834FED08", "D291 U0 D98 U97 D98 U98 D97 U97 D97 U0 D98 U200 D0"],
  ["n3", "11/16, 5:46:23 PM", "834FED08", "D596 U0 D7 U86 D0"],
  ["n3", "11/16, 5:46:27 PM", "834FED08", "D179 U91 D179 U92 D178"],
  ["n3", "11/16, 10:52:25 PM", "834FED08", "D6 U1 D0 U0 D299"],
  ["n3", "11/16, 11:05:43 PM", "834FED08", "D291 U115 D232 U43 D1"],
  ["n3", "11/18, 10:35:32 AM", "834FED08", "D179 U91 D180 U89 D270"],
  ["n3", "11/18, 11:47:21 AM", "834FED08", "D209 U90 D209 U61 D120"],
  ["n3", "11/19, 11:02:30 AM", "834FED08", "D0 U0 D0 U0 D0"],
  ["n3", "11/19, 11:02:39 AM", "834FED08", "D1 U0 D0 U0 D0"],
  ["n4", "11/19, 11:02:47 AM", "834FED08", "D0 U0 D0 U0 D0 U0 D0"],
  ["n3", "11/21, 5:54:11 PM", "B4FAFAE4", "D384 U395 D384 U0 D2"],
  ["n3", "11/21, 9:00:54 PM", "B4FAFAE4", "D73 U1 D14 U2 D7"],
  ["n3", "11/22, 3:11:15 PM", "834FED08", "D178 U180 D181 U179 D271"],
  ["n3", "11/22, 3:14:32 PM", "834FED08", "D359 U90 D270 U89 D180"],
  ["n3", "11/22, 3:26:01 PM", "834FED08", "D179 U183 D178 U182 D87"],
  ["n3", "11/22, 3:41:30 PM", "834FED08", "D157 U367 D355 U365 D176"],
  ["n3", "11/22, 4:28:38 PM", "834FED08", "D86 U181 D270 U181 D89"],
  ["n5", "11/22, 4:28:42 PM", "834FED08", "D179 U180 D180 U90 D180 U184 D85 U181 D180"],
  ["n4", "11/22, 4:28:48 PM", "834FED08", "D180 U179 D179 U92 D179 U181 D179"],
  ["n3", "11/22, 4:29:30 PM", "834FED08", "D178 U90 D180 U180 D0"],
  ["n3", "11/22, 5:20:01 PM", "834FED08", "D178 U180 D179 U182 D268"],
  ["n3", "11/22, 5:29:51 PM", "834FED08", "D359 U0 D180 U182 D179"],
  ["n6", "11/22, 5:51:45 PM", "834FED08", "D0 U0 D0 U0 D0 U0 D0 U0 D77 U88 D178"],
  ["n3", "11/22, 5:51:49 PM", "834FED08", "D38 U89 D182 U180 D179"],
  ["n3", "11/22, 6:43:16 PM", "834FED08", "D268 U90 D271 U89 D180"],
  ["n4", "11/22, 6:43:19 PM", "834FED08", "D178 U180 D180 U90 D270 U111 D70"],
  ["n3", "11/22, 7:02:32 PM", "834FED08", "D176 U91 D269 U0 D270"],
  ["n3", "11/22, 7:02:35 PM", "834FED08", "D179 U181 D179 U179 D272"],
  ["n3", "11/22, 7:16:56 PM", "834FED08", "D209 U210 D120 U181 D149"],
  ["n3", "11/22, 7:32:59 PM", "834FED08", "D192 U98 D292 U99 D194"],
  ["n3", "11/23, 9:15:36 AM", "834FED08", "D179 U120 D240 U60 D210"],
  ["n4", "11/23, 10:27:13 AM", "834FED08", "D178 U271 D179 U181 D179 U361 D179"],
  ["n3", "11/23, 10:30:37 AM", "834FED08", "D261 U88 D181 U89 D180"],
  ["n3", "11/23, 11:34:27 PM", "834FED08", "D206 U152 D208 U124 D206"],
  ["n4", "11/23, 11:34:34 PM", "834FED08", "D290 U198 D192 U199 D191 U200 D190"],
  ["n4", "11/24, 9:27:26 PM", "834FED08", "D192 U1 D96 U99 D96 U0 D195"],
  ["n3", "11/25, 11:04:58 AM", "834FED08", "D193 U98 D195 U99 D96"],
  ["n3", "11/25, 11:05:02 AM", "834FED08", "D196 U95 D196 U97 D195"],
  ["n4", "11/25, 11:05:05 AM", "834FED08", "D194 U98 D195 U2 D192 U98 D97"],
  ["n4", "11/25, 11:05:08 AM", "834FED08", "D194 U98 D295 U95 D194 U98 D195"],
  ["n3", "11/25, 11:47:59 AM", "834FED08", "D193 U97 D194 U100 D95"],
  ["n3", "11/25, 2:10:02 PM", "834FED08", "D195 U97 D195 U98 D97"],
  ["n3", "11/25, 3:14:56 PM", "834FED08", "D191 U98 D196 U194 D97"],
  ["n3", "11/26, 11:38:24 AM", "834FED08", "D267 U0 D180 U92 D179"],
  ["n4", "11/26, 11:38:26 AM", "834FED08", "D179 U89 D180 U91 D179 U91 D89"],
  ["n2", "11/24, 9:27:25 PM", "834FED08", "D98 U97 D195"],
  ["n2", "11/25, 2:44:09 PM", "834FED08", "D95 U99 D96"],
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
await test("the cap: 30 minutes by default, the setting stuckHoldMin in whole minutes 1 to 120", () => {
  assert.equal(STUCK_HOLD_DEFAULT_MIN, 30);
  assert.equal(STUCK_HOLD_MS, 30 * 60_000);
  for (const bad of [undefined, null, "", "x", true, NaN, Infinity]) assert.equal(stuckHoldMin(bad), 30, String(bad));
  assert.equal(stuckHoldMin(0), 1);
  assert.equal(stuckHoldMin(-5), 1);
  assert.equal(stuckHoldMin(10.4), 10);
  assert.equal(stuckHoldMin("45"), 45);
  assert.equal(stuckHoldMin(999), 120);
  assert.equal(stuckHoldMs(5), 300_000);
});
await test("at the cap: said something (or nothing to judge by) sends; silent all along cancels", () => {
  assert.equal(capEnd({ voicedMs: 0 }), "cancel");
  assert.equal(capEnd({ voicedMs: 928 }), "cancel");
  assert.equal(capEnd({ voicedMs: 4000 }), "send");
  assert.equal(capEnd({ rmsDb: -30, minRmsDb: -55 }), "send");
  assert.equal(capEnd({ rmsDb: -70, minRmsDb: -55 }), "cancel");
  assert.equal(capEnd(null), "send", "a finger holds it too: never dropped");
});
await test(`replay: none of the ${REAL_RUNS.length} real multi-press runs (${REAL_RUNS.filter((r) => r[0] !== "n2").length} triple or more) turns multi-presses off`, () => {
  for (const [n, when, dev, seq] of REAL_RUNS) assert.deepEqual(replay(seq, new ButtonGuard(), `${dev}|1`), [], `${n} at ${when}: ${seq}`);
  assert.ok(REAL_RUNS.some((r) => r[0] === "n7") && REAL_RUNS.filter((r) => r[0] === "n4").length >= 12);
});
await test("replay: the fault's flips (1:27 and 1:32 PM) and his 11:38 AM pin 1 then pin 3 alike: timing alone never acts", () => {
  for (const seq of [
    "D1259 U359 D179 U90 D90 U181 D899", // 1:27 PM, the phantom double press
    "D1000 U90 D89 U89", // 1:32:43 PM
    "D449 U90 D180 U1441 D181 U88 D180 U91 D180 U90 D90 U1801", // 11:38 AM, deliberate
  ]) assert.deepEqual(replay(seq), [], seq);
});
await test("capped after he talked: ignored until its up, but no quiet window after it", () => {
  const g = new ButtonGuard();
  g.event("d1|b1", "down", 0);
  g.stuck("d1|b1", { quiet: false });
  assert.equal(g.event("d1|b1", "down", 100).ignore, true);
  assert.equal(g.event("d1|b1", "up", 1000).released, true);
  assert.equal(g.multiOff("d1|b1", 1001), false);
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
async function rig({ silence = () => ({ via: "vad", voicedMs: 0 }), capMs = null } = {}) {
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
    ...(capMs ? { stuckHoldMs: () => capMs } : {}),
    actions: {
      talkBegin: () => calls.push(["begin"]),
      talkEnd: () => calls.push(["end"]),
      talkCancel: () => calls.push(["drop"]),
      talkStuck: () => (calls.push(["stuck"]), "cancelled"),
      select: (o) => calls.push(["select", o]),
      pauseSpeech: () => ((speech = "paused"), calls.push(["pause"])),
      resumeSpeech: () => ((speech = "playing"), calls.push(["resume"])),
      msgNext: () => (calls.push(["msgNext"]), "skipped"),
      nextUrgent: () => (calls.push(["nextUrgent"]), "switched"),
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

await test("Dec 10, 9:15 AM: a hold silent 20 s and more while he thinks is never cut; his release sends it", async () => {
  // client.log: held 20.1 s with 0 ms voiced, ended by the old 20 s guard 4.5 s before his release.
  for (const [voiced, held] of [[0, 24_700], [928, 60_000], [0, 10 * 60_000], [0, STUCK_HOLD_MS - 1000]]) {
    const r = await rig({ silence: () => ({ via: "vad", voicedMs: voiced }) });
    r.speech = "playing";
    r.ev("down", 0);
    r.c.until(held - 1);
    assert.equal(r.did("stuck"), 0, `not cut at ${held} ms (voiced ${voiced})`);
    r.ev("up", held);
    assert.equal(r.did("end"), 1, `his release at ${held} ms sends`);
    assert.equal(r.guardLogs().filter((l) => l.act === "ended").length, 0);
    assert.equal(r.calls.filter((x) => x[0] === "flash").length, 0, "nothing said on screen");
  }
});
await test("a phantom stuck hold (silent, never let go) is ended at 30 minutes, nothing sent, ignored until its up, said once", async () => {
  const r = await rig();
  r.speech = "playing";
  let t = 0;
  for (let i = 0; i < 2; i++) {
    r.ev("down", t);
    const before = r.did("stuck");
    r.c.until(t + STUCK_HOLD_MS - 1);
    assert.equal(r.did("stuck"), before, "not before 30 minutes");
    r.c.until(t + STUCK_HOLD_MS);
    assert.equal(r.did("stuck"), before + 1, "ended at 30 minutes");
    r.ev("down", t + STUCK_HOLD_MS + 1000); // the unit's repeated down while stuck: ignored
    r.ev("up", t + STUCK_HOLD_MS + 2000); // its real up ends the stuck state
    t += STUCK_HOLD_MS + 60_000;
  }
  assert.equal(r.did("end"), 0, "nothing sent");
  assert.equal(r.did("begin"), 2, "only the downs after a release talked");
  assert.equal(r.calls.filter((x) => x[0] === "flash").length, 1, "said once");
  assert.match(r.calls.find((x) => x[0] === "flash")[1], /looks stuck/);
  const ended = r.guardLogs().filter((l) => l.act === "ended");
  assert.deepEqual(ended.map((l) => [l.guard, l.key, l.end, l.heldMs, l.voicedMs]), [["stuck-hold", "b1", "cancel", STUCK_HOLD_MS, 0], ["stuck-hold", "b1", "cancel", STUCK_HOLD_MS, 0]]);
  assert.ok(r.guardLogs().some((l) => l.act === "ignored"));
  assert.ok(r.guardLogs().some((l) => l.act === "released"));
});
await test("held 30 minutes after talking: sent whole at the cap as a release would; the button's up then does nothing; presses work at once", async () => {
  const r = await rig({ silence: () => ({ via: "vad", voicedMs: 90_000 }) });
  r.ev("down", 0);
  r.c.until(STUCK_HOLD_MS);
  assert.equal(r.did("end"), 1, "sent at the cap");
  assert.equal(r.did("stuck"), 0, "never dropped");
  assert.match(r.calls.filter((x) => x[0] === "flash").pop()[1], /held for 30 minutes, so what you said was sent/);
  r.ev("up", STUCK_HOLD_MS + 5000);
  assert.equal(r.did("end"), 1, "its late up sends nothing more");
  r.listeners.presses({ device: "d1", button: "b1", n: 2 });
  assert.ok(!r.guardLogs().some((l) => l.act === "presses ignored"), "no quiet window after a capped talk");
  const b = r.did("begin");
  r.ev("down", STUCK_HOLD_MS + 8000);
  assert.equal(r.did("begin"), b + 1, "the next hold talks");
});
await test("the cap follows the setting (stuckHoldMin 5: ended 5 minutes in)", async () => {
  const r = await rig({ silence: () => ({ via: "vad", voicedMs: 5000 }), capMs: stuckHoldMs(5) });
  r.ev("down", 0);
  r.c.until(300_000 - 1);
  assert.equal(r.did("end"), 0);
  r.c.until(300_000);
  assert.equal(r.did("end"), 1);
});
await test("a real 30 s dictation with a 5 s pause is not cut; its release sends", async () => {
  const r = await rig({ silence: () => ({ via: "vad", voicedMs: 13000 }) });
  r.ev("down", 0);
  r.c.until(25000); // the pause, 20 to 25 s in
  r.ev("up", 30000);
  assert.equal(r.did("stuck"), 0);
  assert.equal(r.did("end"), 1, "sent at his release");
  assert.equal(r.guardLogs().length, 0, "the guard does not even look before the cap");
});
await test("recording without the detector: judged by its level, the silent-hold-dropped measure", async () => {
  const r = await rig({ silence: () => ({ via: "level", rmsDb: -40, minRmsDb: -55 }) });
  r.ev("down", 0);
  r.ev("up", 30000);
  assert.equal(r.did("stuck"), 0);
  const q = await rig({ silence: () => ({ via: "level", rmsDb: -63.1, minRmsDb: -55 }) });
  q.ev("down", 0);
  q.c.until(20_000);
  assert.equal(q.did("stuck"), 0, "silence is never cut");
  q.c.until(STUCK_HOLD_MS);
  assert.equal(q.did("stuck"), 1, "silent all along: cancelled at the cap");
});
await test("nothing to judge (a finger holds it too, no measure): never cut before the cap", async () => {
  const r = await rig({ silence: () => null });
  r.ev("down", 0);
  r.ev("up", 60000);
  assert.equal(r.did("stuck"), 0);
  assert.equal(r.did("end"), 1);
});
await test("after the stuck release: the phantom double press 450 ms on does not switch agents (app's presses and pick ignored)", async () => {
  const r = await rig({ capMs: 20_000 }); // the 2026-11-26 timings, with a 20 s cap
  r.speech = "playing";
  r.ev("down", 0);
  r.c.until(20_000);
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
  assert.equal(r.did("nextUrgent"), 0, "no next agent");
  assert.ok(r.guardLogs().some((l) => l.act === "presses ignored" && l.n === 2));
  // A hold still talks.
  const b = r.did("begin");
  r.ev("down", 45000);
  assert.equal(r.did("begin"), b + 1, "hold to talk still works");
  r.ev("up", 47000);
  assert.equal(r.did("end"), 1);
  // 30 s after the release, double presses work again (nothing speaking: the default double press,
  // Next most urgent agent since the press map of Dec 17, 74eb4f8; until then pinned agent 1).
  r.speech = "none";
  r.ev("down", 80000);
  r.ev("up", 80090);
  r.ev("down", 80300);
  r.ev("up", 80390);
  r.c.until(81000);
  r.listeners.presses({ device: "d1", button: "b1", n: 2 });
  assert.equal(r.did("nextUrgent"), 1, "the double press runs again (next agent)");
});
await test("a stuck button quiets only itself; his real fast quadruple press (11/24 9:27 PM) on another button still picks", async () => {
  const r = await rig({ capMs: 20_000 });
  r.ev("down", 0);
  r.c.until(20_000);
  r.ev("up", 21000); // d1 released: its multi-presses off for 30 s
  r.listeners.presses({ device: "d1", button: "b1", n: 2 });
  assert.equal(r.did("select"), 0, "the stuck button picks nothing");
  // The other button, his real quadruple press timings: D192 U1 D96 U99 D96 U0 D195 U99 D100.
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
