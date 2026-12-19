// Run: node web/tests/outofusage.test.mjs
// An agent that cannot work now (outofusage.js). The owner, Dec 12, 2026, 8:46 PM, in Lightning round:
// Three agents on one Mac whose
// account had used its week; the four counted loops were all one agent's. Names here are neutral.
import assert from "node:assert/strict";
import { cannotWork, whenText, namesText, nameWithoutMachine, noticeLine, groups, loopLabel, sendLine, CannotWorkNotice, SEEN_KEY } from "../outofusage.js";
import { liveHolders, stopsFor as liveStopsFor } from "../liveround.js";

let n = 0;
const t = (name, fn) => { fn(); n++; console.log(`ok ${name}`); };
const local = (y, mo, d, h, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const NOW = local(2026, 12, 12, 20, 46); // Saturday
const RESET_S = local(2026, 12, 16, 2) / 1000; // Wednesday 2 AM
const store = () => { const m = new Map(); return { get: (k, d) => (m.has(k) ? m.get(k) : d), set: (k, v) => m.set(k, v), m }; };
const out = { why: "week", until: RESET_S, at: NOW / 1000 - 600 };
const rows = () => [
  { session_id: "s-vid", name: "VidAgent", machine: "minimac", cannot_work: out },
  { session_id: "s-plug", name: "PlugAgent", machine: "minimac", cannot_work: out },
  { session_id: "s-flow", name: "FlowAgent", machine: "minimac", cannot_work: out },
  { session_id: "s-arch", name: "Builder", machine: "bigbox" },
];

t("cannotWork: holds until the reset, then clears by itself; a row without it works", () => {
  assert.deepEqual(cannotWork(rows()[0], NOW), { why: "week", until: RESET_S * 1000, machine: "minimac" });
  assert.equal(cannotWork(rows()[0], RESET_S * 1000), null);
  assert.equal(cannotWork(rows()[3], NOW), null);
  assert.equal(cannotWork({ cannot_work: { why: "signin", until: null } }, NOW + 9e9).why, "signin");
});

t("plain words: 12-hour times, the day named, names joined", () => {
  assert.equal(whenText(RESET_S * 1000, NOW), "Wednesday 2 AM");
  assert.equal(whenText(local(2026, 12, 12, 23, 30), NOW), "11:30 PM");
  assert.equal(whenText(local(2026, 12, 13, 1), NOW), "tomorrow 1 AM");
  assert.equal(whenText(local(2026, 12, 30, 1), NOW), "Dec 30, 1 AM");
  assert.equal(namesText(["A", "B", "C"]), "A, B and C");
});

t("the case: one notice for the Mac, never one per agent, never again (also after a reload)", () => {
  const s = store();
  const nb = new CannotWorkNotice(s);
  assert.equal(nb.observe(rows(), (r) => r.name, NOW), 1);
  const said = nb.take(NOW);
  assert.equal(said.line, "VidAgent, PlugAgent and FlowAgent on minimac can't answer until Wednesday 2 AM: that account has used its week.");
  assert.deepEqual(said.sids, ["s-vid", "s-plug", "s-flow"]);
  assert.equal(nb.observe(rows(), (r) => r.name, NOW + 60000), 0);
  assert.equal(nb.take(NOW + 60000), null);
  const reloaded = new CannotWorkNotice(s); // a web update reloads the page
  assert.equal(reloaded.observe(rows(), (r) => r.name, NOW + 120000), 0);
  assert.ok(Array.isArray(s.m.get(SEEN_KEY)));
  // a new spell (another reset) is news again
  const later = rows().map((r) => (r.cannot_work ? { ...r, cannot_work: { ...out, until: RESET_S + 7 * 86400 } } : r));
  assert.equal(reloaded.observe(later, (r) => r.name, RESET_S * 1000 + 1000), 1);
});

t("a Mac signed out says so without a time; no reset known says 'for now'", () => {
  const g = groups([{ session_id: "x", name: "X", machine: "m", cannot_work: { why: "signin" } }], (r) => r.name, NOW)[0];
  assert.equal(noticeLine(g, NOW), "X on m can't answer: that Mac is signed out of Claude.");
  const h = groups([{ session_id: "x", name: "X", machine: "m", cannot_work: { why: "hours", until: null, at: NOW / 1000 } }], (r) => r.name, NOW)[0];
  assert.equal(noticeLine(h, NOW), "X on m can't answer for now: that account has reached its usage limit for now.");
});

t("its loops stay listed, marked; a message to it gets one plain line", () => {
  assert.equal(loopLabel(rows()[0], NOW), "can't answer until Wednesday 2 AM");
  assert.equal(loopLabel(rows()[3], NOW), "");
  assert.equal(sendLine("VidAgent", rows()[0], NOW), "VidAgent can't answer until Wednesday 2 AM: that account has used its week. It has your message for then.");
  const nb = new CannotWorkNotice(store());
  assert.ok(nb.sendOnce("s-vid", "VidAgent", rows()[0], NOW));
  assert.equal(nb.sendOnce("s-vid", "VidAgent", rows()[0], NOW + 5000), null);
  assert.equal(nb.sendOnce("s-arch", "Builder", rows()[3], NOW), null);
});

t("the round: its four loops are not counted, it is no stop and no wait holder; at the reset they come back", () => {
  const all = rows();
  const canGo = (now) => (sid) => { const r = all.find((x) => x.session_id === sid); return Boolean(r) && !cannotWork(r, now); };
  const items = [1, 2, 3, 4].map((i) => ({ sid: "s-vid", id: `L-${i}`, agent: "VidAgent", line: `loop ${i}`, ref: `vid:L-${i}`, sig: `v${i}` }));
  const nameOf = (sid) => all.find((x) => x.session_id === sid)?.name || "";
  assert.equal(liveStopsFor(items, { canGo: canGo(NOW), nameOf }).length, 0);
  assert.deepEqual(liveHolders({ attn: [], items, agents: {}, canGo: canGo(NOW) }), []);
  const after = RESET_S * 1000 + 1000;
  assert.ok(liveStopsFor(items, { canGo: canGo(after), nameOf }).length > 0);
  assert.deepEqual(liveHolders({ attn: [], items, agents: {}, canGo: canGo(after) }), ["s-vid"]);
});

t("the notice names the agent once and the Mac once", () => {
  assert.equal(nameWithoutMachine("tideos greenmac", "greenmac"), "tideos");
  assert.equal(nameWithoutMachine("tideos-greenmac", "greenmac"), "tideos");
  assert.equal(nameWithoutMachine("tideos (greenmac)", "greenmac"), "tideos");
  assert.equal(nameWithoutMachine("greenmac", "greenmac"), "greenmac");
  assert.equal(nameWithoutMachine("notgreenmac", "greenmac"), "notgreenmac");
  assert.equal(nameWithoutMachine("tideos", ""), "tideos");
  const g = { names: ["TeamClip", "tideos greenmac"], machine: "greenmac", why: "week", until: RESET_S * 1000 };
  assert.equal(noticeLine(g, NOW), "TeamClip and tideos on greenmac can't answer until Wednesday 2 AM: that account has used its week.");
  const row = { session_id: "s-f", name: "tideos-greenmac", machine: "greenmac", cannot_work: { why: "signin" } };
  assert.equal(sendLine("tideos greenmac", row, NOW).startsWith("tideos can't answer: greenmac is signed out"), true);
});

t("the fleet's own checker is never named by its raw name; left out when his agents there are out too", () => {
  const TOMORROW_1AM = local(2026, 12, 13, 1) / 1000;
  const judge = { session_id: "s-judge", name: "fleet", machine: "bigbox", internal: true, cannot_work: { why: "week", until: TOMORROW_1AM } };
  const gs = groups([judge, { session_id: "s-arch", name: "Builder", machine: "bigbox" }], (r) => r.name, NOW);
  assert.equal(gs.length, 1);
  assert.equal(gs[0].internal, true);
  assert.equal(noticeLine(gs[0], NOW), "The fleet's own checker on bigbox is paused until tomorrow 1 AM: that account has used its week. Your agents there still work.");
  const nb = new CannotWorkNotice(store());
  assert.equal(nb.observe([judge], (r) => r.name, NOW), 1);
  assert.ok(!nb.take(NOW).line.includes("fleet on"));
  // his agents on that Mac are out too: one line, his agents only, no checker line
  const mine = { ...judge, session_id: "s-b", name: "Builder", internal: false };
  const both = groups([judge, mine], (r) => r.name, NOW);
  assert.equal(both.length, 1);
  assert.equal(noticeLine(both[0], NOW), "Builder on bigbox can't answer until tomorrow 1 AM: that account has used its week.");
  // signed out: no time
  const so = groups([{ ...judge, cannot_work: { why: "signin" } }], (r) => r.name, NOW)[0];
  assert.equal(noticeLine(so, NOW), "The fleet's own checker on bigbox is paused: that Mac is signed out of Claude. Your agents there still work.");
});

console.log(`${n} passed`);
