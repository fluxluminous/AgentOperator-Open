// flowline.js: Flow's line survives any reload or app restart (Dec 17).
//   node web/tests/flowline_1217.test.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { lineRecord, lineRestore, LINE_MAX_AGE_MS, KEY } from "../flowline.js";
import { rotate, skippedRestored } from "../rapidfire.js";

let n = 0;
const test = (name, fn) => (fn(), n++, console.log(`ok - ${name}`));
const now = 1797535800000;
const r = { visit: { sid: "aud", at: now - 5000 }, trail: ["ops", "aud"], visited: ["ops", "aud"], skipped: [{ sid: "ops", keys: ["k1"], seq: 3 }], cycle: [{ sid: "aud", at: now - 9000 }] };

test("an app restart takes back whom he skipped, visited and was with", () => {
  const raw = JSON.stringify(lineRecord(r, now));
  const back = lineRestore(raw, { now: now + 60000, activeId: "aud", rapidOn: true });
  assert.equal(back.visit.sid, "aud");
  assert.deepEqual(back.trail, ["ops", "aud"]);
  assert.deepEqual(back.skipped.map((s) => s.sid), ["ops"]);
  assert.equal(back.firstActionDone, false);
});

test("the skipped agent stays at the bottom of the line after the restore", () => {
  const back = lineRestore(JSON.stringify(lineRecord(r, now)), { now: now + 1000, activeId: "aud", rapidOn: true });
  const q = [{ sid: "ops", key: "k1", keys: ["k1"] }, { sid: "dev", key: "k2", keys: ["k2"] }];
  const lost = rotate(q, [], 0, []).map((c) => c.sid);
  const kept = rotate(q, skippedRestored(back.skipped), 0, back.visited).map((c) => c.sid);
  assert.equal(lost[0], "ops"); // what the restart did before: the skipped agent back at the top
  assert.equal(kept[0], "dev");
});

test("too old, off, broken or empty: nothing comes back; the stop only on the same agent", () => {
  const raw = JSON.stringify(lineRecord(r, now));
  assert.equal(lineRestore(raw, { now: now + LINE_MAX_AGE_MS + 1, activeId: "aud", rapidOn: true }), null);
  assert.equal(lineRestore(raw, { now, activeId: "aud", rapidOn: false }), null);
  assert.equal(lineRestore("{oops", { now, rapidOn: true }), null);
  assert.equal(lineRestore(JSON.stringify(lineRecord({}, now)), { now, rapidOn: true }), null);
  assert.equal(lineRestore(raw, { now, activeId: "other", rapidOn: true }).visit, null);
});

test("app.js saves the line and restores it on a load with no update record", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "app.js"), "utf8");
  assert.match(src, /from "\.\/flowline\.js"/);
  assert.match(src, /localStorage\.setItem\(FLOW_LINE_KEY, JSON\.stringify\(flowLineRecord\(state\.rapid\)\)\)/);
  assert.match(src, /flowLineRestore\(localStorage\.getItem\(FLOW_LINE_KEY\)/);
  assert.equal(KEY, "fleetvoice.flowLine");
});

console.log(`${n} passed`);
