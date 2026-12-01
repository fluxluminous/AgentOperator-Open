import assert from "node:assert/strict";
import { dwellNeededMs, playDecision, ReadDwell, ReadStore, replyKeys, hashText, mostlyVisible, wordCount, afterMarker, splitByMarker, toMs } from "../readstate.js";

// Played to the end: read. Half played then stop or next: read. Under half then stop: unread.
assert.equal(playDecision({ done: 4, total: 4, ended: true }), "played");
assert.equal(playDecision({ done: 2, total: 4, ended: false, stopped: false }), null);
assert.equal(playDecision({ done: 2, total: 4, ended: true, stopped: true }), "half-played");
assert.equal(playDecision({ done: 1, total: 4, ended: true, stopped: true }), null);
assert.equal(playDecision({ done: 3, total: 4, ended: false, stopped: true }), "half-played");
assert.equal(playDecision({ done: 3, total: 4, ended: true, stopped: false }), null); // playing, not finished
assert.equal(playDecision({ done: 0, total: 0, stopped: true }), null);

// Length scaling: words / 250 wpm, 2 s floor, 12 s cap.
assert.equal(dwellNeededMs(5), 2000);
assert.equal(dwellNeededMs(25), 6000);
assert.equal(dwellNeededMs(50), 12000);
assert.equal(dwellNeededMs(1000), 12000);
assert.equal(wordCount("one two  three\nfour"), 4);

// Dwell: short reply read after 2 s, a 25 word one needs 6 s; away pauses; scrolling away keeps progress.
const d = new ReadDwell();
const short = { id: "a", words: 5 }, long = { id: "b", words: 25 };
assert.deepEqual(d.tick([short, long], 0, true), []);
assert.deepEqual(d.tick([short, long], 1000, true), []);
assert.equal(d.progress("a"), 0.5);
assert.equal(d.progress("b"), 0); // sequential: b has not started
assert.deepEqual(d.tick([short, long], 2100, true), ["a"]);
d.forget("a");
assert.deepEqual(d.tick([long], 5000, true), []); // dt is capped at 2 s per tick
assert.ok(d.progress("b") > 0.3 && d.progress("b") < 1); // b waited for a, then started
const before = d.progress("b");
d.tick([long], 6000, false); // page in the background: paused
d.tick([], 7000, true); // scrolled away: no time added
assert.equal(d.progress("b"), before);
assert.deepEqual(d.tick([long], 8000, true), []);
assert.ok(d.progress("b") > before); // resumed, not reset
assert.deepEqual(d.tick([long], 11000, true), []);
assert.deepEqual(d.tick([long], 12000, true), ["b"]);
// A short glance (under the need) is not enough.
const g = new ReadDwell();
g.tick([short], 0, true);
assert.deepEqual(g.tick([short], 1500, true), []);

// Armed rule: a reply that just appears (no user scroll) never dwells; a user scroll arms it.
const u = new ReadDwell();
for (let t = 0; t <= 20000; t += 100) assert.deepEqual(u.tick([short], t, true, false), []);
assert.equal(u.progress("a"), 0);
u.tick([short], 20100, true, true);
assert.equal(u.progress("a") > 0, true);
assert.deepEqual(u.tick([short], 22200, true, true), ["a"]);

// Sequential: only the oldest unread visible reply dwells; the next starts when it is read.
const q = new ReadDwell();
const i1 = { id: "1", words: 5 }, i2 = { id: "2", words: 5 }, i3 = { id: "3", words: 5 };
q.tick([i1, i2, i3], 0, true, true);
q.tick([i1, i2, i3], 1000, true, true);
assert.equal(q.progress("1"), 0.5);
assert.equal(q.progress("2"), 0);
assert.equal(q.progress("3"), 0);
assert.deepEqual(q.tick([i1, i2, i3], 2000, true, true), ["1"]);
q.forget("1");
q.tick([i2, i3], 3000, true, true);
assert.equal(q.progress("2"), 0.5);
assert.equal(q.progress("3"), 0);
// A reply scrolled out of view yields the slot to the next one; its progress is held.
q.tick([i3], 4000, true, true);
assert.equal(q.progress("3"), 0.5);
assert.equal(q.progress("2"), 0.5);
// A reply being spoken ring-fills on its own (even unarmed) without taking the dwell slot.
const sp = new ReadDwell();
sp.tick([{ id: "s", words: 5, speaking: true }, i1], 0, true, false);
sp.tick([{ id: "s", words: 5, speaking: true }, i1], 1000, true, false);
assert.equal(sp.progress("s"), 0.5);
assert.equal(sp.progress("1"), 0);
sp.tick([{ id: "s", words: 5, speaking: true }, i1], 2000, true, true);
assert.equal(sp.progress("1"), 0.5);

// Mostly visible.
const box = { top: 0, bottom: 600 };
assert.equal(mostlyVisible({ top: 100, bottom: 200, height: 100 }, box), true);
assert.equal(mostlyVisible({ top: 560, bottom: 700, height: 140 }, box), false); // 40 of 140 in view
assert.equal(mostlyVisible({ top: -200, bottom: 1000, height: 1200 }, box), true); // taller than the view, fills it

// Keys and store: live and reloaded bubbles share the text hash; per-session; pruned; baseline.
const mem = {};
const storage = { get: (k, d) => (k in mem ? JSON.parse(mem[k]) : d), set: (k, v) => (mem[k] = JSON.stringify(v)) };
let clock = 1000;
const st = new ReadStore(storage, () => clock, 5);
const live = replyKeys("turn-1", "Hello there  friend");
const hist = replyKeys(null, "Hello there friend");
assert.equal(st.isRead("s1", live, 2000), false);
assert.equal(st.mark("s1", live), true);
assert.equal(st.mark("s1", live), false);
assert.equal(new ReadStore(storage, () => clock, 5).isRead("s1", hist, 2000), true); // survives reload, matches history bubble
assert.equal(st.isRead("s2", hist, 2000), false); // other session
assert.equal(st.isRead("s1", replyKeys(null, "older"), 500), true); // before the baseline: read
for (let i = 0; i < 10; i++) st.mark("s1", [`t:x${i}`]);
assert.equal(JSON.parse(mem["read.s1"]).keys.length, 5);
assert.equal(st.unreadHeld("s3", [{ meta: { turn_id: "a" } }, { meta: { turn_id: "a" } }, { meta: { turn_id: "b" } }]), 2);
st.mark("s3", ["t:a"]);
assert.equal(st.unreadHeld("s3", [{ meta: { turn_id: "a" } }, { meta: { turn_id: "b" } }]), 1);
assert.notEqual(hashText("a"), hashText("b"));

// The caught-up marker (the owner's newest message to the session): only replies after it may be
// auto-spoken as unheard. Older unheard ones are skipped; newer ones spoken.
assert.equal(afterMarker(5000, 0), true); // no message known: nothing held back
assert.equal(afterMarker(null, 9000), true); // arrival unknown: not held back
assert.equal(afterMarker(4000, 5000), false);
assert.equal(afterMarker(5000, 5000), false); // at the same instant: not after
assert.equal(afterMarker(5001, 5000), true);
const split = splitByMarker([{ id: "old", at: 1000 }, { id: "new", at: 9000 }, { id: "older", at: 10 }], 5000);
assert.deepEqual(split.speak.map((x) => x.id), ["new"]);
assert.deepEqual(split.skip.map((x) => x.id), ["old", "older"]);
assert.equal(toMs(1700000000), 1700000000000); // seconds
assert.equal(toMs(1700000000123), 1700000000123); // ms
assert.equal(toMs("2026-11-08T09:00:00Z"), Date.parse("2026-11-08T09:00:00Z"));
assert.equal(toMs(null), null);

const T = 1_762_000_000_000; // a realistic ms clock
const mm = {};
const st2store = { get: (k, d) => (k in mm ? JSON.parse(mm[k]) : d), set: (k, v) => (mm[k] = JSON.stringify(v)) };
const m1 = new ReadStore(st2store, () => 100);
assert.equal(m1.sentAt("A"), 0);
assert.equal(m1.autoSpeakable("A", T + 50), true); // no message yet: everything after
assert.equal(m1.noteSent("A", T + 5000), true);
assert.equal(m1.noteSent("A", T + 4000), false); // only moves forward (an older transcript row)
assert.equal(m1.sentAt("A"), T + 5000);
assert.equal(m1.autoSpeakable("A", T + 4999), false); // older unheard: skipped
assert.equal(m1.autoSpeakable("A", T + 6000), true); // newer: spoken
// Per session: the owner's message to A says nothing about B.
assert.equal(m1.sentAt("B"), 0);
assert.equal(m1.autoSpeakable("B", T + 4999), true);
m1.noteSent("B", T + 1000);
assert.equal(m1.sentAt("A"), T + 5000);
// Survives reload (same storage, fresh store), and keeps the read keys alongside.
m1.mark("A", ["t:z"]);
const m2 = new ReadStore(st2store, () => 100);
assert.equal(m2.sentAt("A"), T + 5000);
assert.equal(m2.sentAt("B"), T + 1000);
assert.equal(m2.isRead("A", ["t:z"]), true);
// Missing marker (storage cleared, new device): derived from the transcript's user rows,
// ISO times included; the newest wins whatever the order they are seen in.
const m3 = new ReadStore({ get: (k, d) => d, set() {} }, () => 100);
for (const ts of ["2026-11-08T09:00:00Z", "2026-11-10T10:00:00Z", "2026-11-09T09:00:00Z"]) m3.noteSent("C", ts);
assert.equal(m3.sentAt("C"), Date.parse("2026-11-10T10:00:00Z"));
assert.equal(m3.autoSpeakable("C", Date.parse("2026-11-10T09:59:00Z")), false);
assert.equal(m3.autoSpeakable("C", Date.parse("2026-11-10T10:00:05Z")), true);
// A session id change carries the newest marker over.
m2.rename("A", "A2");
assert.equal(m2.sentAt("A2"), T + 5000);
// Held chips: replies from before the owner's last message to that session do not count as unread.
const m4 = new ReadStore({ get: (k, d) => d, set() {} }, () => 100);
m4.noteSent("H", T + 5000);
assert.equal(m4.unreadHeld("H", [{ meta: { turn_id: "a", at: T + 4000 } }, { meta: { turn_id: "b", at: T + 6000 } }, { meta: { turn_id: "c" } }]), 2);
console.log("readstate ok");
