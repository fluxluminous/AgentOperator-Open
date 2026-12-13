// Run: node --test web/tests/convlead_1207.test.mjs
// "Conversation" before a conversation loop in Lightning round (L-175, Casey, Dec 7 2026 about
// 11:52 AM): [the owner's words, omitted]
// . The word is a preface (meta.lead) on
// the loop question's clip, said once per stop; no word for any other stop.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { CONVERSATION_LEAD, KEEP_MS, conversationLead, leadMeta, markSaid, isConversationLoop } from "../convlead.js";
import { loopEntries } from "../loopround.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = readFileSync(join(root, "app.js"), "utf8");
const T = Date.parse("2026-12-07T12:00:00-08:00");
const conv = { ref: "A@m/L-7", id: "L-7", agent: "A", sig: "s1", loop_kind: "conversation" };

test("the one approved word, exactly", () => {
  assert.equal(CONVERSATION_LEAD, "Conversation.");
});

test("a Kind: conversation loop stop is preceded by Conversation", () => {
  assert.equal(conversationLead(conv, {}), "Conversation.");
  assert.deepEqual(leadMeta(conv, {}), { lead: "Conversation.", convLead: { ref: "A@m/L-7", sig: "s1" } });
  assert.ok(isConversationLoop({ loop_kind: " Conversation " }));
});

test("a Kind: answer or no-Kind stop says nothing extra (no Quick question)", () => {
  assert.equal(conversationLead({ ...conv, loop_kind: "answer" }, {}), "");
  assert.equal(conversationLead({ ...conv, loop_kind: "" }, {}), "");
  const { loop_kind, ...none } = conv;
  assert.equal(conversationLead(none, {}), "");
  assert.deepEqual(leadMeta(none, {}), {});
  // The stop's own kind ("loop", "answer", a reply) never counts: only the loop's Kind line.
  assert.equal(conversationLead({ ref: "x", sig: "y", kind: "conversation" }, {}), "");
  assert.equal(conversationLead(null, {}), "");
});

test("said once: not again on a return to the same stop, nor after a reload (prefs)", () => {
  const said = markSaid({}, leadMeta(conv, {}).convLead, T);
  assert.equal(conversationLead(conv, said), "", "the same stop again");
  const reloaded = JSON.parse(JSON.stringify(said)); // prefs keep it as JSON in localStorage
  assert.equal(conversationLead(conv, reloaded), "", "after an update reload");
  // A rewritten question is a new stop (loopround.js loopKey: ref and sig).
  assert.equal(conversationLead({ ...conv, sig: "s2" }, said), "Conversation.");
  assert.equal(conversationLead({ ...conv, ref: "A@m/L-8" }, said), "Conversation.");
});

test("marks: old ones dropped, the newest kept", () => {
  const old = markSaid({}, { ref: "old", sig: "a" }, T - KEEP_MS - 1);
  const s = markSaid(old, { ref: "A@m/L-7", sig: "s1" }, T);
  assert.deepEqual(Object.keys(s), ["A@m/L-7"]);
  let many = {};
  for (let i = 0; i < 230; i++) many = markSaid(many, { ref: `r${i}`, sig: "x" }, T + i);
  assert.equal(Object.keys(many).length, 200);
  assert.ok(many.r229 && !many.r0);
});

test("the Kind travels with a loop stop (loopround.js loopEntries)", () => {
  const items = [{ ...conv, sid: "s-a", line: "Q?", since: "2026-12-07" }, { ref: "B@m/L-1", id: "L-1", agent: "B", sid: "s-b", sig: "t", line: "Q2?", loop_kind: "answer" }];
  const { entries } = loopEntries(items, { now: T });
  const a = entries.find((e) => e.sid === "s-a");
  const b = entries.find((e) => e.sid === "s-b");
  assert.equal(a.loop.loop_kind, "conversation");
  assert.equal(b.loop.loop_kind, "answer");
  const { entries: plain } = loopEntries([{ ref: "C@m/L-2", id: "L-2", agent: "C", sid: "s-c", sig: "u", line: "Q3?" }], { now: T });
  assert.equal("loop_kind" in plain[0].loop, false);
});

test("wiring: both Lightning round loop question paths carry the preface; marked when its clip sounds", () => {
  const planned = app.slice(app.indexOf("async function rapidArrivePlanned("), app.indexOf("async function rapidSayQuestion("));
  assert.match(planned, /speak\(line\.text, sid, \{ rapidText: true, \.\.\.lq, \.\.\.convLeadOf\(li\) \}\)/);
  const old = app.slice(app.indexOf("async function rapidSayQuestion("), app.indexOf("function sayKeptFirst("));
  assert.match(old, /speak\(plan\.text, sid, \{ rapidText: true, \.\.\.lq, \.\.\.convLeadOf\(li\) \}\)/);
  assert.equal((app.match(/convLeadOf\(li\)/g) || []).length, 2, "only the two Lightning round loop lines");
  const onPlay = app.slice(app.indexOf("  onPlay: (item) => {"), app.indexOf("  onDone: (item, heard) => {"));
  assert.match(onPlay, /if \(item\?\.meta\?\.convLead\) convLeadPlayed\(item\)/);
  const played = app.slice(app.indexOf("function convLeadPlayed("), app.indexOf("function convLeadPlayed(") + 700);
  assert.match(played, /prefs\.set\(CONV_PREF, convMarkSaid\(/, "marked in prefs: a reload keeps it");
  assert.match(played, /item\.opts = o/, "the preface leaves the clip once it sounded: a resume is the question alone");
  // The preface rides speak()'s existing lead (the "From earlier:" mechanism), never a separate line.
  assert.match(app, /queue\.enqueue\(text, meta\.lead && !meta\.sysVoice \? \{ \.\.\.opts, lead: meta\.lead \} : opts, meta\)/);
});
