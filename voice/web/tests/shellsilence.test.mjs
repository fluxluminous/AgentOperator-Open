// Run: node web/tests/shellsilence.test.mjs
// The one "silence everything" lever on the shell's voices (web/shellsilence.js, 2026-12-07).
// Casey, 8:32 PM: DemoBot's voice, started by a single button press with the app away
// (ButtonLink sayReply -> BgVoice.playReply), went on through two switches, a 25 s dictation, a
// talk press and Stop, because the page only disarmed what it had armed itself. The fake shell
// below keeps speaking until it is explicitly disarmed, as the real one did.
import assert from "node:assert/strict";
import { ShellSilencer, shellAudible } from "../shellsilence.js";

let passed = 0;
const test = async (n, f) => {
  await f();
  passed++;
  console.log("ok", n);
};

/** A shell whose background voice plays a reply until disarmed. stubborn: disarms ignored. */
function fakeShell({ stubborn = 0, others = [] } = {}) {
  const sh = {
    plan: null, // { sid, turn, lines, at, spoken: [], paused }
    disarms: [],
    others: [...others], // native voices the page cannot reach (ActionTalk, Push to Talk)
    playReply(sid, turn, lines) {
      sh.plan = { sid, turn, lines, at: 0, spoken: [], paused: false };
    },
    tick(n = 1) {
      for (let i = 0; i < n && sh.plan && sh.plan.at < sh.plan.lines.length; i++) sh.plan.spoken.push(`${sh.plan.turn}:${sh.plan.at++}`);
    },
    get audible() {
      return Boolean(sh.plan && !sh.plan.paused && sh.plan.at < sh.plan.lines.length);
    },
    bg: {
      async status() {
        return { armed: Boolean(sh.plan), paused: Boolean(sh.plan?.paused), finished: "" };
      },
      async disarm({ why }) {
        sh.disarms.push(why);
        if (!sh.plan) return { armed: false, spoken: [] };
        if (stubborn > 0) {
          stubborn--;
          return { armed: false, spoken: [] }; // said it stopped; it did not
        }
        const r = { armed: false, spoken: [...sh.plan.spoken], finished: why, pending: [] };
        sh.plan = null; // nothing left queued
        return r;
      },
    },
    owner: {
      async status() {
        return { holder: sh.plan ? "bgvoice" : "", sounding: [...(sh.audible ? ["bgvoice"] : []), ...sh.others] };
      },
    },
  };
  return sh;
}

function silencer(sh, extra = {}) {
  const logs = [];
  const spoken = [];
  const s = new ShellSilencer({
    bg: sh.bg,
    owner: sh.owner,
    log: (ev, d) => logs.push({ ev, ...d }),
    onSpoken: (r) => spoken.push(...r.spoken),
    wait: async () => {},
    ...extra,
  });
  return { s, logs, spoken };
}

const DEMOBOT = "4c85bc2e";
const LINES = Array.from({ length: 18 }, (_, i) => `sentence ${i}`);

await test("8:32 PM timeline: a button press away starts the shell; back in front, a talk after a switch silences it", async () => {
  const sh = fakeShell();
  const { s, logs, spoken } = silencer(sh);
  sh.playReply(DEMOBOT, "latest-unheard-1796700402888", LINES); // 8:31:25 button-say-reply
  sh.tick(3); // 8:31:28 the app comes to the front; it goes on
  // 8:31:31 he switches to another session: the shell's voice is the old session's speech
  const sw = await s.silence("switch");
  assert.equal(sw.silenced, true);
  assert.equal(sh.audible, false);
  assert.deepEqual(sw.still, []);
  assert.equal(sh.plan, null, "nothing left queued in the shell");
  assert.deepEqual(sh.disarms, ["page-switch"]);
  assert.equal(spoken.length, 3, "what it said is reported so the page marks it heard");
  assert.ok(logs.some((l) => l.ev === "shell-silenced" && l.why === "switch" && l.armed === true && l.who.includes("bgvoice")));
  assert.ok(!logs.some((l) => l.ev === "speech-still-audible"));
  // 8:31:32 he holds to talk there: nothing of the shell's is left, no second call
  const talk = await s.silence("talk");
  assert.equal(talk.silenced, false);
  assert.deepEqual(sh.disarms, ["page-switch"]);
});

await test("dictate during the shell's speech (no switch first) silences it", async () => {
  const sh = fakeShell();
  const { s } = silencer(sh);
  sh.playReply(DEMOBOT, "t1", LINES);
  sh.tick();
  const r = await s.silence("dictate");
  assert.equal(r.silenced, true);
  assert.equal(sh.audible, false);
  assert.equal(sh.plan, null);
});

await test("Stop silences the shell's voice and leaves nothing queued", async () => {
  const sh = fakeShell();
  const { s, logs } = silencer(sh);
  sh.playReply(DEMOBOT, "t1", LINES);
  sh.tick(5);
  const r = await s.silence("stop");
  assert.equal(r.silenced, true);
  assert.equal(sh.audible, false);
  assert.equal(sh.plan, null);
  sh.tick(5); // time passes: nothing comes back
  assert.equal(sh.audible, false);
  assert.ok(logs.some((l) => l.ev === "shell-silenced" && l.why === "stop"));
});

await test("a shell that says it stopped but did not: speech-still-audible, stopped again, then quiet", async () => {
  const sh = fakeShell({ stubborn: 1 });
  const { s, logs } = silencer(sh);
  sh.playReply(DEMOBOT, "t1", LINES);
  const r = await s.silence("stop");
  assert.deepEqual(r.still, []);
  assert.equal(sh.audible, false);
  assert.deepEqual(sh.disarms, ["page-stop", "page-stop-again"]);
  const still = logs.filter((l) => l.ev === "speech-still-audible");
  assert.equal(still.length, 1);
  assert.deepEqual(still[0].who, ["bgvoice"]);
  assert.equal(still[0].attempt, 1);
});

await test("a shell that never stops: logged on both checks, reported back as still audible", async () => {
  const sh = fakeShell({ stubborn: 99 });
  const { s, logs } = silencer(sh);
  sh.playReply(DEMOBOT, "t1", LINES);
  const r = await s.silence("talk");
  assert.deepEqual(r.still, ["bgvoice"]);
  assert.equal(logs.filter((l) => l.ev === "speech-still-audible").length, 2);
});

await test("a native voice the page cannot reach (ActionTalk) is logged, not hidden", async () => {
  const sh = fakeShell({ others: ["action"] });
  const { s, logs } = silencer(sh);
  const r = await s.silence("talk");
  assert.deepEqual(sh.disarms, [], "no BgVoice plan: no disarm");
  assert.deepEqual(r.still, ["action"]);
  assert.ok(logs.some((l) => l.ev === "speech-still-audible" && l.who.includes("action")));
});

await test("the page's own hand-over is left to bgReturn and bgFollow", async () => {
  const sh = fakeShell();
  const { s, logs } = silencer(sh, { pageArmed: () => true });
  sh.playReply(DEMOBOT, "t1", LINES);
  const r = await s.silence("switch");
  assert.equal(r.skipped, "page armed");
  assert.deepEqual(sh.disarms, []);
  assert.equal(logs.length, 0);
});

await test("nothing of the shell's sounding: no call, no log", async () => {
  const sh = fakeShell();
  const { s, logs } = silencer(sh);
  const r = await s.silence("stop");
  assert.equal(r.silenced, false);
  assert.deepEqual(sh.disarms, []);
  assert.equal(logs.length, 0);
});

await test("a browser (no shell): nothing to do", async () => {
  const s = new ShellSilencer({});
  assert.equal(s.available, false);
  assert.equal((await s.silence("stop")).skipped, "no shell");
});

await test("shellAudible: paused is not heard; the page's own playing clip and a name cue are not the shell's", () => {
  assert.deepEqual(shellAudible({ bg: { armed: true, paused: false } }), { audible: true, who: ["bgvoice"] });
  assert.equal(shellAudible({ bg: { armed: true, paused: true } }).audible, false);
  assert.equal(shellAudible({ owner: { sounding: ["page"] }, pageIdle: false }).audible, false);
  assert.deepEqual(shellAudible({ owner: { sounding: ["page"] }, pageIdle: true }).who, ["page"]);
  assert.equal(shellAudible({ owner: { sounding: ["cue"] } }).audible, false);
  assert.deepEqual(shellAudible({ bg: { armed: true }, owner: { sounding: ["bgvoice", "ptt"] } }).who, ["bgvoice", "ptt"]);
  assert.equal(shellAudible({}).audible, false);
});

console.log(`shellsilence: ${passed} passed`);
