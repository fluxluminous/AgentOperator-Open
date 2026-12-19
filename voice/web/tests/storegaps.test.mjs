// Run: node --test web/tests/storegaps.test.mjs
// Store gaps (2026-12-19): what an App Store copy shows differently, and that his own copy is unchanged.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  placesPlugin, SITE, storeSite, storeLinks, WORDS, CONSENT_VERSION, STORE_CSS, isStore, storePref, makersOffer, needsConsent, backgroundMicOn, alwaysOnExtra, consentHtml,
} from "../storegaps.js";

const src = readFileSync(new URL("../storegaps.js", import.meta.url), "utf8");
const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const store = (m) => ({ getItem: (k) => (k in m ? m[k] : null), setItem: (k, v) => (m[k] = v) });

test("a store copy only when the shell says so", () => {
  assert.equal(isStore({ storeBuild: true }), true);
  for (const n of [undefined, null, {}, { storeBuild: false }, { storeBuild: "true" }]) assert.equal(isStore(n), false);
});

test("Grok and Developer mode read off in a store copy; his copy reads what is stored", () => {
  for (const k of ["grokEnabled", "grokVoicePipe", "developerMode"]) {
    assert.equal(storePref(k, true, true), false, k);
    assert.equal(storePref(k, true, false), true, k);
  }
  assert.equal(storePref("outsideCapture", "always", true), "always");
  assert.deepEqual(storePref("x", { a: 1 }, false), { a: 1 });
});

test("the makers' copy is never offered in a store copy", () => {
  assert.equal(makersOffer({ makers: true }, true), false);
  assert.equal(makersOffer({ makers: true }, false), true);
  assert.equal(makersOffer(null, false), false);
});

test("consent: shown once per version, only in a store copy", () => {
  assert.equal(needsConsent(null, true), true);
  assert.equal(needsConsent("0", true), true);
  assert.equal(needsConsent(String(CONSENT_VERSION), true), false);
  assert.equal(needsConsent(null, false), false);
  const html = consentHtml(storeLinks("https://example.com/app"));
  assert.match(html, /Claude by Anthropic/);
  assert.match(html, /your own Claude account/);
  assert.match(html, /your own Mac/);
  assert.match(html, /Privacy policy/);
  assert.equal((html.match(/<button/g) || []).length, 2, "Continue and the policy link only");
  const bare = consentHtml(null);
  assert.equal((bare.match(/<button/g) || []).length, 1, "no site address: Continue only");
  assert.doesNotMatch(bare, /Privacy policy/);
});

test("the mic with the app closed: off unless turned on; nothing added in his copy", () => {
  assert.equal(backgroundMicOn(store({})), false);
  assert.equal(backgroundMicOn(store({ "fleetvoice.storeBackgroundMic": "1" })), true);
  assert.equal(backgroundMicOn(null), false);
  assert.deepEqual(alwaysOnExtra(true, store({})), { storeBackground: false });
  assert.deepEqual(alwaysOnExtra(true, store({ "fleetvoice.storeBackgroundMic": "1" })), { storeBackground: true });
  assert.deepEqual(alwaysOnExtra(false, store({ "fleetvoice.storeBackgroundMic": "1" })), {});
});

test("links come from the build's site address; none in source; hidden items cover the lab, tests and Push to Talk", () => {
  assert.equal(SITE, "");
  assert.doesNotMatch(src, /https:\/\/(?!example\.com)[a-z0-9.-]+\.[a-z]{2,}\//i, "no site address in source");
  assert.equal(storeSite(undefined), "");
  assert.equal(storeSite({}), "");
  assert.equal(storeSite({ storeSite: "http://example.com/x" }), "", "https only");
  assert.equal(storeSite({ storeSite: " https://example.com/app/ " }), "https://example.com/app");
  assert.equal(storeLinks(""), null);
  assert.deepEqual(storeLinks("https://example.com/app"), { privacy: "https://example.com/app/privacy", support: "https://example.com/app/support" });
  for (const id of ["#devModeSection", "#devSection", "[data-dev]", "#bleLabSection", "#bleAgentsSection", "#bleBanner", "#outsideCaptureSel", "#alwaysOnHint"])
    assert.ok(STORE_CSS.includes(id), id);
});

test("app.js wires it only for a store copy", () => {
  assert.match(app, /const STORE_COPY = isStore\(window\.fvNative\)/);
  assert.match(app, /if \(STORE_COPY\) mountStore\(/);
  assert.match(app, /storePref\(k, v === null \? d : JSON\.parse\(v\), STORE_COPY\)/);
  assert.match(app, /makersOffer: storeMakersOffer\(fb\.options, STORE_COPY\)/);
});

test("no location in a store copy: Places hidden and given no native module; his copy keeps it", () => {
  const P = { enable() {} };
  assert.equal(placesPlugin(true, P), null);
  assert.equal(placesPlugin(false, P), P);
  assert.equal(placesPlugin(false, undefined), null);
  for (const id of ["#sgPlaces", "#placesSection"]) assert.ok(STORE_CSS.includes(id), id);
  assert.match(app, /plugin: placesPlugin\(STORE_COPY, window\.Capacitor\?\.Plugins\?\.Places\)/);
});

test("no em dash in any word a user reads", () => {
  assert.ok(!src.includes("—"));
  assert.ok(!JSON.stringify(WORDS).includes("—"));
});
