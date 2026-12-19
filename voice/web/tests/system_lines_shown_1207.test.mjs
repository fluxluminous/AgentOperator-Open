// The app's own lines with words of their own are shown before they are said (loopbubble.js
// systemLineMeta;
//
// The 9:34 PM case itself was the pile bug fixed on main at 9:22 PM (merge d030b18c, not yet deployed
// at 9:34): the operator's headline "Shall it roll that out to every agent?" bound to a gone bubble.
// This closes the sibling gap listed in that fix's handoff: blocked lines, the operator's attention
// line and the list round's lines were said with nothing to light, by design. One test per kind.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createLoopBubbles, systemLineMeta, SHOWN_SYSTEM_LINES, isRoundLine, isLocalLine, ROUND_LINE } from "../loopbubble.js";
import { bindDecision, clipKind, isNeeded } from "../clipbind.js";

const SID = "13c58009-0000-cf06-27d1-acdd5477d136"; // the session on screen
const OP = "5125cef1-0000-c7f2-9251-dabcd8031786"; // the operator (the attention line's voice)

/** A transcript and the round lines' store over it; a queue that records what was on screen when
 *  each clip's audio started. */
function harness() {
  const transcript = [];
  const lb = createLoopBubbles({
    make: ({ text, at }) => {
      const el = { dataset: { loopQ: ROUND_LINE, text }, text, at, isConnected: true, classList: { contains: (c) => c === "msg" || c === "assistant" } };
      el.remove = () => ((el.isConnected = false), transcript.splice(transcript.indexOf(el), 1));
      transcript.push(el);
      return el;
    },
    place: (el) => ((el.isConnected = true), transcript.includes(el) || transcript.push(el)),
  });
  const started = [];
  const audioStarts = (text, meta) => {
    const el = meta.lineEl || null;
    started.push({ text, onScreen: transcript.filter((e) => e.isConnected).map((e) => e.text), decision: bindDecision(meta, { visible: Boolean(el?.isConnected) }), el });
  };
  const show = (...a) => lb.show(...a);
  return { transcript, lb, started, audioStarts, show };
}

const CASES = {
  blocked: "TempBot is blocked and needs you.",
  attention: "TempBot would like to talk about Friday afternoon.",
  listround: "To-do: call the bank about the card.",
};

test("the three kinds are the ones listed as the design gap", () => {
  assert.deepEqual([...SHOWN_SYSTEM_LINES], ["blocked", "attention", "listround"]);
});

test("before: a system line had nothing to light (kind system, played unbound by design)", () => {
  const meta = { system: true, blocked: true, sysVoice: true };
  assert.equal(clipKind(meta), "system");
  assert.equal(bindDecision(meta, { visible: false }).why, "not-a-message");
});

for (const [kind, line] of Object.entries(CASES)) {
  test(`${kind} line: its words are on screen before its audio starts, and it is lit`, () => {
    const h = harness();
    const meta = { system: true, sysVoice: true, [kind]: true, ...systemLineMeta(SID, kind, line, h.show) };
    assert.equal(h.transcript.length, 1, "the bubble is made when the line is queued");
    h.audioStarts(line, meta);
    const s = h.started[0];
    assert.ok(s.onScreen.includes(line), "the exact words are in the transcript when the audio starts");
    assert.equal(s.el.text, line);
    assert.deepEqual(s.decision, { act: "play", why: "lit", kind: "line" });
    assert.equal(meta.roundLine, kind);
    assert.equal(meta.lineSid, SID);
    assert.ok(isRoundLine(s.el) && isLocalLine(s.el), "a local line: never unread, counted or a reply's start");
  });
}

test("the attention line is said in the operator's voice but shown where he is looking", () => {
  const h = harness();
  const meta = { system: true, attention: true, sid: OP, ...systemLineMeta(SID, "attention", CASES.attention, h.show) };
  assert.equal(meta.sid, OP);
  assert.equal(meta.lineSid, SID, "the redraw puts it back in the transcript that holds it");
  assert.deepEqual(h.lb.state.get(SID).map((e) => e.text), [CASES.attention]);
});

test("a bubble lost to a redraw comes back from its own store; if still gone the line is said as before", () => {
  const h = harness();
  const meta = systemLineMeta(SID, "blocked", CASES.blocked, h.show);
  meta.lineEl.remove();
  assert.equal(h.lb.redraw(meta.lineSid), 1);
  assert.equal(meta.lineEl.isConnected, true);
  assert.ok(isNeeded({ ...meta }), "sysLine: never dropped for want of a bubble");
  meta.lineEl.isConnected = false;
  assert.equal(bindDecision({ ...meta }, { visible: false }).act, "play-unbound");
});

test("the same line said again is one bubble; no words, no session or another kind: nothing", () => {
  const h = harness();
  systemLineMeta(SID, "blocked", CASES.blocked, h.show);
  systemLineMeta(SID, "blocked", CASES.blocked, h.show);
  assert.equal(h.transcript.filter((e) => e.isConnected).length, 1);
  assert.deepEqual(systemLineMeta(SID, "blocked", "  ", h.show), {});
  assert.deepEqual(systemLineMeta("", "blocked", CASES.blocked, h.show), {});
  assert.deepEqual(systemLineMeta(SID, "update", "Updating.", h.show), {}, "status lines stay as they are");
});

test("app.js: every blocked and list round line goes through shownLine before it is said; the attention line never (Dec 17)", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  // Dec 12: a blocked line names the agent(s) it is about, so it is shown only in that agent's chat (lineShownHere).
  // Dec 17 (L-299): the blocked line is the operator's (speakHeadsUp), still through shownLine about its agent.
  assert.match(app, /speakHeadsUp\(t\.line, \{ blocked: true, \.\.\.shownLine\("blocked", t\.line, t\.sids\) \}\)/);
  assert.match(app, /else speakSystem\(text, \{ system: true, blocked: true, \.\.\.shownLine\("blocked", text, sid\) \}, sid\)/);
  assert.equal((app.match(/speakSystem\(bl, \{ system: true, blocked: true, \.\.\.shownLine\("blocked", bl\) \}\)/g) || []).length, 1, "the Lightning round blocked lines and the in-place prompt stop's (Dec 8), all in roundPromptLine since Dec 15");
  // Dec 17 (L-299): the attention line is never written into the chat on screen; its pill is its button.
  assert.doesNotMatch(app, /shownLine\("attention"/);
  assert.match(app, /speakHeadsUp\(j\.line, \{ attention: true \}\)/);
  assert.match(app, /const shown = shownLine\("listround", text\);\s*ownerLabel\(shown\.lineEl, meta\?\.listround\?\.owner\);\s*(?:if \(shown\.lineEl && meta\?\.listround\?\.copy\) shown\.lineEl\.dataset\.copy = meta\.listround\.copy;[^\n]*\s*)?speakSystem\(text, \{ system: true, \.\.\.meta, \.\.\.shown \}\)/, "a list line under its list's owner (Dec 8)");
  assert.doesNotMatch(app, /\{ system: true, blocked: true \}\)/, "no blocked line left without its bubble");
  assert.doesNotMatch(app, /\{ system: true, attention: true \}\)/, "no attention line left without its bubble");
  assert.match(app, /roundLineQ\(\)\.redraw\(m\.lineSid \|\| m\.sid \|\| state\.activeId\)/);
  const fn = app.slice(app.indexOf("function shownLine(kind, text"), app.indexOf("function roundLine(sid, c, line, round)"));
  assert.match(fn, /speakHere\(\) \|\| mutedBlocks\(state\.talkMuted, \{ system: true \}\)/, "not heard here: nothing shown");
  assert.match(fn, /systemLineMeta\(state\.activeId, kind, text, \(\.\.\.a\) => roundLineQ\(\)\.show\(\.\.\.a\)\)/);
});
