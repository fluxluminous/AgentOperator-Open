// twins_1209.test.mjs: one reply is spoken and shown once, even when the bridge sends it twice.
// Casey, Dec 9, 2026, 6:26 AM, in PromoBot during a Lightning round (feedback
// fb-20261209-062648-b703): [the owner's words, omitted]. A minute later
// (fb-20261209-062754-0093) a screenshot: his message twice (his bubble and "You · terminal") and
// the reply twice ("PromoBot" and "reply · terminal"). After a clear, two bridge relays followed
// one transcript: the reply came as ext-4f09c6746f and ext-cbdb5e6646, 0.11 s apart, the same four
// sentences, and both were said in full (arrival-late-reply listed both). The bridge is fixed at the
// source (relay.py, sessions.py); this is the page's own guard (twins.js).
import test from "node:test";
import assert from "node:assert/strict";
import { sameReply, dropTwins, onceUnsettled, TwinGuard, TWIN_MS } from "../twins.js";
import { unheardSet, lateReplies, planArrival } from "../arrival.js";

const FOUR = ["Searching your email.", "Two matches came back.", "One is the license.", "Want it forwarded?"];
const T0 = 1796822749.622; // seconds, as the bridge's brief carries them

test("two turns with the same words begun within a couple of seconds are one reply", () => {
  assert.equal(sameReply({ texts: FOUR, at: T0 }, { texts: FOUR, at: T0 + 0.11 }), true);
  assert.equal(sameReply({ texts: FOUR, at: T0 }, { texts: FOUR, at: T0 + 60 }), false, "the same words a minute later: another reply");
  assert.equal(sameReply({ texts: FOUR, at: T0 }, { texts: ["Other."], at: T0 }), false);
  assert.equal(sameReply({ texts: [], at: T0 }, { texts: [], at: T0 }), false, "no words: never a twin");
  assert.equal(sameReply({ texts: FOUR, at: null }, { texts: FOUR, at: T0 }), false, "an unknown time: never a twin");
});

test("the Dec 9 brief: the two copies are one unheard reply, said once by a late look", () => {
  const brief = { turns: [
    { turn_id: "ext-4f09c6746f", t0: T0, needs: true, texts: FOUR },
    { turn_id: "ext-cbdb5e6646", t0: T0 + 0.11, needs: true, texts: FOUR },
  ] };
  assert.deepEqual(unheardSet(brief).map((t) => t.turn_id), ["ext-4f09c6746f"]);
  const empty = planArrival({ route: "round", brief: { turns: [] } }); // "nothing new" at 6:25:54
  const late = lateReplies({ plan: empty, brief });
  assert.deepEqual(late.map((x) => x.turn), ["ext-4f09c6746f"], "said once, not twice");
  // A plan that already says one copy never gets the other from the late look.
  const said = planArrival({ route: "round", brief: { turns: [brief.turns[0]] } });
  assert.deepEqual(lateReplies({ plan: said, brief: { turns: [brief.turns[1]] } }), []);
  const { twins } = dropTwins(brief.turns);
  assert.equal(twins.get("ext-cbdb5e6646"), "ext-4f09c6746f");
});

test("read or heard under one id counts for its copy, either way round", () => {
  const turns = [
    { turn_id: "ext-4f09c6746f", t0: T0, texts: FOUR },
    { turn_id: "ext-cbdb5e6646", t0: T0 + 0.11, texts: FOUR },
    { turn_id: "ext-other", t0: T0 + 30, texts: ["Something else."] },
  ];
  const ids = (xs) => xs.map((t) => t.turn_id);
  assert.deepEqual(ids(onceUnsettled(turns)), ["ext-4f09c6746f", "ext-other"]);
  assert.deepEqual(ids(onceUnsettled(turns, (id) => id === "ext-4f09c6746f")), ["ext-other"], "read under the first");
  assert.deepEqual(ids(onceUnsettled(turns, (id) => id === "ext-cbdb5e6646")), ["ext-other"], "read under the copy");
  // Only the copy is still listed (the first was heard and left the brief): the live guard knows it.
  const g = new TwinGuard();
  feedTurn(g, "sid", "ext-4f09c6746f", FOUR, 10);
  feedTurn(g, "sid", "ext-cbdb5e6646", FOUR, 120);
  assert.deepEqual(ids(onceUnsettled([turns[1], turns[2]], () => false, g, "sid")), ["ext-other"]);
});

function feedTurn(g, sid, id, texts, at, { external = true, origin = "result" } = {}) {
  const out = [];
  const push = (ev) => out.push([ev, g.check(sid, ev, at)]);
  push({ type: "turn_start", turn_id: id, external: external || undefined, origin });
  push({ type: "delta", turn_id: id, text: texts.join(" "), external: external || undefined });
  texts.forEach((text, index) => push({ type: "sentence", turn_id: id, index, text, external: external || undefined }));
  push({ type: "turn_end", turn_id: id, text: texts.join(" "), external: external || undefined });
  return out;
}

test("live: the second of two identical back-to-back turns never reaches the page", () => {
  const g = new TwinGuard();
  const now = 1_000_000;
  const first = feedTurn(g, "sid", "ext-4f09c6746f", FOUR, now);
  const second = feedTurn(g, "sid", "ext-cbdb5e6646", FOUR, now + 110);
  assert.ok(first.every(([, v]) => v === null), "the first: every event through");
  const passed = second.filter(([, v]) => v === null).map(([ev]) => ev.type);
  assert.deepEqual(passed, ["turn_start"], "only its start (no bubble, no words) got through");
  assert.ok(second.filter(([ev]) => ev.type !== "turn_start").every(([, v]) => v?.drop), "its words, sentences and end are dropped");
  assert.equal(g.original("sid", "ext-cbdb5e6646"), "ext-4f09c6746f");
  assert.equal(g.known("sid", "ext-cbdb5e6646"), true, "heard or read under the first counts for the copy");
  // An image or interrupt for the copy later: dropped too.
  assert.ok(g.check("sid", { type: "images", turn_id: "ext-cbdb5e6646" }, now + 5000)?.drop);
  // The same words a minute later: a new reply, said.
  const later = feedTurn(g, "sid", "ext-later", FOUR, now + 60_000);
  assert.ok(later.every(([, v]) => v === null));
});

test("live: his own message echoed as a terminal message is one bubble, and the copy of the reply goes", () => {
  const g = new TwinGuard();
  const now = 2_000_000;
  const words = "I'm pretty sure that for the Juke Temple video I licensed that. Please look through my email for that track.";
  g.sent("sid", words, now, words);
  // The app's own turn: started by the relay at the send, its words first (ee3f71c3fbc6 at .80).
  assert.equal(g.check("sid", { type: "turn_start", turn_id: "ee3f71c3fbc6" }, now + 10), null);
  // The second follower's copy: his message as "terminal", then an external turn of his.
  assert.deepEqual(g.check("sid", { type: "user_message", text: words, source: "terminal" }, now + 2500), { drop: true, why: "echo" });
  const own = { type: "delta", turn_id: "ee3f71c3fbc6", text: "Searching your email for the Telegruff license." };
  assert.equal(g.check("sid", own, now + 4000), null);
  const copy = feedTurn(g, "sid", "ext-94fce232ad", ["Searching your email for the Telegruff license."], now + 4020, { origin: "him" });
  assert.ok(copy.slice(1).every(([, v]) => v?.drop || v?.hold), "no reply · terminal copy");
  assert.deepEqual(g.release(now + 4020 + TWIN_MS + 1), [], "nothing of it is ever given back");
  // A second terminal message with the same words, not sent from here again: shown (he typed it at the Mac).
  assert.equal(g.check("sid", { type: "user_message", text: words, source: "terminal" }, now + 9000), null);
});

test("live: an external copy that comes first is held, then dropped when the app's own turn has the same words", () => {
  const g = new TwinGuard();
  const now = 3_000_000;
  g.sent("sid", "check the mail", now);
  g.check("sid", { type: "turn_start", turn_id: "own1" }, now);
  assert.ok(g.check("sid", { type: "user_message", text: "check the mail", source: "terminal" }, now + 1000).drop);
  assert.deepEqual(g.check("sid", { type: "turn_start", turn_id: "ext-x", external: true, origin: "him" }, now + 1100), { hold: true });
  assert.deepEqual(g.check("sid", { type: "delta", turn_id: "ext-x", text: "Looking now.", external: true }, now + 1200), { hold: true });
  assert.equal(g.check("sid", { type: "delta", turn_id: "own1", text: "Looking now." }, now + 1260), null, "the app's own turn always shows");
  assert.deepEqual(g.release(now + 1200 + TWIN_MS + 1), [], "the held copy was dropped, never given back");
  assert.ok(g.check("sid", { type: "turn_end", turn_id: "ext-x", external: true }, now + 3000).drop);
});

test("live: a held turn that is not a copy is given back in order, so a reply is never lost", () => {
  const g = new TwinGuard();
  const now = 4_000_000;
  g.sent("sid", "check the mail", now);
  assert.ok(g.check("sid", { type: "user_message", text: "check the mail", source: "terminal" }, now + 1000).drop);
  const evs = [
    { type: "turn_start", turn_id: "ext-y", external: true, origin: "him" },
    { type: "delta", turn_id: "ext-y", text: "Only this copy carries the reply.", external: true },
    { type: "sentence", turn_id: "ext-y", index: 0, text: "Only this copy carries the reply.", external: true },
  ];
  for (const ev of evs) assert.deepEqual(g.check("sid", ev, now + 1100), { hold: true });
  assert.deepEqual(g.release(now + 1100 + TWIN_MS - 10), [], "not yet");
  const back = g.release(now + 1100 + TWIN_MS + 1);
  assert.deepEqual(back.map((x) => x.ev.type), ["turn_start", "delta", "sentence"]);
  assert.equal(g.check("sid", { type: "turn_end", turn_id: "ext-y", external: true }, now + 5000), null, "after release: through");
});

test("live: a terminal message he did not send from here is shown as before", () => {
  const g = new TwinGuard();
  assert.equal(g.check("sid", { type: "user_message", text: "typed at the Mac", source: "terminal" }, 1), null);
  assert.equal(g.check("sid", { type: "user_message", text: "a task report", source: "background" }, 2), null);
});
