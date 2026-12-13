// No fleet-written line stands in for an agent's own words in a Lightning round (Dec 9, 2026).
// Casey, the same evening: [the owner's words, omitted]
// and nothing pre-written is read to him in a round, no variant (CLAUDE.md "What this app is for").
// From client.log (phone dev-927f, build 31bc005555, round 263d7f73):
//   9:02:37.98 PM DemoBot 5cf21aea ended a background turn ext-c030b95c44 (reply-kind quiet, folded)
//   9:02:57.92 PM the fleet's verdict on it: verdict#dcbf942b "Approve or change the Omi draft that
//                 keeps one unit." (the triage's one-line paraphrase; DemoBot never said it)
//   9:03:18.12 PM arrival-plan route round, n 0, kind none, said ["line"], why "nothing new"
//   9:03:18.13 PM round-line-shown ref verdict:Approve or change the Omi draft that keeps one unit.,
//                 then spoken in DemoBot's voice (af_bella).
// Also seen today: 6:58:55 PM the verdict "Start DemoBot app redesign talk now, or pick a time?"
// (the fleet's paraphrase of DemoBot's opening) and 1:07:38 PM f3375cd8, a round stop whose three
// replies (272 words) were said as the model's summary bubble (arrival-plan kind bubble, summary).
// Namespace imports, so a function missing on old code fails its own test only.

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import * as RF from "../rapidfire.js";
import * as LD from "../landing.js";
import { planArrival } from "../arrival.js";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");
const fnOf = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start) + start.length));

const OMI = "Approve or change the Omi draft that keeps one unit.";
const VERDICT = { sid: "5cf21aea", kind: "verdict", key: `verdict:5cf21aea:${OMI}`, at: 1796875357946, text: OMI };

test("the round never takes a verdict's, an ask's or a hard block's line as the stop's words", () => {
  // As at 9:03:18 PM: the stop's own line was asked for with no reply of the agent's.
  const old = RF.arrivalSpeech({ ...VERDICT, turn: null, texts: [] }, []);
  assert.deepEqual(old, { how: "text", text: OMI }, "outside the round (a tapped notice) it is still its line");
  assert.equal(RF.arrivalSpeech({ ...VERDICT, turn: null, texts: [] }, [], { round: true }).how, "none");
  for (const kind of ["ask", "block"]) {
    assert.equal(RF.arrivalSpeech({ sid: "x", kind, text: "The Zierick email" }, [], { round: true }).how, "none", kind);
    assert.equal(RF.arrivalSpeech({ sid: "x", kind, text: "The Zierick email" }, []).how, "text", kind);
  }
  // Its own words stay: a live opening, a failed send, a prompt, a reply it came for.
  const live = { sid: "ef164742", kind: "loop", loop: { live: true }, text: "SproutBot here. Thursday at 4, or Tuesday?" };
  assert.equal(RF.arrivalSpeech(live, [], { round: true }).how, "text");
  assert.equal(RF.arrivalSpeech({ sid: "x", kind: "failed", text: "Your message did not send." }, [], { round: true }).how, "text");
  assert.equal(RF.arrivalSpeech({ sid: "x", kind: "prompt" }, [], { round: true }).how, "prompt");
  assert.equal(RF.arrivalSpeech({ ...VERDICT, turn: "t1", texts: ["Draft ready.", "Keep one unit?"] }, [], { round: true }).how, "reply");
  // The fleet's verdict still decides that he is needed and the order (openItems is unchanged).
  assert.ok(RF.FLEET_LINE_KINDS instanceof Set);
  assert.deepEqual([...RF.FLEET_LINE_KINDS].sort(), ["ask", "block", "verdict"]);
});

test("what a fleet-line stop presents instead: a verdict its own reply, an ask or a block nothing", () => {
  assert.equal(typeof RF.roundOwnWords, "function");
  assert.equal(RF.roundOwnWords("verdict"), "verdict-reply");
  assert.equal(RF.roundOwnWords("ask"), "none");
  assert.equal(RF.roundOwnWords("block"), "none");
  for (const k of ["loop", "prompt", "failed"]) assert.equal(RF.roundOwnWords(k), "line", k);
});

test("a verdict whose reply is not on screen says nothing in the round (was: its own words)", () => {
  assert.equal(LD.verdictPlay("", ["Anything."]), "text", "a tapped notice: unchanged");
  assert.equal(LD.verdictPlay("", ["Anything."], { round: true }), "none");
  assert.equal(LD.verdictPlay("Putting you through.", [], { round: true }), "bubble", "found: its bubbles, as before");
});

test("9:03 PM replay: the plan has nothing, the line is not planned, the verdict plays DemoBot's reply", () => {
  const line = RF.arrivalSpeech({ ...VERDICT, turn: null, texts: [] }, [], { round: true });
  const roundItem = line.how === "text" ? { kind: "verdict", text: line.text } : null;
  const plan = planArrival({ sid: VERDICT.sid, route: "round", brief: { turns: [], count: 0 }, roundItem });
  assert.deepEqual(plan.say, [], "logged: said [\"line\"]");
  assert.equal(plan.log.why, "nothing new");
  // Wired: the round's arrival asks for its line with round on, and a fleet-line stop with nothing
  // planned goes to roundOwnWordsArrival, which lands on the verdict's reply and plays it from there.
  const fn = fnOf("async function rapidArrivePlanned(", "\nasync function rapidSayQuestion(");
  assert.match(fn, /rapidArrival\(\{ \.\.\.c, turn: null, texts: \[\] \}, \[\], \{ round: route === "round" \}\)/);
  assert.match(fn, /RAPID_FLEET_LINE_KINDS\.has\(c\.kind\) && !plan\.show\.fold && !plan\.say\.some\(\(x\) => x\.kind !== "line"\)\)/);
  const own = fnOf("async function roundOwnWordsArrival(", "\nasync function rapidSayQuestion(");
  assert.match(own, /landOnReply\(sid, \{ verdictAt: c\.at \}, by, c\)/);
  assert.match(own, /readFrom\(land\.start, 0, \{ group: land\.group \}\)/);
  assert.doesNotMatch(own, /speak\(|roundLine\(|c\.text/, "never the line, never shown");
  // The old path (a bridge without U) too: no line in the round, the verdict's fallback only off it.
  const legacy = fnOf("async function rapidSayQuestion(", "\nfunction sayKeptFirst(");
  assert.match(legacy, /const round = by !== "notice";/);
  assert.match(legacy, /verdictPlay\([^;]*round \}\)/);
  assert.match(legacy, /rapidArrival\(c, items, \{ round \}\)/);
  assert.match(legacy, /plan = !round && c\.kind === "verdict"/);
});

test("the next stop's clips never make a verdict's, an ask's or a block's line", () => {
  const fn = fnOf("function nextStopLines(", "\nfunction rapidPrefetch(");
  assert.match(fn, /!ROUND_REPLY_KINDS\.has\(c\.kind\) && !RAPID_FLEET_LINE_KINDS\.has\(c\.kind\) && c\.text/);
});

test("an ask or a hard block with nothing of the agent's to say is no round stop (no name, then silence)", () => {
  const fn = fnOf("function rapidPresents(", "\nfunction arrivalRefused(");
  assert.match(fn, /const fleetOnly = RAPID_FLEET_LINE_KINDS\.has\(c\.kind\) && rapidRoundOwnWords\(c\.kind\) === "none";/);
  assert.match(fn, /\(ROUND_REPLY_KINDS\.has\(c\.kind\) \|\| fleetOnly\) && briefOf\(sid\) !== undefined/);
});

// 1:07:38 PM, f3375cd8 (TideOS): three replies, 272 words, the bridge's summary ready.
const T = 1796850000; // seconds
const words = (n, tag) => Array.from({ length: n }, (_, i) => `${tag}${i}`).join(" ") + ".";
const R = [["a1", 90], ["a2", 92], ["a3", 90]].map(([id, n], i) => ({ turn_id: id, t0: T + i * 60, needs: i === 2, kind: "reply", seen: false, heard: 0, sentences: 2, headline: `${id} headline` }));
const PILE = {
  count: 3, seen: 0, hash: "e3b956401cd661d5a4c7", words: 272, before: 0, turns: R,
  pile: { hash: "e3b956401cd661d5a4c7", count: 3, needs: true, state: "ready", prior: null, turns: R.map((t) => ({ ...t, text: words(90, t.turn_id) })),
    summary: { text: "TideOS merged the simulator changes. Should it ship them?", needs: "Should it ship them?", changed: "TideOS merged the simulator changes." } },
};
const withTexts = { ...PILE, turns: R.map((t) => ({ ...t, texts: [`${t.turn_id} first.`, `${t.turn_id} second.`] })) };

test("a round stop never says the pile's summary: the replies play as they are, oldest first", () => {
  const round = planArrival({ sid: "f3375cd8", route: "round", brief: withTexts });
  assert.equal(round.kind, "raw", "logged at 1:07:38 PM: kind bubble, summary");
  assert.deepEqual(round.say.map((x) => [x.kind, x.turn]), [["reply", "a1"], ["reply", "a2"], ["reply", "a3"]]);
  assert.ok(!round.say.some((x) => x.kind === "bubble"));
  assert.equal(round.show.fold, false);
  assert.equal(round.log.unfolded, true);
  assert.equal(round.log.why, "3 in full (round: no summary)");
  // Every other route keeps the pile he approved (Dec 6: [the owner's words, omitted]).
  for (const route of ["hand", "notice", "button", "reload"]) {
    const p = planArrival({ sid: "f3375cd8", route, brief: withTexts });
    assert.equal(p.kind, "bubble", route);
    assert.deepEqual(p.say.map((x) => x.kind), ["bubble"], route);
  }
});
