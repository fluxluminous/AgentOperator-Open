// Run: node web/tests/wav.test.mjs
import assert from "node:assert/strict";
import { encodeWav, resampleLinear } from "../audio.js";
import { parseSwitchCommand, matchSession, looksLikeEcho } from "../commands.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("encodeWav writes a valid 16 kHz mono 16-bit RIFF header", () => {
  const n = 1600;
  const pcm = new Float32Array(n).map((_, i) => Math.sin(i / 10));
  const buf = encodeWav(pcm, 16000);
  const v = new DataView(buf);
  const str = (o, l) => String.fromCharCode(...new Uint8Array(buf, o, l));
  assert.equal(buf.byteLength, 44 + n * 2);
  assert.equal(str(0, 4), "RIFF");
  assert.equal(v.getUint32(4, true), 36 + n * 2);
  assert.equal(str(8, 4), "WAVE");
  assert.equal(str(12, 4), "fmt ");
  assert.equal(v.getUint32(16, true), 16);
  assert.equal(v.getUint16(20, true), 1, "PCM");
  assert.equal(v.getUint16(22, true), 1, "mono");
  assert.equal(v.getUint32(24, true), 16000, "sample rate");
  assert.equal(v.getUint32(28, true), 32000, "byte rate");
  assert.equal(v.getUint16(32, true), 2, "block align");
  assert.equal(v.getUint16(34, true), 16, "bits per sample");
  assert.equal(str(36, 4), "data");
  assert.equal(v.getUint32(40, true), n * 2);
});

test("encodeWav clamps and scales samples", () => {
  const v = new DataView(encodeWav(new Float32Array([0, 1, -1, 2, -2, NaN]), 16000));
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5].map((i) => v.getInt16(44 + i * 2, true)),
    [0, 32767, -32768, 32767, -32768, 0]
  );
});

test("resampleLinear 48k to 16k keeps duration", () => {
  const out = resampleLinear(new Float32Array(48000), 48000, 16000);
  assert.equal(out.length, 16000);
  assert.equal(resampleLinear(new Float32Array(10), 16000, 16000).length, 10);
});

test("parseSwitchCommand", () => {
  assert.equal(parseSwitchCommand("Switch to Sketch2CNC."), "Sketch2CNC");
  assert.equal(parseSwitchCommand("talk to voice test"), "voice test");
  assert.equal(parseSwitchCommand("Okay, switch over to the DeskBot session."), "DeskBot");
  assert.equal(parseSwitchCommand("what is two plus two"), null);
  assert.equal(parseSwitchCommand("I want to switch to a new approach in the code"), null);
});

test("matchSession fuzzy matches spoken names", () => {
  const sessions = [
    { session_id: "1", name: "Sketch2CNC", cwd: "/Users/x/code/Sketch2CNC" },
    { session_id: "2", name: "voice test", cwd: "/Users/x/code/AgentOperator/voice/scratch/voice-test" },
    { session_id: "3", name: "DeskBot", cwd: "/Users/x/code/DeskBot" },
  ];
  assert.equal(matchSession("sketch two CNC", sessions).session.session_id, "1");
  assert.equal(matchSession("sketch to p c b", sessions).session.session_id, "1");
  assert.equal(matchSession("voice test", sessions).session.session_id, "2");
  assert.equal(matchSession("desk bot", sessions).session.session_id, "3");
  assert.equal(matchSession("fit bot", sessions)?.session.session_id ?? null, null);
});

test("looksLikeEcho", () => {
  const spoken = ["Two plus two is four.", "That is the whole answer, with no tricks involved."];
  assert.equal(looksLikeEcho("that is the whole answer with no tricks involved", spoken), true);
  assert.equal(looksLikeEcho("what about five plus five", spoken), false);
  assert.equal(looksLikeEcho("yes", spoken), false);
});

console.log(`\n${passed} passed`);
