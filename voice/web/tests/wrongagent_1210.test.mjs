// Dec 10, 2026: his message went to the wrong agent; "Wrong agent" (the sent chip) or "Hey Command,
// that was for <agent>" moves it to the one it was meant for, and tells the wrong one to disregard it.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createSendLog, parseRedirect, movedText, disregardText, moveChoices, clock, WRONG_AGENT_LABEL } from "../wrongagent.js";
import { parseCommand, parseVoiceCommand } from "../commands.js";

const at = new Date(2026, 11, 10, 14, 20, 30).getTime();

test("the send log: newest, the agent talked to before, and a move makes it belong there", () => {
  const log = createSendLog(5, () => at);
  log.note({ uid: "u1", sid: "builder", words: "Ship it after lunch." });
  log.note({ uid: "u2", sid: "planner", words: "Also, it starts after the bakery opens.", loop: { id: "L-87", live: true, ref: "x" } });
  assert.equal(log.newest().uid, "u2");
  assert.equal(log.prevOf("u2"), "builder");
  assert.equal(log.prevOf("u1"), null);
  assert.equal(log.newestTo("builder").uid, "u1");
  assert.deepEqual(log.get("u2").loop, { id: "L-87", live: true });
  const e = log.moved("u2", "builder");
  assert.equal(e.sid, "builder");
  assert.deepEqual(e.movedFrom, ["planner"]);
  assert.equal(e.loop, null);
  assert.equal(log.moved("u2", "builder"), null); // already there
  log.drop("u1");
  assert.equal(log.size, 1);
  for (let i = 0; i < 9; i++) log.note({ uid: `n${i}`, sid: "x", words: "w" });
  assert.equal(log.size, 5);
});

test("the spoken forms, only after the command wake word", () => {
  for (const [said, name] of [
    ["that was for The Surveyor", "the surveyor"],
    ["That one was meant for builder.", "builder"],
    ["oops, that message was supposed to be for builder", "builder"],
    ["send that to builder", "builder"],
    ["move it over to planner", "planner"],
    ["forward that last message to planner", "planner"],
    ["wrong agent, it was for builder", "builder"],
    ["wrong agent", null],
  ]) assert.deepEqual(parseRedirect(said), { kind: "redirect", name }, said);
  for (const said of ["that was for nothing at all in the end really", "send it", "it was for the best", "the wrong agent", "wrong agents everywhere"]) assert.equal(parseRedirect(said), null, said);
  assert.deepEqual(parseCommand("Hey Command, that was for builder.").voice, { kind: "redirect", name: "builder" });
  assert.deepEqual(parseVoiceCommand("please send that to planner"), { kind: "redirect", name: "planner" });
  assert.equal(parseCommand("That was for builder."), null); // no wake word: a message, word for word
});

test("what the right agent receives: his exact words and one agent-only line", () => {
  const t = movedText("Also, it starts after the bakery opens.", { at, wrongName: "planner" });
  assert.equal(t, "Also, it starts after the bakery opens.\n(App note: sent at 2:20 PM, first delivered to planner by mistake; it was meant for you.)");
  assert.equal(clock(new Date(2026, 0, 1, 0, 5).getTime()), "12:05 AM");
  // The note is hidden from his bubble like every app note.
  const src = readFileSync(new URL("../receipts.js", import.meta.url), "utf8");
  const re = new RegExp(src.match(/export const APP_NOTE_RE = (\/.*\/g);/)[1].slice(1, -2), "g");
  assert.equal(t.replace(re, ""), "Also, it starts after the bakery opens.");
});

test("what the wrong agent receives: a short visible note to stop, and its opening still open", () => {
  const t = disregardText({ words: "Also, it starts after the bakery opens.", name: "Sam", rightName: "builder", at, loop: { id: "L-87", live: true } });
  assert.equal(t, "[App: wrong agent] Sam's message at 2:20 PM (\"Also, it starts after the bakery opens.\") was not meant for you: it reached you by mistake and has been moved to builder. Please stop any work on it and do not act on it. It was not his answer to your L-87: that is still open, so ask it again in your next opening (round_ready). If you reply, a one-line [ack] is enough.");
  const plain = disregardText({ words: "x".repeat(200), name: "Sam", rightName: "builder", at });
  assert.ok(!plain.includes("L-"));
  assert.ok(plain.length < 400);
});

test("the choices: the agent talked to before first, then recent ones, never where it is now", () => {
  const sessions = [{ id: "a", name: "A" }, { id: "b", name: "B" }, { id: "c", name: "C" }, { id: "d", name: "D" }];
  assert.deepEqual(moveChoices({ current: "c", prev: "b", sessions, recent: ["c", "d", "a"] }), [
    { id: "b", name: "B", first: true }, { id: "d", name: "D", first: false }, { id: "a", name: "A", first: false },
  ]);
  assert.equal(moveChoices({ current: "c", prev: "", sessions }).some((x) => x.first), false);
});

test("app.js: the chip carries Wrong agent, the voice command moves, sends are logged, a relay never takes it", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.equal(WRONG_AGENT_LABEL, "Wrong agent");
  assert.match(src, /el\.appendChild\(wrongAgentButton\(entry, el\)\);/);
  assert.match(src, /if \(vc\.kind === "redirect"\) return redirectByVoice\(vc, heard\);/);
  assert.match(src, /sendLog\.note\(\{ uid: mid, sid: id, words: words0, at: createdAt, loop: tookLoop \}\);/);
  assert.match(src, /sendLog\.drop\(mid\);/);
  assert.match(src, /if \(relay && parseCommand\(text, wakeCfg\.commandWake\)\?\.voice\?\.kind === "redirect"\) relay = null;/);
  assert.match(src, /clog\("wrong-agent-moved", \{/);
  assert.match(src, /text: movedText\(entry\.words, \{ at: entry\.at, wrongName: fromName \}\)/);
  assert.match(src, /text: disregardText\(\{ words: entry\.words, name: userName\(\), rightName: toName, at: entry\.at, loop \}\)/);
});
