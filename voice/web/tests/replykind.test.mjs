// Reply kinds (2026-12-05): the agent declares what a reply is to him ([needs you], [news], [ack],
// [quiet]); unlabeled replies fall back to plain rules. replykind.js.
import test from "node:test";
import assert from "node:assert/strict";
import { replyKind, fallbackKind, declaredKind, isShort, asksHim, SHORT_CHARS, SHORT_SENTENCES } from "../replykind.js";
import { MARKS, parseMarker, FOR_HIM } from "../background.js";

const LONG = "The quarterly numbers are in and revenue is up eleven percent on last quarter, mostly from the two new storefronts. Returns fell to under two percent. The full table is in the sheet under the December tab.";
const kind = (texts, declared, extra = {}) => replyKind({ texts, declared, ...extra }).kind;

test("the markers: alone on the first line, any case, stripped; [attention] and [quiet] keep their meaning", () => {
  assert.deepEqual(MARKS.needs, ["[needs you]", "[needs]"]);
  assert.deepEqual(MARKS.news, ["[news]"]);
  assert.deepEqual(MARKS.ack, ["[ack]"]);
  assert.deepEqual(parseMarker("[needs you]\nWhich vendor?"), { mark: "needs", text: "Which vendor?" });
  assert.deepEqual(parseMarker("[Needs You]\nWhich vendor?"), { mark: "needs", text: "Which vendor?" });
  assert.deepEqual(parseMarker("  [news]  \nThe build is live."), { mark: "news", text: "The build is live." });
  assert.deepEqual(parseMarker("[ACK]\nGot it."), { mark: "ack", text: "Got it." });
  assert.equal(parseMarker("[ack] got it").mark, null, "other words on its line: not a marker");
  assert.equal(parseMarker("Got it.\n[ack]").mark, null, "not the first line");
  assert.equal(parseMarker("[quiet]\nx").mark, "quiet");
  assert.equal(parseMarker("[attention]\nx").mark, "attention");
  assert.deepEqual(FOR_HIM, ["attention", "needs", "news"], "needs and news are for him like [attention]; ack is not");
});

test("labeled: the label decides", () => {
  assert.equal(kind(["Blocked until the API key is in."], "needs"), "needs");
  assert.equal(kind([LONG], "news"), "news");
  assert.equal(kind(["Deployed."], "news"), "news", "a short reply he should know");
  assert.equal(kind(["Got it, deferred to Monday."], "ack"), "ack");
  assert.equal(kind([LONG], "ack"), "ack", "a long acknowledgement is still one");
  assert.equal(kind(["Still running."], "quiet"), "quiet");
  assert.equal(declaredKind("NEEDS"), "needs");
  assert.equal(declaredKind("attention"), null, "[attention] says only that it is for him");
  assert.equal(declaredKind(null), null);
});

test("a closing question to him always needs him, whatever the label (fail toward him)", () => {
  const mixed = [LONG, "Want me to send it to the accountant?"];
  assert.equal(kind(mixed), "needs", "news with a closing question, unlabeled");
  assert.equal(kind(mixed, "news"), "needs", "labeled news with a closing question");
  assert.equal(replyKind({ texts: mixed, declared: "news" }).why, "question-over-label");
  assert.equal(kind(["Got it. Should I also tell Theo?"], "ack"), "needs");
  assert.equal(kind(["Still checking. Want the log?"], "quiet"), "needs");
});

test("a permission prompt, a hard block or an ask is needs whatever the text", () => {
  assert.equal(kind(["Got it."], "ack", { blocked: true }), "needs");
  assert.equal(kind([], null, { blocked: true }), "needs");
  assert.equal(replyKind({ texts: ["x"], blocked: true }).why, "blocked");
});

test("unlabeled: short with no question is an acknowledgement, a closing question needs him, anything else is news", () => {
  assert.equal(kind(["Got it."]), "ack");
  assert.equal(kind(["Noted.", "I'll pick it up after the deploy."]), "ack", "two sentences");
  assert.equal(kind(["Done.", "It's live.", "Checks are green."]), "news", "three sentences is not short");
  assert.equal(kind([LONG]), "news", "long without a question");
  assert.equal(kind(["Which colour do you want for the board?"]), "needs");
  assert.equal(kind(["Here is the plan.", LONG, "Ship it?"]), "needs");
  assert.equal(replyKind({ texts: ["Got it."] }).why, "short");
  assert.equal(replyKind({ texts: [LONG] }).why, "long");
});

test("an acknowledgement with a question mark in a quote, code or a link is still an acknowledgement", () => {
  assert.equal(kind(['Got it, I will answer "what next?" tomorrow.']), "ack");
  assert.equal(kind(["Noted, `git status?` is clean."]), "ack");
  assert.equal(kind(["Done, see https://example.com/a?b=1"]), "ack");
  assert.equal(kind(["I asked the operator a question for Casey, is that ok?"], null, { name: "Casey" }), "ack", "about him, not to him");
});

test("short: the limits", () => {
  assert.equal(SHORT_CHARS, 200);
  assert.equal(SHORT_SENTENCES, 2);
  assert.equal(isShort(["x".repeat(SHORT_CHARS)]), true);
  assert.equal(isShort(["x".repeat(SHORT_CHARS + 1)]), false);
  assert.equal(isShort(["**Done.**"]), true, "markdown marks do not count");
  assert.equal(isShort([]), true);
  assert.equal(fallbackKind([]), "ack", "nothing said: nothing to bring him for");
  assert.equal(asksHim(["Ship it?"]), true);
});

test("the reply-kind log can measure mislabels: declared and fallback side by side", () => {
  assert.deepEqual(replyKind({ texts: [LONG], declared: "ack" }), { kind: "ack", declared: "ack", fallback: "news", why: "label" });
  assert.deepEqual(replyKind({ texts: ["Got it."], declared: "ack" }), { kind: "ack", declared: "ack", fallback: "ack", why: "label" });
  assert.deepEqual(replyKind({ texts: ["Got it."], quiet: true }), { kind: "quiet", declared: null, fallback: "ack", why: "folded" });
});
