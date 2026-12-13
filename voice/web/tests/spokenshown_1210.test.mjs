// Dec 10, 2026, 2:21 PM, feedback box, Lightning round on, stop "by rapid, kind reply": "the text that
// <agent> was speaking was very similar to but different than the text that was being displayed and it
// was not highlighting the text that was being displayed."
// The logged case (client.log, spoken log, phone web 96839b0661), replayed with neutral words:
// 2:14:57.5 PM his hold began (barge-pause); 2:15:02.275 the agent's reply to a fleet message (turn
// ext-e75cfad587, "reply · agent", 6 sentences) arrived DURING the hold (reply-kept-unheard "came during
// his hold"); 2:15:03.076 his message was sent and the round moved him on; 2:15:13 and 2:15:17 the
// agent answered his message (f4afda666daa, last sentence nearly the same question as ext-e75cfad587's).
// 2:20:35 PM the round came back: arrival-plan turns [ext-e75cfad587, f4afda666daa], leads
// "earlier,latest" (S-007: a reply that came while he recorded plays "From earlier:"); landing on the old
// reply "how text" 0.3 s after a flick of his on the transcript (2:20:35.014), and five more flicks while
// it played: the view was held by his scroll, so the lit sentence was off screen while he read the
// newest reply. Fix: the landing ends a hold from before it; a reply sentence its bubble does not hold is
// never said blind (clipbind found) and is logged loudly (speak-not-lit); a lit sentence under his hold
// is logged (speak-lit-held).

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { planArrival } from "../arrival.js";
import * as L from "../landing.js";
import { bindDecision } from "../clipbind.js";
import { landingEndsHold, decide } from "../viewfollow.js";
import { beforeSendBlock } from "../beforesend.js";
import { findSpokenText, locateSentence } from "../replay.js";

const here = dirname(fileURLToPath(import.meta.url));
const src = (f) => readFileSync(join(here, "..", f), "utf8");

const HOLD = 1796937297487; // his hold began (the cut: beforesend.js sendCut talkStart)
const ARRIVED = 1796937302275; // the agent-turn reply's first sentence, during the hold
const SENT = 1796937303076; // his message sent
const OLD_AT = 1796937301576; // the agent-turn reply in the history (bridge ts)
const NEW_AT = 1796937317420; // the answer to his message
const OLD = "ext-e75cfad587";
const NEW = "f4afda666daa";
const OLD_TEXTS = [
  "The planner confirms the invoice is paid in full.",
  "Nothing else is open on it.",
  "Should I close the invoice item and keep only the pricing talk, which is already on your list as the pricing item?",
];
const NEW_TEXTS = [
  "Starting with the invoice.",
  "The money is in.",
  "Should I close the invoice item and fold the pricing talk into the pricing item?",
];

test("S-007 holds for an agent-turn reply: came during his hold, so 'From earlier', then 'To your latest'", () => {
  const held = [{ turn_id: OLD, at: ARRIVED, texts: OLD_TEXTS, needs: true }];
  const brief = { turns: [{ turn_id: NEW, t0: NEW_AT / 1000, texts: NEW_TEXTS, needs: true }], count: 1 };
  const plan = planArrival({ sid: "builder1", route: "round", brief, held, cut: HOLD, sentAt: SENT });
  assert.deepEqual(plan.say.map((x) => x.turn), [OLD, NEW]);
  assert.deepEqual(plan.say.map((x) => x.lead), ["earlier", "latest"]);
});

test("an agent-turn reply that came before his hold began is never played on arrival (ext- ids alike)", () => {
  const before = HOLD - 60000;
  const held = [{ turn_id: OLD, at: before, texts: OLD_TEXTS, needs: true }];
  const brief = { turns: [{ turn_id: "ext-0b1c2d3e4f", t0: before / 1000, texts: ["An older agent-turn reply."] }, { turn_id: NEW, t0: NEW_AT / 1000, texts: NEW_TEXTS }], count: 2 };
  const plan = planArrival({ sid: "builder1", route: "round", brief, held, cut: HOLD, sentAt: SENT });
  assert.deepEqual(plan.say.map((x) => x.turn), [NEW]);
  assert.equal(plan.log.before, 2);
  // A clip of it queued any other way is refused before it plays (beforesend.js), ext- or not.
  assert.ok(beforeSendBlock({ turn_id: OLD, at: before }, HOLD));
  assert.equal(beforeSendBlock({ turn_id: OLD, at: ARRIVED }, HOLD), null);
  assert.equal(beforeSendBlock({ turn_id: OLD, at: before, bornWhileTalking: true }, HOLD), null);
});

// The transcript after a history redraw: no bubble carries a turn id (drawHistory), his message after the
// agent-turn reply because it reached the terminal at 2:15:17 PM.
const ITEMS = [
  { role: "assistant", at: 1796937200000, turn: "", text: "The rewrite draft is ready." },
  { role: "other", at: 1796937296760, turn: "", text: "" }, // the fleet message that started the agent turn
  { role: "assistant", at: OLD_AT, turn: "", text: OLD_TEXTS.join(" ") },
  { role: "user", at: SENT, turn: "", text: "" },
  { role: "assistant", at: 1796937313111, turn: "", text: NEW_TEXTS[0] },
  { role: "assistant", at: NEW_AT, turn: "", text: NEW_TEXTS.slice(1).join(" ") },
];

test("landing on the agent-turn reply: by its words; refused before his talk began unless born while recording", () => {
  const opts = { find: findSpokenText, cut: HOLD };
  const r = L.landingTarget(ITEMS, { turn: OLD, text: OLD_TEXTS[0] }, opts);
  assert.equal(r.how, "text");
  assert.equal(r.index, 2);
  // The same reply with a history time before his talk began: refused...
  const early = ITEMS.map((x, i) => (i === 2 ? { ...x, at: HOLD - 60000 } : x));
  assert.equal(L.landingTarget(early, { turn: OLD, text: OLD_TEXTS[0] }, opts).why, "before-send");
  // ...unless it came while he was recording: the exception is found by the wanted turn too (history
  // bubbles carry no turn id).
  const born = (t) => t === OLD;
  assert.equal(L.landingTarget(early, { turn: OLD, text: OLD_TEXTS[0] }, { ...opts, born }).index, 2);
  // No time on the bubbles and no cut: his message after it is enough.
  const noTime = ITEMS.map((x) => ({ ...x, at: null }));
  assert.equal(L.landingTarget(noTime, { turn: OLD, text: OLD_TEXTS[0] }, { find: findSpokenText }).why, "before-send");
  // A born answer for another turn does not let a different bubble through.
  assert.equal(L.landingTarget(early, { text: OLD_TEXTS[0] }, { ...opts, born }).why, "before-send");
});

test("each spoken sentence is found in its own bubble, not the newer near copy", () => {
  const texts = ITEMS.filter((x) => x.role === "assistant").map((x) => x.text);
  for (const s of OLD_TEXTS) assert.equal(findSpokenText(texts, s), 1, s);
  assert.equal(findSpokenText(texts, NEW_TEXTS[2]), 3);
  // In its own bubble the old question is lit as a whole, its own words.
  const own = OLD_TEXTS.join(" ");
  const span = locateSentence(own, OLD_TEXTS[2], 0);
  assert.equal(own.slice(span[0], span[1]), OLD_TEXTS[2]);
});

test("a reply sentence its shown bubble does not hold is never said blind", () => {
  const meta = { turn_id: OLD, index: 2 };
  assert.deepEqual(bindDecision(meta, { visible: true, found: true }), { act: "play", why: "lit", kind: "reply" });
  assert.deepEqual(bindDecision(meta, { visible: true, found: false }), { act: "drop-unbound", why: "sentence-not-shown", kind: "reply" });
  // Needed (an arrival's reply, his answer, live): said, logged loudly.
  assert.deepEqual(bindDecision({ ...meta, fromStart: true, heldNeverHeard: true }, { visible: true, found: false }), { act: "play-unbound", why: "sentence-not-shown", kind: "reply" });
  // No element at all: as before.
  assert.deepEqual(bindDecision(meta, { visible: false }), { act: "drop-unbound", why: "not-needed", kind: "reply" });
  // Names and system lines are not messages.
  assert.equal(bindDecision({ agentName: "builder" }, { visible: false, found: false }).act, "play");
});

test("the landing ends a hold from before it, so the follow-along runs from the first sentence", () => {
  // 2:20:35.014 his flick, 2:20:35.304 the landing, 2:20:36.8 the first sentence.
  const flick = 1000;
  assert.equal(landingEndsHold({ manualAt: flick }), true);
  assert.equal(landingEndsHold({ manualAt: 0 }), false);
  assert.equal(landingEndsHold({ manualAt: flick, touching: true }), false); // his finger still down: newer
  assert.equal(landingEndsHold({ manualAt: flick, scrollbar: true }), false);
  const base = { now: flick + 1800, holdMs: 20000, gesture: false, extend: false, speaking: true, mark: true, dictating: false, due: false, pinned: false };
  assert.equal(decide({ ...base, manualAt: flick }).go, "leave"); // before: held, nothing followed
  assert.equal(decide({ ...base, manualAt: 0 }).go, "speaking"); // after the landing: followed
  // A flick of his after the landing still holds the view (Nov 11 rule, "Back to speaking").
  assert.equal(decide({ ...base, manualAt: flick + 1500 }).go, "leave");
});

test("wired: landing, the clip binding, the loud log and the held log", () => {
  const app = src("app.js");
  const land = app.slice(app.indexOf("async function landOnReply("), app.indexOf("async function promptInPlace("));
  assert.match(land, /landingEndsHold\(\{ manualAt: view\.manualAt, touching: fingerScroll\(\), scrollbar: view\.scrollbar \}\)/);
  assert.ok(land.indexOf("view.manualAt = 0") < land.indexOf("scrollIntoView"));
  const bind = app.slice(app.indexOf("function bindClip("), app.indexOf("// ---------- the spoken log"));
  assert.match(bind, /sentenceShown\(item\)/);
  assert.match(bind, /bindDecision\(m, \{ visible, found \}\)/);
  const place = app.slice(app.indexOf("function placeSpeaking("), app.indexOf("function keepScroll("));
  assert.match(place, /clog\("speak-not-lit"/);
  assert.match(place, /clog\("speak-lit-held"/);
  assert.match(app, /function placeMark\([^)]*\) \{[\s\S]*?return viewApply\("speak"\);/);
});
