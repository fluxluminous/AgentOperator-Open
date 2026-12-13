// node web/tests/devmode.test.mjs: Developer mode's one helper (devmode.js).
import assert from "node:assert/strict";
import { SETTING, ROOT_CLASS, ATTR, devModeOn, applyDevMode } from "../devmode.js";
import { SYNCED } from "../settings.js";
import { readFileSync } from "node:fs";

const prefsOf = (o) => ({ get: (k, d) => (k in o ? o[k] : d) });
assert.equal(SETTING, "developerMode");
assert.equal(SYNCED.developerMode, "global", "synced through the bridge, the same on every device");
assert.equal(devModeOn(prefsOf({})), false, "off when nothing is set (a new install)");
assert.equal(devModeOn(prefsOf({ developerMode: true })), true);
assert.equal(devModeOn(prefsOf({ developerMode: "true" })), false, "only a real true");
assert.equal(devModeOn(null), false);

const classes = new Set();
const root = { classList: { toggle: (c, on) => (on ? classes.add(c) : classes.delete(c)) } };
assert.equal(applyDevMode(root, true), true);
assert.ok(classes.has(ROOT_CLASS));
assert.equal(applyDevMode(root, false), false);
assert.ok(!classes.has(ROOT_CLASS));
applyDevMode(null, true); // no root: nothing happens

const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
assert.ok(css.includes(`body:not(.${ROOT_CLASS}) [${ATTR}] { display: none !important; }`), "one CSS rule hides every marked item");
const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
assert.match(html, /<details id="devSection" class="dev-box" data-dev>/, "the Developer box is marked");
assert.match(html, /<input id="devModeToggle" type="checkbox"> Developer mode<\/label>/, "the approved label, exactly");
assert.ok(!/id="devModeSection"[^>]*data-dev/.test(html), "the switch itself is never hidden");
console.log("devmode ok");
