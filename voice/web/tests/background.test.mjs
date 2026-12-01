import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MARKS, SETTING, marksFor, parseMarker, backgroundMode, isFleetPrompt, bgRuns, bgLabel, composing, COMPOSE_MS } from "../background.js";
import { SESSION_KEYS, placeOf } from "../settings.js";
import { quietReceipt } from "../routine.js";

// The one marker table: neutral words, the owner's name only through the userName setting.
assert.deepEqual(MARKS.quiet, ["[quiet]"]);
assert.ok(MARKS.attention.includes("[attention]"));
assert.ok(MARKS.attention.every((m) => !/owner/i.test(m)), "no owner name hardcoded");
assert.deepEqual(marksFor("Robin Wren").attention, ["[attention]", "[for robin wren]"]);
// The bridge reads the same table between the marks lines (strict JSON).
const src = readFileSync(new URL("../background.js", import.meta.url), "utf8");
const m = src.match(/\/\/ marks:begin\nexport const MARKS = (.*?);\n\/\/ marks:end/s);
assert.deepEqual(JSON.parse(m[1]), MARKS);

// First line only, alone on it, case-insensitive, stripped.
assert.deepEqual(parseMarker("[quiet]\nChecked the shelf labels."), { mark: "quiet", text: "Checked the shelf labels." });
assert.deepEqual(parseMarker("[QUIET]  \nok"), { mark: "quiet", text: "ok" });
assert.deepEqual(parseMarker("\n  [Attention]\n\nThe owner, two agents wait on you."), { mark: "attention", text: "The owner, two agents wait on you." });
assert.deepEqual(parseMarker("[for the owner]\nhi"), { mark: "attention", text: "hi" });
assert.deepEqual(parseMarker("[for Priya]\nhi", "Priya"), { mark: "attention", text: "hi" });
assert.equal(parseMarker("[for the owner]\nhi", "Priya").mark, null);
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
assert.equal(backgroundMode(null, false), "quiet"); // every session
assert.equal(backgroundMode("normal", true), "normal");
assert.equal(backgroundMode("quiet", false), "quiet");
assert.equal(backgroundMode("bogus", false), "quiet");
// Synced through the bridge like readAll (settings.js), per session.
assert.ok(SESSION_KEYS.includes("backgroundReplies"));
assert.deepEqual(placeOf("fleetvoice.backgroundReplies.abc-123", "dev"), { scope: "session:abc-123", key: "backgroundReplies" });

// Fleet prompts fold with the replies they started; the user's own surfaces do not.
assert.equal(isFleetPrompt("[fleet] You have 2 unread fleet inbox messages; they arrive with this prompt."), true);
assert.equal(isFleetPrompt("[fleet · from writerbot] status?"), true);
assert.equal(isFleetPrompt("[operator] note"), true);
assert.equal(isFleetPrompt("[fleet · from voice] what is next"), false);
assert.equal(isFleetPrompt("[fleet · from dashboard] go"), false);
assert.equal(isFleetPrompt("how is the bake list?"), false);

// Runs: consecutive quiet replies and fleet prompts, at least one reply; one alone is a run.
assert.deepEqual(bgRuns([{ prompt: true }, { bg: true }, { prompt: true }, { bg: true }, {}, { bg: true }]), [[0, 3], [5, 5]]);
assert.deepEqual(bgRuns([{ prompt: true }, {}, { prompt: true }]), []); // prompts alone stay as they are
assert.deepEqual(bgRuns([{}, { bg: true }, { bg: true }, {}]), [[1, 2]]);
assert.deepEqual(bgRuns([]), []);
assert.equal(bgLabel(3, "10:35 AM"), "Background: 3 updates · 10:35 AM");
assert.equal(bgLabel(1, ""), "Background: 1 update");

// Holding back while the user composes: unsent words touched lately, or the box focused.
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
