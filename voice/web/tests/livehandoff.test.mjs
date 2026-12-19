// Pure parts of the live handoff trial (livehandoff.js). node --test web/tests/livehandoff.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { isReturnPhrase, isNextForHandoff, endsByLeaving, waitForGap, GAP_MAX_MS, openingToSay, deadAirStep, lateReply, LATE_REPLY_MS, NUDGE_MS, GIVE_UP_MS, stillReadyLine, noAnswerLine, isHolderWords, shellFollows, followItems, PROTO, openingTurnId, OPENING_TAG, historyTurnIds, shouldResume } from "../livehandoff.js";

const H = { id: "h1", to: { session_id: "s-skt", name: "Sketch to CNC" }, ret: { session_id: "s-op", name: "operator" } };

test("the return phrases, as the bridge has them", () => {
  for (const t of ["next", "Next.", "okay, next", "Next one please", "back to the operator", "Take me back to the operator.",
    "go back to operator", "That's all, next", "thanks next", "I’m done"]) assert.ok(isReturnPhrase(t), t);
  assert.ok(isReturnPhrase("back to Zest Effects", "Zest Effects"));
  for (const t of ["next week works", "what is next", "the next via goes on layer two", "operator", "back to the drawing board", "", "done with the dowels, use 0.3 mm"])
    assert.ok(!isReturnPhrase(t, "Zest Effects"), t);
});

test("only to the holder, only with the trial on, never a literal send", () => {
  assert.ok(isNextForHandoff("next", { active: H, sid: "s-skt" }));
  assert.ok(!isNextForHandoff("next", { active: H, sid: "s-op" }));
  assert.ok(!isNextForHandoff("next", { active: null, sid: "s-skt" }));
  assert.ok(!isNextForHandoff("next", { active: H, sid: "s-skt", on: false }));
  assert.ok(!isNextForHandoff("next", { active: H, sid: "s-skt", literal: true }));
  assert.ok(!isNextForHandoff("next we route the rough pass", { active: H, sid: "s-skt" }));
});

test("his own switch away ends it; the app's and the agents' do not", () => {
  assert.ok(endsByLeaving(H, "s-zest", "tap"));
  assert.ok(endsByLeaving(H, "s-op", "voice"));
  assert.ok(!endsByLeaving(H, "s-skt", "tap"));
  assert.ok(!endsByLeaving(H, "s-zest", "agent"));
  assert.ok(!endsByLeaving(H, "s-zest", "restore"));
  assert.ok(!endsByLeaving(null, "s-zest", "tap"));
  assert.ok(endsByLeaving(H, "s-zest", "skip")); // his Lightning round skip press (Dec 8)
  assert.ok(!endsByLeaving(H, "s-zest", "rapid")); // the round's own move is not his hand
});

test("a handoff switch waits for a gap, but never forever", () => {
  const now = 100000;
  assert.equal(waitForGap({ waited: 0, now, replyAt: 0 }), true); // the last line may still be on its way
  assert.equal(waitForGap({ waited: 2000, now, replyAt: 0 }), false); // quiet: go
  assert.equal(waitForGap({ waited: 2000, now, speaking: true }), true);
  assert.equal(waitForGap({ waited: 2000, now, replyAt: now - 500 }), true);
  assert.equal(waitForGap({ waited: GAP_MAX_MS, now, speaking: true }), false);
});

test("a prepared opening is said once, only on its agent", () => {
  const O = { ...H, opening: "Sketch to CNC here. Pay for the fill, or re-cut the mic area?" };
  assert.equal(openingToSay(O, "s-skt"), O.opening);
  assert.equal(openingToSay(O, "s-op"), ""); // not there yet (the gap wait)
  assert.equal(openingToSay(O, "s-skt", "h1"), ""); // said already
  assert.equal(openingToSay(H, "s-skt"), ""); // none prepared: the name and the thinking sound
  assert.equal(openingToSay(null, "s-skt"), "");
});

test("an opening the bridge gave back to the agent is not said by the page", () => {
  const O = { ...H, opening: "CoinBot here. A reserve log?", unheard: true };
  assert.equal(openingToSay(O, "s-skt"), "");
});

test("the dead-air guard: a line at NUDGE_MS, back at GIVE_UP_MS, never over speech", () => {
  const at = 1000;
  assert.equal(deadAirStep({ arrivedAt: at, now: at + 5000 }), "wait");
  assert.equal(deadAirStep({ arrivedAt: at, now: at + NUDGE_MS }), "nudge");
  assert.equal(deadAirStep({ arrivedAt: at, now: at + NUDGE_MS, busy: true }), "wait");
  assert.equal(deadAirStep({ arrivedAt: at, now: at + NUDGE_MS + 1, nudged: true }), "wait");
  assert.equal(deadAirStep({ arrivedAt: at, now: at + GIVE_UP_MS, nudged: true }), "give_up");
  assert.equal(deadAirStep({ arrivedAt: at, now: at + GIVE_UP_MS, nudged: true, busy: true }), "wait");
  assert.equal(deadAirStep({ arrivedAt: at, now: at + GIVE_UP_MS, heard: true }), "done");
  assert.equal(deadAirStep({ arrivedAt: at, now: at + GIVE_UP_MS, engaged: true }), "done");
  assert.equal(deadAirStep({ arrivedAt: 0, now: at }), "done");
  assert.equal(deadAirStep({ arrivedAt: at, now: at + 200, nudgeMs: 100, giveUpMs: 150 }), "give_up");
  assert.ok(NUDGE_MS < GIVE_UP_MS);
  assert.equal(stillReadyLine("CoinBot"), "CoinBot is still getting ready.");
  assert.equal(noAnswerLine(""), "The agent did not answer.");
});

test("the 5:49 PM case: never give up while he is engaged or the agent works", () => {
  const at = 1000;
  // He held to talk for 24 s and let go; the guard sees him engaged from the press.
  assert.equal(deadAirStep({ arrivedAt: at, now: at + GIVE_UP_MS + 14000, nudged: true, engaged: true, working: true }), "done");
  // His words still on their way (busy): wait.
  assert.equal(deadAirStep({ arrivedAt: at, now: at + GIVE_UP_MS + 1, nudged: true, busy: true }), "wait");
  // He never talked, its turn runs: one line, then he stays.
  assert.equal(deadAirStep({ arrivedAt: at, now: at + GIVE_UP_MS, nudged: true, working: true }), "working");
  assert.equal(deadAirStep({ arrivedAt: at, now: at + GIVE_UP_MS * 3, nudged: true, working: true, toldWorking: true }), "wait");
  // Idle and silent: back as before (also after it worked a while).
  assert.equal(deadAirStep({ arrivedAt: at, now: at + GIVE_UP_MS, nudged: true }), "give_up");
  assert.equal(deadAirStep({ arrivedAt: at, now: at + GIVE_UP_MS * 3, nudged: true, toldWorking: true }), "give_up");
  // Before the give-up time, working changes nothing (the nudge as before).
  assert.equal(deadAirStep({ arrivedAt: at, now: at + NUDGE_MS, working: true }), "nudge");
});

test("a late reply of the agent the guard took him from: first reply only, preface once", () => {
  const now = 5000;
  const late = { sid: "s-pb", until: now + LATE_REPLY_MS, turn: null };
  assert.deepEqual(lateReply(late, { sid: "s-pb", active: "s-dev", turn: "t1", now }), { lead: true });
  late.turn = "t1";
  assert.deepEqual(lateReply(late, { sid: "s-pb", active: "s-dev", turn: "t1", now }), { lead: false });
  assert.equal(lateReply(late, { sid: "s-pb", active: "s-dev", turn: "t2", now }), null); // a later reply: its chip
  assert.equal(lateReply(late, { sid: "s-pb", active: "s-pb", turn: "t1", now }), null); // he is on it: the normal path
  assert.equal(lateReply(late, { sid: "s-op", active: "s-dev", turn: "t1", now }), null); // another agent
  assert.equal(lateReply(late, { sid: "s-pb", active: "s-dev", turn: null, now }), null); // an app line
  assert.equal(lateReply(late, { sid: "s-pb", active: "s-dev", turn: "t1", now: now + LATE_REPLY_MS + 1 }), null);
  assert.equal(lateReply(null, { sid: "s-pb", active: "s-dev", turn: "t1", now }), null);
});

test("the holder's own words: its replies and its opening, not the app's lines", () => {
  assert.ok(isHolderWords({ sid: "s-skt", turn_id: "t1", index: 0 }, "s-skt"));
  assert.ok(isHolderWords({ sid: "s-skt", handoffOpening: true }, "s-skt"));
  assert.ok(!isHolderWords({ sid: "s-skt", system: true, agentName: true }, "s-skt")); // its name line
  assert.ok(!isHolderWords({ sid: "s-skt", sysVoice: true }, "s-skt")); // "is still getting ready"
  assert.ok(!isHolderWords({ sid: "s-op", turn_id: "t2" }, "s-skt"));
  assert.ok(!isHolderWords(null, "s-skt"));
  assert.ok(!isHolderWords({ sid: "s-skt", turn_id: "handoff-abc-coming", index: 0 }, "s-skt")); // the bridge's "is coming" line
});

// No answer, Nov 29 night: the app in the background, the shell armed for the operator.
test("the shell follows a handoff switch only while away and handed over", () => {
  const away = { hidden: true, armed: true, armedSid: "s-op", sid: "s-skt", handoff: true };
  assert.ok(shellFollows(away));
  assert.ok(!shellFollows({ ...away, hidden: false })); // in front: the page speaks itself
  assert.ok(!shellFollows({ ...away, armed: false })); // not handed over: the page speaks (or hands over itself)
  assert.ok(!shellFollows({ ...away, handoff: false })); // an ordinary switch: unchanged
  assert.ok(!shellFollows({ ...away, armedSid: "s-skt" })); // already there, nothing to say
  assert.ok(shellFollows({ ...away, armedSid: "s-skt", lines: 1 })); // there, with a line to say
  assert.ok(!shellFollows({ ...away, sid: "" }));
});

test("following, the agent's words go on, the old session's wait in its chip, app lines are dropped", () => {
  const out = followItems([
    { text: "Operator line two.", sid: "s-op", meta: { turn_id: "t1", index: 1, sid: "s-op" } },
    { text: "Sketch to CNC.", sid: "s-skt", meta: { sid: "s-skt", system: true } }, // the name line, held
    { text: "Sketch2CNC is still getting ready.", meta: { sid: "s-skt", sysVoice: true } },
    { text: "Sketch2CNC here.", meta: { turn_id: "r1", index: 0, sid: "s-skt" } },
  ], "s-skt");
  assert.deepEqual(out.carry.map((x) => x.text), ["Sketch2CNC here."]);
  assert.deepEqual(out.chip.map((x) => x.text), ["Operator line two."]);
  assert.equal(out.dropped, 2);
  assert.deepEqual(followItems(undefined, "s-skt"), { carry: [], chip: [], dropped: 0 });
});

test("a blocked agent's guard lines say so", () => {
  assert.equal(stillReadyLine("CoinBot", true), "CoinBot is waiting on a permission prompt.");
  assert.equal(noAnswerLine("CoinBot", true), "CoinBot is waiting on a permission prompt. Answer its card first.");
  assert.equal(stillReadyLine("CoinBot", false), "CoinBot is still getting ready.");
  assert.equal(PROTO, 2);
});

test("an opening's bubble and its history item share a turn id (drawn once)", () => {
  // Nov 30, 8b7079015f60: bridge livehandoff.py opening_item uses the same id.
  assert.equal(openingTurnId("8b7079015f60"), "handoff-8b7079015f60");
  assert.equal(OPENING_TAG, "live handoff");
  const ids = historyTurnIds([{ role: "assistant", text: "x", ts: "t" }, { role: "assistant", text: "y", turn_id: "handoff-h1" }, null]);
  assert.deepEqual([...ids], ["handoff-h1"]);
});

test("a handoff he left resumes only when he talks to its agent, with nothing live", () => {
  const R = { ...H, how: "switched_away" };
  assert.ok(shouldResume({ resumable: R, active: null, sid: "s-skt" }));
  assert.ok(!shouldResume({ resumable: R, active: null, sid: "s-op" }));
  assert.ok(!shouldResume({ resumable: R, active: H, sid: "s-skt" }));
  assert.ok(!shouldResume({ resumable: null, active: null, sid: "s-skt" }));
  assert.ok(!shouldResume({ resumable: R, active: null, sid: "s-skt", on: false }));
});

test("Lightning round brought him to the agent: his answer does not resume the handoff (Dec 8)", () => {
  const R = { ...H, how: "switched_away" };
  assert.ok(!shouldResume({ resumable: R, active: null, sid: "s-skt", round: true }));
  assert.ok(shouldResume({ resumable: R, active: null, sid: "s-skt", round: false }));
});
