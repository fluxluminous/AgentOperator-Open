// Run: node web/tests/clientinfo.test.mjs
import assert from "node:assert/strict";
import { clientInfo, webVersionFrom } from "../clientinfo.js";
let passed = 0;
const test = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };
test("shell build, version and ua", () => {
  const i = clientInfo({ fvNative: { shellBuild: 2611090349 } }, { userAgent: "iPhone" }, "https://x/v/abc123/");
  assert.deepEqual(i, { type: "hello", shellBuild: 2611090349, webVersion: "abc123", ua: "iPhone" });
});
test("no shell: nulls", () => {
  const i = clientInfo({}, { userAgent: "Chrome" }, "https://x/");
  assert.equal(i.shellBuild, null);
  assert.equal(i.webVersion, null);
});
test("version parse", () => assert.equal(webVersionFrom("http://a/v/0f9e/index.html"), "0f9e"));
console.log(`${passed} passed`);
