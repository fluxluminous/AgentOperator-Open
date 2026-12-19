// Run: node web/tests/bundlefit.test.mjs
// The store copy's version handshake (bundlefit.js) and its hello version (clientinfo.js).
import assert from "node:assert/strict";
import { PAGE_API, apiFit, bundleInfo, fitSentence, noteBundleFit, showFit, FIT_SENTENCE } from "../bundlefit.js";
import { clientInfo } from "../clientinfo.js";

let passed = 0;
const test = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };

/** A tiny document: a meta (or none), getElementById, createElement, body. */
function fakeDoc(mark) {
  const els = new Map();
  return {
    querySelector: (sel) => (sel === 'meta[name="ao-bundle"]' && mark != null ? { getAttribute: () => mark } : null),
    getElementById: (id) => els.get(id) || null,
    createElement: () => ({ style: {}, setAttribute() {}, hidden: false, textContent: "" }),
    body: { appendChild(el) { els.set(el.id, el); } },
    els,
  };
}

test("the page works with the bridge's API today", () => {
  assert.ok(Number.isInteger(PAGE_API.min) && PAGE_API.min >= 1 && PAGE_API.max >= PAGE_API.min);
  assert.equal(apiFit({ bridge: "ok", api_version: 1 }), "ok");
});

test("an older Mac: update the Mac", () => {
  assert.equal(apiFit({ bridge: "ok" }), "mac", "a bridge from before the handshake");
  assert.equal(apiFit({ bridge: "ok", api_version: "1" }), "mac", "not a number");
  assert.equal(apiFit({ bridge: "ok", api_version: 1 }, { min: 2, max: 3 }), "mac");
});

test("a newer Mac: update the app", () => {
  assert.equal(apiFit({ bridge: "ok", api_version: 4 }, { min: 2, max: 3 }), "app");
});

test("no answer: nothing judged", () => {
  for (const h of [null, undefined, "x", {}, { bridge: "down", api_version: 9 }]) assert.equal(apiFit(h), "unknown");
});

test("one plain sentence each, never a technical detail", () => {
  for (const fit of ["mac", "app"]) {
    const s = fitSentence(fit);
    assert.match(s, /^Please update .+\.$/);
    assert.equal(s.split(/[.!?](\s|$)/).filter((x) => x && x.trim()).length, 1, "one sentence");
    assert.doesNotMatch(s, /terminal|tmux|bridge|api|version|server|port|npm|git|http/i);
  }
  assert.match(FIT_SENTENCE.mac, /Mac/);
  assert.match(FIT_SENTENCE.app, /App Store/);
  assert.equal(fitSentence("ok"), "");
  assert.equal(fitSentence("unknown"), "");
});

test("bundle mark: only a real version counts", () => {
  assert.deepEqual(bundleInfo(fakeDoc("0123abcdef")), { version: "0123abcdef" });
  assert.equal(bundleInfo(fakeDoc(null)), null);
  assert.equal(bundleInfo(fakeDoc("<script>")), null);
  assert.equal(bundleInfo(undefined), null);
});

test("a page loaded from the Mac: nothing happens, whatever the bridge says", () => {
  const d = fakeDoc(null);
  assert.equal(noteBundleFit({ bridge: "ok" }, d), null);
  assert.equal(d.els.size, 0);
});

test("a bundled page shows the line, and clears it once the Mac fits", () => {
  const d = fakeDoc("0123abcdef");
  assert.equal(noteBundleFit({ bridge: "ok" }, d), "mac");
  const el = d.els.get("bundleFit");
  assert.ok(el && !el.hidden);
  assert.equal(el.textContent, FIT_SENTENCE.mac);
  assert.equal(noteBundleFit(null, d), "unknown");
  assert.equal(el.hidden, false, "a missed answer leaves the line as it was");
  assert.equal(noteBundleFit({ bridge: "ok", api_version: 1 }, d), "ok");
  assert.equal(el.hidden, true);
  showFit("app", d);
  assert.equal(el.textContent, FIT_SENTENCE.app);
  assert.equal(el.hidden, false);
});

test("hello: a bundled page tells the Mac its bundle version; a live page as before", () => {
  assert.equal(clientInfo({}, { userAgent: "iPhone" }, "http://127.0.0.1:1/", fakeDoc("0123abcdef")).webVersion, "0123abcdef");
  assert.equal(clientInfo({}, { userAgent: "iPhone" }, "https://x/v/abc123/", fakeDoc(null)).webVersion, "abc123");
  assert.equal(clientInfo({}, { userAgent: "iPhone" }, "https://x/", fakeDoc(null)).webVersion, null);
});

console.log(`${passed} passed`);
