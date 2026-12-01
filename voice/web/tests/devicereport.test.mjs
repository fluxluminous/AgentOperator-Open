// Run: node web/tests/devicereport.test.mjs
import assert from "node:assert/strict";
import { buildDeviceReport } from "../devicereport.js";
let passed = 0;
const test = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };

const IOS_UA = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15";

test("iPhone shell: build, bundle, os, flags, pending update", () => {
  const win = {
    fvNative: { platform: "ios", shellVersion: "1.0", shellBuild: 2611111755, capture: { core: true }, stt: { version: 1 }, tts: { phonemes: true } },
    Capacitor: { Plugins: { AgentAudio: { configure() {} }, BgVoice: { arm() {} }, AgentSTT: {}, BLELab: {}, ButtonLink: {},
      ActionButton: {}, PushToTalk: { status() {} } } },
  };
  const r = buildDeviceReport({ win, nav: { userAgent: IOS_UA }, baseURI: "https://x/v/abc123/", deviceId: "dev-1",
    deviceName: "iPhone", latest: { build: 2611111900 }, pttOn: true });
  assert.deepEqual(r, {
    device_id: "dev-1", name: "iPhone", shell: "ios", native_build: 2611111755, bundle_version: "1.0",
    os_version: "iOS 18.5", web_version: "abc123",
    features: { voice_core: true, bg_voice: true, phone_stt: true, ble_lab: true, button_link: true,
      action_button: true, ptt: true, ptt_on: true, phonemes: true },
    ota_latest: 2611111900, update_pending: true,
  });
});

test("up to date shell: no pending update", () => {
  const r = buildDeviceReport({ win: { fvNative: { platform: "ios", shellBuild: 5 } }, latest: { build: 5 } });
  assert.equal(r.update_pending, false);
  assert.equal(r.ota_latest, 5);
});

test("plain browser: nulls and no flags", () => {
  const r = buildDeviceReport({ win: {}, nav: { userAgent: IOS_UA }, baseURI: "https://x/", deviceId: "d", deviceName: "Mac" });
  assert.equal(r.shell, "browser");
  assert.equal(r.native_build, null);
  assert.equal(r.bundle_version, null);
  assert.equal(r.os_version, null);
  assert.equal(r.web_version, null);
  assert.equal(r.ota_latest, null);
  assert.equal(r.update_pending, false);
  assert.ok(Object.entries(r.features).every(([k, v]) => (k === "ptt_on" ? v === null : v === false)));
});

test("desktop shell: kind and version, no build", () => {
  const r = buildDeviceReport({ win: { fvNative: { platform: "macos", shellVersion: "0.4.2" } } });
  assert.equal(r.shell, "desktop");
  assert.equal(r.bundle_version, "0.4.2");
  assert.equal(r.native_build, null);
  assert.equal(r.os_version, null);
});

test("no private content: only known keys", () => {
  const r = buildDeviceReport({ win: { fvNative: { platform: "ios", shellBuild: 1 } } });
  assert.deepEqual(Object.keys(r).sort(), ["bundle_version", "device_id", "features", "name", "native_build",
    "os_version", "ota_latest", "shell", "update_pending", "web_version"]);
});
console.log(`${passed} passed`);
