// Dec 8, 2026, 1:59 AM (AntiChat L-21; Casey: [the owner's words, omitted]
// ): he settled L-21 in plain chat at
// 1:58:36, the agent rewrote it at 1:59:18, and the round's follow-on read him the old question at
// 1:59:48 from a read made before. Now a loop of an agent he has just talked to outside a loop stop
// is held (talk_held: the bridge's talk_sids, or this page's own mark after the send) until a read
// after that talk; counts never change, the stop he is on is never pulled. Clock pinned.
import test from "node:test";
import assert from "node:assert/strict";
import { loopEntries, loopAgents, talkHeld } from "../loopround.js";
import { createLoopFeed } from "../loopfeed.js";
import { liveOf } from "./liveview.mjs"; // every agent ready with its own opening: no stored line is a stop since Dec 9, 7:05 PM

const AT = new Date(2026, 11, 8, 1, 59, 48).getTime();
const SID = "b98b29a6-0000-c8e7-fe0d-c0799023ae79";
const item = (id, sid = SID, extra = {}) => ({ ref: `ProChat@redmac/${id}`, id, agent: "ProChat", machine: "redmac", sid, line: `${id}?`, source: "question", due: "", since: "2026-12-07", sig: `s-${id}`, ...extra });
const other = { ref: "TeamClip@greenmac/L-7", id: "L-7", agent: "TeamClip", machine: "greenmac", sid: "cv", line: "Q?", source: "question", due: "", since: "2026-12-08", sig: "c7" };

test("talkHeld: the mark, never the stop he is on", () => {
  assert.equal(talkHeld(item("L-21", SID, { talk_held: true })), true);
  assert.equal(talkHeld(item("L-21", SID, { talk_held: true }), "ProChat@redmac/L-21"), false);
  assert.equal(talkHeld(item("L-21")), false);
});

test("the incident: the follow-on after his L-19 answer does not bring the stale L-21", () => {
  // The bridge's answer at 1:59:47 (read begun before the agent was done with his chat): both marked.
  const items = [item("L-19", SID, { talk_held: true }), item("L-21", SID, { talk_held: true }), other];
  const follow = { sid: SID, ref: "ProChat@redmac/L-19" };
  const pending = { "ProChat@redmac/L-19": { sig: "s-L-19", at: AT - 1000 } };
  const { entries, excluded } = loopEntries(items, { activeId: SID, follow, pending, now: AT });
  assert.deepEqual(entries.map((e) => e.loop.ref), ["TeamClip@greenmac/L-7"]);
  assert.equal(entries[0].follow, undefined);
  assert.equal(excluded.talking, 1);
  // Before the fix the same items without the mark: L-21 followed (what he heard).
  const before = loopEntries(items.map(({ talk_held, ...r }) => r), { activeId: SID, follow, pending, now: AT });
  assert.equal(before.entries[0].loop.ref, "ProChat@redmac/L-21");
  assert.equal(before.entries[0].follow, true);
  // Until Dec 9 counts were unchanged by the mark. Since then the bolt counts only what the round can
  // ask this instant (Casey, Dec 9, 12:36 PM): the held loops are out of it while the hold lasts.
  assert.deepEqual(loopAgents(items, { now: AT, pending }).map((a) => a.sid), ["cv"]);
  assert.deepEqual(loopAgents(items.map(({ talk_held, ...r }) => r), { now: AT, pending }).map((a) => [a.sid, a.n]), [[SID, 1], ["cv", 1]]);
});

test("his plain send holds that agent's stops on this page until the next read; a loop answer does not", async () => {
  const logs = [];
  const clock = { t: AT };
  let served = [item("L-19"), item("L-21"), other];
  const fetcher = async () => ({ ok: true, json: async () => ({ items: served, excluded: {}, at: 1 }) });
  let feed = null;
  feed = createLoopFeed({ live: liveOf(() => feed), on: () => true, round: () => true, clog: (e, f) => logs.push([e, f]), fetcher, now: () => clock.t });
  await feed.tick(true);
  assert.equal(feed.answer(SID, "Yeah, I might as well.", null), "Yeah, I might as well.", "untagged words unchanged");
  assert.deepEqual(feed.state.items.filter((it) => it.talk_held).map((it) => it.id), ["L-19", "L-21"]);
  assert.ok(logs.some(([e, f]) => e === "loop-talk-held" && f.n === 2 && f.sid === SID.slice(0, 8)));
  // The mark stays on the stored items (the bolt, a stored line); since Dec 9, 9:05 PM it never holds a
  // live opening (rounddry_1209: The Surveyor's opening lost to its own reply that way): the agent
  // goes behind the others instead (talkBehind). Until then only TeamClip's stop came.
  const q = feed.behind(feed.merge([], { activeId: "" }));
  assert.deepEqual(q.map((c) => c.loop?.ref), ["TeamClip@greenmac/L-7", item("L-19").ref]);
  // The next read: the bridge's own marks decide (here: none, the agent was done, L-21 gone).
  served = [item("L-19"), other];
  clock.t += 25000;
  await feed.tick(true);
  assert.equal(feed.state.items.some((it) => it.talk_held), false);
  // A send that is his answer at a loop stop (armed) marks nothing.
  const visit = { sid: "cv" };
  feed.arrived({ kind: "loop", sid: "cv", text: "Q?", loop: { ref: other.ref, id: "L-7", sig: "c7", agent: "TeamClip" } }, visit);
  const out = feed.answer("cv", "Yes.", visit);
  assert.match(out, /^\[loop L-7\] Yes\./);
  assert.equal(feed.state.items.some((it) => it.talk_held), false);
  // More words at that same loop stop (untagged): part of the stop's exchange, nothing held.
  assert.equal(feed.answer("cv", "And one more thing.", visit), "And one more thing.");
  assert.equal(feed.state.items.some((it) => it.talk_held), false);
});
