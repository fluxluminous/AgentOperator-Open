import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MARKS, SETTING, marksFor, parseMarker, backgroundMode, isFleetPrompt, bgRuns, bgLabel, bgPreview, PREVIEW_CHARS, composing, COMPOSE_MS } from "../background.js";
import { SESSION_KEYS, placeOf } from "../settings.js";
import { quietReceipt } from "../routine.js";

// The one marker table: neutral words, the owner's name only through the userName setting.
assert.deepEqual(MARKS.quiet, ["[quiet]"]);
assert.ok(MARKS.attention.includes("[attention]"));
assert.ok(MARKS.attention.every((m) => !/^\[for (?!\{name\}\])/.test(m)), "no owner name hardcoded: only the {name} template");
assert.deepEqual(marksFor("Ana Lee").attention, ["[attention]", "[for ana lee]"]);
// The bridge reads the same table between the marks lines (strict JSON).
const src = readFileSync(new URL("../background.js", import.meta.url), "utf8");
const m = src.match(/\/\/ marks:begin\nexport const MARKS = (.*?);\n\/\/ marks:end/s);
assert.deepEqual(JSON.parse(m[1]), MARKS);

// First line only, alone on it, case-insensitive, stripped.
assert.deepEqual(parseMarker("[quiet]\nChecked the board."), { mark: "quiet", text: "Checked the board." });
assert.deepEqual(parseMarker("[QUIET]  \nok"), { mark: "quiet", text: "ok" });
assert.deepEqual(parseMarker("\n  [Attention]\n\nCasey, two agents wait on you."), { mark: "attention", text: "Casey, two agents wait on you." });
assert.deepEqual(parseMarker("[for casey]\nhi", "Casey"), { mark: "attention", text: "hi" });
assert.equal(parseMarker("[for casey]\nhi").mark, null, "no name configured: no [for ...] marker");
assert.deepEqual(marksFor("").attention, ["[attention]"]);
assert.deepEqual(parseMarker("[for Ana]\nhi", "Ana"), { mark: "attention", text: "hi" });
assert.equal(parseMarker("[for casey]\nhi", "Ana").mark, null);
assert.deepEqual(parseMarker("[quiet]"), { mark: "quiet", text: "" });
// Not a marker: later lines, other words on the line, inside a code block, prose.
assert.equal(parseMarker("Done.\n[quiet]").mark, null);
assert.equal(parseMarker("[quiet] all good").mark, null);
assert.equal(parseMarker("```\n[quiet]\n```").mark, null);
assert.equal(parseMarker("Use [quiet] on the first line.").mark, null);
assert.equal(parseMarker("").mark, null);
assert.equal(parseMarker("Plain reply.").text, "Plain reply.");

// The per-session setting: unset is quiet for the operator only.
assert.equal(SETTING, "backgroundReplies");
assert.equal(backgroundMode(null, true), "quiet");
assert.equal(backgroundMode(null, false), "quiet"); // every session, 2026-11-26
assert.equal(backgroundMode("normal", true), "normal");
assert.equal(backgroundMode("quiet", false), "quiet");
assert.equal(backgroundMode("bogus", false), "quiet");
// Synced through the bridge like readAll (settings.js), per session.
assert.ok(SESSION_KEYS.includes("backgroundReplies"));
assert.deepEqual(placeOf("fleetvoice.backgroundReplies.abc-123", "dev"), { scope: "session:abc-123", key: "backgroundReplies" });

// Fleet prompts fold with the replies they started; his own surfaces do not.
assert.equal(isFleetPrompt("[fleet] You have 2 unread fleet inbox messages; they arrive with this prompt."), true);
assert.equal(isFleetPrompt("[fleet · from sproutbot] status?"), true);
assert.equal(isFleetPrompt("[operator] note"), true);
assert.equal(isFleetPrompt("[fleet · from voice] what is next"), false);
assert.equal(isFleetPrompt("[fleet · from dashboard] go"), false);
assert.equal(isFleetPrompt("how is the board?"), false);

// Runs: consecutive quiet replies and fleet prompts, at least one reply; one alone is a run.
assert.deepEqual(bgRuns([{ prompt: true }, { bg: true }, { prompt: true }, { bg: true }, {}, { bg: true }]), [[0, 3], [5, 5]]);
assert.deepEqual(bgRuns([{ prompt: true }, {}, { prompt: true }]), []); // prompts alone stay as they are
assert.deepEqual(bgRuns([{}, { bg: true }, { bg: true }, {}]), [[1, 2]]);
assert.deepEqual(bgRuns([]), []);
assert.equal(bgLabel(3, "10:35 AM"), "Background: 3 updates · 10:35 AM");
assert.equal(bgLabel(1, ""), "Background: 1 update");
// The hint (2026-11-30): the newest unread reply that is more than a no-op, its first sentence.
assert.equal(bgLabel(2, "8:18 AM", "The fix is live."), "Background: 2 updates · 8:18 AM · The fix is live.");
assert.equal(bgPreview([{ text: "The fix is live on the bridge. Details follow." }, { text: "silent" }]), "The fix is live on the bridge.");
assert.equal(bgPreview([{ text: "Old news that he saw already, a long one." , read: true }, { text: "no change" }]), "");
assert.equal(bgPreview([{ text: "**Card 2.3** is ready to order, on one condition: filled dowels." }]), "Card 2.3 is ready to order, on one condition: filled dowels.");
assert.equal(bgPreview([]), "");
const long = bgPreview([{ text: "x".repeat(200) }]);
assert.equal(long.length, PREVIEW_CHARS);
assert.ok(long.endsWith("…"));

// Holding back while he composes: unsent words he touched lately, or the box focused.
const now = 1_000_000;
assert.equal(composing({ text: "", focused: true, now }), false);
assert.equal(composing({ text: "  ", focused: true, now }), false);
assert.equal(composing({ text: "answer", focused: true, lastInputAt: 0, now }), true);
assert.equal(composing({ text: "answer", focused: false, lastInputAt: now - 1000, now }), true);
assert.equal(composing({ text: "answer", focused: false, lastInputAt: now - COMPOSE_MS - 1, now }), false); // a draft left alone
// A quiet receipt (bridge receipts.py) is never unheard or caught up.
assert.equal(quietReceipt({ turn_id: "t", quiet: true, texts: ["A long real reply about the build that he did not ask for."] }), true);
assert.equal(quietReceipt({ turn_id: "t", texts: ["A long real reply he asked for."] }), false);
console.log("background.test.mjs: ok");
