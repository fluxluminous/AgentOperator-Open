// Run: node web/tests/spoken.test.mjs
// Numbers, times, versions and names spelled for speech (spoken.js). The cases are in
// spoken-cases.json, which bridge/tests/test_spoken.py loads too, so the page (replays) and the
// bridge (live replies) cannot drift apart.
import assert from "node:assert/strict";
import fs from "node:fs";
import { speakableText, planFrom, locateSentence, findSpokenText } from "../replay.js";
import { spellForSpeech, spellMapped, setLexicon, loadLexicon, parseLexicon, numberWords, yearWords } from "../spoken.js";

const LEX = fs.readFileSync(new URL("../../pronounce.txt", import.meta.url), "utf8");
setLexicon(LEX);
const CASES = JSON.parse(fs.readFileSync(new URL("./spoken-cases.json", import.meta.url), "utf8"));

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("shared cases say what the fixture says", () => {
  const bad = CASES.filter((c) => speakableText(c.in) !== c.say).map((c) => `${c.in}\n  got  ${speakableText(c.in)}\n  want ${c.say}`);
  assert.equal(bad.join("\n"), "");
});

await test("spelling twice changes nothing more", () => {
  for (const c of CASES) assert.equal(spellForSpeech(c.say), c.say);
});

await test("the six examples", () => {
  const s = speakableText;
  assert.equal(s("macOS 15.8.3"), "mac O S fifteen point eight point three");
  assert.equal(s("12:27 PM"), "twelve twenty seven P M");
  assert.equal(s("QZ32-K7"), "Q Z thirty two K seven");
  assert.equal(s("TideKit"), "tide kit");
  assert.equal(s("workmac/studiomac/travelmac"), "work mac, studio mac, travel mac");
  assert.equal(s("$47"), "forty seven dollars");
});

await test("number words match the bridge", () => {
  assert.deepEqual([0, 13, 40, 42, 100, 517, 1299, 10000, 1500000].map(numberWords), [
    "zero", "thirteen", "forty", "forty two", "one hundred", "five hundred seventeen",
    "one thousand two hundred ninety nine", "ten thousand", "one million five hundred thousand"]);
  assert.deepEqual([2026, 2005, 1905, 1900, 2000].map(yearWords), [
    "twenty twenty six", "two thousand five", "nineteen oh five", "nineteen hundred", "two thousand"]);
});

await test("dictionary: one line a word, case rules as the bridge has them", () => {
  const words = new Map(parseLexicon(LEX));
  for (const w of ["TideKit", "Ines", "Xcode", "Gnocchi", "Kokoro", "tmux", "ssh", "macOS", "mDB", "kitchenmac", "Quinoa", "Segue"]) {
    assert.ok(words.has(w), w);
  }
  assert.equal(words.has("Claude"), false); // said as written: kept in the file as a record only
  assert.equal(spellForSpeech("github and Tmux"), "git hub and tee mux");
  assert.equal(spellForSpeech("an id, Id, ID"), "an id, Id, I D");
  assert.equal(spellForSpeech("A TideKit-based app for Ines"), "A tide kit-based app for ee ness");
  assert.equal(spellForSpeech("workmac.local and studiomac.your-tailnet.ts.net"), "workmac.local and studiomac.your-tailnet.ts.net");
});

await test("the page fetches the bridge's dictionary", async () => {
  setLexicon("");
  assert.equal(spellForSpeech("Ines"), "Ines");
  await loadLexicon(async (url) => ({ ok: url === "api/pronounce", text: async () => "Ines = ee ness" }));
  assert.equal(spellForSpeech("Ines"), "ee ness");
  setLexicon(LEX);
});

// The read-along: a live sentence now arrives spelled ("fifteen point eight point three"), the
// bubble shows "15.8.3". The highlight must cover the shown words, start to end.
const REPLY = "Shipped it. macOS 15.8.3 landed at 12:27 PM on workmac/studiomac/travelmac. " +
  "Load the QZ32-K7 for $47 at 1.25x. The TideKit notes went to Ines. Done.";

await test("read-along finds spelled sentences and lights the shown text", () => {
  const at = (t, s, f = 0) => { const r = locateSentence(t, s, f); return r && t.slice(r[0], r[1]); };
  assert.equal(at(REPLY, speakableText("macOS 15.8.3 landed at 12:27 PM on workmac/studiomac/travelmac.")),
    "macOS 15.8.3 landed at 12:27 PM on workmac/studiomac/travelmac.");
  assert.equal(at(REPLY, speakableText("Load the QZ32-K7 for $47 at 1.25x.")), "Load the QZ32-K7 for $47 at 1.25x.");
  assert.equal(at(REPLY, "The tide kit notes went to ee ness."), "The TideKit notes went to Ines.");
  assert.equal(at(REPLY, "Done.", REPLY.indexOf("Ping")), "Done.");
  // a sentence spoken before this change (unspelled) still lands
  assert.equal(at(REPLY, "The TideKit notes went to Ines."), "The TideKit notes went to Ines.");
  // a spelled sentence with a stand-in in it
  const L = "See https://app.asana.com/1/2/task/3 for v0.18.3 notes. Next.";
  assert.equal(at(L, speakableText("See https://app.asana.com/1/2/task/3 for v0.18.3 notes.")),
    "See https://app.asana.com/1/2/task/3 for v0.18.3 notes.");
  // which bubble: the one that holds it
  assert.equal(findSpokenText(["Hello there.", REPLY], "The tide kit notes went to ee ness."), 1);
  assert.equal(findSpokenText(["macOS 15.7.4 here.", REPLY], speakableText("macOS 15.8.3 landed at 12:27 PM")), 1);
});

await test("a spelled span maps back onto its source", () => {
  const t = "At 12:27 PM.";
  const { s, map } = spellMapped(t);
  assert.equal(s, "At twelve twenty seven P M.");
  assert.equal(map.length, s.length);
  assert.equal(map[s.indexOf("twelve")], t.indexOf("12"));
  assert.equal(map[s.indexOf(".") - 1] + 1, t.indexOf("."));
});

await test("replay plans keep shown offsets while speaking spelled words", () => {
  const plan = planFrom([REPLY]);
  const p = plan.find((x) => x.text.startsWith("Load"));
  assert.equal(p.text, "Load the Q Z thirty two K seven for forty seven dollars at one point two five times.");
  assert.equal(REPLY.slice(p.start, p.end), "Load the QZ32-K7 for $47 at 1.25x.");
});

await test("session and machine names the bridge serves are said as words", () => {
  setLexicon(LEX + "\n# Session and machine names\nAtlasBot = Atlas Bot\nBAKERY-WORKMAC = Bakery work mac\nDesign-Bot = Design Bot\n");
  try {
    assert.equal(spellForSpeech("AtlasBot on BAKERY-WORKMAC, atlasbot on travelmac."), "Atlas Bot on Bakery work mac, Atlas Bot on travel mac.");
    assert.equal(spellForSpeech("Design-Bot is done."), "Design Bot is done.");
    assert.equal(spellForSpeech("The robot and atlasbot.py stay."), "The robot and atlasbot.py stay.");
    assert.equal(spellForSpeech("Atlas Bot"), "Atlas Bot");
  } finally {
    setLexicon(LEX);
  }
});

console.log(`${passed} passed`);
