// Run: node --test web/tests/loopclip_1206.test.mjs
// A spoken loop question passes the clip check (Dec 6, 2026). Two rules met on one line: "Speak what
// is being displayed only and highlight it always" (clipbind.js, about 4:00 PM) and the loop question
// shown as its own bubble (loopbubble.js, CoinBot L-69, about 3:49 PM). The clip check (app.js
// bindClip) must find that bubble shown and lit, in Lightning round and in a round for one agent, so a
// loop question never logs speak-without-highlight. The page-level proof is loopbubble.check.mjs
// (headless); here the pure decision and the wiring that feeds it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { bindDecision, clipKind, isNeeded } from "../clipbind.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = readFileSync(join(root, "app.js"), "utf8");
const pileview = readFileSync(join(root, "pileview.js"), "utf8");
const el = { isConnected: true };

test("a loop question with its bubble shown: a line, played lit (both rounds)", () => {
  const lightning = { rapidText: true, lineEl: el, loopQ: "L-69", loopRound: "lightning", sid: "s" };
  const agent = { rapidText: true, agentRound: true, lineEl: el, loopQ: "L-9", loopRound: "agent", sid: "s" };
  for (const m of [lightning, agent]) {
    assert.equal(clipKind(m), "line");
    assert.deepEqual(bindDecision(m, { visible: true }), { act: "play", why: "lit", kind: "line" });
  }
});

test("its bubble alone marks it a line, and it is never dropped", () => {
  assert.equal(clipKind({ lineEl: el }), "line");
  assert.equal(clipKind({ loopQ: "L-3" }), "line");
  assert.ok(isNeeded({ rapidText: true, loopQ: "L-3" }));
  assert.equal(bindDecision({ rapidText: true, loopQ: "L-3" }, { visible: false }).act, "play-unbound", "still said, but logged: the bug the wiring below prevents");
});

test("the clip check lights a loop question's own bubble, put back after a redraw", () => {
  const fn = app.slice(app.indexOf("function clipElement("), app.indexOf("const unboundClips"));
  assert.match(fn, /kind === "line"/);
  assert.match(fn, /loopQ\(\)\.redraw\(/, "a bubble a redraw took out goes back before the check");
  assert.match(fn, /return m\.lineEl \|\|/);
  assert.match(app, /return forwardGate\(item\) && !beforeSendRefuses\([^)]*\) && bindClip\(item\)/);
});

test("both rounds speak a loop question with its bubble in the meta", () => {
  // The round for one agent: its agent's own opening since Dec 9, 7:05 PM (the stored line, said with
  // loopQuestion, until then).
  assert.match(app, /if \(text\) sayRoundOpening\(sid, \{ \.\.\.c\.item, n: c\.item\.live_n \|\| 1, opening: text \}, text\);/, "a round for one agent");
  assert.match(app, /speak\(plan\.text, sid, \{ rapidText: true, \.\.\.lq, \.\.\.convLeadOf\(li\) \}\)/, "Lightning round (with its Conversation preface, L-175)");
  assert.match(app, /lineEl: el, loopQ:/);
});

test("the pile never folds a loop question under its bubble", () => {
  const fn = pileview.slice(pileview.indexOf("function bubbles("), pileview.indexOf("function topOf("));
  assert.match(fn, /:not\(\[data-loop-q\]\)/);
});
