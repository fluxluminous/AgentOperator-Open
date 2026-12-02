// Run: node web/tests/linkpair.test.mjs
// "Connect your iPhone" card: the countdown, the words for each state, and the QR drawing.
import assert from "node:assert/strict";
import { clock, countdownText, connectedText, confirmText, addedText, endWords, connectWord, qrPath, qrSvg, WORDS } from "../linkpair.js";
import { create } from "../vendor/qrcode/qrcode.mjs";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("the countdown reads as minutes and seconds", () => {
  assert.equal(clock(299), "4:59");
  assert.equal(clock(300), "5:00");
  assert.equal(clock(5), "0:05");
  assert.equal(clock(-3), "0:00");
  assert.equal(clock(undefined), "0:00");
  assert.equal(countdownText(299), "This code works for 4:59");
});

test("each state has plain words", () => {
  assert.equal(connectedText("Jordan's iPhone"), "Connected: Jordan's iPhone");
  assert.equal(connectedText(""), "Connected: iPhone");
  assert.equal(confirmText("Work phone"), "Remove Work phone? It will stop connecting to this Mac.");
  assert.deepEqual(endWords("expired"), { line: "This code has expired.", button: "Show a new code" });
  assert.deepEqual(endWords("closed"), { line: "This code was closed.", button: "Show a new code" });
  assert.equal(connectWord(0), "Connect an iPhone");
  assert.equal(connectWord(2), "Connect another iPhone");
  assert.equal(addedText(0), "");
  assert.match(addedText(1764633600), /^Added /);
});

test("no technical words and no long dashes in anything shown", () => {
  const all = [...Object.values(WORDS), countdownText(1), connectedText("x"), confirmText("x"), addedText(1764633600)].join(" ");
  assert.doesNotMatch(all, /sidecar|relay|iroh|tailscale|\bpair|token|daemon|terminal/i);
  assert.doesNotMatch(all, /\u2014|\u2013/);
});

test("the QR path covers exactly the dark modules, inside a quiet zone of 4", () => {
  const m = [[1, 1, 0], [0, 1, 0], [1, 0, 1]];
  const { d, n } = qrPath({ size: 3, get: (r, c) => m[r][c] });
  assert.equal(n, 11);
  assert.equal(d, "M4 4h2v1h-2zM5 5h1v1h-1zM4 6h1v1h-1zM6 6h1v1h-1z");
});

test("a real code draws as one path that matches the encoder", () => {
  const text = "agentoperator://pair?v=1&id=" + "a".repeat(64) + "&s=" + "b".repeat(43) + "&exp=1764633600";
  const svg = qrSvg(text);
  assert.equal((svg.match(/<path /g) || []).length, 1);
  const qr = create(text, { errorCorrectionLevel: "M" });
  const size = qr.modules.size;
  assert.match(svg, new RegExp(`viewBox="0 0 ${size + 8} ${size + 8}"`));
  // rebuild the matrix from the path and compare it to the encoder's
  const grid = Array.from({ length: size }, () => Array(size).fill(0));
  for (const [, x, y, w] of svg.matchAll(/M(\d+) (\d+)h(\d+)v1h-\d+z/g)) {
    for (let i = 0; i < +w; i++) grid[+y - 4][+x - 4 + i] = 1;
  }
  for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) assert.equal(grid[r][c], qr.modules.get(r, c) ? 1 : 0, `module ${r},${c}`);
  assert.match(svg, /fill="#fff"/);
});

console.log(`${passed} passed`);
