// Run: node web/tests/presstake.test.mjs
// A talk press never takes words said before it while Waiting for Hey (web/presstake.js).
import assert from "node:assert/strict";
import { pressTakesSeg, framesMs } from "../presstake.js";

let failed = 0;
function test(name, fn) {
  try {
    fn();
    console.log("ok  ", name);
  } catch (e) {
    failed++;
    console.log("FAIL", name, "\n   ", e?.message || e);
  }
}

test("Waiting for Hey: the open clip is dropped, never the start of the message", () => {
  assert.equal(pressTakesSeg({ hasSeg: true, micOn: true, standby: true }), "drop");
});
test("hands-free: the press continues the same utterance (unchanged)", () => {
  assert.equal(pressTakesSeg({ hasSeg: true, micOn: true, standby: false }), "continue");
});
test("no clip open: nothing to take", () => {
  assert.equal(pressTakesSeg({ hasSeg: false, micOn: true, standby: true }), "none");
  assert.equal(pressTakesSeg({ hasSeg: false, micOn: true, standby: false }), "none");
});
test("a row's press records its own message", () => {
  assert.equal(pressTakesSeg({ hasSeg: true, micOn: true, row: true, standby: true }), "none");
  assert.equal(pressTakesSeg({ hasSeg: true, micOn: true, row: true, standby: false }), "none");
});
test("mic off: nothing to take", () => {
  assert.equal(pressTakesSeg({ hasSeg: true, micOn: false, standby: false }), "none");
});
test("no arguments: nothing to take", () => {
  assert.equal(pressTakesSeg(), "none");
});
test("framesMs counts 16 kHz frames", () => {
  assert.equal(framesMs([new Float32Array(512), new Float32Array(512)]), 64);
  assert.equal(framesMs([]), 0);
  assert.equal(framesMs(null), 0);
});

if (failed) {
  console.log(`${failed} failed`);
  process.exit(1);
}
console.log("all ok");
