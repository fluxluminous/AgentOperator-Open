// arrival_1206.test.mjs: one plan for every arrival (the summary overhaul, Dec 6, 2026; design
// .agent/handoff/summary-overhaul-design-2026-12-06.md part 3, its twelve tests). The rule, as read
// to Casey: "However you arrive at an agent, it does the same thing. Nothing new: it says nothing
// after the name. One or two new replies: it plays them in full, oldest first. Three or more: they
// fold into one summary bubble, and it says exactly what the bubble shows, with any question for
// you last. It never waits for the summary." His decisions (about 6:25 PM): [the owner's words, omitted]
// and [the owner's words, omitted] Later the
// same evening: nothing from before his latest message (6:12 PM) and a pile that condenses or is no
// pile (6:17 PM, FitBot).
//
// Fixtures from the audit (ids and counts only): A3/A19 OperatorLab forward mark ext-e7326ca6ec,
// A5/A11 a needs-you pile, A8/A13 one spoken reply plus quiet ones, A15 a busy OperatorLab, A20/A21
// a reason heard to its end. Every test fails on the code before: arrival.js did not exist.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { planArrival, arrivalRoute, unheardSet, presents } from "../arrival.js";
import { bubbleView, bubbleText, headlineLines, capWords, isPile, HEADLINE_WORDS, PILE_MIN_WORDS } from "../pile.js";
import { bindDecision } from "../clipbind.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = readFileSync(join(root, "app.js"), "utf8");
const pileview = readFileSync(join(root, "pileview.js"), "utf8");

const T = 1796596140; // seconds, 3:29 PM MST
const long = (n, tag = "w") => Array.from({ length: n }, (_, i) => `${tag}${i}`).join(" ") + ".";
const turn = (id, i, { needs = false, words = 20, kind = "reply" } = {}) => ({ turn_id: id, t0: T + i * 60, needs, kind, seen: false, heard: 0, sentences: 2,
  headline: needs ? `Should I ship ${id}?` : `Did ${id} today.` });
/** The bridge's brief: U and, when it folds, its pile. */
function brief(ids, { ready = false, needs = [], texts = true, prior = null } = {}) {
  const turns = ids.map((id, i) => turn(id, i, { needs: needs.includes(id) }));
  const fold = ids.length >= 3;
  return {
    count: ids.length, seen: 0, hash: `h-${ids.join("")}`, words: ids.length * 20, before: 0,
    turns: turns.map((t) => ({ ...t, ...(fold || !texts ? {} : { texts: [`${t.turn_id} one.`, `${t.turn_id} two.`] }) })),
    pile: fold ? {
      hash: `h-${ids.join("")}`, count: ids.length, needs: needs.length > 0, state: ready ? "ready" : "making", prior,
      turns: turns.map((t) => ({ ...t, text: long(20, t.turn_id) })),
      summary: ready ? { text: needs.length ? "I finished the logs. Should I ship it?" : "I finished the logs and the build.", needs: needs.length ? "Should I ship it?" : "", changed: "I finished the logs." } : null,
    } : null,
  };
}
const ROUTES = ["round", "hand", "button", "notice", "reload"];

test("1: every route gives the same plan for the same U; silent routes and no floor say nothing", () => {
  for (const ids of [[], ["a"], ["a", "b"], ["a", "b", "c"]]) {
    // Since Dec 9, 2026 a Lightning round stop never folds a pile (ownwords_1209): the round is the
    // same as the others only below a pile.
    const plans = ROUTES.filter((route) => route !== "round" || ids.length < 3).map((route) => planArrival({ sid: "s1", route, brief: brief(ids) }));
    const shape = (p) => JSON.stringify({ kind: p.kind, show: p.show, say: p.say, heard: p.onHeardToEnd });
    for (const p of plans) assert.equal(shape(p), shape(plans[0]), `same plan for ${ids.length}`);
    const silent = planArrival({ sid: "s1", route: "silent", brief: brief(ids) });
    assert.equal(silent.say.length, 0);
    assert.equal(silent.show.fold, plans[0].show.fold, "a silent route still shows the bubble");
    assert.equal(planArrival({ sid: "s1", route: "round", brief: brief(ids), canSpeak: false }).say.length, 0, "no floor: nothing said");
  }
  assert.equal(arrivalRoute("rapid"), "round");
  assert.equal(arrivalRoute("chip"), "notice");
  assert.equal(arrivalRoute("restore"), "reload");
  assert.equal(arrivalRoute("wake"), "silent");
  assert.equal(arrivalRoute("agent"), "silent");
});

test("2: U of 0, 1, 2, 3 and 6; one spoken reply plus quiet ones plays raw (A8 and A13 identical)", () => {
  const p0 = planArrival({ brief: brief([]) });
  assert.equal(p0.kind, "none");
  assert.equal(p0.say.length, 0);
  assert.equal(p0.show.landOn, "bottom", "nothing new: the bottom, never an old reply");
  const p1 = planArrival({ brief: brief(["a"]) });
  assert.deepEqual(p1.say.map((x) => [x.kind, x.turn]), [["reply", "a"]]);
  const p2 = planArrival({ brief: brief(["a", "b"]) });
  assert.deepEqual(p2.say.map((x) => x.turn), ["a", "b"], "oldest first, in full");
  assert.ok(p2.say.every((x) => x.texts.length === 2));
  for (const ids of [["a", "b", "c"], ["a", "b", "c", "d", "e", "f"]]) {
    const p = planArrival({ brief: brief(ids) });
    assert.equal(p.kind, "bubble");
    assert.equal(p.show.fold, true);
    assert.deepEqual(p.say.map((x) => x.kind), ["bubble"], "the bubble only, never a raw reply");
  }
  // A8 (8bb51037) and A13 (b98b29a6): the bridge's U holds the one spoken reply; quiet ones never count.
  const a8 = planArrival({ sid: "8bb51037", route: "hand", brief: brief(["n1"]) });
  const a13 = planArrival({ sid: "b98b29a6", route: "round", brief: brief(["n1"]) });
  assert.deepEqual(a8.say, a13.say);
  assert.equal(a8.kind, "raw");
});

test("3: ready, not ready, stale: the bubble's text is what is said; nothing folded is queued", () => {
  for (const [b, kind] of [[brief(["a", "b", "c"], { ready: true }), "summary"], [brief(["a", "b", "c"]), "headlines"],
    [brief(["a", "b", "c", "d"], { prior: { changed: "I finished a, b and c.", needs: "", covers: ["a", "b", "c"] } }), "mixed"]]) {
    const p = planArrival({ brief: b });
    const v = bubbleView(p.pile);
    assert.equal(v.kind, kind);
    assert.equal(p.say[0].text, v.text, "said = shown");
    assert.ok(!p.say.some((x) => x.kind === "reply"));
  }
  // A summary not ready: headlines at once, never the newest reply in full, never a wait.
  const late = planArrival({ brief: brief(["a", "b", "c"]) });
  assert.equal(late.log.why, "headlines (summary not ready)");
  assert.doesNotMatch(app, /RAPID_SUMMARY_CAP_MS|pileWaitSound|lateLook/);
});

test("2b (6:17 PM): headlines are about eight words; a pile of short replies is no pile; local replies join", () => {
  const h = capWords("Logged your usual salmon portion and 2 slices of bacon at 11:13 AM, so you're at 275 kcal.");
  assert.ok(h.split(" ").length <= HEADLINE_WORDS && h.endsWith("..."));
  assert.ok(headlineLines([{ headline: long(30) }])[0].split(" ").length <= HEADLINE_WORDS);
  assert.equal(isPile([{ text: "Logged one." }, { text: "Logged two." }, { text: "Logged three." }]), false);
  assert.equal(isPile([{ text: long(15) }, { text: long(15) }, { text: long(15) }]), true);
  // The bridge says no pile (short replies): the brief carries their texts and they play in full.
  const b = brief(["a", "b", "c"]);
  b.pile = null;
  b.turns = b.turns.map((t) => ({ ...t, texts: ["Logged it."] }));
  b.words = 6;
  const p = planArrival({ brief: b });
  assert.equal(p.kind, "raw");
  assert.deepEqual(p.say.map((x) => x.turn), ["a", "b", "c"]);
  assert.ok(PILE_MIN_WORDS >= 30);
  // A reply held here that the brief does not list yet joins U (the bubble made here, local).
  const held = [{ turn_id: "d", at: (T + 600) * 1000, texts: [long(45, "d")] }];
  const p2 = planArrival({ brief: { ...brief(["a", "b"]), words: 40 }, held });
  assert.equal(p2.kind, "bubble");
  assert.equal(p2.pile.local, true);
  assert.deepEqual(unheardSet(brief(["a", "b"]), held).map((t) => t.turn_id), ["a", "b", "d"]);
});

test("4 (6:12 PM): nothing from before his latest message is in the plan", () => {
  const cut = (T + 150) * 1000; // after a, b, c
  const b = brief(["a", "b", "c", "d"]);
  b.turns = b.turns.map((t) => ({ ...t, texts: [`${t.turn_id} one.`] })); // app.js fills texts from the receipts (arrivalPlanFor)
  const p = planArrival({ brief: b, cut });
  assert.deepEqual(p.say.map((x) => x.turn), ["d"]);
  assert.equal(p.log.before, 3);
});

test("4: a needs-you question is always last (A5, A11)", () => {
  const p = planArrival({ brief: brief(["a", "b", "c"], { ready: true, needs: ["b"] }) });
  assert.match(p.say[0].text, /\?$/);
  const h = planArrival({ brief: brief(["a", "b", "c"], { needs: ["a"] }) });
  const lines = bubbleView(h.pile).lines;
  assert.match(lines[lines.length - 1], /\?$/, "headlines: the question last");
  // The round's own line comes after everything else.
  const r = planArrival({ brief: brief(["a", "b", "c"]), roundItem: { kind: "loop", text: "Which one?" } });
  assert.deepEqual(r.say.map((x) => x.kind), ["bubble", "line"]);
});

test("5: OperatorLab A3, A15, A19: one bubble, never silence, no scroll to an old reply", () => {
  // A3/A19: six owed answers older than ext-e7326ca6ec (already spoken there); the bridge's U is the
  // newest one plus those after it. A15: busy; three ended replies are a pile while a turn runs.
  const mark = { turn: "ext-e7326ca6ec", at: (T + 60 * 30) * 1000 };
  // (By hand: a Lightning round stop no longer folds, Dec 9, 2026, ownwords_1209.)
  const p = planArrival({ sid: "56e90419", route: "hand", brief: brief(["x1", "x2", "x3"]), mark });
  assert.equal(p.kind, "bubble", "a bubble is not judged by the forward gate: it is said, never silence");
  assert.equal(p.show.landOn, "bubble");
  assert.ok(presents(p));
  // Raw replies the forward gate would refuse are never planned (A3: name, then nothing).
  const raw = planArrival({ sid: "56e90419", route: "round", brief: brief(["x1"]), mark });
  assert.equal(raw.say.length, 0);
  assert.deepEqual(raw.log.refused, { "forward-gate": 1 });
});

test("6: a reply already heard to its end is never planned (A20, A21)", () => {
  const p = planArrival({ sid: "1b1dad0f", route: "round", brief: brief(["54a7cfd0ce47"]), spoken: () => true });
  assert.equal(p.say.length, 0);
  assert.deepEqual(p.log.refused, { "heard-to-end": 1 });
  assert.equal(presents(p), false, "nothing to present: not a stop");
});

test("7: no network on arrival: the plan is pure and synchronous, from the brief in memory", () => {
  const p = planArrival({ brief: brief(["a", "b", "c"]) });
  assert.ok(!(p instanceof Promise));
  assert.doesNotMatch(app.slice(app.indexOf("function applyArrival"), app.indexOf("function arrivalVetoed")), /await|fetch\(|api\./);
  assert.match(app, /noteBrief\(s\.session_id, s\.unheard/);
  assert.match(app, /noteBrief\(sid, b, now, "scan"\)/);
});

test("8: no keptToOffer queueing during an arrival", () => {
  const k = app.slice(app.indexOf("function keptToOffer"), app.indexOf("function releaseHeld("));
  assert.match(k, /state\.arrival\?\.sid === sid/);
  assert.match(k, /kept-offer-waits/);
  assert.match(k, /planned\.has\(String\(e\.turn\)\)/);
});

test("9: heard to the end marks all of U; a stop marks nothing; a question stays open", () => {
  const p = planArrival({ brief: brief(["a", "b", "c"], { needs: ["c"] }) });
  assert.deepEqual(p.onHeardToEnd.heard, ["a", "b", "c"]);
  assert.deepEqual(p.onHeardToEnd.closeOwed, ["a", "b"], "the needs-you reply stays open");
  assert.match(pileview, /if \(!meta\.pileLast\) return;/, "only the last sentence heard marks");
  assert.doesNotMatch(pileview, /pileKind !== "summary"\) return void endRun/, "headlines heard to the end mark too");
});

test("11, 12: the bubble opens and closes only by his hand; a new arrival starts folded", () => {
  assert.doesNotMatch(pileview, /busyTurns|_openForPlay|pile-open-for-play/);
  assert.match(pileview, /open\.delete\(pile\.hash\)\) log\("pile-toggle", \{ hash: pile\.hash, open: false, by: "arrival" \}\)/);
  // The clip check never opens it: a covered reply is not said; his own press opens it.
  assert.equal(bindDecision({ turn_id: "a", index: 0 }, { covered: true }).act, "covered");
  assert.equal(bindDecision({ turn_id: "a", index: 0, force: true }, { covered: true }).act, "expand");
  assert.doesNotMatch(readFileSync(join(root, "clipbind.js"), "utf8"), /no-summary-yet/);
  // Nothing in the app folds it when he talks, or opens it for a playing reply.
  assert.doesNotMatch(app, /pileView\.apply\(\); \/\/ it is queued: the bubble opens/);
  assert.doesNotMatch(app, /if \(pileView\.shown\.has\(state\.activeId\)\) pileView\.apply\(\);/);
  // The swap to a summary waits while the bubble is being said.
  assert.match(pileview, /if \(running && el\?\.dataset\.hash === pile\.hash && el\.dataset\.sig\) return;/);
});

test("logs: every plan is logged with route, counts, what was chosen and why, and how many were seen", () => {
  const b = brief(["a", "b", "c"]);
  b.turns[0].seen = true;
  const p = planArrival({ sid: "abcdef1234", route: "hand", brief: b });
  assert.deepEqual({ sid: p.log.sid, route: p.log.route, n: p.log.n, seen: p.log.seen, kind: p.log.kind, said: p.log.said }, { sid: "abcdef12", route: "hand", n: 3, seen: 1, kind: "bubble", said: ["bubble"] });
  assert.ok(p.log.why);
  assert.match(app, /clog\("arrival-plan", plan\.log\)/);
  assert.match(app, /clog\("arrival-plan-vetoed"/);
  assert.doesNotMatch(JSON.stringify(p.log), /w1 w2/, "ids and counts only, no text");
});

test("the deletions are gone", () => {
  const pile = readFileSync(join(root, "pile.js"), "utf8");
  for (const name of ["pileFallback", "pileUpperBound", "arrivalPlan", "AFTER_ANSWER_WAIT_MS", "AHEAD_FRESH_MS", "ARRIVAL_WAIT_MS"]) assert.doesNotMatch(pile, new RegExp(`export (const|function) ${name}\\b`), name);
  for (const name of ["defer", "sayIfReady", "whenDone", "lateLook", "sayInstead", "prefetch", "aheadOf"]) assert.doesNotMatch(pileview, new RegExp(`function ${name}\\b`), name);
  for (const name of ["pilePreempt", "canSayLate", "afterAnswerHeard\\(sid, e\\)"]) assert.doesNotMatch(app, new RegExp(name), name);
  assert.doesNotMatch(app, /out\.news\.length >= 3/, "the one-agent round's own count of 3");
  assert.equal(bubbleText(null), "");
});
