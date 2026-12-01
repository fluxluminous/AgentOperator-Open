import assert from "node:assert/strict";
import { prefacePlan, PREFACE_TEXT } from "../unheard.js";

// "From earlier" only before replies produced before the user's last message;
// "To your latest" only after a "From earlier" in the same playback, once.
const r = (at) => ({ at });
const SENT = 1000;
// One earlier reply, then the reply to the latest: both prefaces.
assert.deepEqual(prefacePlan([r(500), r(1500)], SENT), ["earlier", "latest"]);
// Only the reply to the latest: nothing.
assert.deepEqual(prefacePlan([r(1500)], SENT), [null]);
// Two replies and no user message since them: nothing at all.
assert.deepEqual(prefacePlan([r(500), r(600)], 400), [null, null]);
assert.deepEqual(prefacePlan([r(500), r(600)], 0), [null, null]);
// A run of earlier replies: one "From earlier", one "To your latest", nothing after.
assert.deepEqual(prefacePlan([r(100), r(200), r(1100), r(1200)], SENT), ["earlier", null, "latest", null]);
// Earlier replies only (all before the user's message): one "From earlier", no "latest".
assert.deepEqual(prefacePlan([r(100), r(200)], SENT), ["earlier", null]);
// An unknown time is not "earlier".
assert.deepEqual(prefacePlan([r(null), r(1500)], SENT), [null, null]);
// Custom accessor (bubbles carry ms in dataset.ts).
assert.deepEqual(prefacePlan([{ ts: "900" }, { ts: "1001" }], SENT, (x) => x.ts), ["earlier", "latest"]);
assert.deepEqual(prefacePlan([], SENT), []);
assert.equal(PREFACE_TEXT.earlier, "From earlier:");
assert.equal(PREFACE_TEXT.latest, "To your latest:");
console.log("preface ok");
