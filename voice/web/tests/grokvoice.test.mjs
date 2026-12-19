// grokvoice.js (F-182 Grok voice pipe, 2026-12-17): the call's press rules and PCM conversion.
import test from "node:test";
import assert from "node:assert/strict";
import { CallState, floatToPcm16, pcm16ToFloat, isGrokStop, grokVoiceUrl } from "../grokvoice.js";

const on = (k) => ({ grokEnabled: true, grokVoicePipe: true })[k] ?? false;

test("only the Grokbot stop, only with both switches on", () => {
  assert.equal(isGrokStop({ name: "Grokbot" }, on), true);
  assert.equal(isGrokStop({ name: "Grok Bot" }, on), true);
  assert.equal(isGrokStop({ name: "Bolt" }, on), false);
  assert.equal(isGrokStop({ name: "Grokbot" }, (k) => k === "grokEnabled"), false);
  assert.equal(isGrokStop({ name: "Grokbot" }, () => false), false);
});

test("push to talk: mic open only while held, Grok's audio cut on a press", () => {
  const c = new CallState();
  const d = c.talkDown();
  assert.deepEqual([d.openMic, d.stopAudio, d.send], [true, true, { t: "talk", on: true }]);
  assert.equal(c.incoming(new ArrayBuffer(4)), "drop"); // he is talking
  assert.deepEqual(c.talkUp().send, { t: "talk", on: false });
  assert.equal(c.talkUp().ok, false);
  assert.equal(c.incoming(new ArrayBuffer(4)), "play");
});

test("pause holds Grok's audio here, resume plays it in order, stop drops it", () => {
  const c = new CallState();
  assert.equal(c.pause().stopAudio, true);
  const a = new ArrayBuffer(2), b = new ArrayBuffer(4);
  assert.equal(c.incoming(a), "hold");
  assert.equal(c.incoming(b), "hold");
  assert.deepEqual(c.resume().play, [a, b]);
  assert.equal(c.incoming(a), "play");
  c.pause(); c.incoming(a); c.stop();
  assert.deepEqual(c.resume().play, []);
});

test("next agent ends the call: mic closed, audio stopped, line closed", () => {
  const c = new CallState();
  c.talkDown();
  const r = c.leave();
  assert.deepEqual([r.closeMic, r.stopAudio, r.close, r.send.t], [true, true, true, "leave"]);
  assert.equal(c.talkDown().ok, false);
  assert.equal(c.incoming(new ArrayBuffer(2)), "drop");
  assert.equal(c.leave().ok, false);
});

test("PCM round trip and the line's URL", () => {
  const f = new Float32Array([0, 0.5, -0.5, 1, -1]);
  const back = pcm16ToFloat(floatToPcm16(f));
  for (let i = 0; i < f.length; i++) assert.ok(Math.abs(back[i] - f[i]) < 1e-3);
  assert.equal(grokVoiceUrl("https://mac.example:8766/v/abc/index.html?x=1"), "wss://mac.example:8766/v/abc/api/grok/voice");
});

test("bridge lines: off and error as errors, the start hint as a plain line, the rest silent", async () => {
  const { grokLine } = await import("../grokvoice.js");
  assert.deepEqual(grokLine({ t: "off", why: "x" }), { text: "x", kind: "error" });
  assert.equal(grokLine({ t: "error" }).kind, "error");
  assert.deepEqual(grokLine({ t: "hint", why: "Start the voice chat in Grok Bot there." }),
    { text: "Start the voice chat in Grok Bot there.", kind: "" });
  assert.equal(grokLine({ t: "ready", rate: 16000 }), null);
  assert.equal(grokLine({ t: "hint" }), null);
  assert.equal(grokLine(null), null);
});

// Dec 18, 9:19 AM: the call ended and Grok went unheard; the fixes below.
import { grokHolds, newTally, countIn, isSilent, GrokCall } from "../grokvoice.js";

test("a live Grok call holds him against every automatic move, never against his own", () => {
  const call = { live: true, sid: "g" };
  for (const by of ["rapid", "auto", "flow", "one", "mirror", "wake", "intent", "voice"]) assert.equal(grokHolds(call, "g", "x", by), true, by);
  for (const by of ["skip", "swipe", "tap", "row", "chip", "button", "create", "drop"]) assert.equal(grokHolds(call, "g", "x", by), false, by);
  assert.equal(grokHolds(call, "g", "g", "rapid"), false); // staying is no move
  assert.equal(grokHolds(call, "other", "x", "rapid"), false); // not at the Grok stop
  assert.equal(grokHolds({ live: false, sid: "g" }, "g", "x", "rapid"), false); // the call is over
  assert.equal(grokHolds(null, "g", "x", "rapid"), false);
});

test("the audio tally counts what came back and what became of it", () => {
  const t = newTally();
  countIn(t, "play", 3200, false);
  countIn(t, "drop", 3200, true);
  assert.deepEqual([t.chunks, t.bytes, t.play, t.drop, t.silent], [2, 6400, 1, 1, 1]);
  assert.equal(isSilent(new ArrayBuffer(8)), true);
  assert.equal(isSilent(floatToPcm16(new Float32Array([0, 0.5]))), false);
});

function fakeCall() {
  const sent = [];
  class WS {
    constructor() {
      this.readyState = 1;
      this.l = {};
    }
    send(x) {
      sent.push(typeof x === "string" ? JSON.parse(x) : "bin");
    }
    close() {}
    addEventListener(k, f) {
      this.l[k] = f;
    }
  }
  globalThis.WebSocket = WS;
  const mic = { onFrames: () => () => {}, acquire: async () => {}, release: () => {} };
  const logs = [];
  const call = new GrokCall({ sid: "g", href: "https://h/x/", mic, log: (ev, d) => logs.push([ev, d]) });
  return { call, sent, logs };
}

test("one press says talk on once (Dec 18: it went twice at the same millisecond)", async () => {
  const { call, sent } = fakeCall();
  await call.talkDown();
  call.talkUp();
  assert.deepEqual(sent, [{ t: "talk", on: true }, { t: "talk", on: false }]);
});

test("a suspended audio context is resumed before Grok's audio is scheduled", () => {
  const { call, logs } = fakeCall();
  let resumed = 0;
  class AC {
    constructor() {
      this.state = "interrupted";
      this.currentTime = 0;
      this.destination = {};
    }
    resume() {
      resumed += 1;
      this.state = "running";
      return Promise.resolve();
    }
    close() {
      return Promise.resolve();
    }
    createBuffer(c, n, r) {
      return { duration: n / r, copyToChannel() {} };
    }
    createBufferSource() {
      return { connect() {}, start() {}, stop() {} };
    }
  }
  globalThis.AudioContext = AC;
  call._open();
  call._incoming(floatToPcm16(new Float32Array([0.5, 0.5])));
  assert.equal(resumed, 1);
  call.leave();
  const audio = logs.find(([ev]) => ev === "grok-voice-audio");
  assert.equal(audio[1].play, 1);
  assert.equal(audio[1].resumes, 1);
  delete globalThis.AudioContext;
});
