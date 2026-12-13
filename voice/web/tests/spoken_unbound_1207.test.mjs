// Run: node --test web/tests/spoken_unbound_1207.test.mjs
// Spoken with no text, second report of the evening (Dec 7, 2026, 8:55 PM, OPERATOR, feedback box):
// [the owner's words, omitted]
// 
//
// What happened (client.log 8:55:09 PM, receipts): the operator had six spoken replies since his last
// message (4:42 PM), five of them settled at earlier stops on this phone. arrivalInputs dropped the
// five from the brief's turns but kept the bridge's pile, so foldsU still said "pile": a bubble of one
// headline (the question). pileView.arrive then fetched the bridge's own pile (six replies), which
// replaced the bubble 0.1 s later, before its line sounded (speak-without-highlight kind summary, el
// gone) and folded all six replies, the new one included, leaving the "[fleet] ..." prompt lines.
//
// The rule (S-006): whatever is spoken is on screen while it is spoken. Per path, the element a clip
// lights must exist and be shown before its audio starts; a play-unbound is a bug a test catches.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { planArrival, foldsU, unheardSet } from "../arrival.js";
import { refreshTakes, holdsWhileSaid, turnsKey } from "../pile.js";
import { bindDecision, clipKind, summaryTarget, unbound } from "../clipbind.js";
import { mountPileView } from "../pileview.js";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const app = readFileSync(join(root, "app.js"), "utf8");
const pileviewSrc = readFileSync(join(root, "pileview.js"), "utf8");

const T = 1796684564; // 4:42 PM MST, his last message to the operator
const IDS = ["2f79b84f3a8a", "ext-d537578af6", "ext-d30240689c", "ext-faf04fd581", "ext-08409aee3b", "ext-9a9c1e1969"];
const X = "ext-9a9c1e1969";
const words = (n) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ") + ".";
const bridgePile = (ids = IDS, hash = "hb-six") => ({ hash, count: ids.length, needs: true, settled: true, state: "making", prior: null, summary: null,
  turns: ids.map((id, i) => ({ turn_id: id, t0: T + i * 600, headline: id === X ? "Shall it roll that out to every agent?" : `Did ${id}.`, needs: id === X, kind: "needs", seen: false, text: words(20) })) });
/** The bridge's brief for the operator, then this page's view of it (arrivalInputs): the replies
 *  settled at earlier stops dropped from turns, its pile kept. */
function pageBrief(left) {
  const pile = bridgePile();
  const turns = IDS.map((id, i) => ({ turn_id: id, t0: T + i * 600, needs: id === X, kind: "needs", seen: false, heard: 0, sentences: 3, headline: pile.turns[i].headline }));
  const bt = turns.filter((t) => left.includes(t.turn_id)).map((t) => ({ ...t, texts: ["One from operator lab.", "You asked for a new rule.", "Shall it roll that out to every agent?"] }));
  return { count: bt.length, seen: 0, hash: "h", words: 120, before: 0, turns: bt, pile };
}

test("8:55 PM: one reply left after the settled ones is played in full, never a one-reply bubble", () => {
  const p = planArrival({ sid: "5125cef1", route: "notice", brief: pageBrief([X]) });
  assert.equal(p.kind, "raw", "one reply: in full, with its own bubble lit");
  assert.equal(p.show.fold, false);
  assert.equal(p.pile, null);
  assert.deepEqual(p.say.map((x) => [x.kind, x.turn]), [["reply", X]]);
  assert.equal(p.show.landOn, "turn", "he lands on the reply being said");
  assert.equal(p.show.turn, X);
});

test("7:59 PM: every reply settled is nothing new, never an empty bubble", () => {
  const p = planArrival({ sid: "5125cef1", route: "hand", brief: pageBrief([]) });
  assert.equal(p.kind, "none");
  assert.equal(p.show.fold, false);
  assert.equal(p.say.length, 0);
});

test("the bridge's pile is still its word when it covers exactly U", () => {
  const b = pageBrief(IDS);
  const u = unheardSet(b, []);
  assert.equal(foldsU(b, u), true);
  const p = planArrival({ sid: "s", route: "notice", brief: b });
  assert.equal(p.kind, "bubble");
  assert.equal(p.pile.hash, "hb-six", "the bridge's own pile, not one made here");
  // U is exactly the bridge's list and it made no pile: no pile, as before.
  assert.equal(foldsU({ ...b, pile: null }, u), false);
  // Three left of six (the others settled): the same rule as the bridge, here.
  const three = pageBrief(IDS.slice(3));
  assert.equal(planArrival({ brief: three }).kind, "bubble", "three long replies still fold");
  assert.match(planArrival({ brief: three }).pile.hash, /^local-/);
});

test("a refresh only upgrades the planned bubble (same replies), never folds others", () => {
  const local = { hash: `local-${X}`, turns: [{ turn_id: X }] };
  assert.equal(refreshTakes(undefined, bridgePile()), true, "no arrival yet: the old behaviour");
  assert.equal(refreshTakes(local, bridgePile()), false, "the 8:55 PM swap: six replies for a bubble of one");
  assert.equal(refreshTakes(null, bridgePile()), false, "the arrival planned no bubble: none appears");
  assert.equal(refreshTakes(local, { hash: "hb-one", turns: [{ turn_id: X }] }), true, "its summary came: taken");
  assert.equal(refreshTakes(local, null), true, "no pile there any more: keepShown decides");
  assert.equal(turnsKey(bridgePile()), IDS.join("\x1f"));
});

test("the bubble being said is held, swapped only at its end", () => {
  const run = { sid: "s", hash: "local-x" };
  assert.equal(holdsWhileSaid(run, "local-x", "s", "hb-six"), true, "another pile while it is said: held");
  assert.equal(holdsWhileSaid(run, "local-x", "s", null), true, "no pile while it is said: not removed");
  assert.equal(holdsWhileSaid(run, "local-x", "s", "local-x"), false, "the same pile: nothing to hold");
  assert.equal(holdsWhileSaid(null, "local-x", "s", "hb-six"), false, "not said: the change applies");
  assert.equal(holdsWhileSaid(run, "local-x", "other", "hb-six"), false, "another session on screen");
});

test("pileView keeps the arrival's bubble when the bridge answers with other replies (logged)", async () => {
  const logs = [];
  const local = { hash: `local-${X}`, local: true, count: 1, state: "making", turns: [{ turn_id: X, headline: "Shall it roll that out to every agent?", needs: true }], prior: null, summary: null };
  const v = mountPileView({ transcript: () => null, activeId: () => "s", speak: () => {}, log: (e, d) => logs.push([e, d]),
    fetchImpl: async () => ({ ok: true, json: async () => ({ pile: bridgePile() }) }) });
  v.arrive("s", { pile: local });
  await v.refresh("s");
  assert.equal(v.shown.get("s").hash, local.hash, "the bubble the plan made stays");
  assert.ok(logs.some(([e, d]) => e === "pile-refresh-kept" && d.bridge === "hb-six" && d.n === 6));
  // Its summary for the same reply: taken.
  const v2 = mountPileView({ transcript: () => null, activeId: () => "s", speak: () => {},
    fetchImpl: async () => ({ ok: true, json: async () => ({ pile: { ...bridgePile([X], "hb-one"), state: "ready", summary: { text: "Roll it out?" } } }) }) });
  v2.arrive("s", { pile: local });
  await v2.refresh("s");
  assert.equal(v2.shown.get("s").hash, "hb-one");
});

test("pileview wiring: arrive records the plan, take asks refreshTakes, apply holds the said bubble", () => {
  assert.match(pileviewSrc, /planned\.set\(sid, pile\)/);
  assert.match(pileviewSrc, /if \(!refreshTakes\(planned\.has\(sid\) \? planned\.get\(sid\) : undefined, pile\)\)/);
  assert.match(pileviewSrc, /holdsWhileSaid\(running, el\.dataset\.hash, sid, pile\?\.hash \?\? null\)/);
  assert.match(pileviewSrc, /running = \{ sid, hash: pile\.hash, run, at: clockNow\(\), pile \}/, "sayBubble keeps the pile it says");
  assert.match(pileviewSrc, /if \(!held && lastHit >= 0/, "a held bubble is never dropped mid-line");
});

// ---- every path that can log speak-without-highlight (app.js bindClip), one per clip kind ----
const conn = (hash = null) => ({ isConnected: true, dataset: hash ? { hash } : {} });
const gone = (hash = null) => ({ isConnected: false, dataset: hash ? { hash } : {} });

test("summary (pile bubble: arrival sayBubble, its play button and the transport via readFrom)", () => {
  const m = { pile: "local-x", replay: { el: conn("local-x") } };
  assert.equal(clipKind(m), "summary");
  assert.equal(summaryTarget(m), m.replay.el, "its own bubble");
  const cur = conn("local-x");
  assert.equal(summaryTarget({ pile: "local-x", replay: { el: gone("local-x") } }, cur), cur, "rebuilt: the bubble drawn now for the same pile");
  assert.equal(summaryTarget({ pile: "local-x", replay: { el: gone("local-x") } }, conn("hb-six")), null, "another pile's bubble is never lit for it");
  assert.equal(summaryTarget({ pile: "local-x", replay: { el: gone("local-x") } }, null), null);
  assert.equal(bindDecision(m, { visible: false }).act, "play-unbound", "the bug branch stays visible to tests and logs");
  const fn = app.slice(app.indexOf("function clipElement("), app.indexOf("const unboundClips"));
  assert.match(fn, /if \(m\.replay\?\.el && !m\.replay\.el\.isConnected\) pileView\.apply\(\);/, "put back before the check");
  assert.match(fn, /summaryTarget\(m, pileView\.bubble\(\)\)/);
  assert.match(fn, /m\.replay\.el = el/, "the highlight follows the bubble it was rebound to");
});

test("line (a loop question, a round line): its own bubble, redrawn before the check", () => {
  for (const m of [{ rapidText: true, loopQ: "L-1", lineEl: conn() }, { rapidText: true, roundLine: true, lineEl: conn() }]) assert.equal(clipKind(m), "line");
  const fn = app.slice(app.indexOf("function clipElement("), app.indexOf("const unboundClips"));
  assert.match(fn, /loopQ\(\)\.redraw\(/);
  assert.match(fn, /roundLineQ\(\)\.redraw\(/);
});

test("quick (the fast acknowledgement): its own line element", () => {
  assert.equal(clipKind({ fastAck: true, ackEl: conn() }), "quick");
  assert.match(app, /if \(kind === "quick"\) return m\.ackEl \|\| null;/);
  assert.match(app, /speak\(ev\.text, state\.activeId, \{ fastAck: true, ackEl \}\)/);
});

test("reply (live, held, kept, arrival, late): its bubble; a kept reply waits for the arrival's page", () => {
  assert.equal(clipKind({ turn_id: "t", index: 0 }), "reply");
  // Dec 7, 8:51 PM: a kept reply offered by his send 77 ms before the arrival drew 099b524f's page.
  const fn = app.slice(app.indexOf("function keptToOffer("), app.indexOf("function releaseHeld("));
  assert.match(fn, /if \(arrivalDue\(sid\)\) \{/);
  assert.match(fn, /why: "arrival-due"/);
  assert.match(app, /state\.arrivalDue = briefOf\(id\) !== undefined && id !== state\.activeId \? \{ sid: id, at: Date\.now\(\) \} : null;\n  state\.activeId = id;/, "set as the switch starts");
  assert.match(app, /state\.arrival = \{ sid, at: Date\.now\(\), route, plan, need, needN: need\.size, endedAt: 0 \};\n  if \(state\.arrivalDue\?\.sid === sid\) state\.arrivalDue = null;/, "cleared when the arrival applies");
  assert.match(app, /const ARRIVAL_DUE_MS = 5000;/, "bounded: a stuck switch never loses a reply");
});

test("replay (his press on a bubble with no turn id): its bubble", () => {
  assert.equal(clipKind({ replay: { el: conn() } }), "replay");
});

test("names and system lines light nothing by design (list round, blocked and attention lines are listed gaps)", () => {
  assert.ok(unbound(clipKind({ agentName: true })));
  assert.ok(unbound(clipKind({ system: true, blocked: true })));
  assert.ok(unbound(clipKind({ system: true, listround: { part: "item" } })));
});

test("every play-unbound is kept for the headless checks and logged", () => {
  const fn = app.slice(app.indexOf("function bindClip("), app.indexOf("const queue = new SpeechQueue"));
  assert.match(fn, /unboundClips\.push\(rec\)/);
  assert.match(fn, /clog\("speak-without-highlight", rec\)/);
  assert.match(app, /window\.__fv = \{ unboundClips,/);
});
