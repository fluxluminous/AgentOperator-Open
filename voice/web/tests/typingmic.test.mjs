// Run: node web/tests/typingmic.test.mjs
// Typing lets go of the mic (web/typingmic.js, 2026-11-11): focus begins once (after a capture
// still finishing), blur / send / a press / the shell end it once, with the mode to go back to.
import assert from "node:assert/strict";
import { TypingMic, typingMicSetting, typingPrior, TYPING_KEY, TYPING_RETRY_MS, TYPING_SETTLE_MS, TYPING_WAIT_MAX_MS } from "../typingmic.js";

let fails = 0;
const test = (name, fn) => {
  try {
    fn();
    console.log("ok  ", name);
  } catch (err) {
    fails++;
    console.log("FAIL", name, err.message);
  }
};

// A fake clock with timers, so retries run in order without waiting.
function clock() {
  let t = 1000;
  let timers = [];
  return {
    now: () => t,
    timer: (fn, ms) => {
      const h = { at: t + ms, fn };
      timers.push(h);
      return h;
    },
    clear: (h) => (timers = timers.filter((x) => x !== h)),
    advance(ms) {
      const end = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const h = timers[0];
        if (!h || h.at > end) break;
        timers.shift();
        t = h.at;
        h.fn();
      }
      t = end;
    },
    pending: () => timers.length,
  };
}

function rig(opts = {}) {
  const c = clock();
  const log = [];
  let busy = false;
  let prior = "standby";
  const tm = new TypingMic({
    enabled: () => opts.enabled ?? true,
    busy: () => busy,
    prior: () => prior,
    onBegin: (t) => log.push(["begin", t.prior]),
    onEnd: (why, t) => log.push(["end", why, t.prior, t.ms]),
    onWait: (d) => opts.waitLog && log.push(["wait", d.phase, d.why, d.ms]),
    now: c.now,
    timer: c.timer,
    clear: c.clear,
  });
  return { tm, c, log, setBusy: (b) => (busy = b), setPrior: (p) => (prior = p) };
}

test("switch: unset and unknown are on; off and nohold kept", () => {
  assert.equal(typingMicSetting(() => null), "on");
  assert.equal(typingMicSetting(() => "yes"), "on");
  assert.equal(typingMicSetting(() => "off"), "off");
  assert.equal(typingMicSetting(() => "nohold"), "nohold");
  assert.equal(typingMicSetting(() => { throw new Error("no storage"); }), "on");
  assert.equal(TYPING_KEY, "fleetvoice.typingMic");
});

test("prior: Mic off, Waiting for Hey, hands-free", () => {
  assert.equal(typingPrior({ voiceOff: true, standby: true }), "off");
  assert.equal(typingPrior({ voiceOff: false, standby: true }), "standby");
  assert.equal(typingPrior({ voiceOff: false, standby: false }), "handsfree");
});

test("focus begins once; blur ends once with the prior mode", () => {
  const { tm, c, log, setPrior } = rig();
  setPrior("handsfree");
  tm.focus();
  tm.focus(); // a second focus event (or a re-check) does not begin twice
  assert.deepEqual(log, [["begin", "handsfree"]]);
  assert.equal(tm.active.prior, "handsfree");
  c.advance(4000);
  tm.blur();
  tm.blur();
  assert.deepEqual(log, [["begin", "handsfree"], ["end", "blur", "handsfree", 4000]]);
  assert.equal(tm.active, null);
  assert.equal(tm.begins, 1);
  assert.equal(tm.ends, 1);
});

test("off switch or desktop: focus does nothing", () => {
  const { tm, log } = rig({ enabled: false });
  tm.focus();
  tm.blur();
  assert.deepEqual(log, []);
});

test("send and press end it; a later blur does not end it again", () => {
  const { tm, log } = rig();
  tm.focus();
  assert.equal(tm.end("send"), true);
  tm.blur();
  assert.deepEqual(log.map((x) => x.slice(0, 2)), [["begin", "standby"], ["end", "send"]]);
  tm.focus();
  assert.equal(tm.end("press"), true);
  assert.equal(tm.end("press"), false);
  assert.equal(tm.begins, 2);
  assert.equal(tm.ends, 2);
});

test("a press while focused: the mic stays back until the next focus", () => {
  const { tm, c, log } = rig();
  tm.focus();
  tm.end("press");
  tm.pressDone();
  c.advance(5000);
  assert.equal(tm.active, null); // no automatic re-begin while still focused
  tm.blur();
  tm.focus();
  assert.equal(log.filter((x) => x[0] === "begin").length, 2);
});

test("focus while a capture is finishing waits for it, then begins", () => {
  const { tm, c, log, setBusy } = rig();
  setBusy(true); // a hold being released: its capture tail and transcription
  tm.focus();
  assert.deepEqual(log, []);
  c.advance(TYPING_RETRY_MS * 3);
  assert.deepEqual(log, []);
  setBusy(false);
  c.advance(TYPING_RETRY_MS);
  assert.deepEqual(log, [["begin", "standby"]]);
});

test("focus right after a press ended waits the settle time (swipe into the field)", () => {
  const { tm, c, log } = rig();
  tm.pressDone();
  tm.focus();
  assert.deepEqual(log, []);
  c.advance(TYPING_SETTLE_MS + TYPING_RETRY_MS);
  assert.deepEqual(log, [["begin", "standby"]]);
});

test("blur while waiting: nothing begins, nothing ends, no timer left", () => {
  const { tm, c, log, setBusy } = rig();
  setBusy(true);
  tm.focus();
  tm.blur();
  setBusy(false);
  c.advance(5000);
  assert.deepEqual(log, []);
  assert.equal(c.pending(), 0);
});

test("the shell ends it (Push to Talk): one end, reason native", () => {
  const { tm, log } = rig();
  tm.focus();
  tm.end("native");
  tm.end("native");
  assert.deepEqual(log.map((x) => x.slice(0, 2)), [["begin", "standby"], ["end", "native"]]);
});

test("a failing handler does not wedge the state", () => {
  const c = clock();
  const tm = new TypingMic({ onBegin: () => { throw new Error("x"); }, onEnd: () => { throw new Error("y"); }, now: c.now, timer: c.timer, clear: c.clear });
  const warn = console.warn;
  console.warn = () => {};
  tm.focus();
  assert.ok(tm.active);
  tm.blur();
  console.warn = warn;
  assert.equal(tm.active, null);
});

test("A20: a focus stuck behind a hung mic start begins anyway after the limit, logged", () => {
  const { tm, c, log, setBusy } = rig({ waitLog: true });
  setBusy("starting");
  tm.focus();
  assert.deepEqual(log[0], ["wait", "start", "starting", 0]);
  c.advance(TYPING_WAIT_MAX_MS - 100);
  assert.equal(tm.active, null, "still waiting");
  c.advance(400);
  assert.ok(tm.active, "the keyboard's dictation gets the mic");
  assert.equal(log.filter((l) => l[0] === "begin").length, 1);
  const over = log.find((l) => l[0] === "wait" && l[1] === "over");
  assert.ok(over && over[2] === "starting" && over[3] >= TYPING_WAIT_MAX_MS, JSON.stringify(log));
});

test("A20: a hold or a dictation still finishing is never cut: the wait goes on, logged once", () => {
  const { tm, c, log, setBusy } = rig({ waitLog: true });
  setBusy("hold");
  tm.focus();
  c.advance(TYPING_WAIT_MAX_MS * 4);
  assert.equal(tm.active, null);
  assert.equal(log.filter((l) => l[0] === "wait").length, 1);
  setBusy(false);
  c.advance(TYPING_RETRY_MS);
  assert.ok(tm.active);
});

test("A20: the spell's end says what reached the field (keys vs chunks)", () => {
  const c = clock();
  let got = null;
  const tm = new TypingMic({ onEnd: (why, t) => (got = t), now: c.now, timer: c.timer, clear: c.clear });
  tm.noteInput(5); // before a spell: not counted
  tm.focus();
  tm.noteInput(1);
  tm.noteInput(1);
  tm.noteInput(12); // a dictated phrase
  tm.noteInput(-3);
  tm.blur();
  assert.deepEqual(got.input, { events: 4, added: 14, chunks: 1 });
});

console.log(fails ? `${fails} failed` : "all passed");
process.exit(fails ? 1 : 0);
