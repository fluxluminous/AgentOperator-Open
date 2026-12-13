// The errands run by voice (L-254, Dec 12, 2026). Casey, Dec 10: [the owner's words, omitted]
// "Hey Command,
// errands" starts the run, "Hey Command, errands off" ends it (the bridge keeps it, errands.py); only after
// the command wake word, so "errands" said to an agent stays a message.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parseVoiceCommand, parseCommand } from "../commands.js";

test("errands on", () => {
  for (const t of ["errands", "Errands on.", "start errands", "starting errands", "I'm doing errands", "doing errands", "errand run", "errands mode", "start an errands run", "going on errands", "errands day"]) {
    assert.deepEqual(parseVoiceCommand(t), { kind: "errands", on: true }, t);
  }
});

test("errands off", () => {
  for (const t of ["errands off", "end errands", "stop errands", "done with errands", "finished errands", "back from errands", "errands done", "errands mode off", "errands over"]) {
    assert.deepEqual(parseVoiceCommand(t), { kind: "errands", on: false }, t);
  }
});

test("only after the command wake word, and not ordinary sentences", () => {
  assert.equal(parseCommand("errands"), null);
  assert.deepEqual(parseCommand("Hey Command, errands").voice, { kind: "errands", on: true });
  for (const t of ["add this to my errands list", "what errands do I have", "errands for tomorrow"]) assert.equal(parseVoiceCommand(t), null, t);
});

test("the app posts the run to the bridge and says it", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.match(app, /if \(vc\.kind === "errands"\) \{/);
  assert.match(app, /fetch\("api\/errands", \{ method: "POST"/);
  assert.match(app, /"Errands on\." : "Errands off\."/);
});
