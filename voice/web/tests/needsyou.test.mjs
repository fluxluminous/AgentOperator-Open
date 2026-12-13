// Run: node web/tests/needsyou.test.mjs
// The needs-you card and the restart sheet: what is shown for a screen, when the page looks at
// a terminal, how a spoken answer maps to one option, and the restart sheet's words.
import assert from "node:assert/strict";
import { firstWords, shouldLook, othersWaiting, nextOf, cardModel, matchSpoken, restartWords, shortLabel, doneWords, unclearWords, explainText, summaryLines, SUMMARY_WORDS, ARM_MS, WAIT_CODES, described, describedSpeech, WARM_MS } from "../needsyou.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const CHOICE = { state: "none", kind: "choice", numbered: true, name: "FitBot", machine: "redmac", fingerprint: "fp1",
  question: "Do you want to proceed?", context: ["Bash command", "touch made.txt", "Do you want to proceed?"],
  options: [{ n: 1, index: 0, label: "Yes", detail: "", selected: true, caution: false },
    { n: 2, index: 1, label: "Yes, and don't ask again for touch commands", detail: "", selected: false, caution: true },
    { n: 3, index: 2, label: "No", detail: "", selected: false, caution: false }], lines: ["..."] };

test("first words of a long text end with three dots", () => {
  assert.equal(firstWords("one two three"), "one two three");
  assert.equal(firstWords("a b c d e f g h i j k l m n", 12), "a b c d e f g h i j k l...");
  assert.equal(firstWords("  spaced   out  "), "spaced out");
  assert.equal(firstWords(""), "");
});

test("the page looks at a terminal only when something says it needs him", () => {
  assert.equal(shouldLook({ mode: "relay", state: "idle" }, []), false);
  assert.equal(shouldLook({ mode: "relay", state: "working" }, []), false);
  assert.equal(shouldLook({ mode: "relay", state: "needs_attention" }, []), true);
  assert.equal(shouldLook({ mode: "sdk", state: "needs_attention" }, []), false);
  for (const c of ["menu", "unsent_text"]) assert.equal(shouldLook({ mode: "relay", state: "idle" }, [c]), true);
  // His own words typed and not taken yet: the bridge is still sending them, nothing to ask.
  for (const c of ["not_submitted", "stuck", "behind"]) assert.equal(shouldLook({ mode: "relay", state: "idle" }, [c]), false);
  assert.ok(!WAIT_CODES.has("stuck") && !WAIT_CODES.has("not_submitted"));
});

test("a choice prompt: the question, every option as a button, none marked as default", () => {
  const m = cardModel(CHOICE);
  assert.equal(m.kind, "choice");
  assert.equal(m.title, "FitBot is asking");
  assert.equal(m.question, "Do you want to proceed?");
  assert.deepEqual(m.options.map((o) => [o.choice, o.label, o.caution]), [[1, "Yes", false], [2, "Yes, and don't ask again for touch commands", true], [3, "No", false]]);
  assert.ok(!m.options.some((o) => "selected" in o || "default" in o)); // the terminal's highlight is not carried over
  assert.equal(m.fingerprint, "fp1");
});

test("an unnumbered menu answers by position", () => {
  const m = cardModel({ ...CHOICE, numbered: false, options: [{ n: null, index: 0, label: "No, exit", caution: true }, { n: null, index: 1, label: "Yes, I trust this folder" }] });
  assert.deepEqual(m.options.map((o) => o.choice), [1, 2]);
});

test("a prompt for a password or sign-in has no buttons: it needs him at the Mac", () => {
  const m = cardModel({ ...CHOICE, needs_mac: true, lines: ["Paste code here if prompted >"] });
  assert.equal(m.kind, "mac");
  assert.equal(m.text, "This needs you at the Mac.");
  assert.equal(m.options, undefined);
  assert.deepEqual(m.lines, ["Paste code here if prompted >"]);
  assert.equal(m.ask, "");
});

test("a password prompt's card says what the terminal asks, in its own words (Dec 9)", () => {
  const m = cardModel({ state: "none", kind: "text", name: "2DBot", needs_mac: true, mac_why: "secret",
    mac_say: "This asks for a password or code. Type it at the Mac.", ask: "Enter passphrase for key '/x/id_ed25519':",
    lines: ["Enter passphrase for key '/x/id_ed25519':"] });
  assert.equal(m.title, "2DBot needs you"); // "at the Mac" left the title on 2026-12-09: he answers here
  assert.equal(m.ask, "Enter passphrase for key '/x/id_ed25519':");
});

test("unsent text shows only when a message of his waits on it, or he asked", () => {
  const typed = { state: "typed", kind: "box", typed: "please remember to check the weather report before the morning standup tomorrow and more", whose: "other", name: "FitBot", fingerprint: "t1" };
  assert.equal(cardModel(typed), null); // someone is typing at the Mac: not his business
  assert.equal(cardModel(typed, { codes: ["menu"] }), null);
  const m = cardModel(typed, { codes: ["unsent_text"] });
  assert.equal(m.kind, "typed");
  assert.equal(m.text, "Unsent text in FitBot's terminal: «please remember to check the weather report before...»");
  assert.equal(m.full, typed.typed);
  assert.equal(cardModel(typed, { asked: true }).kind, "typed");
});

test("his own message waiting in the box is never asked about: the app is sending it (2026-11-19)", () => {
  const ours = { state: "typed", kind: "box", typed: "Anything we should be doing right now? I'm about to go to bed", whose: "ours", name: "OperatorLab", fingerprint: "t2" };
  for (const codes of [["not_submitted"], ["stuck"], ["unsent_text"], []]) assert.equal(cardModel(ours, { codes }), null, codes.join());
  assert.equal(cardModel(ours, { asked: true }).kind, "typed"); // he opened it himself: shown
});

test("an empty box, a failed read and an unreadable screen he did not ask about show nothing", () => {
  assert.equal(cardModel({ state: "empty", kind: "box" }, { asked: true }), null);
  assert.equal(cardModel({ state: "unknown" }, { asked: true }), null);
  assert.equal(cardModel(null), null);
  const text = { state: "none", kind: "text", options: [], lines: ["Press Enter to continue"], name: "X" };
  assert.equal(cardModel(text), null);
  assert.equal(cardModel(text, { codes: ["menu"] }).kind, "text");
  assert.equal(cardModel(text, { asked: true }).kind, "text");
});

test("a spoken answer is one option's number or its first words, else nothing", () => {
  const ops = cardModel(CHOICE).options;
  assert.equal(matchSpoken("two", ops), 2);
  assert.equal(matchSpoken("Option 3.", ops), 3);
  assert.equal(matchSpoken("number one", ops), 1);
  assert.equal(matchSpoken("no", ops), 3);
  assert.equal(matchSpoken("Yes.", ops), 1); // the whole label of exactly one option
  assert.equal(matchSpoken("yes and don't ask", ops), 2);
  assert.equal(matchSpoken("seven", ops), null);
  assert.equal(matchSpoken("maybe later", ops), null);
  assert.equal(matchSpoken("", ops), null);
  assert.equal(matchSpoken("yes", [{ choice: 1, label: "Yes, once" }, { choice: 2, label: "Yes, always" }]), null); // not clearly one
});

test("the restart sheet says what will happen in plain words", () => {
  const run = restartWords({ can: true, running: true, kind: "persona" }, "FitBot");
  assert.equal(run.title, "Restart FitBot?");
  assert.match(run.body, /The conversation is kept\./);
  assert.equal(run.action, "Restart");
  const stopped = restartWords({ can: true, running: false }, "FitBot");
  assert.equal(stopped.action, "Start again");
  assert.match(stopped.body, /FitBot is stopped\..*The conversation is kept\./);
  const no = restartWords({ can: false, why: "This session was not started by Agent Operator. Restart it where it was started." }, "Mystery");
  assert.equal(no.action, undefined);
  assert.match(no.body, /not started by Agent Operator/);
  assert.equal(restartWords({ can: true, waiting: true }, "X").action, undefined);
  assert.equal(restartWords(null, "X").body, "Checking...");
});

test("no em dashes in any words, and taps are held off for a moment", () => {
  const words = [cardModel(CHOICE), cardModel({ ...CHOICE, needs_mac: true }), restartWords({ can: true, running: true }, "X"), restartWords({ can: true, running: false }, "X"), restartWords({ can: false }, "X")];
  assert.ok(!JSON.stringify(words).includes(String.fromCharCode(0x2014)));
  assert.ok(ARM_MS >= 500);
});

test("a question's free-text option, Cancel and options off screen reach the card", () => {
  const q = { ...CHOICE, question: "Which colour do you like?", can_cancel: true, hidden: 3, scrolled: true,
    options: [{ n: 1, index: 0, label: "Red", detail: "", selected: true }, { n: 4, index: 3, label: "Type something.", free_text: true }] };
  const m = cardModel(q);
  assert.equal(m.cancel, true);
  assert.equal(m.hidden, 3);
  assert.deepEqual(m.options.map((o) => [o.choice, o.text]), [[1, false], [4, true]]);
  assert.equal(cardModel(CHOICE).cancel, false);
});

test("Done words name the option without its column description, and what the terminal printed", () => {
  assert.equal(shortLabel("Opus 5.5               For complex work and everyday tasks"), "Opus 5.5");
  assert.equal(shortLabel("Fable 5.2 ✔"), "Fable 5.2");
  assert.equal(doneWords("Opus 5.5               For complex work", "Set model to Opus 5.5 for this session only"),
    "Done: Opus 5.5. The terminal says: Set model to Opus 5.5 for this session only");
  assert.equal(doneWords("No", null), "Done: No.");
});

test("the pop-up's candidates: other relay sessions blocked on a prompt, taken in turn", () => {
  const rows = [{ session_id: "a", mode: "relay", state: "needs_attention" }, { session_id: "b", mode: "relay", state: "idle" },
    { session_id: "c", mode: "sdk", state: "needs_attention" }, { session_id: "d", mode: "relay", state: "needs_attention" },
    { session_id: "e", mode: "relay", state: "idle" }];
  const codes = (sid) => (sid === "e" ? ["menu"] : []);
  assert.deepEqual(othersWaiting(rows, null, codes), ["a", "d", "e"]);
  assert.deepEqual(othersWaiting(rows, "a", codes), ["d", "e"]); // never the open session
  assert.deepEqual(othersWaiting(null, "a"), []);
  assert.equal(nextOf([], "x"), null);
  assert.equal(nextOf(["a", "d"], null), "a");
  assert.equal(nextOf(["a", "d"], "a"), "d");
  assert.equal(nextOf(["a", "d"], "d"), "a");
  assert.equal(nextOf(["a", "d"], "gone"), "a");
});

test("a permission prompt in plain words: the first line says who wants what, the raw command kept (2026-11-29)", () => {
  const about = { kind: "command", what: "wants to run a command to query a database (q ...)", say: "wants to query a database",
    hint: "Looks read-only: the query only reads (SELECT).", risk: "read", command: "q '{\"query\":\"SELECT 1\"}'",
    target: "Find functions that call resolve_hourly_rate" };
  const m = cardModel({ ...CHOICE, name: "CoinProjects", about, unclear: false,
    options: [{ n: 1, index: 0, label: "Yes" }, { n: 2, index: 1, label: "No" }] });
  assert.equal(m.title, "CoinProjects wants to run a command to query a database (q ...)");
  assert.equal(m.plain, true);
  assert.equal(m.hint, "Looks read-only: the query only reads (SELECT).");
  assert.equal(m.note, "Find functions that call resolve_hourly_rate");
  assert.equal(m.command, "q '{\"query\":\"SELECT 1\"}'");
  assert.deepEqual(m.options.map((o) => [o.choice, o.label]), [[1, "Yes"], [2, "No"]]);
  // no plain words (a question, an older bridge): as before
  const q = cardModel(CHOICE);
  assert.equal(q.title, "FitBot is asking");
  assert.equal(q.plain, false);
  // not confident: the card says the details could not be read
  assert.equal(cardModel({ ...CHOICE, unclear: true }).unclear, true);
});

test("a prompt that could not be read: a plain card, only certain answers, never garbage (2026-12-04)", () => {
  const about = { kind: "command", what: "is asking permission to run a command", say: "is asking permission to run a command",
    hint: "", risk: "", command: "", target: "" };
  const base = { ...CHOICE, name: "DeskBot", about, unclear: true, gate: true, question: "", context: [] };
  const m = cardModel({ ...base, more_at_mac: 1,
    options: [{ n: 1, index: 0, label: "Yes" }, { n: 3, index: 2, label: "No" }] });
  assert.equal(m.title, "DeskBot is asking permission to run a command");
  assert.equal(m.note, "");
  assert.equal(m.command, "");
  assert.deepEqual(m.options.map((o) => [o.choice, o.label]), [[1, "Yes"], [3, "No"]]);
  assert.equal(unclearWords(m), "Part of this agent's screen could not be read. Open it to see the whole screen. Its other choice is only there.");
  // keys not certain: no buttons, the card still says what it is
  const none = cardModel({ ...base, options: [], more_at_mac: 3 });
  assert.equal(none.kind, "choice");
  assert.equal(none.options.length, 0);
  assert.equal(unclearWords(none), "Part of this agent's screen could not be read. Open it to see the whole screen. Answer it there.");
  // a choice with no options that is not such a prompt is no card, as before
  assert.equal(cardModel({ ...CHOICE, options: [] }), null);
});

test("the helper's explanation: Explaining... at once, then its sentences; nothing when it failed (2026-12-04)", () => {
  const about = { kind: "command", what: "wants to run a command to delete files (rm ...)", say: "wants to delete files",
    hint: "Heads up: it looks like this may delete files and use force (rm, rm -f).", risk: "change",
    command: "rm -f *", target: "Refetch store data with default client" };
  const v = { ...CHOICE, name: "DeskBot", about, options: [{ n: 1, index: 0, label: "Yes" }, { n: 2, index: 1, label: "No" }] };
  const pending = cardModel({ ...v, explain: { state: "pending" } });
  assert.equal(explainText(pending.explain), "Explaining...");
  assert.deepEqual(pending.options.map((o) => o.label), ["Yes", "No"]); // the buttons never wait
  assert.equal(pending.hint, about.hint); // the risk line and the command stay
  assert.equal(pending.command, "rm -f *");
  const ready = cardModel({ ...v, explain: { state: "ready", what: "It wants to delete the store files it downloaded.",
    why: "You asked it to audit the store.", risk: "Only its own scratch folder.", say: "wants to delete the store files it downloaded" } });
  assert.equal(explainText(ready.explain), "It wants to delete the store files it downloaded. You asked it to audit the store. Only its own scratch folder.");
  assert.equal(explainText(cardModel({ ...v, explain: { state: "failed" } }).explain), "");
  assert.equal(explainText(cardModel({ ...v, explain: null }).explain), "");
  assert.equal(explainText(cardModel({ ...v, explain: { state: "skipped" } }).explain), "");
  // no plain words (a question): never an explanation
  assert.equal(cardModel({ ...CHOICE, explain: { state: "pending" } }).explain, null);
});

test("the summary: the agent's own words, Claude Code's reason, or a plain none; nothing with the setting off (2026-12-07)", () => {
  // The 2026-12-07 screenshot: header and description off the top, the reason line under the command.
  const s = { state: "ready", said: "Comment out the other board defines in config.h", source: "transcript", tool: "Bash",
    warning: "Dangerous rm operation on possibly-empty variable", risk: "change",
    hint: "Heads up: it looks like this may delete files and use force (rm, rm -rf).", none: false };
  assert.deepEqual(summaryLines(s), [
    { cls: "ny-said", text: 'It says: "Comment out the other board defines in config.h"' },
    { cls: "ny-warn", text: "Warning: Dangerous rm operation on possibly-empty variable" },
    // the fleet's hint line, its existing words unchanged (SUMMARY_HINT, his yes Dec 7: "Yes, please.")
    { cls: "ny-hint ny-hint-change", text: "Heads up: it looks like this may delete files and use force (rm, rm -rf)." }]);
  assert.deepEqual(summaryLines({ ...s, said: "", warning: "", risk: "read", hint: "Looks read-only." }),
    [{ cls: "ny-hint", text: "Looks read-only." }]);
  // no description: said plainly, never invented
  assert.deepEqual(summaryLines({ ...s, said: "", none: true, warning: "", hint: "" }),
    [{ cls: "ny-said ny-said-none", text: "No description available." }]);
  // an Edit: nothing to say beyond the title
  assert.deepEqual(summaryLines({ state: "ready", said: "", none: false, warning: "", hint: "", tool: "Edit" }), []);
  // setting off (the bridge sends none), still reading, or an older bridge: the card as before
  for (const off of [null, undefined, { state: "pending" }]) assert.deepEqual(summaryLines(off), []);
  const about = { kind: "", what: "is asking for permission", say: "is asking for permission", hint: "", risk: "", command: "", target: "" };
  const m = cardModel({ ...CHOICE, name: "Retro Core (Blue Mac)", about, gate: true, summary: s,
    options: [{ n: 1, index: 0, label: "Yes" }, { n: 2, index: 1, label: "No" }] });
  assert.equal(m.title, "Retro Core (Blue Mac) is asking for permission");
  assert.deepEqual(m.options.map((o) => o.label), ["Yes", "No"]); // the buttons never change
  assert.deepEqual(m.context, CHOICE.context); // the details stay
  // our own words are only the labels, with no long dashes
  for (const w of Object.values(SUMMARY_WORDS)) assert.ok(!/[\u2014\u2013]/.test(w));
});

test("a guard ask (F-148): the card leads with one plain line saying why it asks, on described cards too", () => {
  const line = "Why it asks: this agent reads email, messages or web pages from other people, and it wants to reach another Mac.";
  const s = { state: "ready", said: "Copy the digest to the shop Mac", source: "transcript", tool: "Bash", warning: "", risk: "", hint: "", none: false, guard: line };
  assert.deepEqual(summaryLines(s), [
    { cls: "ny-guard", text: line },
    { cls: "ny-said", text: 'It says: "Copy the digest to the shop Mac"' }]);
  assert.deepEqual(summaryLines({ ...s, guard: undefined }), [{ cls: "ny-said", text: 'It says: "Copy the digest to the shop Mac"' }]);
});

test("DemoBot's card (2026-12-07, 9:28 PM): a sub-agent's words, the whole reason paragraph, and the hint", () => {
  // Before: the bridge found no tool call (it was in a sub-agent's transcript) and sent only none.
  const before = { state: "ready", said: "", source: "", tool: "", warning: "", risk: "", hint: "", none: true };
  assert.deepEqual(summaryLines(before), [{ cls: "ny-said ny-said-none", text: "No description available." }]);
  const reason = "Claude Code can't be sure it read this command the way the shell will, so it can't rule out a "
    + "dangerous removal. Read the command, and don't go ahead if you can't tell what it does.";
  const s = { state: "ready", said: "Run headless iPad long-press test", source: "transcript", tool: "Bash",
    warning: reason, risk: "change", hint: "Heads up: it looks like this may overwrite files and overwrite a file (cp, > redirect).", none: false };
  assert.deepEqual(summaryLines(s), [
    { cls: "ny-said", text: 'It says: "Run headless iPad long-press test"' },
    { cls: "ny-warn", text: `Warning: ${reason}` }, // in full, never clipped on the page
    { cls: "ny-hint ny-hint-change", text: "Heads up: it looks like this may overwrite files and overwrite a file (cp, > redirect)." }]);
  const about = { kind: "", what: "is asking for permission", say: "is asking for permission", hint: "", risk: "", command: "", target: "" };
  const context = ["await browser.close();", "})();", "EOF", "cp ../ipad-layout-1207/revoke.js . && nice -n 19 node lp.js 2>&1 | tail -20",
    "Claude Code can't be sure it read this command the way the shell will, so it", "Do you want to proceed?"];
  const m = cardModel({ ...CHOICE, name: "DemoBot", about, gate: true, summary: s, context, cancel: true,
    options: [{ n: 1, index: 0, label: "Yes" }, { n: 2, index: 1, label: "No" }] });
  assert.equal(m.title, "DemoBot is asking for permission");
  assert.deepEqual(m.options.map((o) => o.label), ["Yes", "No"]);
  assert.deepEqual(m.context, context); // the raw rows stay under Show details
});

test("AntiChat's card (Dec 10, 8:31 AM): a cut-off prompt carries the helper's description, spoken whole", () => {
  // "Still doesn't show a plain English translated description of what this is even asking": the
  // header was off the pane (kind ""), so the bridge never started the helper and the card had none.
  const about = { kind: "", what: "is asking for permission", say: "is asking for permission", hint: "", risk: "", command: "", target: "" };
  const explain = { state: "ready", what: "It wants to rewrite a comment in its YouTube filter file and then search that file.",
    why: "It is in the middle of building the off-topic button.", risk: "Claude Code could not fully check this command.",
    say: "", speak: "It wants to rewrite a comment in its YouTube filter file and then search that file. It is in the middle of building the off-topic button." };
  const m = cardModel({ ...CHOICE, name: "AntiChat", about, gate: true, explain,
    options: [{ n: 1, index: 0, label: "Yes" }, { n: 2, index: 1, label: "No" }] });
  assert.equal(m.plain, true);
  assert.equal(described(m), true); // the description leads, the command goes under Details
  assert.equal(explainText(m.explain), `${explain.what} ${explain.why} ${explain.risk}`);
  assert.equal(describedSpeech(m.explain), explain.speak);
  assert.equal(describedSpeech({ state: "pending" }), "");
  assert.equal(describedSpeech({ state: "ready", what: "x", say: "wants to x" }), ""); // an old bridge: no speak
  assert.equal(describedSpeech({ state: "ready", speak: "  It wants\n to go.  " }), "It wants to go.");
  assert.ok(WARM_MS >= 60000);
});

console.log(`\n${passed} passed`);
