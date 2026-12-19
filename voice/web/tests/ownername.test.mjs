// The owner's name comes from configuration (the userName setting), never from code (mirror scrub,
// Dec 12, 2026). Every runtime caller in app.js passes userName(); these tests prove the configured
// name ("Casey" here) flows into each text and each third-person test, and that the neutral
// default changes nothing but the name.
import test from "node:test";
import assert from "node:assert/strict";
import { liveNote } from "../liveround.js";
import { loopNote } from "../loopround.js";
import { presentedText } from "../presented.js";
import { disregardText } from "../wrongagent.js";
import { dismissText, laterText } from "../loopdismiss.js";
import { loopText, answerBody } from "../listround.js";
import { asksHim, replyKind, roundAck } from "../replykind.js";
import { pickUnheard, ackReceipt } from "../unheard.js";
import { createAgentRound, classify } from "../agentround.js";
import { ackVerdict } from "../owedanswers.js";
import { queueKind } from "../rapidfire.js";

const AT = new Date(2026, 11, 12, 9, 5).getTime();
// The text under the default name, with the default name swapped for the configured one, is the
// text under the configured name: the name is the only thing that varies.
const sameButName = (dflt, casey) => {
  assert.ok(casey.includes("Casey"), casey);
  assert.ok(dflt.includes("the owner"), dflt);
  assert.equal(dflt.replaceAll("the owner", "Casey"), casey);
};

test("agent notes carry the configured name", () => {
  sameButName(liveNote({ opening: "Ship it?", id: "L-3" }), liveNote({ name: "Casey", opening: "Ship it?", id: "L-3" }));
  for (const how of ["at", "reply", "shown"])
    sameButName(loopNote({ id: "L-4", line: "Order the boards?", how }), loopNote({ id: "L-4", line: "Order the boards?", how, name: "Casey" }));
  for (const kind of ["loop", "ask", "line"]) {
    const p = { kind, id: "L-5", text: "Order the boards?", at: AT };
    sameButName(presentedText(p, "yes", { now: AT }), presentedText(p, "yes", { name: "Casey", now: AT }));
  }
  sameButName(disregardText({ words: "hi", at: AT, rightName: "CoinBot" }), disregardText({ words: "hi", name: "Casey", at: AT, rightName: "CoinBot" }));
  sameButName(dismissText("L-6", undefined, AT), dismissText("L-6", "Casey", AT));
  sameButName(laterText("L-7", undefined, AT, AT + 86400000), laterText("L-7", "Casey", AT, AT + 86400000));
  const item = { id: "loop:fitbot@redmac/L-8", line: "Walk today?", loop: { agent: "fitbot", id: "L-8" } };
  sameButName(loopText(item, "yes"), loopText(item, "yes", "Casey"));
  sameButName(answerBody("todos", item, { decision: "answer", arg: "yes" }).text, answerBody("todos", item, { decision: "answer", arg: "yes" }, { name: "Casey" }).text);
});

test("the exact dismiss and later lines under the configured name", () => {
  assert.equal(dismissText("L-6", "Casey", AT), "[loop L-6] No longer relevant (Casey, 9:05 AM). Close this loop, or correct who it waits on. Then recheck every other loop of yours that waits on Casey: close what is done, delegated or answered, and put a Deferred until date on what is parked.");
  assert.match(laterText("L-7", "Casey", AT, AT), /\(Casey, 9:05 AM\).*the reason "Casey said later"/);
});

test("a question about him in the third person is not a question to him, by the configured name", () => {
  const t = ["Done.", "Should I tell Casey?"];
  assert.equal(asksHim(t, "Casey"), false);
  assert.equal(asksHim(t, ""), true, "no name configured: only the name is not recognized");
  assert.equal(asksHim(["Done.", "Should I tell him?"], ""), false, "'him' still counts with no name");
  assert.equal(replyKind({ texts: t, name: "Casey" }).kind, replyKind({ texts: ["Done.", "Should I tell him?"] }).kind);
  assert.equal(roundAck({ texts: ["Got it. Want me to tell Casey?"], name: "Casey" }).ack, roundAck({ texts: ["Got it. Want me to tell him?"] }).ack);
  assert.equal(classify(t, { name: "Casey" }), "news");
  assert.equal(classify(t, {}), "followup");
  assert.equal(queueKind(t, null, "Casey"), queueKind(["Done.", "Should I tell him?"], null, ""));
  assert.equal(ackVerdict({ texts: ["Ok, tell Casey?"], declared: "ack", name: "Casey" }).verdict, "silent");
  assert.equal(ackVerdict({ texts: ["Ok, tell Casey?"], declared: "ack" }).verdict, "overridden");
});

test("caught-up replies (unheard.js) use the configured name", () => {
  const now = 1_000_000;
  const row = { turn_id: "a1", ts: now - 60, heard: 0, sentences: 2, origin: "agent", texts: ["Done.", "Should I tell Casey?"] };
  assert.equal(ackReceipt(row, "Casey"), true, "about him: a short guessed ack, kept silent");
  assert.equal(ackReceipt(row), false, "no name: read as a question to him");
  assert.deepEqual(pickUnheard([row], { now, name: "Casey" }).map((x) => x.turn_id), []);
  assert.deepEqual(pickUnheard([row], { now }).map((x) => x.turn_id), ["a1"]);
});

test("the agent round's owed answers use the configured name", () => {
  const counts = (name) => {
    let f = null;
    const r = createAgentRound({ log: (ev, x) => { if (ev === "agent-round-start") f = x; }, ...(name ? { name: () => name } : {}) });
    r.start({ sid: "s1", agent: "CoinBot", owed: [{ turn: "t1", texts: ["Done.", "Should I tell Casey?"], at: 1 }] });
    return { owed: f.owed, news: f.news || 0 };
  };
  assert.deepEqual(counts("Casey"), { owed: 0, news: 1 });
  assert.deepEqual(counts(""), { owed: 1, news: 0 });
});
