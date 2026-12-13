// An honest wait stop (Dec 10, 2026, 3:34 and 3:35 PM, PromoBot): [the owner's words, omitted]
// and [the owner's words, omitted]
// . The only counted loop was PromoBot's; every prepare since the
// morning sat unread (its Mac's loop guard refused each wake), each timed out, and rule D still took him
// there with 70 s of thinking sound. Now the round waits only for an agent that can be shown to prepare,
// tries the next holder, and with none plays the round's soft end sound once (never the done sound).
//   node --test voice/web/tests/waitstop_1210.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { honestPreparing, canWait, createLiveRound, liveHolders, waitTarget, WORK_GRACE_S, READY_S } from "../liveround.js";
import { playNextPress, cueName as endName } from "../roundend.js";
import { cueName as doneName } from "../roundsound.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const NOW = new Date(2026, 11, 10, 15, 34).getTime();

test("honestPreparing: asked and inside the wait, but not once the grace passed with no turn", () => {
  const a = (askedS, at = NOW) => ({ status: "asked", askedS, at });
  assert.equal(honestPreparing(a(5), { nowMs: NOW, working: false }), true, "just asked: the wake may still be landing");
  assert.equal(honestPreparing(a(WORK_GRACE_S), { nowMs: NOW, working: false }), false, "no turn after the grace");
  assert.equal(honestPreparing(a(60), { nowMs: NOW, working: true }), true, "in a turn: preparing");
  assert.equal(honestPreparing(a(60), { nowMs: NOW, working: null }), true, "unknown: the old rule");
  assert.equal(honestPreparing(a(READY_S), { nowMs: NOW, working: true }), false, "past the bridge's wait");
  assert.equal(honestPreparing({ status: "unwoken", askedS: 1, at: NOW }, { nowMs: NOW }), false);
  assert.ok(WORK_GRACE_S < READY_S / 2, "an honest wait ends well before the 75 s prepare timeout");
});

test("canWait: not an agent its Mac could not wake, nor one that timed out or never worked this round", () => {
  const o = { nowMs: NOW };
  assert.equal(canWait(undefined, o), true, "never asked: asked on arrival");
  for (const status of ["timeout", "unwoken", "unreached"]) assert.equal(canWait({ status }, o), false, status);
  assert.equal(canWait({ status: "timeout" }, { ...o, working: true }), true, "in a turn: it reads the prepare when the turn ends");
  assert.equal(canWait({ status: "asked", askedS: 3, at: NOW }, o), true);
  assert.equal(canWait({ status: "asked", askedS: 3, at: NOW }, { ...o, failed: true }), false, "failed before in this round: only in a turn");
  assert.equal(canWait({ status: "nothing" }, o), true);
  assert.equal(canWait({ status: "used" }, { ...o, failed: true }), false);
});

test("3:34 PM: the only holder cannot prepare, so there is no wait target; a second holder that can is chosen", () => {
  const agents = { mkt: { status: "timeout" }, coin: { status: "nothing" } };
  const ok = (sid) => canWait(agents[sid], { nowMs: NOW });
  const holders = liveHolders({ items: [{ sid: "mkt" }], agents });
  assert.deepEqual(holders, ["mkt"]);
  assert.equal(waitTarget(holders.filter(ok), "dev", { leaveHere: true }), "");
  const two = liveHolders({ items: [{ sid: "mkt" }, { sid: "coin" }], agents });
  assert.equal(waitTarget(two.filter(ok), "dev", { leaveHere: true }), "coin");
});

/** A live round whose bridge view the test sets; working(sid) from a table. */
function round(view, work = {}) {
  let t = NOW;
  const logs = [];
  const lr = createLiveRound({
    now: () => t, clog: (ev, d) => logs.push([ev, d]), working: (sid) => (sid in work ? work[sid] : null),
    fetcher: async () => ({ ok: true, status: 200, json: async () => view() }),
  });
  return { lr, logs, tick: (s) => (t += s * 1000), work };
}
const view = (agents) => () => ({ on: true, round: { id: "r1" }, ready_s: READY_S, agents });

test("the live round: an unwoken agent is not preparing and not waitable (no thinking sound for it)", async () => {
  const { lr, logs } = round(view([{ session_id: "mkt", status: "unwoken", round: "r1", asked_s: 2, why: "queued_rate_limited: 8 automatic wakes" }]), { mkt: false });
  await lr.sync(true);
  assert.equal(lr.waiting(), 0);
  assert.equal(lr.waitable("mkt"), false);
  assert.ok(logs.some(([ev, d]) => ev === "round-live-failed" && d.why === "unwoken"));
  assert.equal(lr.agents().mkt.why, "queued_rate_limited: 8 automatic wakes");
});

test("the live round: asked but never in a turn stops counting after the grace, and stays out this round", async () => {
  const r = round(view([{ session_id: "mkt", status: "asked", round: "r1", asked_s: 0 }]), { mkt: false });
  await r.lr.sync(true);
  assert.equal(r.lr.waiting(), 1, "just asked: the thinking sound is honest for now");
  assert.equal(r.lr.waitable("mkt"), true);
  r.tick(WORK_GRACE_S + 1);
  assert.equal(r.lr.waiting(), 0, "no turn: the wait ends at about 30 s, not 70");
  assert.equal(r.lr.waitable("mkt"), false);
  assert.equal(r.logs.filter(([ev]) => ev === "round-live-failed").length, 1, "logged once");
  r.work.mkt = true; // its session starts a turn after all: it is preparing, he may wait for it
  assert.equal(r.lr.waitable("mkt"), true);
});

test("the live round: an agent busy in a turn keeps the honest wait until the bridge's own wait ends", async () => {
  const r = round(view([{ session_id: "dev", status: "asked", round: "r1", asked_s: 0 }]), { dev: true });
  await r.lr.sync(true);
  r.tick(60);
  assert.equal(r.lr.waiting(), 1);
  r.tick(20);
  assert.equal(r.lr.waiting(), 0);
});

// ---- app.js rapidWaitStop and rapidNobodyReady, run from the page's own source with stubs ----
function fnSrc(name) {
  const at = app.indexOf(`function ${name}(`);
  assert.ok(at >= 0, name);
  return app.slice(at, app.indexOf("\n}\n", at) + 3);
}
function fakeCues() {
  const played = [];
  return { played, raw: {}, sfx: (name) => (played.push(name), 100), chime: (name) => (played.push(`chime:${name}`), Promise.resolve()) };
}
function page({ me = "dev", holders = ["mkt"], waitable = {}, visit = null, left = 1, speaking = false, preparing = 0, sending = 0 } = {}) {
  const env = { logs: [], cues: fakeCues(), state: { rapid: { on: true, countItems: [], visit }, activeId: me, talkMuted: false } };
  const deps = {
    state: env.state, cues: env.cues, clog: (ev, d) => env.logs.push([ev, d]),
    prefs: { get: (k, d) => (k === "roundCompleteSound" ? "h" : k === "roundEndSound" ? "a" : d) },
    playNextPress, ROUND_SOUND_DEFAULT: "off", ROUND_END_DEFAULT: "a", mutedBlocks: (m) => Boolean(m),
    liveRoundOn: () => true, rapidRoundCounts: () => ({ stops: left }), rapidCanGo: () => true,
    liveHolders: () => holders, liveWaitTarget: waitTarget, liveAttnStops: { cache: [] }, loops: () => ({ counted: () => [] }),
    liveRound: { state: { on: true }, agents: () => ({ mkt: { status: "timeout" } }), waitable: (sid) => Boolean(waitable[sid]), waiting: () => preparing },
    queue: { isActive: speaking }, talkOpen: () => false, roundSends: { unsettled: () => sending },
  };
  const body = `${fnSrc("rapidWaitStop")}\n${fnSrc("rapidNobodyReady")}\nreturn { rapidWaitStop, rapidNobodyReady };`;
  Object.assign(env, new Function(...Object.keys(deps), body)(...Object.values(deps)));
  return env;
}

test("rapidWaitStop: after his send, the only holder cannot prepare: he stays, the soft end sound once, never the done sound", () => {
  const p = page();
  assert.equal(p.rapidWaitStop([], { committed: true }), null);
  assert.equal(p.rapidWaitStop([], { committed: true }), null);
  assert.deepEqual(p.cues.played, [endName("a")], "once for this spell");
  assert.ok(!p.cues.played.includes(doneName("h")));
  const nr = p.logs.find(([ev]) => ev === "round-nobody-ready")[1];
  assert.deepEqual(nr.holders, ["mkt:timeout"]);
  assert.ok(p.logs.some(([ev, d]) => ev === "round-wait-target" && d.to === null && d.cannot[0] === "mkt"));
});

test("rapidWaitStop: a holder that can prepare is the wait stop; the one that cannot is passed over", () => {
  const p = page({ holders: ["mkt", "coin"], waitable: { coin: true } });
  const w = p.rapidWaitStop([], { committed: true });
  assert.equal(w.sid, "coin");
  assert.equal(w.kind, "wait");
  assert.deepEqual(p.cues.played, []);
});

test("rapidWaitStop: at a wait stop whose agent stopped preparing he moves on, or hears the end sound once", () => {
  const at = { sid: "mkt", waitFor: true };
  const p = page({ me: "mkt", holders: ["mkt", "coin"], waitable: { coin: true }, visit: at });
  assert.equal(p.rapidWaitStop([], {}).sid, "coin");
  const q = page({ me: "mkt", holders: ["mkt"], visit: at });
  assert.equal(q.rapidWaitStop([], {}), null);
  assert.deepEqual(q.cues.played, [endName("a")]);
  const still = page({ me: "mkt", holders: ["mkt"], waitable: { mkt: true }, visit: at });
  assert.equal(still.rapidWaitStop([], {}), null, "still preparing honestly: he waits there");
  assert.deepEqual(still.cues.played, []);
});

test("rapidNobodyReady: not while he is still at an undealt stop, while speech plays, while another agent prepares, while his answer is on its way, nor on a press", () => {
  const undealt = page({ visit: { sid: "dev" } });
  assert.equal(undealt.rapidWaitStop([], {}), null);
  assert.deepEqual(undealt.cues.played, [], "the stop he is at is not dealt with yet");
  const s = page({ speaking: true });
  s.rapidWaitStop([], { committed: true });
  assert.deepEqual(s.cues.played, []);
  const prep = page({ preparing: 1 });
  prep.rapidWaitStop([], { committed: true });
  assert.deepEqual(prep.cues.played, []);
  const sending = page({ sending: 1 });
  sending.rapidWaitStop([], { committed: true });
  assert.deepEqual(sending.cues.played, [], "his answer is not accepted yet (roundsend.js): its agent may still prepare");
  const press = page();
  assert.equal(press.rapidWaitStop([], { committed: true }, { press: true }), null);
  assert.deepEqual(press.cues.played, [], "a press gets its own end sound from roundEndNext");
});

test("wiring: the live round reads the roster's turn state; the wait target is filtered by waitable", () => {
  assert.match(app, /createLiveRound\(\{[^\n]*working: \(sid\) => \(state\.sessions\.some\(\(x\) => x\.session_id === sid\) \? rosterWorking\(sid\) : null\)/);
  const w = fnSrc("rapidWaitStop");
  assert.match(w, /const holders = all\.filter\(\(x\) => liveRound\.waitable\(x\)\)/);
  assert.match(w, /if \(!press\) rapidNobodyReady\(/);
  assert.match(fnSrc("rapidNobodyReady"), /how: "nobody-ready"/);
});
