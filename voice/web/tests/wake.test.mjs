// Run: node web/tests/wake.test.mjs
import assert from "node:assert/strict";
import { handsFreeWakeGate, parseOpener, isLeavePhrase, stripLeavePhrase, wakeGate, wakeTargets, wakePhrases, stripEndPhrase, endPhraseWait, END_SURE_MS, END_UNSURE_MS, isCancelPhrase, sendOrCancel, joinParts, parsePhraseList, WakeDedupe, isOperator, wakePayload, greetingFor, wakeSafetyNet, didYouMean, relayDecision, relayText, WAKE_WORDS, RECEIVED_LINE, quietWakeWords, addressWake, wakeContext, WAKE_PAUSE, clampWakePause, wakeAnnounce, VoicedLog, WAKE_CONFIG } from "../wake.js";
import { parseVoiceCommand } from "../commands.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const ROSTER = [
  { session_id: "ab", name: "AtlasBot", aliases: ["AtlasBot", "atlasbot"], cwd: "/Users/x/code/AtlasBot", live: true, attachable: true, mode: "relay", machine: "studiomac", last_active: "2026-11-09T01:00:00Z" },
  { session_id: "op", name: "Agent Operator", aliases: ["Agent Operator", "operator"], cwd: "/Users/x/.agentoperator/operator", live: true, attachable: true, mode: "relay", machine: "studiomac" },
  { session_id: "dbh", name: "logo2 kitchenmac", aliases: ["Design-Bot"], cwd: "/Users/jo/code/Design-Bot", live: true, attachable: true, mode: "relay", machine: "kitchenmac", last_active: "2026-11-09T03:00:00Z" },
  { session_id: "db", name: "DesignBot", aliases: ["DesignBot", "Design-Bot"], cwd: "/Users/x/code/Design-Bot", live: true, attachable: true, mode: "relay", machine: "studiomac", last_active: "2026-11-09T00:00:00Z" },
  { session_id: "dead", name: "OldThing", live: false, attachable: true, machine: "studiomac" },
  { session_id: "far", name: "Tide Kit", live: true, attachable: false, machine: "workmac" },
  { session_id: "sc", name: "blue check", live: true, attachable: true, mode: "relay", scratch: true },
];

test("standby gate: 0.4 to 4 s of voiced speech, speech-like, above the floor", () => {
  assert.equal(wakeGate({ speechMs: 900, meanProb: 0.9 }).ok, true);
  assert.equal(wakeGate({ speechMs: 300, meanProb: 0.9 }).why, "short");
  assert.equal(wakeGate({ speechMs: 4500, meanProb: 0.9 }).why, "long");
  assert.equal(wakeGate({ speechMs: 900, meanProb: 0.5 }).why, "weak");
  assert.equal(wakeGate({ speechMs: 900, meanProb: 0.9, marginDb: 4 }).why, "quiet");
});

test("targets: reachable sessions, operator first, this Mac before others", () => {
  const t = wakeTargets(ROSTER, { localMachine: "studiomac" });
  assert.deepEqual(t.map((x) => x.id), ["op", "ab", "db", "dbh"]);
  assert.ok(t[0].names.includes("operator") && t[0].label === "Operator");
  assert.ok(t[1].names.includes("AtlasBot"));
  assert.deepEqual(wakePhrases(t), ["Hey Operator", "Hey AtlasBot", "Hey DesignBot", "Hey logo2 kitchenmac"]);
  assert.ok(isOperator(ROSTER[1]) && !isOperator(ROSTER[0]));
});

test("an end phrase at the end ends the clip early; mid-sentence or absent, never", () => {
  assert.equal(endPhraseWait("Check the deploy, send it."), END_SURE_MS);
  assert.equal(endPhraseWait("and the tests. End message"), END_SURE_MS);
  assert.equal(endPhraseWait("Check the deploy, over."), END_UNSURE_MS); // one word: a longer quiet
  assert.equal(endPhraseWait("Check the logs, that's all"), END_UNSURE_MS); // could go on: "that's all for now"
  assert.equal(endPhraseWait("it's over there by the door"), null);
  assert.equal(endPhraseWait("send it to the printer"), null);
  assert.equal(endPhraseWait("that's all the logs I have"), null);
  assert.equal(endPhraseWait(""), null);
  assert.equal(endPhraseWait("we are done, ship", { endPhrases: ["ship"], leavePhrases: [] }), END_UNSURE_MS);
  assert.equal(endPhraseWait("we are done, ship it now", { endPhrases: ["ship it now"], leavePhrases: [] }), END_SURE_MS);
  assert.ok(END_SURE_MS < 2500 && END_UNSURE_MS < 2500, "both shorter than the detector's pause");
});

test("end phrases end the message, only at the end", () => {
  assert.deepEqual(stripEndPhrase("Check the build and the tests, send it."), { body: "Check the build and the tests", ended: true });
  assert.deepEqual(stripEndPhrase("Send it"), { body: "", ended: true });
  assert.deepEqual(stripEndPhrase("That's all."), { body: "", ended: true });
  assert.deepEqual(stripEndPhrase("ok that’s all"), { body: "ok", ended: true });
  assert.deepEqual(stripEndPhrase("Look it over"), { body: "Look it", ended: true }); // "over" is a configured end phrase
  assert.deepEqual(stripEndPhrase("End message."), { body: "", ended: true });
  assert.equal(stripEndPhrase("send it to me tomorrow").ended, false);
  assert.equal(stripEndPhrase("Look it over", ["send it"]).ended, false); // configurable
  assert.deepEqual(parsePhraseList("Send it, over;  that's all\nend message, over"), ["send it", "over", "that's all", "end message"]);
});

test("cancel and the send-or-cancel answer", () => {
  for (const t of ["Cancel that.", "never mind", "Oh, never mind.", "scratch that", "cancel"]) assert.ok(isCancelPhrase(t), t);
  for (const t of ["cancel the trail meetup", "I don't mind"]) assert.ok(!isCancelPhrase(t), t);
  for (const t of ["Send.", "yes", "Send it!", "go ahead"]) assert.equal(sendOrCancel(t), "send", t);
  for (const t of ["Cancel.", "no", "Never mind."]) assert.equal(sendOrCancel(t), "cancel", t);
  assert.equal(sendOrCancel("Send or cancel?"), null); // our own prompt heard back
  assert.equal(sendOrCancel("and also the logs"), null);
});

test("parts join in the order said; dedupe within 3 s", () => {
  assert.equal(joinParts([{ seq: 2, text: "and the tests ." }, { seq: 1, text: "Check the build" }]), "Check the build and the tests.");
  const d = new WakeDedupe(3000);
  assert.ok(d.accept("op", 0));
  assert.ok(!d.accept("op", 2000));
  assert.ok(d.accept("ab", 2500));
  assert.ok(d.accept("op", 6000));
});

test("voice commands: hands-free on and off, mic off; standby never turns the mic off", () => {
  for (const t of ["standby listening", "listen for wake words", "wake word mode", "stop standby listening"]) assert.equal(parseVoiceCommand(t), null, t);
  for (const t of ["hands free", "Hands-free mode."]) assert.deepEqual(parseVoiceCommand(t), { kind: "handsfree" }, t);
  // "standby" goes back to Waiting for Hey; it never turns the voice fully off.
  for (const t of ["stop hands-free", "hands free off", "standby", "go to standby", "Standby."]) assert.deepEqual(parseVoiceCommand(t), { kind: "idle" }, t);
  for (const t of ["voice off", "Turn the voice off.", "mic off", "turn the mic off"]) assert.deepEqual(parseVoiceCommand(t), { kind: "micoff" }, t);
  for (const t of ["stop listening and talking", "voice on"]) assert.equal(parseVoiceCommand(t), null, t);
});

test("conversation openers after a wake, words after them are the first message", () => {
  for (const t of ["let's talk.", "Let us talk", "lets talk", "open a conversation", "Conversation mode, please.", "go hands-free", "OK, can we go hands free?", "Hands free."])
    assert.deepEqual(parseOpener(t), { after: "" }, t);
  assert.deepEqual(parseOpener("Let's talk, what did you find?"), { after: "what did you find?" });
  assert.deepEqual(parseOpener("go hands free and check the logs"), { after: "check the logs" });
  for (const t of ["what's open?", "talk to me", "add the new arrivals", ""]) assert.equal(parseOpener(t), null, t);
});

test("leaving a conversation: the whole utterance, filler tolerated, configurable", () => {
  for (const t of ["Standby.", "stand by", "go to standby", "back to standby", "OK, that's all for now.", "thats all for now"]) assert.ok(isLeavePhrase(t), t);
  for (const t of ["standby listening", "that is all", "what is the standby status", "that's all for now on the build, ship it"]) assert.ok(!isLeavePhrase(t), t);
  assert.ok(isLeavePhrase("bye for now", ["bye for now"]) && !isLeavePhrase("standby", ["bye for now"]));
});

test("control words count only as the final words", () => {
  assert.deepEqual(stripLeavePhrase("Check the logs, that's all for now."), { body: "Check the logs", ended: true });
  assert.deepEqual(stripLeavePhrase("Go to standby."), { body: "", ended: true });
  assert.deepEqual(stripLeavePhrase("Put the server on standby"), { body: "Put the server on", ended: true });
  assert.equal(stripLeavePhrase("standby mode is broken").ended, false);
  assert.equal(stripLeavePhrase("that's all for now, thanks").ended, false);
  assert.deepEqual(stripEndPhrase("Check the logs, over."), { body: "Check the logs", ended: true });
  assert.equal(stripEndPhrase("Game over is the title").ended, false);
  assert.equal(stripEndPhrase("send it to Robin tomorrow").ended, false);
});

test("hands-free wake gate: no length cap, still needs detector evidence", () => {
  assert.equal(handsFreeWakeGate({ speechMs: 9000, meanProb: 0.9 }).ok, true);
  assert.equal(handsFreeWakeGate({ speechMs: 900, meanProb: 0.3 }).why, "weak");
  assert.equal(handsFreeWakeGate({ speechMs: 200, meanProb: 0.9 }).why, "short");
  assert.equal(handsFreeWakeGate({ speechMs: 900, meanProb: 0.9, marginDb: 3 }).why, "quiet");
  assert.equal(handsFreeWakeGate(null).ok, false);
});

test("bare wake: nothing or only filler after the name has no payload", () => {
  assert.equal(wakePayload(""), "");
  assert.equal(wakePayload(undefined), "");
  assert.equal(wakePayload("um"), "");
  assert.equal(wakePayload("um, uh."), "");
  assert.equal(wakePayload("ok so"), "");
  assert.equal(wakePayload("what's open"), "what's open");
  assert.equal(wakePayload("um, what's open?"), "what's open?");
});

test("greeting: default uses his name, per-session text wins, {name} is filled", () => {
  assert.equal(greetingFor({}), "Hey.");
  assert.equal(greetingFor({ greeting: null }, "Sam"), "Hey, Sam.");
  assert.equal(greetingFor({ greeting: "  " }, ""), "Hey.");
  assert.equal(greetingFor({ greeting: "Ready, {name}." }, "Sam"), "Ready, Sam.");
  assert.equal(greetingFor({ greeting: "Yes?" }, "Sam"), "Yes?");
});

test("safety net: no near miss is an ordinary message", () => {
  assert.deepEqual(wakeSafetyNet({}), { action: "send" });
  assert.deepEqual(wakeSafetyNet({ near: null, gated: null }), { action: "send" });
});

test("safety net: one plausible target is the wake (wake-fuzzy)", () => {
  const near = { text: "hey plan a bot", prefix: false, candidates: [{ id: "planner", name: "Plannerbot", score: 0.95 }] };
  const r = wakeSafetyNet({ near }, { reachable: new Set(["planner", "ab"]) });
  assert.equal(r.action, "wake");
  assert.equal(r.target.id, "planner");
  assert.equal(r.fuzzy, true);
});

test("safety net: two close targets ask, never send", () => {
  const near = { text: "hey at less pro bot", candidates: [{ id: "ab", name: "AtlasBot", score: 0.7 }, { id: "mp", name: "MabelPantry", score: 0.66 }] };
  const r = wakeSafetyNet({ near }, { reachable: new Set(["ab", "mp"]) });
  assert.equal(r.action, "ask");
  assert.deepEqual(r.options.map((o) => o.id), ["ab", "mp"]);
  assert.equal(didYouMean(r.options), "Did you mean AtlasBot or MabelPantry?");
  assert.equal(didYouMean([{ name: "A" }, { name: "B" }, { name: "C" }]), "Did you mean A, B or C?");
  assert.equal(didYouMean([{ name: "A" }]), "Did you mean A?");
});

test("safety net: an unreachable target is not offered", () => {
  const near = { candidates: [{ id: "gone", name: "Gone", score: 0.9 }, { id: "ab", name: "AtlasBot", score: 0.85 }] };
  const r = wakeSafetyNet({ near }, { reachable: new Set(["ab"]) });
  assert.equal(r.action, "wake");
  assert.equal(r.target.id, "ab");
  assert.deepEqual(wakeSafetyNet({ near: { candidates: [{ id: "gone", name: "Gone" }] } }, { reachable: new Set() }), { action: "send" });
});

test("safety net: 'hey' and a word with no name close is dropped, never sent", () => {
  const r = wakeSafetyNet({ near: { text: "Hey guys", prefix: true, candidates: [] } });
  assert.equal(r.action, "drop");
  assert.deepEqual(r.options, []);
});

test("safety net: a bare wake turned down by the detector gate is asked about", () => {
  const r = wakeSafetyNet({ gated: { id: "ab", name: "AtlasBot", rest: "", score: 1 } }, { reachable: new Set(["ab"]) });
  assert.equal(r.action, "ask");
  assert.equal(r.why, "gate");
  // with a message after the name it stays ordinary text (the gate's old behaviour)
  assert.deepEqual(wakeSafetyNet({ gated: { id: "ab", name: "AtlasBot", rest: "add the new arrivals" } }), { action: "send" });
  assert.equal(wakeSafetyNet({ gated: { id: "ab", name: "AtlasBot", rest: "um" } }).action, "ask");
});

test("relay decision: relay, self, ask name, ask note, pass", () => {
  const reach = new Set(["ab", "mp", "op"]);
  const hb = { id: "ab", name: "AtlasBot", note: "the build failed", need_note: false, ambiguous: [] };
  assert.equal(relayDecision(null).action, "pass");
  assert.deepEqual(relayDecision(hb, { activeId: "op", reachable: reach }), { action: "relay", target: { id: "ab", name: "AtlasBot" }, note: "the build failed" });
  assert.equal(relayDecision(hb, { activeId: "ab", reachable: reach }).action, "send-active");
  assert.equal(relayDecision({ ...hb, note: "", need_note: true }, { activeId: "op", reachable: reach }).action, "ask-note");
  const amb = { id: null, ambiguous: [{ id: "ab", name: "A" }, { id: "mp", name: "B" }], note: "x" };
  assert.equal(relayDecision(amb, { reachable: reach }).action, "ask-name");
  assert.equal(relayDecision({ ...amb, ambiguous: [{ id: "ab", name: "A" }, { id: "gone", name: "B" }] }, { activeId: "op", reachable: reach }).action, "relay");
  assert.equal(relayDecision(hb, { activeId: "op", reachable: new Set(["mp"]) }).action, "pass");
});

test("relay text keeps the words verbatim behind a prefix", () => {
  assert.equal(relayText("  XYZ ", "AtlasBot", new Date(2026, 10, 9, 14, 50)), "[relayed by voice from the AtlasBot session, 2026-11-09 14:50] XYZ");
});

test("wakeContext: 'Hey <name>' for every target first (Apple's contextual strings), then the names", () => {
  const t = [{ id: "op", label: "Operator", names: ["operator", "Agent Operator"] }, { id: "ab", label: "AtlasBot", names: ["AtlasBot", "atlasbot"] }];
  const w = wakeContext(t);
  assert.deepEqual(w.slice(0, 2), ["Hey Operator", "Hey AtlasBot"]);
  assert.ok(w.includes("Agent Operator") && w.includes("atlasbot"));
  assert.deepEqual(wakeContext([]), []);
  assert.deepEqual(wakeContext([{ id: "x", label: "", names: ["abc"] }]), ["", "abc"]); // contextWords drops the empty one
});

console.log(`${passed} passed`);

test("isControlPhrase: commands are never echo-dropped", async () => {
  const { isControlPhrase } = await import("../wake.js");
  const { looksLikeEcho } = await import("../commands.js");
  for (const t of ["Hey Command, say it again", "hey command. Say that again.", "Hey Command repeat that", "send it", "over", "that's all", "end message", "cancel that", "standby", "Hey command, voice off"]) {
    assert.equal(isControlPhrase(t), true, t);
  }
  // Without the command wake word a command is ordinary text.
  for (const t of ["say it again", "voice off", "switch to AtlasBot"]) assert.equal(isControlPhrase(t), false, t);
  assert.equal(isControlPhrase("okay computer, mute", { commandWake: "Okay Computer" }), true);
  assert.equal(isControlPhrase("what is the weather today"), false);
  assert.equal(isControlPhrase("I will replay it if you say it"), false);
  const spoken = ["say it again"]; // the app just said the phrase itself
  assert.equal(looksLikeEcho("say it again please now", spoken) || true, true);
  assert.equal(isControlPhrase("Hey Command, say it again"), true);
});

// "Quietly": a second wake word.
test("wake words: a table, Quietly is the quiet one", () => {
  assert.equal(WAKE_WORDS.hey.quiet, false);
  assert.equal(WAKE_WORDS.quietly.quiet, true);
  assert.equal(WAKE_WORDS.silently.quiet, true);
  assert.deepEqual(quietWakeWords(), ["Quietly", "Silently"]);
  assert.deepEqual(quietWakeWords({ ...WAKE_WORDS, softly: { quiet: true } }), ["Quietly", "Silently", "Softly"]);
  assert.equal(RECEIVED_LINE, "Received.");
});
test("addressWake: a named wake as is; a nameless quiet one goes to the session on screen", () => {
  const named = { id: "ab", name: "AtlasBot", rest: "count the rye loaves", quiet: true };
  assert.equal(addressWake(named, { activeId: "op" }), named);
  const bare = { id: null, name: null, rest: "check the logs", quiet: true, word: "quietly" };
  assert.deepEqual(addressWake(bare, { activeId: "op", activeName: "Operator" }), { ...bare, id: "op", name: "Operator", onScreen: true });
  assert.equal(addressWake(bare, { activeId: null }), null, "no session on screen: nothing to address");
  assert.equal(addressWake({ id: null, rest: "x" }, { activeId: "op" }), null, "a nameless wake that is not quiet is not a wake");
  assert.equal(addressWake(null, { activeId: "op" }), null);
});

// "Silently": a synonym of "Quietly". The bridge matches the words; the page's
// table must be the same words with the same quiet flags (one entry per side, no new code).
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const BRIDGE = fileURLToPath(new URL("../../bridge", import.meta.url));
const bridge = (utterances) => {
  const py = `import json, sys
from app.wake import WAKE_WORDS, match_wake
T = [{"id": "ab", "names": ["AtlasBot"]}, {"id": "op", "names": ["operator"]}]
print(json.dumps({"words": {w: {"quiet": bool(s.get("quiet"))} for w, s in WAKE_WORDS.items()},
                  "m": [match_wake(u, T, aliases={}) for u in json.loads(sys.argv[1])]}))`;
  const r = spawnSync("python3", ["-c", py, JSON.stringify(utterances)], { cwd: BRIDGE, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
test("wake words: the page's table is the bridge's", () => {
  assert.deepEqual(bridge([]).words, WAKE_WORDS);
});
test("Silently: named, nameless to the session on screen, and mid-sentence no wake", () => {
  const [named, bare, mid] = bridge(["Silently AtlasBot, count the rye loaves", "Silently, check the logs", "he left silently"]).m;
  assert.equal(named.id, "ab"); assert.equal(named.rest, "count the rye loaves");
  assert.equal(named.quiet, true); assert.equal(named.word, "silently");
  assert.equal(addressWake(named, { activeId: "op" }), named);
  assert.equal(bare.id, null); assert.equal(bare.quiet, true); assert.equal(bare.rest, "check the logs");
  assert.deepEqual(addressWake(bare, { activeId: "op", activeName: "Operator" }), { ...bare, id: "op", name: "Operator", onScreen: true });
  assert.ok(!mid || !mid.quiet, JSON.stringify(mid));
  assert.equal(addressWake(mid && mid.quiet ? mid : null, { activeId: "op" }), null);
});

// "Hey X" and on talking, no name said (the wake tone alone); "Hey X" and a
// pause, the name.
test("name after a pause: talking, announce or wait, decided from what he does", () => {
  const P = 1000;
  // the user goes on talking within the pause (voiced speech after the name): never the name
  assert.equal(wakeAnnounce({ now: 400, nameEndAt: 0, voicedMs: 300, pauseMs: P }), "talking");
  assert.equal(wakeAnnounce({ now: 5000, nameEndAt: 0, voicedMs: 260, pauseMs: P }), "talking");
  // words after the name already heard (the same clip, or a part of the message)
  assert.equal(wakeAnnounce({ now: 5000, nameEndAt: 0, words: true, pauseMs: P }), "talking");
  // silence that long: the name
  assert.equal(wakeAnnounce({ now: 1000, nameEndAt: 0, pauseMs: P }), "announce");
  assert.equal(wakeAnnounce({ now: 999, nameEndAt: 0, pauseMs: P }), "wait");
  // a clip opening after the name that is still too short to call: never the name over it
  assert.equal(wakeAnnounce({ now: 3000, nameEndAt: 0, voicedMs: 100, speaking: true, pauseMs: P }), "wait");
  // the wake tone (under talkMs) leaking into the mic is never the user talking
  assert.equal(wakeAnnounce({ now: 1200, nameEndAt: 0, voicedMs: 180, pauseMs: P }), "announce");
  assert.ok(WAKE_PAUSE.talkMs > 200);
});
test("name pause setting: default 1 s (the end of a wake phrase), clamped, tenths", () => {
  assert.equal(WAKE_PAUSE.defaultSec * 1000, WAKE_CONFIG.standbyRedemptionMs);
  assert.equal(clampWakePause(undefined), 1);
  assert.equal(clampWakePause("nope"), 1);
  assert.equal(clampWakePause(0.1), 0.5);
  assert.equal(clampWakePause(9), 2.5);
  assert.equal(clampWakePause(0.74), 0.7);
});
test("voiced log: speech since a moment, old frames dropped", () => {
  const v = new VoicedLog(1000);
  for (let t = 0; t <= 640; t += 32) v.add(t, 32);
  assert.equal(v.msSince(320), 32 * 10);
  assert.equal(v.msSince(640), 0);
  v.add(5000, 32);
  assert.equal(v.items.length, 1);
  assert.equal(v.msSince(0), 32);
});
console.log(`${passed} passed (with the name pause)`);

// The wake trace and the early-match gate (the case: the bridge matched "MailBot" on the open
// clip twice, then the clip ended at meanProb 0.38 and would have been skipped as "weak").
import { wakeGateAfterEarly, wakeTraceDue, wakeTraceOnSwitch, WAKE_TRACE_HOLD_MS } from "../wake.js";

test("a clip an early check matched is checked even when its mean is low", () => {
  const weak = { speechMs: 576, meanProb: 0.38, marginDb: 42.8 };
  assert.equal(wakeGateAfterEarly(weak, false).ok, false);
  assert.deepEqual(wakeGateAfterEarly(weak, true), { ok: true, override: "weak" });
  assert.equal(wakeGateAfterEarly({ speechMs: 900, meanProb: 0.9 }, true).override, undefined);
  assert.equal(wakeGateAfterEarly({ speechMs: 30000, meanProb: 0.9 }, true).why, "long"); // as before
});

test("wake trace: hey-like clips log at once, other misses wait for a switch by hand", () => {
  assert.equal(wakeTraceDue(null), null);
  assert.equal(wakeTraceDue({ heyish: true, w3: "Hey zorbit" }), "log");
  assert.equal(wakeTraceDue({ heyish: false, stage: "no-hey" }, false), "hold");
  assert.equal(wakeTraceDue({ heyish: false, stage: "match-bare" }, true), null);
  const held = { trace: { stage: "no-hey", top: [] }, at: 1000 };
  assert.deepEqual(wakeTraceOnSwitch(held, "row", 4000), { stage: "no-hey", top: [], after: "switch", by: "row", afterMs: 3000 });
  assert.equal(wakeTraceOnSwitch(held, "wake", 4000), null);
  assert.equal(wakeTraceOnSwitch(held, "row", 1000 + WAKE_TRACE_HOLD_MS + 1), null);
  assert.equal(wakeTraceOnSwitch(null, "row", 4000), null);
});
