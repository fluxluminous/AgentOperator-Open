// Run: node web/tests/wakeprobe.test.mjs
// The early wake check in Off: when the open clip is checked, how soon after the name the
// listening sound comes, and how the whole clip resolves (the words after the name).
import assert from "node:assert/strict";
import { EARLY_WAKE, earlyProbeDue, resolveEarly, earlyMatchUsable } from "../wakeprobe.js";
import { WAKE_CONFIG, wakePayload } from "../wake.js";
import { PRE_ROLL_MS } from "../vad.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const base = { audioMs: PRE_ROLL_MS + 750, voicedMs: 600, lastAudioMs: 0, inflight: false, probes: 0, done: false, marginDb: 30, minMarginDb: 10 };

test("constants: first check after the pre-roll and some speech, never past the start of the clip", () => {
  assert.ok(EARLY_WAKE.firstMs > PRE_ROLL_MS);
  assert.equal(EARLY_WAKE.minVoicedMs, WAKE_CONFIG.minSpeechMs);
  assert.ok(EARLY_WAKE.maxMs <= WAKE_CONFIG.longPrefixMs);
  assert.ok(EARLY_WAKE.stepMs <= 400);
});

test("due: a voiced clip past the first point, nothing in flight", () => {
  assert.equal(earlyProbeDue(base), true);
});

test("not due: too early, too little speech, too quiet, too late, or the cap", () => {
  assert.equal(earlyProbeDue({ ...base, audioMs: EARLY_WAKE.firstMs - 1 }), false);
  assert.equal(earlyProbeDue({ ...base, voicedMs: EARLY_WAKE.minVoicedMs - 1 }), false);
  assert.equal(earlyProbeDue({ ...base, marginDb: 5 }), false);
  assert.equal(earlyProbeDue({ ...base, marginDb: null }), true, "no floor yet: the margin is not known, not failed");
  assert.equal(earlyProbeDue({ ...base, audioMs: EARLY_WAKE.maxMs + 1 }), false);
  assert.equal(earlyProbeDue({ ...base, probes: EARLY_WAKE.maxProbes }), false);
});

test("one check at a time, then only after new audio; never after a match", () => {
  assert.equal(earlyProbeDue({ ...base, inflight: true }), false);
  assert.equal(earlyProbeDue({ ...base, lastAudioMs: base.audioMs - EARLY_WAKE.stepMs + 1 }), false);
  assert.equal(earlyProbeDue({ ...base, lastAudioMs: base.audioMs - EARLY_WAKE.stepMs }), true);
  assert.equal(earlyProbeDue({ ...base, done: true }), false);
});

// A 32 ms frame loop over one clip: the name is complete (the transcriber would match) once
// the audio reaches nameDoneMs (pre-roll included); every check comes back after rttMs.
// Returns when the listening sound plays, in ms of clip audio, and how many checks ran.
function simulate({ nameDoneMs, rttMs, speechFrom = PRE_ROLL_MS, endMs = 9000 }) {
  let inflight = null;
  let probes = 0;
  let lastAudioMs = 0;
  for (let t = PRE_ROLL_MS; t <= endMs; t += 32) {
    if (inflight && t >= inflight.back) {
      if (inflight.match) return { cueAt: t, probes };
      inflight = null;
    }
    const voicedMs = Math.max(0, t - speechFrom);
    if (earlyProbeDue({ audioMs: t, voicedMs, lastAudioMs, inflight: Boolean(inflight), probes, done: false, marginDb: 30, minMarginDb: 10 })) {
      probes++;
      lastAudioMs = t;
      inflight = { back: t + rttMs, match: t >= nameDoneMs };
    }
  }
  return { cueAt: null, probes };
}

test("timing: the sound comes within one step plus one round trip after the name", () => {
  for (const rttMs of [150, 250, 400, 1000]) {
    for (const nameDoneMs of [550, 850, 1150, 1750].map((x) => PRE_ROLL_MS + x)) {
      const { cueAt } = simulate({ nameDoneMs, rttMs });
      assert.ok(cueAt != null, `no cue (name ${nameDoneMs}, rtt ${rttMs})`);
      const late = cueAt - nameDoneMs;
      // At worst a check left just before the name was complete: it comes back (rtt), then
      // the next one needs stepMs of new audio and another round trip.
      assert.ok(late <= EARLY_WAKE.stepMs + 2 * rttMs + 64, `name ${nameDoneMs} rtt ${rttMs}: ${late} ms late`);
      assert.ok(late >= rttMs - 32, "never before the transcriber could hear the name");
    }
  }
});

test("timing: typical numbers (Kokoro 'Hey operator' complete 0.85 s after speech starts, phone round trip 250 ms)", () => {
  const done = PRE_ROLL_MS + 850;
  const { cueAt, probes } = simulate({ nameDoneMs: done, rttMs: 250 });
  assert.ok(cueAt - done <= 700, `${cueAt - done} ms`);
  assert.ok(probes <= 3, `${probes} checks`);
  // Before: the check waited for the end of the clip (1 s of silence) plus the round trip.
  // "Hey operator, <6 s more>" heard it about 7 s after the name.
});

test("no name at the start: checks stop at maxMs, a bounded number of them", () => {
  const { cueAt, probes } = simulate({ nameDoneMs: Infinity, rttMs: 250 });
  assert.equal(cueAt, null);
  assert.ok(probes <= EARLY_WAKE.maxProbes && probes >= 3, `${probes}`);
});

test("resolve: the same name keeps the words after it (none lost), wake filler dropped", () => {
  const r = resolveEarly("op", { id: "op", rest: "can you please check the build" });
  assert.deepEqual(r, { action: "keep", rest: "can you please check the build" });
  assert.equal(wakePayload("okay so check the build"), "check the build");
});

test("early match usable: hey or name-first, not a bare name at the end of a cut prefix", () => {
  assert.equal(earlyMatchUsable({ id: "op", via: "hey" }), true);
  assert.equal(earlyMatchUsable({ id: "ab", via: "name", rest: "I just" }), true);
  assert.equal(earlyMatchUsable({ id: "ab", via: "bare" }), false);
  assert.equal(earlyMatchUsable({ id: "op" }), true, "an older bridge without via");
  assert.equal(earlyMatchUsable(null), false);
  // "Quietly AtlasBot" (a quiet wake word and a name) opens early; "Quietly, ..." with no
  // name waits for the whole clip (the prefix may be a name cut short).
  assert.equal(earlyMatchUsable({ id: "ab", via: "word", quiet: true, word: "quietly" }), true);
  assert.equal(earlyMatchUsable({ id: null, via: "word", quiet: true, word: "quietly", rest: "check" }), false);
  assert.equal(earlyMatchUsable({ id: "ab", via: "word", quiet: true, word: "silently" }), true);
  assert.equal(earlyMatchUsable({ id: null, via: "word", quiet: true, word: "silently", rest: "check" }), false);
});

test("resolve: another name wins; no name means nothing is sent", () => {
  assert.deepEqual(resolveEarly("op", { id: "ab", rest: "x" }), { action: "switch" });
  assert.deepEqual(resolveEarly("op", null), { action: "unconfirmed" });
  assert.deepEqual(resolveEarly("op", { id: "op" }), { action: "keep", rest: "" });
});

console.log(`\n${passed} passed`);
