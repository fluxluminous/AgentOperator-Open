// A "Waiting on you" alert lands on the question it is about (Dec 10, 2026, about 2:45 PM: [the owner's words, omitted]
//
// ). The agent's
// question reply sat above two newer replies without a question; the tap went to the newest. Now the
// tap lands on the reply holding the question; a question he answered since never shows. Neutral names.
//   node --test voice/web/tests/askbanner_1210.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { askOfAlert, askStale, askTarget, askSentence, endsWithQuestion } from "../askbanner.js";
import { AlertGate, mountPhoneAlerts } from "../phonealerts.js";

const here = dirname(fileURLToPath(import.meta.url));
const T = new Date(2026, 11, 10, 14, 0, 0).getTime();
const min = (m) => T + m * 60000;
const Q = "One question from it: when an older reply repeats the newer answer, should the older one still play?";

// The incident's shape: his message, the question reply, then a quiet note and a news reply.
const items = () => [
  { role: "user", at: min(28), turn: "", text: "" },
  { role: "assistant", at: min(33), turn: "t-q", text: `Landing on a reply now releases that pin. ${Q}` },
  { role: "other", at: min(35), turn: "", text: "" },
  { role: "assistant", at: min(35), turn: "t-quiet", text: "The rule is now in 26 agents' instructions." },
  { role: "assistant", at: min(41), turn: "t-news", text: "The wrong-agent fix is merged for the next update." },
];

test("the fleet's ask alert carries its question; an older fleet's text is read the same way", () => {
  const a = { id: "x", ts: min(45) / 1000, kind: "ask", sid: "s-b", ask: Q, text: "Waiting on you: builder (12m): One question..." };
  assert.deepEqual(askOfAlert(a), { ask: Q, at: min(45), from: "fleet" });
  const old = { id: "y", ts: min(45) / 1000, sid: "s-b", text: "Waiting on you: builder (19m): One question from it: when an older reply repeats the newer answer, should the..." };
  const q = askOfAlert(old);
  assert.equal(q.from, "text");
  assert.equal(q.ask, "One question from it: when an older reply repeats the newer answer, should the");
  // Several agents, a prompt, an approval, any other alert: an ordinary banner.
  assert.equal(askOfAlert({ ts: 1, text: "2 waiting on you: builder (5m): a? · planner (9m): b?" }), null);
  assert.equal(askOfAlert({ ts: 1, kind: "prompt", text: "builder needs your permission. Tap to answer." }), null);
  assert.equal(askOfAlert({ ts: 1, text: "Build failed." }), null);
  // Held from quiet hours: its own raise time, not the 8 AM release.
  assert.equal(askOfAlert({ ts: 99, raised: 50, kind: "ask", ask: Q }).at, 50000);
});

test("the tap lands on the reply holding the question, not on the newest reply", () => {
  const ask = { ask: Q, at: min(45), from: "fleet" };
  assert.deepEqual(askTarget(items(), ask, { cut: min(28) }), { index: 1, how: "ask" });
  // An older fleet's cut text finds it too.
  const cutAsk = askOfAlert({ ts: min(45) / 1000, text: "Waiting on you: builder (19m): One question from it: when an older reply repeats the newer answer, should the..." });
  assert.equal(askTarget(items(), cutAsk, { cut: min(28) }).index, 1);
});

test("without the question's words: the newest reply after his latest message that ends with a question", () => {
  assert.deepEqual(askTarget(items(), { ask: "", at: null }, { cut: min(28) }), { index: 1, how: "question" });
  // None after his latest message: not found (never a question from before it).
  const its = items();
  its.splice(2, 0, { role: "user", at: min(34), turn: "", text: "" });
  assert.deepEqual(askTarget(its, { ask: "" }, { cut: min(34) }), { index: -1, why: "not found" });
});

test("a question he has answered since is never landed on, and its alert is stale", () => {
  const its = items();
  its.push({ role: "user", at: min(46), turn: "", text: "" });
  const ask = { ask: Q, at: min(45), from: "fleet" };
  assert.deepEqual(askTarget(its, ask, { cut: min(46) }), { index: -1, why: "answered" });
  assert.equal(askStale(ask, min(46)), true);
  assert.equal(askStale(ask, min(28)), false); // his message from before the alert
  assert.equal(askStale(ask, 0), false);
  assert.equal(askStale({ ask: Q, at: null }, min(46)), false); // no time: the transcript decides
});

test("the sentence lit is the question, whole", () => {
  assert.equal(askSentence(`Landing on a reply now releases that pin. ${Q}`, { ask: Q }), Q);
  assert.equal(askSentence(`Landing on a reply now releases that pin. ${Q}`, { ask: "One question from it: when an older reply repeats the newer answer, should the" }), Q);
  assert.equal(askSentence("Done. Should I ship it? Thanks.", { ask: "" }), "Should I ship it?");
  assert.equal(endsWithQuestion('Ship it?" '), true);
  assert.equal(endsWithQuestion("Shipped."), false);
});

test("a stale question's alert never pops up; a live one carries its alert to the banner", async () => {
  const store = new Map();
  const prefs = { get: (k, d) => (store.has(k) ? store.get(k) : d), set: (k, v) => store.set(k, v) };
  const shown = [];
  const logs = [];
  const pa = mountPhoneAlerts({
    gate: new AlertGate(prefs), enabled: () => true, visible: () => true, open: () => {},
    show: (...a) => shown.push(a), log: (ev, d) => logs.push([ev, d]),
    stale: (a) => askStale(askOfAlert(a), a.sid === "s-done" ? Date.now() + 1000 : 0),
  });
  const now = Date.now() / 1000;
  pa.onEvent({ id: "a1", ts: now, priority: 2, kind: "ask", ask: Q, sid: "s-done", from: "builder", text: "Waiting on you: builder (12m): One..." });
  pa.onEvent({ id: "a2", ts: now + 1, priority: 2, kind: "ask", ask: Q, sid: "s-open", from: "planner", text: "Waiting on you: planner (12m): One..." });
  await new Promise((r) => setTimeout(r, 0));
  assert.equal(shown.length, 1);
  assert.equal(shown[0][1], "s-open");
  assert.equal(shown[0][4].ask, Q);
  assert.ok(logs.some(([ev, d]) => ev === "phone-alert" && d.id === "a1" && d.stale === true));
});

test("app.js: the banner's tap opens the question; a message of his puts a stale banner away", () => {
  const app = readFileSync(join(here, "..", "app.js"), "utf8");
  assert.match(app, /if \(b\._ask && \(await openAskBanner\(sid, b\._ask, "banner"\)\)\) return;/);
  assert.match(app, /function noteSent\(sid, ts = Date\.now\(\)\) \{\n  askBannerAnswered\(sid, ts\);/);
  assert.match(app, /showBanner\(text, sid, approval, kind, sid \? askOfAlert\(alert\) : null\)/);
  // Plays only the question's reply, when unheard; newer replies are not played by the landing.
  assert.match(app, /readFrom\(land\.el, 0, \{ group: \[land\.el\] \}\)/);
});
