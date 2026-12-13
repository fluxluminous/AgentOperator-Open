// Every line the round says for a stop is shown as it is said (loopbubble.js roundLineItem; Casey,
// Dec 7, 2026, about 7:22 PM: [the owner's words, omitted]
// ).
//
// The logged case (client.log, 19:20:37 to 19:20:39): Lightning round moved him to CoinBot
// (dc83b964) for kind "verdict"; arrival-plan route round, kind none, "nothing new" (its 7:11 PM
// [quiet] reply was the collapsed "Background: 1 update" row); rapid-question how planned, kind
// verdict, plan none, line text; then speak-without-highlight {kind: line, el: none, act:
// play-unbound}. The line was the fleet's verdict (attn-cache): "Casey must decide whether a second
// person flew on June 8, 2025." Only a loop's question had a bubble.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createLoopBubbles, roundLineItem, isRoundLine, isLoopLine, isLocalLine, ROUND_LINE, repliedAfter } from "../loopbubble.js";
import { bindDecision, clipKind } from "../clipbind.js";

const SID = "dc83b964-0000-cdec-bc90-9e8f354abdad";
const VERDICT = "Casey must decide whether a second person flew on June 8, 2025.";
const STOP = { sid: SID, kind: "verdict", text: VERDICT };
const NOW = new Date(2026, 11, 7, 19, 20, 38).getTime();

function harness() {
  const made = [], logs = [];
  const lb = createLoopBubbles({
    make: (x) => {
      const el = { dataset: { loopQ: ROUND_LINE }, isConnected: true, classList: { contains: (c) => c === "msg" || c === "assistant" }, ...x };
      el.remove = () => (el.isConnected = false);
      made.push(el);
      return el;
    },
    place: (el) => (el.isConnected = true),
    log: (ev, f) => logs.push({ ev, ...f }),
    now: () => NOW,
  });
  return { lb, made, logs };
}

test("the logged case before: the verdict line had no element, so it was said unlit", () => {
  const meta = { rapidText: true }; // what rapidArrivePlanned gave speak() for a verdict stop
  assert.equal(clipKind(meta), "line");
  assert.deepEqual(bindDecision(meta, { visible: false }), { act: "play-unbound", why: "needed", kind: "line" });
});

test("a verdict stop's line gets its own bubble, with the words said, and is lit as it is said", () => {
  const { lb, made, logs } = harness();
  const item = roundLineItem(STOP, VERDICT);
  assert.deepEqual(item, { ref: `verdict:${VERDICT}`, id: "", kind: "verdict" });
  const el = lb.show(SID, item, VERDICT, { round: "lightning" });
  assert.equal(made.length, 1);
  assert.equal(el.text, VERDICT);
  assert.equal(el.header, "", "no loop id, no new wording: the bubble is only the words said");
  assert.ok(isRoundLine(el) && isLoopLine(el) && isLocalLine(el), "a local line: never unread, counted or a reply's start");
  assert.equal(logs[0].ev, "loop-question-shown"); // app.js logs it as round-line-shown
  const meta = { rapidText: true, lineEl: el, roundLine: item.kind };
  assert.deepEqual(bindDecision(meta, { visible: true }), { act: "play", why: "lit", kind: "line" });
});

test("the same line said again is one bubble; a different line is another", () => {
  const { lb, made } = harness();
  lb.show(SID, roundLineItem(STOP, VERDICT), VERDICT);
  lb.show(SID, roundLineItem(STOP, VERDICT), VERDICT);
  assert.equal(made.filter((e) => e.isConnected).length, 1);
  const other = "Casey must approve the Infinity Room stamp.";
  lb.show(SID, roundLineItem(STOP, other), other);
  assert.equal(made.filter((e) => e.isConnected).length, 2);
});

test("a loop's question keeps its own bubble (loopQuestion); nothing for no words", () => {
  assert.equal(roundLineItem({ kind: "loop" }, "Shall I stamp it?"), null);
  assert.equal(roundLineItem(STOP, "   "), null);
  assert.equal(roundLineItem({ kind: "ask" }, "Approve the app install?").kind, "ask");
});

test("a round line is not an agent reply after a loop question (answer tagging is unchanged)", () => {
  const q = { dataset: { loopQ: "L-80" }, nextElementSibling: null };
  const line = { dataset: { loopQ: ROUND_LINE }, classList: { contains: (c) => c === "msg" || c === "assistant" }, nextElementSibling: null };
  q.nextElementSibling = line;
  assert.equal(repliedAfter(q), false);
});

test("app.js: both arrival paths show a non-loop line before saying it, and the store is apart from the loops'", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.match(app, /loopQuestion\(sid, li, line\.text, "lightning"\) : roundLine\(sid, c, line\.text,/);
  assert.match(app, /loopQuestion\(sid, li, plan\.text, "lightning"\) : roundLine\(sid, c, plan\.text,/);
  assert.match(app, /function roundLineQ\(\) \{\n  return \(roundLineQ\.m \|\|= createLoopBubbles\(/);
  assert.match(app, /roundLineQ\(\)\.redraw\(id\)/);
  assert.match(app, /m\.roundLine\) roundLineQ\(\)\.redraw/);
  // never the loop store (loopShownNote reads loopQ().current: a verdict must not become a loop note)
  const body = app.slice(app.indexOf("function roundLine(sid, c, line, round)"), app.indexOf("function loopQuestion("));
  assert.match(body, /roundLineQ\(\)\.show\(sid, item, line/);
  assert.doesNotMatch(body, /\bloopQ\(\)/);
});
