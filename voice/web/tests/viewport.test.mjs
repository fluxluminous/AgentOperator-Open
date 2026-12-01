import assert from "node:assert/strict";
import { keyboardGap, KB_MIN_PX } from "../viewport.js";

let n = 0;
const test = (name, fn) => (fn(), n++, console.log(`ok - ${name}`));

test("a keyboard: the window keeps its height, the visual viewport shrinks", () => {
  assert.equal(keyboardGap(874, 471), 403);
});
test("no keyboard, or a URL bar's worth of gap, is no gap", () => {
  assert.equal(keyboardGap(874, 874), 0);
  assert.equal(keyboardGap(800, 800 - KB_MIN_PX + 1), 0);
});
test("pinch zoom explains a smaller visual viewport: not a keyboard", () => {
  assert.equal(keyboardGap(874, 437, 2), 0);
});
test("missing numbers are no gap", () => {
  assert.equal(keyboardGap(0, 400), 0);
  assert.equal(keyboardGap(874, undefined), 0);
});
console.log(`${n} passed`);
