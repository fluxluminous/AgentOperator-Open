// Run: node web/tests/mirror.test.mjs   (V-132: the computer mirrors the iPhone's session)
import assert from "node:assert/strict";
import { deviceKind, mirrorShown, endsMirror, cleanView, mirrorStep, MIRROR_ICON, mirrorLabel } from "../mirror.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";
const MAC = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)";
const IPAD = "Mozilla/5.0 (iPad; CPU OS 18_1 like Mac OS X) AppleWebKit/605.1.15";

test("device kind: the iPhone app or Safari is the phone; the Mac app is mac; other browsers desktop", () => {
  assert.equal(deviceKind({ ua: IPHONE }), "phone");
  assert.equal(deviceKind({ ua: IPHONE, platform: "ios" }), "phone");
  assert.equal(deviceKind({ ua: "Mozilla/5.0 (Linux; Android 14; Pixel 8) Mobile Safari/537.36" }), "phone");
  assert.equal(deviceKind({ ua: MAC, platform: "macos" }), "mac");
  assert.equal(deviceKind({ ua: MAC }), "desktop");
  assert.equal(deviceKind({ ua: IPAD, platform: "ios" }), "desktop");
  assert.equal(deviceKind(), "desktop");
});

test("the toggle shows on a computer at desktop width only", () => {
  assert.equal(mirrorShown({ kind: "mac", narrow: false }), true);
  assert.equal(mirrorShown({ kind: "desktop", narrow: false }), true);
  assert.equal(mirrorShown({ kind: "desktop", narrow: true }), false);
  assert.equal(mirrorShown({ kind: "phone", narrow: false }), false);
  assert.equal(mirrorShown({ kind: "phone", narrow: true }), false);
});

test("his own switches end the mirror; its own, a restore and a rebound keep it", () => {
  for (const by of ["mirror", "restore", "rebound"]) assert.equal(endsMirror(by), false, by);
  for (const by of ["tap", "row", "chip", "swipe", "drop", "button", "voice", "wake", "rapid", "agent", "create"]) assert.equal(endsMirror(by), true, by);
});

test("a view needs a device and a session", () => {
  assert.equal(cleanView(null), null);
  assert.equal(cleanView({ session_id: "a" }), null);
  assert.deepEqual(cleanView({ device: "p", session_id: "a", at: "7", type: "phone_view" }), { device: "p", session_id: "a", at: 7 });
});

const V = (sid, at = 1, device = "phone-1") => ({ device, session_id: sid, at });
test("mirror off: nothing opens", () => {
  assert.deepEqual(mirrorStep({ on: false, view: V("b"), activeId: "a" }), { open: null, tried: "" });
});
test("the phone's session opens here once", () => {
  const s1 = mirrorStep({ on: true, view: V("b"), selfId: "mac-1", activeId: "a" });
  assert.equal(s1.open, "b");
  const s2 = mirrorStep({ on: true, view: V("b"), selfId: "mac-1", activeId: "a", tried: s1.tried });
  assert.equal(s2.open, null, "the same report again does nothing (a failed open is not retried in a loop)");
  const s3 = mirrorStep({ on: true, view: V("c", 2), selfId: "mac-1", activeId: "b", tried: s1.tried });
  assert.equal(s3.open, "c", "the phone moved on: follow");
  const s4 = mirrorStep({ on: true, view: V("b", 3), selfId: "mac-1", activeId: "c", tried: s3.tried });
  assert.equal(s4.open, "b", "and back again (a new report time)");
});
test("already there, or a report of this very page: nothing", () => {
  assert.equal(mirrorStep({ on: true, view: V("a"), activeId: "a" }).open, null);
  assert.equal(mirrorStep({ on: true, view: V("b", 1, "me"), selfId: "me", activeId: "a" }).open, null);
});
test("a session not in the list yet is tried again at the next look", () => {
  const s = mirrorStep({ on: true, view: V("new"), activeId: "a", known: () => false });
  assert.deepEqual(s, { open: null, tried: "" });
  assert.equal(mirrorStep({ on: true, view: V("new"), activeId: "a", tried: s.tried }).open, "new");
});
test("the icon is an iPhone outline with a hand mirror; labels say the state", () => {
  assert.match(MIRROR_ICON, /<svg[^>]*viewBox="0 0 24 24"/);
  assert.match(MIRROR_ICON, /class="mi-phone"/);
  assert.match(MIRROR_ICON, /class="mi-glass"/);
  assert.match(MIRROR_ICON, /class="mi-handle"/);
  assert.match(mirrorLabel(true), /on/);
  assert.match(mirrorLabel(false), /off/);
  assert.doesNotMatch(mirrorLabel(true) + mirrorLabel(false), new RegExp(String.fromCharCode(0x2014)), "no long dash");
});

console.log(`${passed} passed`);
