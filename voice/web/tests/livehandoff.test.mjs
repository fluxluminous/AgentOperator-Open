// Pure parts of the live handoff trial (livehandoff.js). node --test web/tests/livehandoff.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { isReturnPhrase, isNextForHandoff, endsByLeaving, waitForGap, GAP_MAX_MS, openingToSay, deadAirStep, NUDGE_MS, GIVE_UP_MS, stillReadyLine, noAnswerLine, isHolderWords, shellFollows, followItems, PROTO, openingTurnId, OPENING_TAG, historyTurnIds, shouldResume } from "../livehandoff.js";

const H = { id: "h1", to: { session_id: "s-des", name: "Design Bot" }, ret: { session_id: "s-op", name: "operator" } };

test("the return phrases, as the bridge has them", () => {
  for (const t of ["next", "Next.", "okay, next", "Next one please", "back to the operator", "Take me back to the operator.",
    "go back to operator", "That's all, next", "thanks next", "I’m done"]) assert.ok(isReturnPhrase(t), t);
  assert.ok(isReturnPhrase("back to Bake Headquarters", "Bake Headquarters"));
  for (const t of ["next week works", "what is next", "the next logo goes on page two", "operator", "back to the first draft", "", "done with the logo, use teal"])
    assert.ok(!isReturnPhrase(t, "Bake Headquarters"), t);
});

test("only to the holder, only with the trial on, never a literal send", () => {
  assert.ok(isNextForHandoff("next", { active: H, sid: "s-des" }));
  assert.ok(!isNextForHandoff("next", { active: H, sid: "s-op" }));
  assert.ok(!isNextForHandoff("next", { active: null, sid: "s-des" }));
  assert.ok(!isNextForHandoff("next", { active: H, sid: "s-des", on: false }));
  assert.ok(!isNextForHandoff("next", { active: H, sid: "s-des", literal: true }));
  assert.ok(!isNextForHandoff("next we pick the font", { active: H, sid: "s-des" }));
});

test("his own switch away ends it; the app's and the agents' do not", () => {
  assert.ok(endsByLeaving(H, "s-bh", "tap"));
  assert.ok(endsByLeaving(H, "s-op", "voice"));
  assert.ok(!endsByLeaving(H, "s-des", "tap"));
  assert.ok(!endsByLeaving(H, "s-bh", "agent"));
  assert.ok(!endsByLeaving(H, "s-bh", "restore"));
  assert.ok(!endsByLeaving(null, "s-bh", "tap"));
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
  const O = { ...H, opening: "Design Bot here. Map on the cover, or the meetup photo?" };
  assert.equal(openingToSay(O, "s-des"), O.opening);
  assert.equal(openingToSay(O, "s-op"), ""); // not there yet (the gap wait)
  assert.equal(openingToSay(O, "s-des", "h1"), ""); // said already
  assert.equal(openingToSay(H, "s-des"), ""); // none prepared: the name and the thinking sound
  assert.equal(openingToSay(null, "s-des"), "");
});

test("an opening the bridge gave back to the agent is not said by the page", () => {
  const O = { ...H, opening: "MabelBot here. A tray list for the rye?", unheard: true };
  assert.equal(openingToSay(O, "s-des"), "");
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
  assert.equal(stillReadyLine("MabelBot"), "MabelBot is still getting ready.");
  assert.equal(noAnswerLine(""), "The agent did not answer.");
});

test("the holder's own words: its replies and its opening, not the app's lines", () => {
  assert.ok(isHolderWords({ sid: "s-des", turn_id: "t1", index: 0 }, "s-des"));
  assert.ok(isHolderWords({ sid: "s-des", handoffOpening: true }, "s-des"));
  assert.ok(!isHolderWords({ sid: "s-des", system: true, agentName: true }, "s-des")); // its name line
  assert.ok(!isHolderWords({ sid: "s-des", sysVoice: true }, "s-des")); // "is still getting ready"
  assert.ok(!isHolderWords({ sid: "s-op", turn_id: "t2" }, "s-des"));
  assert.ok(!isHolderWords(null, "s-des"));
});

// No answer: the app in the background, the shell armed for the operator.
test("the shell follows a handoff switch only while away and handed over", () => {
  const away = { hidden: true, armed: true, armedSid: "s-op", sid: "s-des", handoff: true };
  assert.ok(shellFollows(away));
  assert.ok(!shellFollows({ ...away, hidden: false })); // in front: the page speaks itself
  assert.ok(!shellFollows({ ...away, armed: false })); // not handed over: the page speaks (or hands over itself)
  assert.ok(!shellFollows({ ...away, handoff: false })); // an ordinary switch: unchanged
  assert.ok(!shellFollows({ ...away, armedSid: "s-des" })); // already there, nothing to say
  assert.ok(shellFollows({ ...away, armedSid: "s-des", lines: 1 })); // there, with a line to say
  assert.ok(!shellFollows({ ...away, sid: "" }));
});

test("following, the agent's words go on, the old session's wait in its chip, app lines are dropped", () => {
  const out = followItems([
    { text: "Operator line two.", sid: "s-op", meta: { turn_id: "t1", index: 1, sid: "s-op" } },
    { text: "Design Bot.", sid: "s-des", meta: { sid: "s-des", system: true } }, // the name line, held
    { text: "DesignBot is still getting ready.", meta: { sid: "s-des", sysVoice: true } },
    { text: "DesignBot here.", meta: { turn_id: "r1", index: 0, sid: "s-des" } },
  ], "s-des");
  assert.deepEqual(out.carry.map((x) => x.text), ["DesignBot here."]);
  assert.deepEqual(out.chip.map((x) => x.text), ["Operator line two."]);
  assert.equal(out.dropped, 2);
  assert.deepEqual(followItems(undefined, "s-des"), { carry: [], chip: [], dropped: 0 });
});

test("a blocked agent's guard lines say so", () => {
  assert.equal(stillReadyLine("MabelBot", true), "MabelBot is waiting on a permission prompt.");
  assert.equal(noAnswerLine("MabelBot", true), "MabelBot is waiting on a permission prompt. Answer its card first.");
  assert.equal(stillReadyLine("MabelBot", false), "MabelBot is still getting ready.");
  assert.equal(PROTO, 2);
});

test("an opening's bubble and its history item share a turn id (drawn once)", () => {
  // The bridge livehandoff.py opening_item uses the same id.
  assert.equal(openingTurnId("a1b2c3d4e5f6"), "handoff-a1b2c3d4e5f6");
  assert.equal(OPENING_TAG, "live handoff");
  const ids = historyTurnIds([{ role: "assistant", text: "x", ts: "t" }, { role: "assistant", text: "y", turn_id: "handoff-h1" }, null]);
  assert.deepEqual([...ids], ["handoff-h1"]);
});

test("a handoff he left resumes only when he talks to its agent, with nothing live", () => {
  const R = { ...H, how: "switched_away" };
  assert.ok(shouldResume({ resumable: R, active: null, sid: "s-des" }));
  assert.ok(!shouldResume({ resumable: R, active: null, sid: "s-op" }));
  assert.ok(!shouldResume({ resumable: R, active: H, sid: "s-des" }));
  assert.ok(!shouldResume({ resumable: null, active: null, sid: "s-des" }));
  assert.ok(!shouldResume({ resumable: R, active: null, sid: "s-des", on: false }));
});
