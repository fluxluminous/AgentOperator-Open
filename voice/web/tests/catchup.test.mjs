import assert from "node:assert/strict";
import { CutStore, catchUpPlan, othersMissed, backOnlineLine, outageEngaged, CUT_KEEP_MS } from "../catchup.js";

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
// that started before the owner's last message (as it was at the drop) is not caught up.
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
  // A reply that came while away, after a message the owner sent while away (queued): still caught up
  // (markerAtDrop is the owner's last message before the drop, not the queued one sent on return).
  const r = catchUpPlan({ receipts: [{ turn_id: "y", texts: ["Y."], unheard_index: [0], t0: sec(OUT + 600000), ended: true }], outageAt: OUT, markerAtDrop: OUT - 1000 });
  assert.deepEqual(r.items.map((x) => x.text), ["Y."]);
}

// 3. Other sessions: their unheard replies from the outage, by session, never spoken here.
{
  const o = othersMissed({
    outageAt: OUT,
    sessions: [
      { sid: "H", name: "AtlasBot", receipts: [{ turn_id: "h1", texts: ["Steps done."], unheard_index: [0], t0: sec(OUT + 1000) }] },
      { sid: "P", name: "MabelPantry", receipts: [{ turn_id: "p0", texts: ["Old."], unheard_index: [0], t0: sec(OUT - 3600000) }] },
      { sid: "Q", name: "Quiet", receipts: [{ turn_id: "q", texts: ["Heard."], unheard_index: [], t0: sec(OUT + 5000) }] },
    ],
  });
  assert.deepEqual(o.map((x) => x.name), ["AtlasBot"]);
  assert.deepEqual(o[0].turns[0].sentences, [{ index: 0, text: "Steps done." }]);
}

// 4. The spoken line: only when something happened.
assert.equal(backOnlineLine({}), "");
assert.equal(backOnlineLine({ sent: 2, replies: 1 }), "Back online, 2 messages sent, 1 reply.");
assert.equal(backOnlineLine({ sent: 1 }), "Back online, 1 message sent.");
assert.equal(backOnlineLine({ replies: 3, others: ["AtlasBot", "MabelPantry"] }), "Back online, 3 replies, AtlasBot replied, MabelPantry replied.");
assert.equal(backOnlineLine({ others: ["A", "B", "C", "D", "E"] }), "Back online, A replied, B replied, C replied, 2 other sessions replied.");

// 5. Engaged: any of the signs.
assert.equal(outageEngaged({}), false);
assert.equal(outageEngaged({ live: true }), true);
assert.equal(outageEngaged({ activeDuring: true }), true);
console.log("catchup ok");
