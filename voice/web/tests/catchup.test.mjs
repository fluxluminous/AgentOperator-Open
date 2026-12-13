import assert from "node:assert/strict";
import { CutStore, catchUpPlan, othersMissed, backOnlineLine, outageEngaged, CUT_KEEP_MS, awayReplies, AWAY_WINDOW_MS, backOnlineSayOn, migrateBackOnlineOff, BACK_ONLINE_MIGRATED } from "../catchup.js";

const mem = () => {
  const m = {};
  return { m, get: (k, d) => (k in m ? JSON.parse(m[k]) : d), set: (k, v) => (m[k] = JSON.stringify(v)) };
};

// CutStore: kept across a reload (storage), once per sentence, per session, pruned by age.
{
  let now = 1_000_000;
  const st = mem();
  const c = new CutStore(st, () => now);
  assert.equal(c.add({ sid: "A", turn_id: "t1", index: 2, text: "Third.", at: 5 }), true);
  assert.equal(c.add({ sid: "A", turn_id: "t1", index: 2, text: "Third." }), false); // once
  assert.equal(c.add({ sid: "A", turn_id: "t1", index: 1, text: "" }), false); // no words, nothing to resume
  now += 10;
  c.add({ sid: "B", turn_id: "u1", index: 0, text: "Other." });
  const again = new CutStore(st, () => now); // a reload
  assert.deepEqual(again.forSid("A").map((x) => x.index), [2]);
  assert.deepEqual(again.forSid("A", now).map((x) => x.index), []); // older than since
  again.drop(["t1:2"]);
  assert.equal(new CutStore(st, () => now).forSid("A").length, 0);
  now += CUT_KEEP_MS + 1;
  again.prune();
  assert.equal(again.items.length, 0);
}

const OUT = 2_000_000_000; // the drop (ms)
const sec = (ms) => ms / 1000;

// 1. Cut mid-speech: the rest from the cut sentence, then later sentences of that turn from the
// receipts, led once by "From earlier:"; then a reply that came while away. Nothing twice.
{
  const cuts = [
    { sid: "A", turn_id: "r1", index: 3, text: "Fourth.", at: OUT - 20000, t: OUT - 2000 },
    { sid: "A", turn_id: "r1", index: 2, text: "Third.", at: OUT - 20000, t: OUT - 3000 },
  ];
  const receipts = [
    { turn_id: "r1", texts: ["One.", "Two.", "Third.", "Fourth.", "Fifth."], unheard_index: [2, 3, 4], t0: sec(OUT - 20000), ts: sec(OUT + 60000), ended: true },
    { turn_id: "r2", texts: ["New reply.", "Its second."], unheard_index: [0, 1], t0: sec(OUT + 300000), ts: sec(OUT + 310000), ended: true },
    { turn_id: "old", texts: ["Long ago."], unheard_index: [0], t0: sec(OUT - 3600000), ts: sec(OUT - 3600000), ended: true },
    { turn_id: "say-1", texts: ["Said."], unheard_index: [0], t0: sec(OUT + 1000), ended: true },
  ];
  const p = catchUpPlan({ cuts, receipts, outageAt: OUT, markerAtDrop: OUT - 30000, seen: (t) => (t === "r1" ? 3 : -1) });
  assert.deepEqual(p.items.map((x) => x.text), ["Third.", "Fourth.", "Fifth.", "New reply.", "Its second."]);
  assert.equal(p.items[0].meta.lead, "From earlier:");
  assert.equal(p.items.filter((x) => x.meta.lead).length, 1);
  assert.ok(p.items.every((x) => x.meta.outage));
  assert.deepEqual(p.cutTurns, ["r1"]);
  assert.deepEqual(p.missedTurns, ["r2"]);
  // Said already (or queued now): left out; with no cut left, no "From earlier:".
  const q = catchUpPlan({ cuts, receipts, outageAt: OUT, isSpoken: (t, i) => t === "r1" });
  assert.deepEqual(q.items.map((x) => x.text), ["New reply.", "Its second."]);
  assert.equal(q.items[0].meta.lead, undefined);
}

// 2. A reply already streaming at the drop: only the sentences the page never received; a turn
// that started before his last message (as it was at the drop) is not caught up.
{
  const receipts = [
    { turn_id: "s1", texts: ["A.", "B.", "C.", "D."], unheard_index: [1, 2, 3], t0: sec(OUT - 60000), ts: sec(OUT + 5000), ended: true },
    { turn_id: "o1", texts: ["Before his message."], unheard_index: [0], t0: sec(OUT - 10000), ts: sec(OUT - 10000), ended: true },
    { turn_id: "q1", texts: ["Confirm only."], unheard_index: [0], t0: sec(OUT + 1000), ended: true },
  ];
  const p = catchUpPlan({ receipts, outageAt: OUT, markerAtDrop: OUT - 5000, seen: (t) => (t === "s1" ? 1 : -1), skipTurn: (r) => r.turn_id === "q1" });
  assert.deepEqual(p.items.map((x) => x.text), ["C.", "D."]);
  // Older bridge (no unheard_index): a row with nothing heard is all unheard.
  const old = catchUpPlan({ receipts: [{ turn_id: "x", texts: ["X."], heard: 0, t0: sec(OUT + 1000), ended: true }], outageAt: OUT });
  assert.deepEqual(old.items.map((x) => x.text), ["X."]);
  // A reply that came while away, after a message he sent while away (queued): still caught up
  // (markerAtDrop is his last message before the drop, not the queued one sent on return; the
  // one sent while away, sentDuring, is this phone's time of sending, before this reply).
  const r = catchUpPlan({ receipts: [{ turn_id: "y", texts: ["Y."], unheard_index: [0], t0: sec(OUT + 600000), ended: true }], outageAt: OUT, markerAtDrop: OUT - 1000 });
  assert.deepEqual(r.items.map((x) => x.text), ["Y."]);
  const r2 = catchUpPlan({ receipts: [{ turn_id: "y", texts: ["Y."], unheard_index: [0], t0: sec(OUT + 600000), ended: true }], outageAt: OUT, markerAtDrop: OUT - 1000, sentDuring: OUT + 300000 });
  assert.deepEqual(r2.items.map((x) => x.text), ["Y."]);
  // One that started before the message he sent while away, nothing of it heard: still caught up
  // once (readstate.js mayPlayGeneral heldNeverHeard, as before 2026-12-03). With a sentence of it
  // heard (he had started hearing it), it is old: not caught up.
  const r3 = catchUpPlan({ receipts: [{ turn_id: "y", texts: ["Y."], unheard_index: [0], t0: sec(OUT + 600000), ended: true }], outageAt: OUT, markerAtDrop: OUT - 1000, sentDuring: OUT + 700000 });
  assert.deepEqual(r3.items.map((x) => x.text), ["Y."]);
  const r4 = catchUpPlan({ receipts: [{ turn_id: "y", texts: ["Y.", "Z."], unheard_index: [1], t0: sec(OUT + 600000), ended: true }], outageAt: OUT, markerAtDrop: OUT - 1000, sentDuring: OUT + 700000 });
  assert.deepEqual(r4.items.map((x) => x.text), []);
}

// 3. Other sessions: their unheard replies from the outage, by session, never spoken here.
{
  const o = othersMissed({
    outageAt: OUT,
    sessions: [
      { sid: "H", name: "FitBot", receipts: [{ turn_id: "h1", texts: ["Steps done."], unheard_index: [0], t0: sec(OUT + 1000) }] },
      { sid: "P", name: "CoinProjects", receipts: [{ turn_id: "p0", texts: ["Old."], unheard_index: [0], t0: sec(OUT - 3600000) }] },
      { sid: "Q", name: "Quiet", receipts: [{ turn_id: "q", texts: ["Heard."], unheard_index: [], t0: sec(OUT + 5000) }] },
    ],
  });
  assert.deepEqual(o.map((x) => x.name), ["FitBot"]);
  assert.deepEqual(o[0].turns[0].sentences, [{ index: 0, text: "Steps done." }]);
}

// 4. The spoken line: only when something happened.
assert.equal(backOnlineLine({}), "");
assert.equal(backOnlineLine({ sent: 2, replies: 1 }), "Back online, 2 messages sent, 1 reply.");
assert.equal(backOnlineLine({ sent: 1 }), "Back online, 1 message sent.");
assert.equal(backOnlineLine({ replies: 3, others: ["FitBot", "CoinProjects"] }), "Back online, 3 replies, FitBot replied, CoinProjects replied.");
assert.equal(backOnlineLine({ others: ["A", "B", "C", "D", "E"] }), "Back online, A replied, B replied, C replied, 2 other sessions replied.");

// 4b. awayReplies (2026-12-05, missed notices): CoinBot said [the owner's words, omitted] at 5:10 PM,
// he moved to OperatorLab at 5:15, and the real answer came at 5:20 in a turn a background task
// started (ext-, origin "result"). No watch was open (his own turn had ended), so no notice showed.
{
  const left = 1_796_516_119_000; // he left CoinBot (ms)
  const rec = [
    // the reply to his own message, before he left: on screen then, never a notice now
    { turn_id: "d195e48bd384", texts: ["Got it.", "Rule saved."], unheard_index: [], ended: true, seen: true, t0: 1796516001.07 },
    // the real answer, after he left: the notice must show it
    { turn_id: "ext-5f97d806b2", texts: ["With your review done, 2026 shows a loss.", "Details follow."], unheard_index: [0, 1], ended: true, seen: null, t0: 1796516429.19, origin: "result" },
    // still being written: waits for its end
    { turn_id: "ext-open", texts: ["Working."], unheard_index: [0], ended: false, seen: null, t0: 1796516500 },
    // a quiet background reply: never a notice
    { turn_id: "ext-quiet", texts: ["Heartbeat."], unheard_index: [0], ended: true, t0: 1796516510, quiet: true },
    // seen on a screen already (he sent from there): no notice
    { turn_id: "seen1", texts: ["Shown."], unheard_index: [0], ended: true, seen: true, t0: 1796516520 },
    // the bridge said it (say-) or a live handoff opening: never a notice
    { turn_id: "say-1", texts: ["Said."], unheard_index: [0], ended: true, t0: 1796516530 },
    { turn_id: "handoff-1", texts: ["Opening."], unheard_index: [0], ended: true, t0: 1796516531 },
    // muted while it came: never a notice
    { turn_id: "m1", texts: ["Muted."], unheard_index: [0], ended: true, t0: 1796516532, muted: true },
    // partly heard here: only the rest
    { turn_id: "ext-94e1e828e2", texts: ["You were right.", "No sign-in is needed."], unheard_index: [1], ended: true, t0: 1796516838.79, origin: "result" },
  ];
  const got = awayReplies({ receipts: rec, since: left, skipTurn: (r) => r.quiet === true });
  assert.deepEqual(got.map((t) => t.turn_id), ["ext-5f97d806b2", "ext-94e1e828e2"]);
  assert.deepEqual(got[0].sentences, [{ index: 0, text: "With your review done, 2026 shows a loss." }, { index: 1, text: "Details follow." }]);
  assert.equal(got[0].at, 1796516429190);
  assert.deepEqual(got[1].sentences, [{ index: 1, text: "No sign-in is needed." }]);
  // a sentence already said or queued here is not held again
  assert.deepEqual(awayReplies({ receipts: rec, since: left, isSpoken: (t, i) => t === "ext-94e1e828e2" && i === 1 }).map((t) => t.turn_id).includes("ext-94e1e828e2"), false);
  // since moves past the reply (he came back and left again): nothing
  assert.deepEqual(awayReplies({ receipts: rec, since: 1_796_517_000_000 }), []);
  assert.deepEqual(awayReplies({}), []);
  // He then wrote to it at the Mac's terminal (PromoBot, 4:54 PM: ext-, origin "him"): from
  // there on the conversation is at the Mac, so nothing after it brings the phone's notice.
  const atMac = [
    { turn_id: "ext-r1", texts: ["Live on TikTok."], unheard_index: [0], ended: true, t0: 1796509534, origin: "result" },
    { turn_id: "ext-b15de79c22", texts: ["Since your TikTok Shop question:"], unheard_index: [0], ended: true, t0: 1796514881, origin: "him" },
    { turn_id: "ext-abb2387672", texts: ["The plan is ready."], unheard_index: [0], ended: true, t0: 1796515584, origin: "result" },
  ];
  assert.deepEqual(awayReplies({ receipts: atMac, since: 1796509300000 }).map((t) => t.turn_id), ["ext-r1"]);
  assert.ok(AWAY_WINDOW_MS >= 45 * 60 * 1000); // at least the bridge's follow-up window
}

// 5. Engaged: any of the signs.
assert.equal(outageEngaged({}), false);
assert.equal(outageEngaged({ live: true }), true);
assert.equal(outageEngaged({ activeDuring: true }), true);

// "Back online" is off by default and a device that had it on is turned off once (Casey,
// 2026-12-05: [the owner's words, omitted]).
{
  const mem = (init = {}) => {
    const m = new Map(Object.entries(init));
    return { m, get: (k, d) => (m.has(k) ? m.get(k) : d), set: (k, v) => m.set(k, v) };
  };
  assert.equal(backOnlineSayOn(mem()), false); // a fresh device: silent
  assert.equal(backOnlineSayOn(mem({ backOnlineSay: true })), true);
  const had = mem({ backOnlineSay: true });
  assert.equal(migrateBackOnlineOff(had), true);
  assert.equal(backOnlineSayOn(had), false);
  had.set("backOnlineSay", true); // he turns it on again later: it stays on
  assert.equal(migrateBackOnlineOff(had), false);
  assert.equal(backOnlineSayOn(had), true);
  const fresh = mem();
  assert.equal(migrateBackOnlineOff(fresh), false);
  assert.equal(fresh.m.get(BACK_ONLINE_MIGRATED), true);
  assert.equal(fresh.m.has("backOnlineSay"), false); // nothing written for a default
}

// A message kept through an outage lands quietly on the way back (Casey, Dec 6, about 2:55 AM:
// [the owner's words, omitted]
// ). Its delivered tick is skipped; an ordinary send keeps it.
{
  const { heldByOutage, QUIET_AFTER_MS } = await import("../catchup.js");
  const at = 1_000_000, end = at + 600_000;
  assert.equal(heldByOutage({ created: at + 5000 }, { cur: { at } }), true, "made while down, delivered before the catch-up");
  assert.equal(heldByOutage({ created: at - 10_000 }, { cur: { at } }), true, "made just before the drop was noticed");
  assert.equal(heldByOutage({ created: at - 120_000 }, { cur: { at } }), false, "long before the drop");
  assert.equal(heldByOutage({ created: at + 5000 }, { last: { at, end }, now: end + 3000 }), true, "delivered on the way back");
  assert.equal(heldByOutage({ created: end + 1000 }, { last: { at, end }, now: end + 3000 }), false, "a new send after the link is back: its tick as always");
  assert.equal(heldByOutage({ created: at + 5000 }, { last: { at, end }, now: end + QUIET_AFTER_MS + 1 }), false, "long after: as always");
  assert.equal(heldByOutage({ created: at + 5000 }, {}), false, "no outage known");
  assert.equal(heldByOutage({}, { cur: { at } }), false);
}
console.log("catchup ok");
