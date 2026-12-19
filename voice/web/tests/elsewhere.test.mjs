import assert from "node:assert/strict";
import { WAIT_MS, startedElsewhere, replyEndedAt, elsewhereRead, latestForHimAnywhere } from "../elsewhere.js";
import { latestForHim, backlogEntry } from "../rapidfire.js";

// Dec 5, 10:37 PM: he wrote to OperatorLab from the Claude app on the Mac (an image); its reply
// asked "Which agent should I pass it to?". Nobody saw or heard it on a device of his.
const t0 = Date.parse("2026-12-05T22:37:10-08:00");
const ask = {
  turn_id: "ext-abc", origin: "him", ended: true, seen: false, heard: 0, sentences: 2, t0: t0 / 1000, ts: (t0 + 22000) / 1000,
  texts: ["That is the Meta ads screen.", "Which agent should I pass it to?"],
};
const end = t0 + 22000;
const older = { turn_id: "t1", ended: true, seen: false, heard: 0, sentences: 1, t0: (t0 - 600000) / 1000, ts: (t0 - 590000) / 1000, texts: ["Should I deploy it?"] };

assert.equal(startedElsewhere(ask), true);
assert.equal(startedElsewhere({ ...ask, origin: "result" }), false);
assert.equal(startedElsewhere(older), false);
assert.equal(replyEndedAt(ask), end);

// Read there for the first WAIT_MS with nothing from him; then not.
assert.equal(elsewhereRead(ask, { now: end + 10000, answeredAt: t0 }), "waiting");
assert.equal(elsewhereRead(ask, { now: end + WAIT_MS - 1, answeredAt: t0 }), "waiting");
assert.equal(elsewhereRead(ask, { now: end + WAIT_MS, answeredAt: t0 }), "");
// Shown or heard on a device of his, or read here: read.
assert.equal(elsewhereRead({ ...ask, seen: true }, { now: end + 3600000 }), "seen");
assert.equal(elsewhereRead({ ...ask, heard: 1 }, { now: end + 3600000 }), "heard");
assert.equal(elsewhereRead(ask, { now: end + 3600000, read: () => true }), "read");
// He answered it (a message there after it ended): read.
assert.equal(elsewhereRead(ask, { now: end + 3600000, answeredAt: end + 5000 }), "answered");
// Not finished, or no words: his turn is still going.
assert.equal(elsewhereRead({ ...ask, ended: false }, { now: end + 3600000 }), "open");
assert.equal(elsewhereRead({ ...ask, texts: [] }, { now: end + 3600000 }), "open");

// Before: the Mac turn hid it and everything before it.
assert.equal(latestForHim([older, ask]), null);
// Now: within the wait, the same; after it, the reply is the candidate, timed from its end.
assert.equal(latestForHimAnywhere([older, ask], () => false, { now: end + 5000, answeredAt: t0 }), null);
const r = latestForHimAnywhere([ask, older], () => false, { now: end + 240000, answeredAt: t0 });
assert.equal(r.turn_id, "ext-abc");
assert.equal(r.elsewhere, true);
assert.equal(r.t0, end);
// A quiet reply in such a turn is never a candidate (and still ends the search).
assert.equal(latestForHimAnywhere([older, { ...ask, quiet: true }], () => false, { now: end + 240000 }), null);
assert.equal(latestForHimAnywhere([older, ask], (x) => x.turn_id === "ext-abc", { now: end + 240000 }), null);
// A newer ordinary reply after it still speaks for the session.
const later = { turn_id: "t2", ended: true, seen: false, heard: 0, sentences: 1, t0: (end + 30000) / 1000, ts: (end + 40000) / 1000, texts: ["Done."] };
assert.equal(latestForHimAnywhere([ask, later], () => false, { now: end + 240000 }).turn_id, "t2");
// Other rows are read as latestForHim reads them.
assert.equal(latestForHimAnywhere([older]).turn_id, latestForHim([older]).turn_id);

// Through backlogEntry (rapidfire.js, unchanged): his Mac message that started the turn does not
// count as answering it (t0 is the reply's end), so it becomes a "reply" (needs) candidate.
const e = backlogEntry("opdev", r, { now: end + 240000, answeredAt: t0 });
assert.ok(e, "offered");
assert.equal(e.kind, "reply");
assert.equal(e.key, "reply:opdev:ext-abc");
// Answered later: gone.
assert.equal(backlogEntry("opdev", r, { now: end + 240000, answeredAt: end + 60000 }), null);
// Dec 6: three minutes, not 60 s. Two minutes after the reply ended it still counts as read there.
assert.equal(WAIT_MS, 180000);
assert.equal(elsewhereRead(ask, { now: end + 120000, answeredAt: t0 }), "waiting");
assert.equal(elsewhereRead(ask, { now: end + 180000, answeredAt: t0 }), "");

console.log("elsewhere.test.mjs: ok");
