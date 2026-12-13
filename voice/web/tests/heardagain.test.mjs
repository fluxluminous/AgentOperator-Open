// heardagain.test.mjs: a reply sentence he already heard, about to be said again by the app itself,
// names the record that says so and its code path (Casey, Dec 10, 8:32 AM: [the owner's words, omitted]
// ). app.js speak() logs it as speak-heard-again.
//   node --test web/tests/heardagain.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { heardBefore, automatic, speakPath } from "../heardagain.js";

test("the strongest record names it: heard here, then owed heard, then begun on this device", () => {
  assert.equal(heardBefore({ visit: true, owed: true, started: true }), "visit");
  assert.equal(heardBefore({ owed: true, started: true }), "owed");
  assert.equal(heardBefore({ started: true }), "started");
  assert.equal(heardBefore({}), null);
});

test("only what the app starts by itself is logged: never his press, a replay or the app's own lines", () => {
  assert.equal(automatic({ turn_id: "t", index: 0, fromStart: true }), true);
  assert.equal(automatic({ turn_id: "t", index: 0, force: true }), false);
  assert.equal(automatic({ turn_id: "t", index: 0, replay: true }), false);
  assert.equal(automatic({ turn_id: "t", index: 0, system: true }), false);
  assert.equal(automatic({ index: 0 }), false);
});

test("the path from a JavaScriptCore stack (the phone's web view): the callers of speak, nearest first", () => {
  const stack = [
    "noteHeardAgain@http://100.1.2.3:8080/v/9e01e926d8/app.js:5290:30",
    "speak@http://100.1.2.3:8080/v/9e01e926d8/app.js:5266:46",
    "@http://100.1.2.3:8080/v/9e01e926d8/app.js:10332:31",
    "forEach@[native code]",
    "releaseHeld@http://100.1.2.3:8080/v/9e01e926d8/app.js:10332:16",
  ].join("\n");
  assert.equal(speakPath(stack), "?<forEach<releaseHeld");
});

test("the path from a V8 stack (Chrome, the Mac page)", () => {
  const stack = [
    "Error",
    "    at noteHeardAgain (http://127.0.0.1:1/app.js:5290:30)",
    "    at speak (http://127.0.0.1:1/app.js:5266:46)",
    "    at sayKeptFirst (http://127.0.0.1:1/app.js:22604:30)",
    "    at async rapidArrive (http://127.0.0.1:1/app.js:22518:5)",
    "    at http://127.0.0.1:1/app.js:1:1",
  ].join("\n");
  assert.equal(speakPath(stack), "sayKeptFirst<rapidArrive<?");
  assert.equal(speakPath(stack, 1), "sayKeptFirst");
});

test("nothing readable: unknown", () => {
  assert.equal(speakPath(""), "unknown");
  assert.equal(speakPath(undefined), "unknown");
});

test("app.js wires it: the guard gets this visit's heard sentences and speak logs speak-heard-again", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "app.js"), "utf8");
  assert.match(src, /heardHere: \(t, i\) => arrivalHeard\.has\(`\$\{t\}:\$\{i\}`\)/);
  assert.match(src, /if \(key && speakAutomatic\(meta\)\) noteHeardAgain\(sessionId, key, meta\);\n\s*state\.recentSpoken\.push/);
  assert.match(src, /clog\("speak-heard-again"/);
});
