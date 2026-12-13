// loopanswer_1207.test.mjs: his answer to a loop question always tells the agent which question it
// answers (Casey, Dec 7, 2026, about 5:20 PM: [the owner's words, omitted]
// ).
//
// Fixture from the phone's client.log, Dec 7, 4:21 PM (ids and times only; his words from ZestFX's
// transcript on bluemac):
//   16:21:31.437 loop-arrival ZestFX@bluemac/L-15 sid 8b0351a6 (Lightning round, source question)
//   16:21:39.961 his hold let go, 16:21:40.152 rapid-sent 8b0351a6 (committed at release)
//   16:21:40.415 rapid-moved to 5d2497c1 (kind loop), 16:21:40.909 loop-arrival sketch2cnc/L-47
//   16:21:41.418 the words came (stt-guard, Mac 1356 ms), 41.420 late-transcript-to-own-session
//   16:21:47.248 ZestFX received "No." (bare); no loop-answered, so no note on L-15 either
// The same at 16:21:31 (1999_CORE L-11), 16:23:27 (sketch2cnc L-47) and 16:23:43 (PromoBot L-19).
// Cause: loopfeed.js kept one arm; the next stop's arrival replaced it before the late words came.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createLoopFeed } from "../loopfeed.js";
import { ARM_MS, CONTEXT_MS, answerText, armFor, contextFor, loopNote, NOTE_PREFIX } from "../loopround.js";
import { stripBridgeNote } from "../receipts.js";
import { repliedAfter, hisAfter, createLoopBubbles } from "../loopbubble.js";
import { createAgentRound } from "../agentround.js";

const Q15 = "While double-knock is shelved, should the app hide its knock slider and switch?";
const Q47 = "Should the board keep the second rough pass?";
const Q11 = "Ship the 1999 core build tonight?";
const item = (agent, id, sid, line) => ({ ref: `${agent}@bluemac/${id}`, id, agent, sid, line, sig: `s-${id}`, source: "question" });
const stop = (it) => ({ sid: it.sid, kind: "loop", text: it.line, loop: { ref: it.ref, id: it.id, agent: it.agent, sig: it.sig, source: it.source } });
const AT15 = `[loop L-15] No.\n${NOTE_PREFIX}Casey said this at your loop L-15 stop, right after the app asked him its question: "${Q15}")`;

function feedAt(t0 = 1_000_000) {
  const logs = [];
  const posts = [];
  const clock = { t: t0 };
  const fetcher = async (url, opts) => {
    posts.push([url, opts?.body ? JSON.parse(opts.body) : null]);
    return { ok: true, json: async () => ({}) };
  };
  const feed = createLoopFeed({ on: () => true, round: () => true, clog: (e, f) => logs.push([e, f]), fetcher, now: () => clock.t });
  feed.state.items = [item("ZestFX", "L-15", "fx", Q15), item("sketch2cnc", "L-47", "vp", Q47), item("1999_CORE", "L-11", "core", Q11)];
  return { feed, logs, posts, clock };
}
const flush = () => new Promise((r) => setTimeout(r, 0));

test("the incident: moved on to another loop stop before his words came, they still go tagged with the question", async () => {
  const { feed, logs, posts, clock } = feedAt();
  const [fx, vp] = feed.state.items;
  const v15 = { sid: "fx" };
  feed.arrived(stop(fx), v15); // 16:21:31.437
  clock.t += 8700;
  v15.sentAt = clock.t; // 16:21:40.152 rapid-sent (committed at release)
  clock.t += 750;
  const v47 = { sid: "vp" };
  feed.arrived(stop(vp), v47); // 16:21:40.909: before the fix this replaced the only arm
  assert.ok(logs.some(([e, f]) => e === "loop-answer-owed" && f.ref === fx.ref && f.next === vp.ref));
  clock.t += 500;
  const sent = feed.answer("fx", "No.", v47, { name: "Casey" }); // 16:21:41.420, the late transcript
  assert.equal(sent, AT15);
  assert.equal(feed.state.taken?.ref, fx.ref);
  await flush();
  assert.ok(logs.some(([e, f]) => e === "loop-answered" && f.ref === fx.ref && f.owed === true));
  const post = posts.find(([u]) => u === "api/loops/answered");
  assert.deepEqual([post[1].ref, post[1].text], [fx.ref, "No."], "his words are written into the loop as a note");
  // The new stop still takes his answer there.
  assert.ok(feed.answer("vp", "Keep it.", v47).startsWith("[loop L-47] Keep it.\n(App note: "));
});

test("two stops in a row, both moved on before the words came: each answer finds its own loop, in any order", () => {
  const { feed, clock } = feedAt();
  const [fx, vp, core] = feed.state.items;
  const vc = { sid: "core" };
  feed.arrived(stop(core), vc);
  vc.sentAt = clock.t += 2000;
  const vf = { sid: "fx" };
  feed.arrived(stop(fx), vf);
  vf.sentAt = clock.t += 2000;
  const vv = { sid: "vp" };
  feed.arrived(stop(vp), vv);
  clock.t += 300;
  assert.ok(feed.answer("fx", "No.", vv).startsWith("[loop L-15] No.\n"));
  assert.ok(feed.answer("core", "Yes.", vv).startsWith("[loop L-11] Yes.\n"));
  assert.equal(feed.answer("core", "And one more thing.", vv), "And one more thing.", "only once");
  assert.equal(feed.state.owed.length, 0);
});

test("an owed answer is kept ARM_MS from his send, then logged lost; meanwhile its loop is not offered again", () => {
  const { feed, logs, clock } = feedAt();
  const [fx, vp] = feed.state.items;
  const vf = { sid: "fx" };
  feed.arrived(stop(fx), vf);
  vf.sentAt = clock.t += 1000;
  const vv = { sid: "vp" };
  feed.arrived(stop(vp), vv);
  assert.ok(!feed.count({ activeId: "vp" }).some((c) => c.sid === "fx"), "its answer is on its way: not counted");
  assert.ok(!feed.merge([], { activeId: "vp", current: vv }).some((c) => c.loop?.ref === fx.ref), "nor offered");
  clock.t = vf.sentAt + ARM_MS;
  feed.merge([], { activeId: "vp", current: vv });
  assert.ok(logs.some(([e, f]) => e === "loop-answer-lost" && f.ref === fx.ref && f.owed));
  assert.equal(feed.answer("fx", "No.", vv), "No.", "too late: never tagged");
});

test("not sent before the next arrival (a skip, his own switch): nothing owed, his later words are not tagged", () => {
  const { feed, clock } = feedAt();
  const [fx, vp] = feed.state.items;
  feed.arrived(stop(fx), { sid: "fx" });
  clock.t += 1000;
  const vv = { sid: "vp" };
  feed.arrived(stop(vp), vv);
  assert.equal(feed.state.owed.length, 0);
  assert.equal(feed.answer("fx", "hello", vv), "hello");
  assert.equal(feed.state.taken, null);
});

test("at the stop: tagged as before, the note says a reply of the agent's came after the question when one did", () => {
  const { feed } = feedAt();
  const [fx] = feed.state.items;
  const v = { sid: "fx" };
  feed.arrived(stop(fx), v);
  assert.equal(feed.answer("other", "hi", v), "hi", "another agent: untouched");
  const t = feed.answer("fx", "No.", v, { name: "Casey", replyAfter: (a) => a.ref === fx.ref });
  assert.equal(t, `[loop L-15] No.\n${NOTE_PREFIX}Casey said this at your loop L-15 stop, after the app asked him its question: "${Q15}". A reply of yours came after that question, so he may be answering the reply instead.)`);
});

test("No longer relevant (hide) lets go of an owed answer too; the setting off changes nothing", () => {
  const { feed, clock } = feedAt();
  const [fx, vp] = feed.state.items;
  const vf = { sid: "fx" };
  feed.arrived(stop(fx), vf);
  vf.sentAt = clock.t += 500;
  feed.arrived(stop(vp), { sid: "vp" });
  feed.hide(fx.ref, fx.sig);
  assert.equal(feed.answer("fx", "no longer relevant", { sid: "vp" }), "no longer relevant");
  const off = createLoopFeed({ on: () => false, now: () => 0 });
  assert.equal(off.answer("fx", "No.", null), "No.");
});

test("loopNote: the three kinds, the question on one line; nothing without an id or a question", () => {
  assert.equal(loopNote({ id: "L-15", line: Q15, name: "Casey" }), `${NOTE_PREFIX}Casey said this at your loop L-15 stop, right after the app asked him its question: "${Q15}")`);
  assert.equal(loopNote({ id: "L-15", line: Q15, how: "shown", agoMs: 20000, name: "Casey" }), `${NOTE_PREFIX}the app had shown Casey your loop L-15 question just before this message: "${Q15}". It may or may not be his answer to it.)`);
  assert.match(loopNote({ id: "L-15", line: Q15, how: "shown", agoMs: 3 * 60000 }), /question 3 min before this message/);
  assert.match(loopNote({ id: "L-1", line: "two\nlines  here" }), /"two lines here"\)$/);
  assert.equal(loopNote({ id: "", line: Q15 }), "");
  assert.equal(loopNote({ id: "L-1", line: "" }), "");
  assert.equal(answerText("[loop L-15] No.\n" + loopNote({ id: "L-15", line: Q15, name: "Casey" }), "L-15", loopNote({ id: "L-15", line: Q15, name: "Casey" })), AT15, "never doubled");
  assert.equal(answerText("No.", "L-15"), "[loop L-15] No.", "no note: as before");
});

test("contextFor (no stop): only while the question is plainly the last thing between them", () => {
  const now = 10_000_000;
  assert.deepEqual(contextFor({ at: now - 30000 }, now), { how: "shown", agoMs: 30000 });
  assert.equal(contextFor({ at: now - CONTEXT_MS }, now), null, "too old");
  assert.equal(contextFor({ at: now - 1000, replyAfter: true }, now), null, "a reply came after it");
  assert.equal(contextFor({ at: now - 1000, hisAfter: true }, now), null, "he already said something since");
  assert.equal(contextFor(null, now), null);
});

test("his bubble shows only his words: the note is stripped (own line, one line, with the bridge's notes)", () => {
  assert.equal(stripBridgeNote(AT15), "[loop L-15] No.");
  assert.equal(stripBridgeNote(AT15.replace("\n", " ")), "[loop L-15] No.");
  assert.equal(stripBridgeNote(`${AT15}\n[Sent at 4:21 PM, arrived 2 min late]`), "[loop L-15] No.");
  const shown = `Sure.\n${loopNote({ id: "L-3", line: "Is it (really) done?", how: "shown", agoMs: 5000 })}`;
  assert.equal(stripBridgeNote(shown), "Sure.");
  assert.equal(stripBridgeNote("He said (App note: not a note) inline"), "He said (App note: not a note) inline", "only a line of its own at the end of a line");
});

// Minimal DOM-like nodes for the transcript order checks.
function nodes(specs) {
  const list = specs.map(([cls, data = {}]) => ({ classList: { contains: (c) => cls.split(" ").includes(c) }, dataset: { ...data }, nextElementSibling: null }));
  list.forEach((n, i) => (n.nextElementSibling = list[i + 1] || null));
  return list;
}

test("repliedAfter / hisAfter: what came after the question bubble", () => {
  const [q, ack, quick, bg] = nodes([["msg assistant", { loopQ: "L-15" }], ["msg assistant", { ack: "1" }], ["msg assistant", { fastAck: "1" }], ["msg assistant", { bg: "1" }]]);
  assert.equal(repliedAfter(q), false, "an [ack], the app's own lines and a quiet background reply do not count");
  const [q2, , mine] = nodes([["msg assistant", { loopQ: "L-15" }], ["msg assistant loop", { loopQ: "L-16" }], ["msg user"]]);
  assert.equal(repliedAfter(q2), false, "another loop question is the app's line");
  assert.equal(hisAfter(q2), true);
  assert.equal(hisAfter(q2, (n) => n === mine), false, "his own bubble for this message is not 'after'");
  const [q3] = nodes([["msg assistant", { loopQ: "L-15" }], ["msg assistant", { replyKind: "needs" }]]);
  assert.equal(repliedAfter(q3), true);
  void ack, quick, bg;
});

test("loopbubble keeps the question text on its entry (the shown note reads it)", () => {
  const b = createLoopBubbles({ make: () => ({}) , now: () => 5 });
  b.show("fx", { ref: "ZestFX@bluemac/L-15", id: "L-15" }, Q15);
  assert.equal(b.current("fx").text, Q15);
});

test("a round for one agent: its loop tag carries the question line", () => {
  const r = createAgentRound({ log: () => {} });
  const tagOf = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../agentround.js"), "utf8");
  assert.match(tagOf, /line: c\.item\.line \|\| ""/);
  assert.equal(typeof r.takeTag, "function");
});

test("app.js wiring: the feed's answer gets his name and the reply check, no stop gets the shown note, the commit judges replies", () => {
  const src = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../app.js"), "utf8");
  assert.match(src, /loops\(\)\.answer\(id, text, state\.rapid\.visit, \{ name: userName\(\), replyAfter: \(a\) => loopReplyAfter\(id, a\) \}\)/);
  assert.match(src, /const armRef = rt \? null : loops\(\)\.state\.taken\?\.ref \|\| null;/);
  assert.match(src, /if \(!rt && t === text\) t = presentedNote\(id, bubble, text\) \|\| text;/); // his words: a question back (Dec 9); every presented item (presented.js, Dec 9 1:53 PM)
  assert.match(src, /r\.visit\.replyAfterQ = loopRepliedAfter\(sid, r\.visit\.loop\.ref\)/);
  assert.match(src, /loopAnswerText\(text, rt\.loop\.id, loopNote\(/);
});

test("armFor keeps the question as asked", () => {
  const it = item("ZestFX", "L-15", "fx", Q15);
  assert.equal(armFor(stop(it), { sid: "fx" }, 1).line, Q15);
});
