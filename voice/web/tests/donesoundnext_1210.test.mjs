// His next in a cleared Lightning round plays the round done sound (Casey, Dec 10, 2026, about
//   node --test web/tests/donesoundnext_1210.test.mjs
import { waitHereThinks } from "../roundcounts.js";
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { nextPressPlan, playNextPress, pressCleared, cueName as endName } from "../roundend.js";
import { cueName as doneName, toggleCueName, TOGGLE_CHOICES, playRoundComplete } from "../roundsound.js";
import { ROUND_END as PRESS_ROUND_END } from "../presssound.js";

const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");

/** A cue player that records what plays, on which path. */
function fakeCues() {
  const played = [];
  return { played, raw: {}, sfx: (name) => (played.push(name), 100), chime: (name) => (played.push(`chime:${name}`), Promise.resolve()) };
}

test("cleared: the done sound (his h), every press; never the switch thunder", () => {
  const cues = fakeCues(), logs = [];
  for (let i = 0; i < 3; i++) playNextPress({ cues, cleared: true, done: "h", end: "a", how: "button-presses", log: (ev, d) => logs.push([ev, d]) });
  assert.deepEqual(cues.played, [doneName("h"), doneName("h"), doneName("h")], "one done sound per press, each press");
  assert.ok(cues.raw[doneName("h")].samples.length > 0, "rendered on the spot when not warmed");
  for (const w of TOGGLE_CHOICES) assert.ok(!cues.played.includes(toggleCueName(w)), "never the toggle sound");
  assert.deepEqual(logs.map(([ev, d]) => [ev, d.sound, d.which, d.played]), Array(3).fill(["rapid-next-at-end", "done", "h", true]));
  assert.deepEqual(nextPressPlan({ cleared: true, done: "h", end: "a" }), { sound: "done", which: "h", play: true, why: "", handled: true });
});

test("not cleared with nobody to go to: the soft end sound, never the done sound", () => {
  const cues = fakeCues();
  playNextPress({ cues, cleared: false, done: "h", end: "a", how: "button-presses" });
  playNextPress({ cues, cleared: false, done: "h", end: "c", how: "screen" });
  assert.deepEqual(cues.played, [endName("a"), endName("c")]);
  assert.equal(nextPressPlan({ cleared: false, done: "h", end: "off" }).handled, false, "end sound off: the press's thud as before");
});

test("muted: silent, both sounds; the done sound set off falls back to the end sound", () => {
  const cues = fakeCues();
  const a = playNextPress({ cues, cleared: true, done: "h", end: "a", muted: true });
  const b = playNextPress({ cues, cleared: false, done: "h", end: "a", muted: true });
  assert.deepEqual(cues.played, [], "nothing plays muted");
  assert.deepEqual([a.play, a.why, a.handled, b.play, b.why], [false, "muted", false, false, "muted"]);
  playNextPress({ cues, cleared: true, done: "off", end: "b" });
  assert.deepEqual(cues.played, [endName("b")], "no done sound chosen: the end sound");
});

test("cleared means nothing left: zero on the bolt, nobody to go to, the queue empty, every source read", () => {
  const base = { on: true, ready: true, next: false, stops: 0, queue: 0 };
  assert.equal(pressCleared(base), true);
  assert.equal(pressCleared({ ...base, pending: true, thinking: 2 }), true, "the stop he is at is passed by his next");
  for (const k of [{ on: false }, { ready: false }, { next: true }, { stops: 1 }, { queue: 1 }, { agentRound: true }, { listRound: true }])
    assert.equal(pressCleared({ ...base, ...k }), false, JSON.stringify(k));
});

// ---- app.js roundEndNext run for real, its helpers taken from the page's source, the rest stubbed ----
function fnSrc(name, kind = "function") {
  const head = kind === "const" ? `const ${name} = ` : `function ${name}(`;
  const at = app.indexOf(head);
  assert.ok(at >= 0, name);
  const end = kind === "const" ? app.indexOf(";\n", at) + 2 : app.indexOf("\n}\n", at) + 3;
  return app.slice(at, end);
}

function page({ stops = 0, queue = 0, next = null, wait = null, reach = null, muted = false, done = "h", end = "a", armed = false, entered = false, preparing = true } = {}) {
  const env = {
    logs: [], skips: [], cues: fakeCues(),
    state: { rapid: { on: true, armed, entered, end: { caughtUp: false } }, activeId: "aaaaaaaa1111", talkMuted: muted },
    prefs: { get: (k, d) => (k === "roundCompleteSound" ? done : k === "roundEndSound" ? end : d) },
  };
  const names = ["roundEndNext", "roundClearedNow", "rapidPressWait", "roundNextWait", "roundWaitHere"];
  const body = `${names.map((n) => fnSrc(n)).join("\n")}\n${fnSrc("roundEndPress", "const")}\nreturn { roundEndNext, roundEndPress };`;
  const deps = {
    state: env.state, prefs: env.prefs, cues: env.cues, clog: (ev, d) => env.logs.push([ev, d]),
    playNextPress, pressCleared, ROUND_SOUND_DEFAULT: "off", ROUND_END_DEFAULT: "a", PRESS_ROUND_END,
    mutedBlocks: (m) => Boolean(m), agentRoundOn: () => false, listRoundTakes: () => false, rapidCountShown: () => true,
    rapidQueue: () => Array(queue).fill({ sid: "x" }), rapidRoundItems: (q) => q, rapidRoundCounts: () => ({ stops }),
    rapidSkipTarget: () => next, rapidWaitStop: (q, f, o) => (o?.press ? wait : null),
    rapidSkip: (to, how) => env.skips.push([to?.sid, to?.kind, how]),
    roundReachNow: () => reach, thinking: { since: 0 }, startThinking: () => env.logs.push(["thinking"]), speakHere: () => true, queue: { isActive: false },
    // the agent he is on prepares (Dec 17, 11:20 PM: the sound only then, roundcounts.js waitHereThinks)
    roundHerePreparing: () => preparing, waitHereThinks,
  };
  const fn = new Function(...Object.keys(deps), body);
  Object.assign(env, fn(...Object.values(deps)));
  return env;
}

test("roundEndNext, cleared: the done sound on every press, no move, and the automatic one disarmed", () => {
  const p = page({ armed: true });
  assert.equal(p.roundEndNext("button-presses"), "done");
  assert.equal(p.roundEndNext("button-presses"), "done");
  assert.equal(p.roundEndNext("screen"), "done");
  assert.deepEqual(p.cues.played, [doneName("h"), doneName("h"), doneName("h")]);
  assert.deepEqual(p.skips, []);
  assert.equal(p.state.rapid.armed, false, "the round's own done signal for this clearing is not played again");
  assert.ok(p.state.rapid.donePressAt > 0);
  assert.equal(p.logs.filter(([ev]) => ev === "round-done-press").length, 1, "disarmed once");
  assert.equal(p.roundEndPress("done"), PRESS_ROUND_END, "a button action adds no release sound of its own");
});

test("roundEndNext, not cleared, an agent still holds counted stops: he goes there and waits, no done sound", () => {
  const p = page({ stops: 2, wait: { sid: "bbbbbbbb2222", kind: "wait" } });
  assert.equal(p.roundEndNext("button-presses"), "wait");
  assert.deepEqual(p.skips, [["bbbbbbbb2222", "wait", "button"]]);
  assert.deepEqual(p.cues.played, [], "no sound: the arrival's name and thinking sound follow");
  assert.equal(p.roundEndPress("wait"), "moved");
});

test("roundEndNext, not cleared, nobody reachable now: the soft end sound, never the done sound", () => {
  const p = page({ stops: 3, wait: null });
  assert.equal(p.roundEndNext("button-step"), "end");
  assert.deepEqual(p.cues.played, [endName("a")]);
  assert.deepEqual(p.skips, []);
  assert.equal(page({ stops: 0, queue: 1 }).roundEndNext("screen"), "end", "something still queued is not cleared");
});

test("roundEndNext muted: silent, the caller's own press sound as before", () => {
  const p = page({ muted: true, armed: true });
  assert.equal(p.roundEndNext("button-presses"), "");
  assert.deepEqual(p.cues.played, []);
  assert.equal(p.roundEndPress(""), "none");
});

test("a done sound by press makes a pending automatic one stale (one sound per clearing)", () => {
  // rapidComplete's sound waits for a gap while a reply plays; his press in that time sounds now.
  const r = { on: true, armed: false, donePressAt: 0 };
  const at = 1000;
  let speaking = true;
  const timers = [], played = [], logs = [];
  playRoundComplete({ cues: { raw: {}, chime: (n) => (played.push(n), Promise.resolve()) }, choice: "h", log: (ev, d) => logs.push(d),
    facts: () => ({ speaking, stale: !r.on || r.armed || (r.donePressAt || 0) >= at }), timer: (fn) => timers.push(fn), now: () => at });
  r.donePressAt = 1200; // his next press: the done sound now
  speaking = false;
  timers.shift()();
  assert.deepEqual(played, [], "the automatic one is not played a second time");
  assert.equal(logs.at(-1).why, "stale");
  assert.match(fnSrc("rapidComplete"), /stale: !r\.on \|\| r\.armed \|\| \(r\.donePressAt \|\| 0\) >= at/);
});

test("app.js: every next route reaches it; the Bluetooth double press tries the wait stop first", () => {
  assert.match(app, /rapidNext: \(\) => \{\n\s+if \(!state\.rapid\?\.on\) return false;\n\s+nextMarkRead\([^\n]*\n\s+if \(rapidSkipTarget\(\)\) return \(rapidSkip\(null, "button"\), true\);\n\s+return roundNextWait\("button-presses"\) \|\| roundWaitHere\("button-presses"\);/);
  assert.match(app, /roundEnd: \(how\) => roundEndNext\(how\)/);
  assert.match(app, /roundEndNext\("screen"\) \|\| pressSounds\.nothing/);
  assert.match(app, /roundEndPress\(roundEndNext\("button-step"\)\)/);
  assert.match(app, /roundEndPress\(roundEndNext\("next-urgent"\)\)/);
  assert.match(app, /if \(how === "swipe"\) roundEndNext\("swipe"\);/);
  assert.match(fnSrc("rapidSkip"), /how !== "dismiss" && !roundClearedNow\(\) \? rapidPressWait\(\) : null/, "a swipe goes to the wait stop too");
  assert.ok(!/playRoundToggle/.test(fnSrc("roundEndNext")), "never the switch sound");
});

test("roundEndNext, only the agent he is on holds counted stops and prepares (Dec 17, 9:10:07 PM, PostBot): he waits here, never the end sound", () => {
  const p = page({ stops: 4, wait: null, reach: { press: "wait-here", stops: 4 } });
  assert.equal(p.roundEndNext("button-presses"), "wait");
  assert.deepEqual(p.cues.played, []);
  assert.deepEqual(p.skips, []);
  assert.ok(p.logs.some(([ev]) => ev === "round-next-wait-here"));
  assert.ok(p.logs.some(([ev]) => ev === "thinking"), "the round's thinking sound while it prepares");
});

test("roundEndNext, wait in place on a stop live here (the agent waits on him, not preparing): waits, no thinking sound (Dec 17, 11:20 PM)", () => {
  const p = page({ stops: 4, wait: null, reach: { press: "wait-here", stops: 4 }, preparing: false });
  assert.equal(p.roundEndNext("button-presses"), "wait");
  assert.deepEqual(p.cues.played, []);
  assert.ok(p.logs.some(([ev, d]) => ev === "round-next-wait-here" && d.preparing === false));
  assert.ok(!p.logs.some(([ev]) => ev === "thinking"), "no thinking sound while nobody prepares");
});
