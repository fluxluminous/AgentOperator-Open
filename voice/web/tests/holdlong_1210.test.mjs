// A held talk goes on as long as he holds (Casey, Dec 10, 2026, about 9:20 AM: [the owner's words, omitted]
// ). The rule ends a hold
// only at his release or the 30 minute stuck hold cap (stuckguard.js, tested in
// stuckguard.test.mjs); here, what a long hold needs downstream: its clip's transcription is not
// cut off by a fixed timeout (api.js sttAudioTimeoutMs), and the page keeps treating the app's own
// recording as held up to the app's cap (nativehold.js). The 5 and 30 minute cases fail on the code
// before (90 s for any clip; 5 and 10 minute leftovers).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { openButtonTalk, NativeTalks, NATIVE_HOLD_MAX_MS, NATIVE_TALK_OPEN_MAX_MS } from "../nativehold.js";
import { STUCK_HOLD_MS } from "../stuckguard.js";

globalThis.localStorage ??= { _: {}, getItem(k) { return this._[k] ?? null; }, setItem(k, v) { this._[k] = String(v); }, removeItem(k) { delete this._[k]; } };
const { sttAudioTimeoutMs, STT_AUDIO_TIMEOUT_MS } = await import("../api.js");

const BYTES_PER_MS = 32; // 16 kHz, 16 bit mono

test("a short clip keeps the 90 s transcription timeout", () => {
  assert.equal(STT_AUDIO_TIMEOUT_MS, 90_000);
  assert.equal(sttAudioTimeoutMs(0), 90_000);
  assert.equal(sttAudioTimeoutMs(undefined), 90_000);
  assert.equal(sttAudioTimeoutMs(-5), 90_000);
  assert.equal(sttAudioTimeoutMs(10_000 * BYTES_PER_MS), 100_000, "10 s of audio: 100 s");
});

test("a long hold's clip gets one more second per second of audio", () => {
  assert.equal(sttAudioTimeoutMs(5 * 60_000 * BYTES_PER_MS), 390_000, "5 minutes: 6.5 minutes");
  assert.equal(sttAudioTimeoutMs(STUCK_HOLD_MS * BYTES_PER_MS), 90_000 + STUCK_HOLD_MS, "30 minutes: 31.5 minutes");
});

test("the final clip's request passes its size to the timeout (both final paths)", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "api.js"), "utf8");
  assert.equal((src.match(/finalTimeout\(purpose, wav\?\.size\)/g) || []).length, 2);
});

test("the app's own recording still held 20 minutes in is shown as held; a leftover past the cap is not", () => {
  const now = 10_000_000_000;
  assert.ok(NATIVE_HOLD_MAX_MS > STUCK_HOLD_MS, "past the app's 30 minute cap");
  const item = (agoMs) => [{ uid: "a", state: "recording", source: "ble", created: now - agoMs }];
  assert.equal(openButtonTalk(item(20 * 60_000), now), "a");
  assert.equal(openButtonTalk(item(NATIVE_HOLD_MAX_MS + 1), now), null);
});

test("no reply plays over the app's own recording held 20 minutes", () => {
  assert.ok(NATIVE_TALK_OPEN_MAX_MS > STUCK_HOLD_MS);
  const n = new NativeTalks();
  const t0 = 1_000_000;
  n.event({ type: "begin", uid: "u1" }, t0);
  assert.equal(n.open(t0 + 20 * 60_000), true);
});
