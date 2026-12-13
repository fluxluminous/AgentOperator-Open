// Run: node web/tests/speechnoise.test.mjs
// Spoken text skips what is noise when heard (Casey, 2026-11-18). chunker.py says the same
// words (bridge/tests/test_chunker.py has the same cases).
import assert from "node:assert/strict";
import { speakableText, cleanNoise, planFrom, locateSentence, findSpokenText } from "../replay.js";
import { siteName, isCommand, standInOnly } from "../speechnoise.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const ASANA = "https://app.asana.com/1/10000000000001/project/10000000000002/task/1000000000000003";
const REPLY = "Shelved for now. The V3 fix is written and parked on feat/casey-sim-editor.\n\n" +
  `${ASANA}\n\nHow's the API key coming along?`;

test("the screenshot's reply: the link is 'link to asana.com', never digits", () => {
  assert.deepEqual(planFrom([REPLY]).map((p) => p.text), [
    "Shelved for now.", "The V three fix is written and parked on feat/casey-sim-editor.",
    "link to asana.com", "How's the API key coming along?"]);
  assert.equal(speakableText(`The task: ${ASANA}.`), "The task: link to asana.com.");
});

test("noise said short", () => {
  const s = cleanNoise; // before spelling (spoken.test.mjs)
  assert.equal(s("Session b2b85aee-0000-c38d-908b-52558be3f725 is live."), "Session an id is live.");
  assert.equal(s("Commit 0b6d289 landed."), "Commit 0b6d landed.");
  assert.equal(s("Build 2611181450 is out."), "Build a long number is out.");
  assert.equal(s("Run `ssh -T git@github.com` first."), "Run a command first.");
  assert.equal(s("Use `npm test`, then `./run.sh --now`."), "Use a command, then a command.");
  assert.equal(s("Run `scripts/deploy_all.sh` now."), "Run deploy_all.sh now.");
  assert.equal(s("Read `/Users/sam/code/AgentOperator/docs/wiki/LESSONS.md` first."), "Read LESSONS.md first.");
  assert.equal(s("The file /tmp/claude-501/x/1795044806.json is big."), "The file a file path is big.");
  assert.equal(s("Remote is git@github.com:exampleorg/AgentOperator.git now."), "Remote is a git address now.");
  assert.equal(s("See github.com/exampleorg/AgentOperator for it."), "See link to github.com for it.");
  assert.equal(s("Open www.example.co.uk/a/b today."), "Open link to example.co.uk today.");
  // The same link merges only with nothing but a space or comma between (2026-11-18 audit).
  assert.equal(s("Both https://a.com/x and https://a.com/y here."), "Both link to a.com and link to a.com here.");
  assert.equal(s("Both https://a.com/x, https://a.com/y here."), "Both link to a.com here.");
  assert.deepEqual(planFrom(["Run this:\n```bash\nssh -T git@github.com\nscripts/deploy_all.sh\n```\nDone."]).map((p) => p.text),
    ["Run this:", "A bash code block, 2 lines, is in the message.", "Done."]);
});

test("audit over-reach fixed (chunker.py test_audit_over_reach_fixed)", () => {
  const c = cleanNoise;
  assert.equal(c("TideOS on bluemac/redmac/greenmac."), "TideOS on bluemac, redmac, greenmac.");
  assert.equal(c("Today is 11/18/2026."), "Today is 11/18/2026.");
  assert.equal(c("The branch fix/ble/scan-retry."), "The branch fix, ble, scan-retry.");
  assert.equal(c("The 1/2.5 ratio, v1/v2.0."), "The 1/2.5 ratio, v1/v2.0.");
  assert.equal(c("Edit screenshot.png and Genki-Wave.jpg please"), "Edit an image and an image please");
  assert.equal(c("Use `count > 0` and `a -> b` and `x => y`."), "Use count > 0 and a -> b and x => y.");
  assert.equal(c("Edit voice/bridge/app/chunker.py and ~/a/b now."), "Edit chunker.py and b now.");
  assert.equal(c("Run `tail -n 5 log` and `npm test`."), "Run a command and a command.");
});

test("what is worth hearing is kept", () => {
  for (const t of ["In 2026 it costs $599 at 4:35 PM, 90% at 1.25x.", "Use main and lockCueMode.",
    "Pi is 3.14159265 and 1,234,567 people came.", "Call 155-123-4567 today.", "Flag --now is banned.",
    "V2 and V3 on feat/casey-sim-editor, 24/7.", "Email a@b.com now.", "Ticket 123456 is open.", "Price $1234567 total."]) {
    assert.equal(cleanNoise(t), t);
  }
  assert.equal(speakableText("Use `main` and `lockCueMode`."), "Use main and lockCueMode.");
  assert.equal(isCommand("main"), false);
  assert.equal(isCommand("the API"), false);
  assert.equal(isCommand("git push"), true);
});

test("site names and stand-ins", () => {
  assert.equal(siteName("app.asana.com"), "asana.com");
  assert.equal(siteName("news.bbc.co.uk"), "bbc.co.uk");
  assert.equal(siteName("amazon.com"), "amazon.com");
  assert.equal(standInOnly("link to asana.com"), true);
  assert.equal(standInOnly("a long number."), true);
  assert.equal(standInOnly("The link to asana.com"), false);
});

test("three links in a row are said once", () => {
  assert.deepEqual(planFrom(["https://a.com/1\nhttps://a.com/2\nhttps://a.com/3\nhttps://b.com/4\nDone."]).map((p) => p.text),
    ["link to a.com", "link to b.com", "Done."]);
});

// The read-along: the live path gets the bridge's spoken sentence and finds it in the shown
// text. Shown text is untouched; the highlight must still cover the link or number.
test("read-along finds sentences with stand-ins and lights the shown link", () => {
  const at = (t, s, f = 0) => { const r = locateSentence(t, s, f); return r && t.slice(r[0], r[1]); };
  const afterFix = REPLY.indexOf("editor.") + 7;
  assert.equal(at(REPLY, "link to asana.com", afterFix), ASANA);
  assert.equal(at(REPLY, "How's the API key coming along?", REPLY.indexOf(ASANA) + ASANA.length), "How's the API key coming along?");
  const B = "Build 2611181450 is out. Next one soon.";
  assert.equal(at(B, "Build a long number is out."), "Build 2611181450 is out.");
  const C = `The task: ${ASANA}. Done.`;
  assert.equal(at(C, "The task: link to asana.com."), `The task: ${ASANA}.`);
  const D = `${ASANA}, then reply.`;
  assert.equal(at(D, "link to asana.com, then reply."), D);
  const E = "Run `scripts/deploy_all.sh` now. Then rest.";
  assert.equal(at(E, "Run deploy_all.sh now."), "Run `scripts/deploy_all.sh` now.");
  // which bubble: the one holding the words
  assert.equal(findSpokenText(["Hello there.", B], "Build a long number is out."), 1);
  assert.equal(findSpokenText(["Hello there.", B], "link to asana.com"), -1);
});

console.log(`${passed} passed`);
