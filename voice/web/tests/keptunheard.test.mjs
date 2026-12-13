// keptunheard.test.mjs: a reply that came while he was holding to talk (or typing) and that he
// neither heard nor saw is not closed by his send (Casey, Dec 6, 2:07 AM: [the owner's words, omitted]
//
// ). The Dec 6 case from his phone's client.log, OperatorLab (56e90419):
//   1:59:07 hold begins; 1:59:27 news reply dcdce21f79f1 (9 sentences) arrives during it;
//   1:59:45 [needs you] reply ext-afcc37eb8d (11 sentences, the loops feed) arrives during it;
//   1:59:58 his send: "reply-read ext-afcc37eb8d replied", the marker moves past both;
//   2:00:12 his row tap to PromoBot parks the 11 needs sentences: no notice, no bolt;
//   2:01:30 Lightning round brings him back for a newer turn and leaves the loops reply.
//   node --test web/tests/keptunheard.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { KeptUnheard, atSend, markedHow, needsFirst, KEPT_MAX_AGE_MS } from "../keptunheard.js";
import { openItems } from "../rapidfire.js";

const T = (h, m, s) => new Date(2026, 11, 6, h, m, s).getTime();
const OPDEV = "56e90419-0000-ca48-2430-2e7c823bac77";
const MKT = "b8e45ed6-0000-c16f-9f1a-62d2a3e71297";
const NEWS = ["The study is written.", "Nine findings are in it.", "The worst one is the late transcript.", "It is fixed on the branch."];
const LOOPS = ["[needs you] The loops feed is ready to try.", "It reads every agent's open loops.", "Should I turn it on for the Lightning round?"];
const mem = () => {
  const m = new Map();
  return { get: (k, d) => (m.has(k) ? JSON.parse(m.get(k)) : d), set: (k, v) => m.set(k, JSON.stringify(v)) };
};
const rcpt = (turn, texts, at, extra = {}) => ({ turn_id: turn, texts, sentences: texts.length, heard: 0, seen: null, ended: true, t0: at / 1000, ...extra });

test("atSend: kept only when it came while he was busy and nothing of it was heard or seen", () => {
  assert.equal(atSend({ busy: "hold" }), "keep");
  assert.equal(atSend({ busy: "typing" }), "keep");
  assert.equal(atSend({ busy: null }), "answered", "on screen before his talk began: his send answers it, as before");
  assert.equal(atSend({ busy: "hold", started: true }), "answered", "he was hearing it: his send ends it (Nov 22 rule)");
  assert.equal(atSend({ busy: "hold", heard: true }), "answered");
  assert.equal(atSend({ busy: "hold", seen: true }), "answered");
  assert.equal(atSend({ busy: "hold", ack: true }), "answered", "an acknowledgement is never kept");
});

test("markedHow names how a reply closed", () => {
  assert.equal(markedHow("played"), "heard");
  assert.equal(markedHow("half-played"), "heard");
  assert.equal(markedHow("dwelled"), "seen");
  assert.equal(markedHow("tapped"), "seen");
  assert.equal(markedHow("replied"), "answered");
});

test("needsFirst: a reply that needs him plays before older news; a reply to his new message stays last", () => {
  const sentAt = T(1, 59, 58);
  const items = [
    ...NEWS.map((text, index) => ({ text, meta: { turn_id: "dcdce21f79f1", index, at: T(1, 59, 27) } })),
    ...LOOPS.map((text, index) => ({ text, meta: { turn_id: "ext-afcc37eb8d", index, at: T(1, 59, 45) } })),
    { text: "To your message: done.", meta: { turn_id: "later", index: 0, at: T(2, 0, 5) } },
  ];
  const out = needsFirst(items, (t) => t === "ext-afcc37eb8d", (x) => x.meta.at < sentAt);
  assert.deepEqual(out.map((x) => x.meta.turn_id), [...LOOPS.map(() => "ext-afcc37eb8d"), ...NEWS.map(() => "dcdce21f79f1"), "later"]);
  assert.deepEqual(out.filter((x) => x.meta.turn_id === "ext-afcc37eb8d").map((x) => x.meta.index), [0, 1, 2], "sentence order kept");
  assert.deepEqual(needsFirst(items, () => false, (x) => x.meta.at < sentAt), items, "no needs: unchanged");
});

test("the store keeps, closes by turn or by text key, survives a reload, and lets old ones go", () => {
  let now = T(1, 59, 58);
  const st = mem();
  const k = new KeptUnheard(st, () => now);
  assert.equal(k.keep(OPDEV, { turn: "ext-afcc37eb8d", at: T(1, 59, 45), texts: LOOPS, keys: ["t:ext-afcc37eb8d", "h:abc"], why: "hold" }), true);
  assert.equal(k.keep(OPDEV, { turn: "ext-afcc37eb8d", at: T(1, 59, 45), texts: LOOPS }), false, "once");
  const again = new KeptUnheard(st, () => now); // a reload
  assert.ok(again.has(OPDEV, "ext-afcc37eb8d"));
  assert.equal(again.closeByKeys(OPDEV, ["h:abc"], "seen").length, 1, "a history bubble (no turn id) closes it by its text");
  assert.equal(again.has(OPDEV, "ext-afcc37eb8d"), false);
  again.keep(OPDEV, { turn: "x", at: now });
  now += KEPT_MAX_AGE_MS + 1;
  assert.deepEqual(again.prune(), [{ sid: OPDEV, turn: "x" }]);
  assert.deepEqual(again.all(), {});
});

test("Dec 6, 2:01 AM: the loops reply kept at his send stays open (notice, bolt, Lightning round) after he leaves", () => {
  const now = T(2, 0, 30);
  const sent = T(1, 59, 58);
  const receipts = { [OPDEV]: [rcpt("dcdce21f79f1", NEWS, T(1, 59, 27), { seen: true }), rcpt("ext-afcc37eb8d", LOOPS, T(1, 59, 45), { seen: true, declared: "needs" })] };
  const rows = [{ session_id: OPDEV, last_user_active: sent }, { session_id: MKT }];
  const base = { now, rows, receipts, activeId: MKT, sentAt: (sid) => (sid === OPDEV ? sent : 0) };
  // The old code: his send closed both (answered, seen): nothing open.
  assert.deepEqual(openItems(base), []);
  // Kept at the send: open, needs him, said from its first sentence.
  const kept = { [OPDEV]: [{ turn: "ext-afcc37eb8d", at: T(1, 59, 45), texts: LOOPS, declared: "needs" }, { turn: "dcdce21f79f1", at: T(1, 59, 27), texts: NEWS }] };
  const q = openItems({ ...base, kept });
  assert.equal(q.length, 1);
  assert.equal(q[0].sid, OPDEV);
  assert.equal(q[0].needs, true, "counted on the bolt and noticed");
  assert.equal(q[0].turn, "ext-afcc37eb8d");
  assert.equal(q[0].texts[0], LOOPS[0], "from its beginning");
  assert.deepEqual(q[0].keptNeeds.map((k) => k.turn), ["ext-afcc37eb8d"]);
  // Not while he is on OperatorLab (he is there for it).
  assert.deepEqual(openItems({ ...base, kept, activeId: OPDEV }), []);
});

test("a newer reply in that session speaks for it, and the kept needs reply rides first (the 2:01:30 arrival)", () => {
  const now = T(2, 1, 30);
  const sent = T(1, 59, 58);
  const NEWER = ["Done: the loops feed is wired into the round.", "It shows on the bolt with its own count.", "The notices list it under the agent's name.", "Nothing else changed."];
  const receipts = { [OPDEV]: [rcpt("ext-afcc37eb8d", LOOPS, T(1, 59, 45), { seen: true, declared: "needs" }), rcpt("t-newer", NEWER, T(2, 1, 0))] };
  const kept = { [OPDEV]: [{ turn: "ext-afcc37eb8d", at: T(1, 59, 45), texts: LOOPS, declared: "needs" }] };
  const [c] = openItems({ now, receipts, kept, rows: [{ session_id: OPDEV, last_user_active: sent }], activeId: MKT, sentAt: () => sent });
  assert.equal(c.needs, true);
  assert.equal(c.turn, "t-newer", "the newest reply speaks for the session");
  assert.deepEqual(c.keptNeeds.map((k) => k.turn), ["ext-afcc37eb8d"], "the kept question is said first");
  assert.equal(c.n, 2);
});

test("kept news stays as unseen news (not counted); a kept acknowledgement is nothing", () => {
  const now = T(2, 0, 30);
  const kept = { [OPDEV]: [{ turn: "n", at: T(1, 59, 27), texts: NEWS }] };
  const [c] = openItems({ now, kept, activeId: MKT, sentAt: () => T(1, 59, 58) });
  assert.equal(c.needs, false);
  assert.equal(c.kind, "unseen");
  assert.deepEqual(openItems({ now, kept: { [OPDEV]: [{ turn: "a", at: T(1, 59, 27), texts: ["Got it."] }] }, activeId: MKT }), []);
});
