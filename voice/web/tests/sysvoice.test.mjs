// Run: node web/tests/sysvoice.test.mjs
// The system voice: app lines use it, agent replies keep their own voice, default bm_fable.
import assert from "node:assert/strict";
import { SYSTEM_VOICE_DEFAULT, resolveSystemVoice, voiceForLine } from "../sysvoice.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const IDS = ["af_heart", "bm_fable", "bm_george", "my:warm-mix"];
const agent = { voice: "af_bella", speed: 1.3 };

test("default is the Kokoro voice bm_fable", () => {
  assert.equal(SYSTEM_VOICE_DEFAULT, "bm_fable");
  assert.equal(resolveSystemVoice(), "bm_fable");
  assert.equal(resolveSystemVoice({ ids: IDS }), "bm_fable");
});

test("the bridge's choice wins over this device's", () => {
  assert.equal(resolveSystemVoice({ bridge: "bm_george", local: "af_heart", ids: IDS }), "bm_george");
  assert.equal(resolveSystemVoice({ local: "af_heart", ids: IDS }), "af_heart");
});

test("a choice no longer in the list falls back to the default", () => {
  assert.equal(resolveSystemVoice({ local: "my:deleted", ids: IDS }), "bm_fable");
  assert.equal(resolveSystemVoice({ local: "my:deleted", ids: [] }), "my:deleted"); // list not loaded yet: keep it
});

test("system lines use the system voice at normal speed", () => {
  assert.deepEqual(voiceForLine({ sysVoice: true, force: true }, agent, "bm_george"), { voice: "bm_george", speed: 1 });
  assert.deepEqual(voiceForLine({ sysVoice: true }, agent, null), { voice: "bm_fable", speed: 1 });
});

test("agent replies keep the session voice", () => {
  assert.equal(voiceForLine({ turn_id: "t1", index: 0 }, agent, "bm_george"), agent);
  assert.equal(voiceForLine({ system: true, greeting: true }, agent, "bm_george"), agent); // the wake greeting is the agent's
  assert.equal(voiceForLine(undefined, agent, "bm_george"), agent);
});

test("same voice for both is allowed", () => {
  assert.deepEqual(voiceForLine({ sysVoice: true }, { voice: "bm_fable", speed: 1.2 }, "bm_fable"), { voice: "bm_fable", speed: 1 });
});

console.log(`${passed} passed`);
