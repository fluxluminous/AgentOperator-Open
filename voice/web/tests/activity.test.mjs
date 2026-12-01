import { test } from "node:test";
import assert from "node:assert/strict";
import { activityText, toolWords } from "../activity.js";

test("common tools in plain words", () => {
  assert.equal(toolWords("Bash"), "running a command");
  assert.equal(toolWords("Read"), "reading files");
  assert.equal(toolWords("Grep"), "searching files");
  assert.equal(toolWords("Edit"), "editing files");
  assert.equal(toolWords("Agent"), "asking a helper");
});

test("an unknown tool is just Working, never its raw name", () => {
  assert.equal(activityText("mcp__fleet__message_session"), "Working");
  assert.equal(activityText(undefined), "Working");
});

test("the word count shows from the second step", () => {
  assert.equal(activityText("Bash", 1), "Working: running a command");
  assert.equal(activityText("Read", 6), "Working: reading files · 6 steps");
});
