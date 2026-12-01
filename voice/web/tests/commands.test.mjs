// Run: node web/tests/commands.test.mjs
import assert from "node:assert/strict";
import { matchSessions, isExplicitSwitch, pickOption, parseVoiceCommand, matchVoice, voiceLabel, parseSwitchCommand, spokenNumber, matchSession, endsWithCancel, commandWakeRest, parseCommand, DEFAULT_COMMAND_WAKE } from "../commands.js";

const VOICES = ["af_heart", "af_nova", "am_michael", "bm_george", "bf_emma", "af_sky", "am_echo"];
let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

test("speed commands", () => {
  for (const t of ["speak faster", "Speak faster.", "talk a bit faster", "ok, speed up", "Please speak quicker!"])
    assert.deepEqual(parseVoiceCommand(t), { kind: "speed", delta: 0.1 }, t);
  for (const t of ["speak slower", "Slow down.", "talk a little slower please"])
    assert.deepEqual(parseVoiceCommand(t), { kind: "speed", delta: -0.1 }, t);
  for (const t of ["normal speed", "Normal speed.", "reset the speed", "go back to normal speed"])
    assert.deepEqual(parseVoiceCommand(t), { kind: "speed", value: 1 }, t);
});

test("voice commands", () => {
  assert.deepEqual(parseVoiceCommand("use voice Nova"), { kind: "voice", name: "nova" });
  assert.deepEqual(parseVoiceCommand("Change voice to George."), { kind: "voice", name: "george" });
  assert.deepEqual(parseVoiceCommand("change the voice to the Emma voice"), { kind: "voice", name: "emma" });
  assert.deepEqual(parseVoiceCommand("hey, switch voice to sky"), { kind: "voice", name: "sky" });
  assert.deepEqual(parseVoiceCommand("use the Michael voice"), { kind: "voice", name: "michael" });
});

test("ordinary sentences and switch commands are not voice commands", () => {
  for (const t of ["what is the shelf status", "switch to DesignBot", "talk to AtlasBot",
                   "should we speak faster at the meetup", "use the voice memo from yesterday to draft it"])
    assert.equal(parseVoiceCommand(t), null, t);
  assert.equal(parseSwitchCommand("change voice to nova"), null);
});

test("voice name matching and labels", () => {
  assert.equal(matchVoice("nova", VOICES), "af_nova");
  assert.equal(matchVoice("George", VOICES), "bm_george");
  assert.equal(matchVoice("Michel", VOICES), "am_michael");
  assert.equal(matchVoice("zzzzzz", VOICES), null);
  assert.equal(voiceLabel("af_nova"), "Nova");
});

test("mute and unmute", () => {
  for (const t of ["mute", "Mute.", "mute talk back", "please mute the talkback"])
    assert.deepEqual(parseVoiceCommand(t), { kind: "mute", on: true }, t);
  for (const t of ["unmute", "Unmute!", "unmute talk-back"])
    assert.deepEqual(parseVoiceCommand(t), { kind: "mute", on: false }, t);
  assert.equal(parseVoiceCommand("mute the dog"), null);
});

test("send pause commands", () => {
  assert.deepEqual(parseVoiceCommand("wait longer"), { kind: "pause", delta: 0.5 });
  assert.deepEqual(parseVoiceCommand("Wait a bit longer."), { kind: "pause", delta: 0.5 });
  assert.deepEqual(parseVoiceCommand("wait less"), { kind: "pause", delta: -0.5 });
  assert.deepEqual(parseVoiceCommand("set pause to 3 seconds"), { kind: "pause", value: 3 });
  assert.deepEqual(parseVoiceCommand("Set the pause to two and a half seconds."), { kind: "pause", value: 2.5 });
  assert.deepEqual(parseVoiceCommand("set pause to four"), { kind: "pause", value: 4 });
  assert.deepEqual(parseVoiceCommand("set pause to 1.5"), { kind: "pause", value: 1.5 });
  assert.equal(parseVoiceCommand("wait, I have another question"), null);
  assert.equal(spokenNumber("two point five"), 2.5);
  assert.equal(spokenNumber("banana"), null);
});

test("switch to matches human names and persona aliases", () => {
  const S = [
    { session_id: "g", name: "WriterBot", cwd: "/h/code/WriterBot", aliases: ["WriterBot", "writerbot", "writerbot-b4"] },
    { session_id: "o", name: "Agent Operator", cwd: "/h/.agentoperator/operator", aliases: ["Agent Operator", "operator"] },
    { session_id: "v", name: "DesignBot", cwd: "/h/code/Design-Bot", aliases: ["DesignBot"] },
    { session_id: "a", name: "Plannerbot", cwd: "/h/code/Plannerbot", aliases: ["Plannerbot", "plannerbot"] },
    { session_id: "h", name: "AtlasBot", cwd: "/h/code/AtlasBot", aliases: ["AtlasBot", "atlasbot"] },
  ];
  const pick = (t) => matchSession(parseSwitchCommand(t), S)?.session.session_id;
  assert.equal(pick("switch to writer bot"), "g");
  assert.equal(pick("Switch to WriterBot."), "g");
  assert.equal(pick("talk to the operator"), "o");
  assert.equal(pick("switch to agent operator"), "o");
  assert.equal(pick("switch to design Bot"), "v");
  assert.equal(pick("switch to Planner bot"), "a");
  assert.equal(pick("switch to atlas bot"), "h");
  const R = [...S, { session_id: "hm", name: "HomeBot", cwd: "/Users/jo/code/HomeBot", machine: "kitchenmac", aliases: ["HomeBot", "homebot"] }];
  const pick2 = (t) => matchSession(parseSwitchCommand(t), R)?.session.session_id;
  assert.equal(pick2("switch to HomeBot"), "hm");
  assert.equal(pick2("switch to home bot"), "hm");
  assert.equal(pick2("talk to homebot"), "hm");
});

test("cancel phrases at the end drop the utterance", () => {
  for (const t of ["cancel that", "Send the report to AtlasBot, cancel that.", "never mind, cancel",
                   "Never mind cancel that", "tell TrailBot the map is fine. Scratch that!"])
    assert.equal(endsWithCancel(t), true, t);
  for (const t of ["cancel that rye batch with the back kitchen please", "can you cancel the meetup",
                   "scratch that off the list and move on", "what does cancel that mean in tmux"])
    assert.equal(endsWithCancel(t), false, t);
});

test("replay commands", () => {
  for (const t of ["say that again", "Repeat that.", "repeat", "say it again", "read that again", "repeat the last reply"])
    assert.deepEqual(parseVoiceCommand(t), { kind: "replay", what: "reply" }, t);
  for (const t of ["repeat the last sentence", "Say the last sentence again."])
    assert.deepEqual(parseVoiceCommand(t), { kind: "replay", what: "sentence" }, t);
  assert.equal(parseVoiceCommand("Updated, say that again."), null); // the app's own words
  assert.equal(parseVoiceCommand("repeat that note to the print shop"), null);
});

test("every switch phrasing, with filler, reaches the same session", () => {
  const S = [
    { session_id: "o", name: "Agent Operator", cwd: "/h/.agentoperator/operator", aliases: ["operator"] },
    { session_id: "h", name: "AtlasBot", cwd: "/h/code/AtlasBot", aliases: ["atlasbot"], machine: "studiomac" },
  ];
  const forms = ["back to X", "connect me to X", "put X on the line", "get me X", "switch to X", "talk to X", "go to X"];
  const names = [["operator", "o"], ["the operator", "o"], ["my operator", "o"], ["atlas bot", "h"], ["AtlasBot", "h"]];
  for (const f of forms) for (const [n, id] of names) for (const pre of ["", "hey, ", "ok please "]) {
    const text = pre + f.replace("X", n) + ".";
    assert.equal(matchSession(parseSwitchCommand(text), S)?.session.session_id, id, text);
  }
  assert.equal(parseSwitchCommand("get me to the reading room by noon please and then call"), "reading room by noon please and then call");
  assert.equal(parseSwitchCommand("put the report on the line items"), null);
});

console.log(`${passed} passed`);

const SESS = [
  { session_id: "a", name: "AtlasBot", cwd: "/x/AtlasBot", machine: "studiomac", machine_display: "Studio Mac" },
  { session_id: "b", name: "MabelPantry", cwd: "/x/MabelPantry", aliases: ["pantry"], machine: "studiomac" },
  { session_id: "c", name: "writerbot", cwd: "/x/writerbot", machine: "minimac", machine_display: "Mac Mini" },
  { session_id: "d", name: "Agent Operator", cwd: "/x/operator", machine: "studiomac" },
];
test("connect-style commands", () => {
  for (const [t, want] of [["Connect me to AtlasBot", "AtlasBot"], ["switch to mabel bot", "mabel bot"], ["Talk to writer bot.", "writer bot"],
    ["go to DesignBot", "DesignBot"], ["Back to operator", "operator"], ["connect me to the operator", "operator"], ["Hey, can you connect me to atlas-bot please", "atlas-bot"]])
    assert.equal(parseSwitchCommand(t), want, t);
  assert.equal(matchSessions("atlas bot", SESS)[0].session.session_id, "a");
  assert.equal(matchSessions("atlas-bot", SESS)[0].session.session_id, "a");
  assert.equal(matchSessions("writer bot", SESS)[0].session.session_id, "c");
  assert.equal(matchSessions("operator", SESS)[0].session.session_id, "d");
  assert.equal(matchSessions("atlas bot on studio mac", SESS)[0].session.session_id, "a");
});
test("mid-sentence phrases are not commands that eat the message", () => {
  const t = "talk to him about the atlas bot shelf labels tomorrow morning";
  const target = parseSwitchCommand(t);
  assert.equal(isExplicitSwitch(t, target), false);
  assert.equal(matchSessions(target, SESS).length, 0);
});
test("answering which one", () => {
  assert.equal(pickOption("two.", ["A", "B"]), 1);
  assert.equal(pickOption("the first one", ["A", "B"]), 0);
  assert.equal(pickOption("writerbot", ["AtlasBot", "WriterBot"]), 1);
});
test("every switch phrasing, with filler, reaches the same session", () => {
  const S = [
    { session_id: "o", name: "Agent Operator", cwd: "/h/.agentoperator/operator", aliases: ["operator"] },
    { session_id: "h", name: "AtlasBot", cwd: "/h/code/AtlasBot", aliases: ["atlasbot"], machine: "studiomac" },
  ];
  const forms = ["back to X", "connect me to X", "put X on the line", "get me X", "switch to X", "talk to X", "go to X"];
  const names = [["operator", "o"], ["the operator", "o"], ["my operator", "o"], ["atlas bot", "h"], ["AtlasBot", "h"]];
  for (const f of forms) for (const [n, id] of names) for (const pre of ["", "hey, ", "ok please "]) {
    const text = pre + f.replace("X", n) + ".";
    assert.equal(matchSession(parseSwitchCommand(text), S)?.session.session_id, id, text);
  }
  assert.equal(parseSwitchCommand("get me to the reading room by noon please and then call"), "reading room by noon please and then call");
  assert.equal(parseSwitchCommand("put the report on the line items"), null);
});

// The command wake word: a command only after "Hey Command".
test("command wake word: the phrase and its transcription variants, only at the start", () => {
  assert.equal(DEFAULT_COMMAND_WAKE, "Hey Command");
  for (const [t, rest] of [["Hey Command, mute", "mute"], ["hey command switch to AtlasBot", "switch to AtlasBot"],
    ["Hey, command. Driving mode on.", "Driving mode on."], ["Hay command, usage", "usage"], ["Hi command speed up", "speed up"],
    ["HEY COMMANDS, repeat that", "repeat that"], ["Hey command.", ""], ["  hey command-mute", "mute"]]) {
    assert.equal(commandWakeRest(t), rest, t);
  }
  for (const t of ["Command, mute", "mute", "I said hey command", "Hey commander, status", "Hey commend me",
    "A command to run the tests", "Hey AtlasBot, mute", "heycommand mute"]) {
    assert.equal(commandWakeRest(t), null, t);
  }
  // one place to change it: the setting commandWake
  assert.equal(commandWakeRest("okay computer, mute", "Okay Computer"), "mute");
  assert.equal(commandWakeRest("hey command, mute", "Okay Computer"), null);
  assert.equal(commandWakeRest("hey command, mute", ""), "mute"); // blank: the default
});

// Every in-message command, with the wake word (acted on) and without (a message, word for word).
const WAKE_COMMANDS = [
  ["switch to AtlasBot", { switchTo: "AtlasBot" }],
  ["connect me to operator", { switchTo: "operator" }],
  ["go back to WriterBot", { switchTo: "WriterBot" }],
  ["talk to the design session", { switchTo: "design" }],
  ["driving mode on", { voice: { kind: "driving", on: true } }],
  ["turn off driving mode", { voice: { kind: "driving", on: false } }],
  ["speak faster", { voice: { kind: "speed", delta: 0.1 } }],
  ["slow down", { voice: { kind: "speed", delta: -0.1 } }],
  ["normal speed", { voice: { kind: "speed", value: 1 } }],
  ["use voice Nova", { voice: { kind: "voice", name: "nova" } }],
  ["wait longer", { voice: { kind: "pause", delta: 0.5 } }],
  ["set pause to 3 seconds", { voice: { kind: "pause", value: 3 } }],
  ["mute", { voice: { kind: "mute", on: true } }],
  ["unmute", { voice: { kind: "mute", on: false } }],
  ["say that again", { voice: { kind: "replay", what: "reply" } }],
  ["repeat the last sentence", { voice: { kind: "replay", what: "sentence" } }],
  ["how much usage is left", { voice: { kind: "usage" } }],
  ["sort by recent", { voice: { kind: "sort", by: "recent" } }],
  ["pin AtlasBot", { voice: { kind: "pin", name: "atlasbot", on: true } }],
  ["hands-free", { voice: { kind: "handsfree" } }],
  ["standby", { voice: { kind: "idle" } }],
  ["voice off", { voice: { kind: "micoff" } }],
];

test("every command works after the wake word", () => {
  for (const [said, want] of WAKE_COMMANDS) {
    for (const t of [`Hey Command, ${said}`, `hey command ${said}.`, `Hay, command. ${said}`]) {
      const c = parseCommand(t);
      assert.ok(c, t);
      if (want.switchTo) assert.equal(c.switchTo, want.switchTo, t);
      if (want.voice) assert.deepEqual(c.voice, want.voice, t);
    }
  }
});

test("without the wake word no command is parsed: the words go to the agent as said", () => {
  for (const [said] of WAKE_COMMANDS) {
    assert.equal(parseCommand(said), null, said);
    assert.equal(parseCommand(`Command ${said}`), null, said); // the whole phrase is needed
  }
  for (const t of ["tell operator the build failed", "I need to tell operator about the build",
    "Can you tell operator to check the logs", "Let AtlasBot know I shelved it", "ask WriterBot for numbers"]) {
    assert.equal(parseCommand(t), null, t);
  }
});

test("the wake word with no command in it: neither a voice command nor a switch", () => {
  for (const t of ["Hey Command, the weather is nice", "Hey command", "hey command, um"]) {
    const c = parseCommand(t);
    assert.ok(c && !c.voice && !c.switchTo, t);
  }
});

console.log(`${passed} passed`);
