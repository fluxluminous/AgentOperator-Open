// Run: node web/tests/needsyou.test.mjs
// The needs-you card and the restart sheet: what is shown for a screen, when the page looks at
// a terminal, how a spoken answer maps to one option, and the restart sheet's words.
import assert from "node:assert/strict";
import { firstWords, shouldLook, othersWaiting, nextOf, cardModel, matchSpoken, restartWords, shortLabel, doneWords, ARM_MS, WAIT_CODES } from "../needsyou.js";

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`ok - ${name}`);
}

const CHOICE = { state: "none", kind: "choice", numbered: true, name: "AtlasBot", machine: "studiomac", fingerprint: "fp1",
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
  // The owner's own words typed and not taken yet: the bridge is still sending them, nothing to ask.
  for (const c of ["not_submitted", "stuck", "behind"]) assert.equal(shouldLook({ mode: "relay", state: "idle" }, [c]), false);
  assert.ok(!WAIT_CODES.has("stuck") && !WAIT_CODES.has("not_submitted"));
});

test("a choice prompt: the question, every option as a button, none marked as default", () => {
  const m = cardModel(CHOICE);
  assert.equal(m.kind, "choice");
  assert.equal(m.title, "AtlasBot is asking");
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
});

test("unsent text shows only when a message of his waits on it, or he asked", () => {
  const typed = { state: "typed", kind: "box", typed: "please remember to update the overdue list before the reading room opens tomorrow and more", whose: "other", name: "AtlasBot", fingerprint: "t1" };
  assert.equal(cardModel(typed), null); // someone is typing at the Mac: not the owner's business
  assert.equal(cardModel(typed, { codes: ["menu"] }), null);
  const m = cardModel(typed, { codes: ["unsent_text"] });
  assert.equal(m.kind, "typed");
  assert.equal(m.text, "Unsent text in AtlasBot's terminal: «please remember to update the overdue list before...»");
  assert.equal(m.full, typed.typed);
  assert.equal(cardModel(typed, { asked: true }).kind, "typed");
});

test("his own message waiting in the box is never asked about: the app is sending it", () => {
  const ours = { state: "typed", kind: "box", typed: "Anything left on the spring issue? I'm about to log off for the night", whose: "ours", name: "DevBot", fingerprint: "t2" };
  for (const codes of [["not_submitted"], ["stuck"], ["unsent_text"], []]) assert.equal(cardModel(ours, { codes }), null, codes.join());
  assert.equal(cardModel(ours, { asked: true }).kind, "typed"); // the owner opened it themselves: shown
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
  const run = restartWords({ can: true, running: true, kind: "persona" }, "AtlasBot");
  assert.equal(run.title, "Restart AtlasBot?");
  assert.match(run.body, /The conversation is kept\./);
  assert.equal(run.action, "Restart");
  const stopped = restartWords({ can: true, running: false }, "AtlasBot");
  assert.equal(stopped.action, "Start again");
  assert.match(stopped.body, /AtlasBot is stopped\..*The conversation is kept\./);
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

test("a permission prompt in plain words: the first line says who wants what, the raw command kept", () => {
  const about = { kind: "command", what: "wants to run a command to query a database (q ...)", say: "wants to query a database",
    hint: "Looks read-only: the query only reads (SELECT).", risk: "read", command: "q '{\"query\":\"SELECT 1\"}'",
    target: "Find functions that call resolve_shelf_label" };
  const m = cardModel({ ...CHOICE, name: "MabelPantry", about, unclear: false,
    options: [{ n: 1, index: 0, label: "Yes" }, { n: 2, index: 1, label: "No" }] });
  assert.equal(m.title, "MabelPantry wants to run a command to query a database (q ...)");
  assert.equal(m.plain, true);
  assert.equal(m.hint, "Looks read-only: the query only reads (SELECT).");
  assert.equal(m.note, "Find functions that call resolve_shelf_label");
  assert.equal(m.command, "q '{\"query\":\"SELECT 1\"}'");
  assert.deepEqual(m.options.map((o) => [o.choice, o.label]), [[1, "Yes"], [2, "No"]]);
  // no plain words (a question, an older bridge): as before
  const q = cardModel(CHOICE);
  assert.equal(q.title, "AtlasBot is asking");
  assert.equal(q.plain, false);
  // not confident: the card says the details could not be read
  assert.equal(cardModel({ ...CHOICE, unclear: true }).unclear, true);
});

console.log(`\n${passed} passed`);
