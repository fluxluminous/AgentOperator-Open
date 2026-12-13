// Run: node web/tests/talkback.test.mjs
// Talk-back muted means silent on every path (talkback.js, 2026-11-17).
import assert from "node:assert/strict";
import { mutedBlocks, reportTalkBack } from "../talkback.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("muted stops forced lines: a tap, a play button, Play from AirPods, system lines", () => {
  for (const meta of [{}, { force: true }, { force: true, replay: { ord: 0 } }, { force: true, system: true }, { system: true, agentName: true, force: true }, { urgent: true, force: true }])
    assert.equal(mutedBlocks(true, meta), true, JSON.stringify(meta));
});

await test("muted lets a Settings sound test through (voice preview, nickname check)", () => {
  assert.equal(mutedBlocks(true, { force: true, preview: true }), false);
  assert.equal(mutedBlocks(true, { system: true, force: true, nameCheck: true }), false);
});

await test("not muted stops nothing", () => {
  for (const meta of [{}, { force: true }, undefined, null]) assert.equal(mutedBlocks(false, meta), false);
});

await test("reportTalkBack posts {muted} with the pairing token", async () => {
  const calls = [];
  const ok = await reportTalkBack(true, { token: "tok123", fetchImpl: async (u, init) => (calls.push({ u, init }), { ok: true }) });
  assert.equal(ok, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].u, "api/ptt/talkback");
  assert.equal(calls[0].init.method, "POST");
  assert.equal(calls[0].init.headers.Authorization, "Device tok123");
  assert.deepEqual(JSON.parse(calls[0].init.body), { muted: true });
});

await test("reportTalkBack: no token, no call; a failed call is false, never a throw", async () => {
  let n = 0;
  assert.equal(await reportTalkBack(true, { token: "", fetchImpl: async () => (n++, { ok: true }) }), false);
  assert.equal(n, 0);
  assert.equal(await reportTalkBack(false, { token: "t", fetchImpl: async () => { throw new Error("offline"); } }), false);
  assert.equal(await reportTalkBack(false, { token: "t", fetchImpl: async () => ({ ok: false }) }), false);
});

console.log(`${passed} passed`);
