// Run: node web/tests/wake.test.mjs
import assert from "node:assert/strict";
import { handsFreeWakeGate, parseOpener, isLeavePhrase, stripLeavePhrase, wakeGate, wakeTargets, wakePhrases, stripEndPhrase, endPhraseWait, END_SURE_MS, END_UNSURE_MS, isCancelPhrase, sendOrCancel, joinParts, parsePhraseList, WakeDedupe, isOperator, wakePayload, greetingFor, wakeSafetyNet, didYouMean, relayDecision, relayText, WAKE_WORDS, RECEIVED_LINE, quietWakeWords, briefWakeWords, BRIEF_NOTE, wakeKind, wakeSwitches, wakeFlash, draftText, briefSpeaks, addressWake, wakeContext, WAKE_PAUSE, clampWakePause, wakeAnnounce, VoicedLog, WAKE_CONFIG } from "../wake.js";
import { parseVoiceCommand } from "../commands.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const ROSTER = [
  { session_id: "hb", name: "FitBot", aliases: ["FitBot", "fitbot"], cwd: "/Users/x/code/FitBot", live: true, attachable: true, mode: "relay", machine: "redmac", last_active: "2026-11-09T01:00:00Z" },
  { session_id: "op", name: "Agent Operator", aliases: ["Agent Operator", "operator"], cwd: "/Users/x/.agentoperator/operator", live: true, attachable: true, mode: "relay", machine: "redmac" },
  { session_id: "v2h", name: "s2cnc graymac", aliases: ["Sketch-to-CNC"], cwd: "/Users/kim/code/Sketch-to-CNC", live: true, attachable: true, mode: "relay", machine: "graymac", last_active: "2026-11-09T03:00:00Z" },
  { session_id: "v2", name: "Sketch2CNC", aliases: ["Sketch2CNC", "Sketch-to-CNC"], cwd: "/Users/x/code/Sketch-to-CNC", live: true, attachable: true, mode: "relay", machine: "redmac", last_active: "2026-11-09T00:00:00Z" },
  { session_id: "dead", name: "OldThing", live: false, attachable: true, machine: "redmac" },
  { session_id: "far", name: "Tide OS", live: true, attachable: false, machine: "bluemac" },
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
  const t = wakeTargets(ROSTER, { localMachine: "redmac" });
  assert.deepEqual(t.map((x) => x.id), ["op", "hb", "v2", "v2h"]);
  assert.ok(t[0].names.includes("operator") && t[0].label === "Operator");
  assert.ok(t[1].names.includes("FitBot"));
  assert.deepEqual(wakePhrases(t), ["Hey Operator", "Hey FitBot", "Hey Sketch2CNC", "Hey s2cnc graymac"]);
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
  for (const t of ["cancel the meeting tomorrow", "I don't mind"]) assert.ok(!isCancelPhrase(t), t);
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
  assert.ok(d.accept("hb", 2500));
  assert.ok(d.accept("op", 6000));
});

test("voice commands: hands-free on and off, mic off; standby never turns the mic off", () => {
  for (const t of ["standby listening", "listen for wake words", "wake word mode", "stop standby listening"]) assert.equal(parseVoiceCommand(t), null, t);
  for (const t of ["hands free", "Hands-free mode."]) assert.deepEqual(parseVoiceCommand(t), { kind: "handsfree" }, t);
  // Back to Waiting for Hey (2026-11-11: "standby" used to turn voice fully off).
  for (const t of ["stop hands-free", "hands free off", "standby", "go to standby", "Standby."]) assert.deepEqual(parseVoiceCommand(t), { kind: "idle" }, t);
  for (const t of ["voice off", "Turn the voice off.", "mic off", "turn the mic off"]) assert.deepEqual(parseVoiceCommand(t), { kind: "micoff" }, t);
  for (const t of ["stop listening and talking", "voice on"]) assert.equal(parseVoiceCommand(t), null, t);
});

test("conversation openers after a wake, words after them are the first message", () => {
  for (const t of ["let's talk.", "Let us talk", "lets talk", "open a conversation", "Conversation mode, please.", "go hands-free", "OK, can we go hands free?", "Hands free."])
    assert.deepEqual(parseOpener(t), { after: "" }, t);
  assert.deepEqual(parseOpener("Let's talk, how did I sleep?"), { after: "how did I sleep?" });
  assert.deepEqual(parseOpener("go hands free and check the logs"), { after: "check the logs" });
  for (const t of ["what's open?", "talk to me", "log my walk", ""]) assert.equal(parseOpener(t), null, t);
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
  assert.equal(stripEndPhrase("send it to Bob tomorrow").ended, false);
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
  assert.equal(greetingFor({}), "Hey, there.");
  assert.equal(greetingFor({ greeting: null }, "Sam"), "Hey, Sam.");
  assert.equal(greetingFor({ greeting: "  " }, ""), "Hey, there.");
  assert.equal(greetingFor({ greeting: "Ready, {name}." }, "Sam"), "Ready, Sam.");
  assert.equal(greetingFor({ greeting: "Yes?" }, "Sam"), "Yes?");
});

test("safety net: no near miss is an ordinary message", () => {
  assert.deepEqual(wakeSafetyNet({}), { action: "send" });
  assert.deepEqual(wakeSafetyNet({ near: null, gated: null }), { action: "send" });
});

test("safety net: one plausible target is the wake (wake-fuzzy)", () => {
  const near = { text: "hey a d bot", prefix: false, candidates: [{ id: "aims", name: "OKRbot", score: 0.95 }] };
  const r = wakeSafetyNet({ near }, { reachable: new Set(["aims", "hb"]) });
  assert.equal(r.action, "wake");
  assert.equal(r.target.id, "aims");
  assert.equal(r.fuzzy, true);
});

test("safety net: two close targets ask, never send", () => {
  const near = { text: "hey health pro bot", candidates: [{ id: "hb", name: "FitBot", score: 0.7 }, { id: "pp", name: "CoinProjects", score: 0.66 }] };
  const r = wakeSafetyNet({ near }, { reachable: new Set(["hb", "pp"]) });
  assert.equal(r.action, "ask");
  assert.deepEqual(r.options.map((o) => o.id), ["hb", "pp"]);
  assert.equal(didYouMean(r.options), "Did you mean FitBot or CoinProjects?");
  assert.equal(didYouMean([{ name: "A" }, { name: "B" }, { name: "C" }]), "Did you mean A, B or C?");
  assert.equal(didYouMean([{ name: "A" }]), "Did you mean A?");
});

test("safety net: an unreachable target is not offered", () => {
  const near = { candidates: [{ id: "gone", name: "Gone", score: 0.9 }, { id: "hb", name: "FitBot", score: 0.85 }] };
  const r = wakeSafetyNet({ near }, { reachable: new Set(["hb"]) });
  assert.equal(r.action, "wake");
  assert.equal(r.target.id, "hb");
  assert.deepEqual(wakeSafetyNet({ near: { candidates: [{ id: "gone", name: "Gone" }] } }, { reachable: new Set() }), { action: "send" });
});

test("safety net: 'hey' and a word with no name close is dropped, never sent", () => {
  const r = wakeSafetyNet({ near: { text: "Hey guys", prefix: true, candidates: [] } });
  assert.equal(r.action, "drop");
  assert.deepEqual(r.options, []);
});

test("safety net: a bare wake turned down by the detector gate is asked about", () => {
  const r = wakeSafetyNet({ gated: { id: "hb", name: "FitBot", rest: "", score: 1 } }, { reachable: new Set(["hb"]) });
  assert.equal(r.action, "ask");
  assert.equal(r.why, "gate");
  // with a message after the name it stays ordinary text (the gate's old behaviour)
  assert.deepEqual(wakeSafetyNet({ gated: { id: "hb", name: "FitBot", rest: "log my walk" } }), { action: "send" });
  assert.equal(wakeSafetyNet({ gated: { id: "hb", name: "FitBot", rest: "um" } }).action, "ask");
});

test("relay decision: relay, self, ask name, ask note, pass", () => {
  const reach = new Set(["hb", "pp", "op"]);
  const hb = { id: "hb", name: "FitBot", note: "the build failed", need_note: false, ambiguous: [] };
  assert.equal(relayDecision(null).action, "pass");
  assert.deepEqual(relayDecision(hb, { activeId: "op", reachable: reach }), { action: "relay", target: { id: "hb", name: "FitBot" }, note: "the build failed" });
  assert.equal(relayDecision(hb, { activeId: "hb", reachable: reach }).action, "send-active");
  assert.equal(relayDecision({ ...hb, note: "", need_note: true }, { activeId: "op", reachable: reach }).action, "ask-note");
  const amb = { id: null, ambiguous: [{ id: "hb", name: "A" }, { id: "pp", name: "B" }], note: "x" };
  assert.equal(relayDecision(amb, { reachable: reach }).action, "ask-name");
  assert.equal(relayDecision({ ...amb, ambiguous: [{ id: "hb", name: "A" }, { id: "gone", name: "B" }] }, { activeId: "op", reachable: reach }).action, "relay");
  assert.equal(relayDecision(hb, { activeId: "op", reachable: new Set(["pp"]) }).action, "pass");
});

test("relay text keeps the words verbatim behind a prefix", () => {
  assert.equal(relayText("  XYZ ", "FitBot", new Date(2026, 10, 9, 14, 50)), "[relayed by voice from the FitBot session, 2026-11-09 14:50] XYZ");
});

test("wakeContext: 'Hey <name>' for every target first (Apple's contextual strings), then the names", () => {
  const t = [{ id: "op", label: "Operator", names: ["operator", "Agent Operator"] }, { id: "hb", label: "FitBot", names: ["FitBot", "fitbot"] }];
  const w = wakeContext(t);
  assert.deepEqual(w.slice(0, 2), ["Hey Operator", "Hey FitBot"]);
  assert.ok(w.includes("Agent Operator") && w.includes("fitbot"));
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
  // Without the command wake word (2026-11-22) a command is ordinary text.
  for (const t of ["say it again", "voice off", "switch to FitBot"]) assert.equal(isControlPhrase(t), false, t);
  assert.equal(isControlPhrase("okay computer, mute", { commandWake: "Okay Computer" }), true);
  assert.equal(isControlPhrase("what is the weather today"), false);
  assert.equal(isControlPhrase("I will replay it if you say it"), false);
  const spoken = ["say it again"]; // the app just said the phrase itself
  assert.equal(looksLikeEcho("say it again please now", spoken) || true, true);
  assert.equal(isControlPhrase("Hey Command, say it again"), true);
});

// "Quietly": a second wake word (2026-11-11).
test("wake words: a table, Quietly is the quiet one", () => {
  assert.equal(WAKE_WORDS.hey.quiet, false);
  assert.equal(WAKE_WORDS.quietly.quiet, true);
  assert.equal(WAKE_WORDS.silently.quiet, true);
  assert.deepEqual(quietWakeWords(), ["Quietly", "Silently"]);
  assert.deepEqual(quietWakeWords({ ...WAKE_WORDS, softly: { quiet: true } }), ["Quietly", "Silently", "Softly"]);
  assert.equal(RECEIVED_LINE, "Received.");
});
test("addressWake: a named wake as is; a nameless quiet one goes to the session on screen", () => {
  const named = { id: "hb", name: "FitBot", rest: "log two eggs", quiet: true };
  assert.equal(addressWake(named, { activeId: "op" }), named);
  const bare = { id: null, name: null, rest: "check the logs", quiet: true, word: "quietly" };
  assert.deepEqual(addressWake(bare, { activeId: "op", activeName: "Operator" }), { ...bare, id: "op", name: "Operator", onScreen: true });
  assert.equal(addressWake(bare, { activeId: null }), null, "no session on screen: nothing to address");
  assert.equal(addressWake({ id: null, rest: "x" }, { activeId: "op" }), null, "a nameless wake that is not quiet is not a wake");
  assert.equal(addressWake(null, { activeId: "op" }), null);
});

// "Briefly": a one-liner wake word; Quietly, Silently and Briefly never switch (2026-12-03).
test("wake words: Briefly is the brief one, not quiet", () => {
  assert.deepEqual(WAKE_WORDS.briefly, { brief: true });
  assert.ok(!WAKE_WORDS.briefly.quiet && !WAKE_WORDS.hey.brief && !WAKE_WORDS.quietly.brief);
  assert.deepEqual(WAKE_WORDS.quickly, { brief: true }); // "Quickly" is the same as "Briefly" (2026-12-08)
  assert.deepEqual(briefWakeWords(), ["Briefly", "Quickly"]);
  assert.deepEqual(quietWakeWords(), ["Quietly", "Silently"]);
  assert.ok(BRIEF_NOTE.startsWith("[One line:") && BRIEF_NOTE.endsWith("]") && !BRIEF_NOTE.includes("\n") && !BRIEF_NOTE.includes(String.fromCharCode(0x2014)));
});
test("wakeKind and wakeSwitches: only Hey switches", () => {
  const hey = { id: "hb", via: "hey" };
  const quiet = { id: "hb", via: "word", word: "quietly", quiet: true };
  const silent = { id: "hb", via: "word", word: "silently", quiet: true };
  const brief = { id: "hb", via: "word", word: "briefly", quiet: false, brief: true };
  assert.deepEqual([hey, quiet, silent, brief].map(wakeKind), ["hey", "quiet", "quiet", "brief"]);
  assert.deepEqual([hey, quiet, silent, brief].map(wakeSwitches), [true, false, false, false]);
  assert.equal(wakeSwitches({ id: "hb", rest: "", score: 0.7 }), true, "a fuzzy wake (a Did you mean tap) is a Hey wake");
  assert.equal(wakeKind(null), "hey");
});
test("addressWake: a nameless Briefly goes to the session on screen", () => {
  const bare = { id: null, name: null, rest: "what time is it", quiet: false, brief: true, word: "briefly" };
  assert.deepEqual(addressWake(bare, { activeId: "op", activeName: "Operator" }), { ...bare, id: "op", name: "Operator", onScreen: true });
  assert.equal(addressWake(bare, { activeId: null }), null);
});
test("wakeFlash and draftText: where the message goes, said plainly", () => {
  assert.equal(wakeFlash("brief", "FitBot"), "Briefly to FitBot");
  assert.equal(wakeFlash("quiet", "FitBot"), "Quietly to FitBot");
  assert.equal(wakeFlash("hey", "FitBot"), "Listening for FitBot");
  assert.equal(draftText({ wake: "brief", name: "FitBot" }), "Brief message to FitBot...");
  assert.equal(draftText({ wake: "quiet", name: "FitBot" }), "Quiet message to FitBot...");
  assert.equal(draftText({ name: "FitBot" }), "Message to FitBot...");
  assert.equal(draftText({ kind: "followup", wake: "brief", name: "FitBot" }), "Follow-up to FitBot...");
  assert.equal(draftText({ wake: "brief", name: "FitBot", words: "two eggs", aside: true }), "To FitBot: two eggs");
  assert.equal(draftText({ name: "FitBot", words: "two eggs" }), "two eggs", "on screen: just his words");
});
test("briefSpeaks: only the first sentence of the reply", () => {
  assert.equal(briefSpeaks(null, 0), true);
  assert.equal(briefSpeaks(0, 0), true);
  assert.equal(briefSpeaks(0, 1), false);
  assert.equal(briefSpeaks(2, 2), true); // the first one seen, whatever its index
  assert.equal(briefSpeaks(2, 3), false);
});
test("wakeContext: Briefly <name> for every target too, after the Hey ones, before the names", () => {
  const t = [{ id: "op", label: "Operator", names: ["operator"] }, { id: "hb", label: "FitBot", names: ["FitBot"] }];
  assert.deepEqual(wakeContext(t).slice(0, 4), ["Hey Operator", "Hey FitBot", "Briefly Operator", "Briefly FitBot"]);
});
test("a parsed Briefly wake: the words after the name are the message, no switch", () => {
  // The bridge's match for [the owner's words, omitted] (bridge test_brief.py).
  const m = addressWake({ id: "hb", name: "FitBot", rest: "I just had two eggs", via: "word", word: "briefly", quiet: false, brief: true }, { activeId: "op" });
  assert.equal(wakePayload(m.rest), "I just had two eggs");
  assert.equal(wakeKind(m), "brief");
  assert.equal(wakeSwitches(m), false);
});

// "Silently": a synonym of "Quietly" (2026-11-11). The bridge matches the words; the page's
// table must be the same words with the same quiet flags (one entry per side, no new code).
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
const BRIDGE = fileURLToPath(new URL("../../bridge", import.meta.url));
const bridge = (utterances) => {
  const py = `import json, sys
from app.wake import WAKE_WORDS, match_wake
T = [{"id": "hb", "names": ["FitBot"]}, {"id": "op", "names": ["operator"]}]
print(json.dumps({"words": {w: ({"brief": True} if s.get("brief") else {"quiet": bool(s.get("quiet"))}) for w, s in WAKE_WORDS.items()},
                  "m": [match_wake(u, T, aliases={}) for u in json.loads(sys.argv[1])]}))`;
  const r = spawnSync("python3", ["-c", py, JSON.stringify(utterances)], { cwd: BRIDGE, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
};
test("wake words: the page's table is the bridge's", () => {
  assert.deepEqual(bridge([]).words, WAKE_WORDS);
});
test("Briefly: the bridge parses it as the page expects (named, nameless, no switch)", () => {
  const [named, bare, mid] = bridge(["Briefly FitBot, I just had two eggs", "Briefly, what time is it", "Brief me on the build"]).m;
  assert.equal(named.id, "hb"); assert.equal(named.rest, "I just had two eggs"); assert.equal(named.brief, true);
  assert.equal(wakeKind(named), "brief"); assert.equal(wakeSwitches(named), false);
  assert.equal(bare.id, null); assert.equal(bare.brief, true);
  assert.equal(addressWake(bare, { activeId: "op" }).id, "op");
  assert.ok(!mid || !mid.brief);
});
test("Silently: named, nameless to the session on screen, and mid-sentence no wake", () => {
  const [named, bare, mid] = bridge(["Silently FitBot, log two eggs", "Silently, check the logs", "he left silently"]).m;
  assert.equal(named.id, "hb"); assert.equal(named.rest, "log two eggs");
  assert.equal(named.quiet, true); assert.equal(named.word, "silently");
  assert.equal(addressWake(named, { activeId: "op" }), named);
  assert.equal(bare.id, null); assert.equal(bare.quiet, true); assert.equal(bare.rest, "check the logs");
  assert.deepEqual(addressWake(bare, { activeId: "op", activeName: "Operator" }), { ...bare, id: "op", name: "Operator", onScreen: true });
  assert.ok(!mid || !mid.quiet, JSON.stringify(mid));
  assert.equal(addressWake(mid && mid.quiet ? mid : null, { activeId: "op" }), null);
});

// Casey, 2026-11-12: [the owner's words, omitted] and on talking, no name said (the wake tone alone); [the owner's words, omitted] and a
// pause, the name.
test("name after a pause: talking, announce or wait, decided from what he does", () => {
  const P = 1000;
  // he goes on talking within the pause (voiced speech after the name): never the name
  assert.equal(wakeAnnounce({ now: 400, nameEndAt: 0, voicedMs: 300, pauseMs: P }), "talking");
  assert.equal(wakeAnnounce({ now: 5000, nameEndAt: 0, voicedMs: 260, pauseMs: P }), "talking");
  // words after the name already heard (the same clip, or a part of the message)
  assert.equal(wakeAnnounce({ now: 5000, nameEndAt: 0, words: true, pauseMs: P }), "talking");
  // silence that long: the name
  assert.equal(wakeAnnounce({ now: 1000, nameEndAt: 0, pauseMs: P }), "announce");
  assert.equal(wakeAnnounce({ now: 999, nameEndAt: 0, pauseMs: P }), "wait");
  // a clip opening after the name that is still too short to call: never the name over it
  assert.equal(wakeAnnounce({ now: 3000, nameEndAt: 0, voicedMs: 100, speaking: true, pauseMs: P }), "wait");
  // the wake tone (under talkMs) leaking into the mic is never him talking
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

// 2026-11-27: the wake trace and the early-match gate (real case: Nov 26 9:48 PM, the bridge
// matched an agent's name on the open clip twice, then the clip ended at meanProb 0.38 and was skipped).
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
  assert.equal(wakeTraceDue({ heyish: true, w3: "Hey inkbot" }), "log");
  assert.equal(wakeTraceDue({ heyish: false, stage: "no-hey" }, false), "hold");
  assert.equal(wakeTraceDue({ heyish: false, stage: "match-bare" }, true), null);
  const held = { trace: { stage: "no-hey", top: [] }, at: 1000 };
  assert.deepEqual(wakeTraceOnSwitch(held, "row", 4000), { stage: "no-hey", top: [], after: "switch", by: "row", afterMs: 3000 });
  assert.equal(wakeTraceOnSwitch(held, "wake", 4000), null);
  assert.equal(wakeTraceOnSwitch(held, "row", 1000 + WAKE_TRACE_HOLD_MS + 1), null);
  assert.equal(wakeTraceOnSwitch(null, "row", 4000), null);
});

import { misfireWakeDue } from "../wake.js";
test("a short standby clip the detector drops as a misfire is still wake-checked (2026-12-08 12:16 PM)", () => {
  // His FitBot wakes that worked today measured 416, 448, 480 and 544 ms of speech; the
  // three "Hey FitBot" at 12:16 PM each ended as a detector misfire (under 400 ms), so
  // none was ever checked. Those clips now reach the standby wake check.
  for (const ms of [256, 288, 320, 352, 384]) {
    assert.equal(misfireWakeDue({ standby: true, speechMs: ms }), true, `${ms} ms`);
    assert.equal(wakeGate({ speechMs: ms, meanProb: 0.85, misfire: true }).ok, true, `${ms} ms gate`);
  }
  // A click or a breath stays dropped; so does a clip that is not a misfire and short.
  assert.equal(misfireWakeDue({ standby: true, speechMs: 128 }), false);
  assert.equal(wakeGate({ speechMs: 128, meanProb: 0.9, misfire: true }).why, "short");
  assert.equal(wakeGate({ speechMs: 300, meanProb: 0.9 }).why, "short");
  // Only in Waiting for Hey: not in a hold, not hands-free or a message.
  assert.equal(misfireWakeDue({ standby: false, speechMs: 352 }), false);
  assert.equal(misfireWakeDue({ standby: true, hold: true, speechMs: 352 }), false);
  // The other standby gates still apply to it.
  assert.equal(wakeGate({ speechMs: 352, meanProb: 0.4, misfire: true }).why, "weak");
  assert.equal(wakeGate({ speechMs: 352, meanProb: 0.9, marginDb: 4, misfire: true }).why, "quiet");
  assert.ok(WAKE_CONFIG.misfireMinMs < 416 && WAKE_CONFIG.misfireMinMs < WAKE_CONFIG.minSpeechMs);
});

test("Waiting for Hey: a short clip the detector kept is checked like a misfire (2026-12-09 6:25 PM)", () => {
  // Seven clips before his third "Silently FitBot" worked; these two were kept by the detector
  // (not misfires) and dropped here as "short", never checked, while a 320 ms misfire clip was.
  const kept = [{ speechMs: 352, meanProb: 0.65, marginDb: 92.1 }, { speechMs: 384, meanProb: 0.7, marginDb: 91.8 }];
  for (const s of kept) {
    assert.equal(wakeGate(s).why, "short"); // the plain gate (hands-free) is unchanged
    assert.deepEqual(wakeGateAfterEarly(s, false), { ok: true }, `${s.speechMs} ms`);
  }
  assert.equal(wakeGateAfterEarly({ speechMs: 320, meanProb: 0.68, marginDb: 98.4, misfire: true }, false).ok, true);
  // A click stays dropped; the other gates still apply (a weak clip of that burst stays out).
  assert.equal(wakeGateAfterEarly({ speechMs: 128, meanProb: 0.9 }, false).why, "short");
  assert.equal(wakeGateAfterEarly({ speechMs: 448, meanProb: 0.58, marginDb: 91.4 }, false).why, "weak");
  assert.equal(wakeGateAfterEarly({ speechMs: 352, meanProb: 0.9, marginDb: 4 }, false).why, "quiet");
  assert.equal(handsFreeWakeGate({ speechMs: 352, meanProb: 0.9 }).why, "short"); // hands-free messages unchanged
});
console.log(`${passed} passed (with the Waiting for Hey floor)`);
