// bareack_1216.test.mjs: a bare acknowledgement is silent only when he is about to be moved to another
// agent, and it never rings the Flow bell (Dec 16, H-024, H-068).
import test from "node:test";
import assert from "node:assert/strict";
import { ackMovePending, bareAck } from "../acksilent.js";

test("about to be moved: a Lightning round, or Flow with another agent ready; never in One", () => {
  assert.equal(ackMovePending({ round: true }), true);
  assert.equal(ackMovePending({ round: true, agentRound: true }), false); // the round for one agent moves him nowhere
  assert.equal(ackMovePending({ flow: true, face: "flow", othersReady: true }), true);
  assert.equal(ackMovePending({ flow: true, face: "flow", othersReady: false }), false);
  assert.equal(ackMovePending({ flow: true, face: "one", othersReady: true }), false);
  assert.equal(ackMovePending({}), false);
});

test("bare: declared [ack], one sentence, five words or fewer, no question", () => {
  assert.equal(bareAck({ texts: ["Got it."], declared: "ack" }), true);
  assert.equal(bareAck({ texts: ["Okay, done."], declared: "ack" }), true);
  assert.equal(bareAck({ texts: ["Got it."], declared: null }), false); // not declared: the bell's usual rule
  assert.equal(bareAck({ texts: ["Got it.", "Your question is still open."], declared: "ack" }), false);
  assert.equal(bareAck({ texts: ["Got it, shall I send it now?"], declared: "ack" }), false);
  assert.equal(bareAck({ texts: ["Noted, I will update all six files."], declared: "ack" }), false);
});
