// The selected agents' Lightning round (roundpick.js, H-048, Casey, Dec 8, about 5:40 PM): the bolt's
// second state, who is in it, its numbers, its order, and what stays outside it. Each test fails on
// the code before it: roundpick.js did not exist, the bolt's second press needed to come within 2 s,
// and the bolt's hold always opened the open loops list.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { parsePick, encodePick, pickHas, pickAgents, pickCounts, pickedList, pickedLoopOut, pickShown, allToggle, ALL_LABELS, pickPlan, rowKey, FIRST } from "../roundpick.js";
import { openItems, rotate } from "../rapidfire.js";
import { loopAgents } from "../loopround.js";
import { roundCounts } from "../roundcounts.js";
import { ownerRow } from "../kindcounts.js";
import { boltTap } from "../agentround.js";
import { SYNCED } from "../settings.js";

const here = dirname(fileURLToPath(import.meta.url));
const app = readFileSync(join(here, "..", "app.js"), "utf8");
const DEC8 = new Date(2026, 11, 8, 17, 40).getTime();
const row = (sid, name, machine = "redmac") => ({ session_id: sid, name, persona: name, machine, attachable: true });
const biz = row("biz1", "DeskBot"), flex = row("flex1", "Flex"), pcb = row("pcb1", "PCB", "greenmac"), demo = row("demo1", "DemoBot");
const rows = [biz, flex, pcb, demo];
const keys = rows.map(rowKey);
const ask = (id, sid) => ({ id, sid, headline: "May I?", tier: "normal" });
const loop = (agent, sid, id, machine = "redmac") => ({ ref: `${agent}@${machine}/${id}`, id, agent, machine, sid, line: `${id}?`, source: "question", sig: id, due: "2026-12-08", since: "2026-12-01" });

test("the bolt cycles off, everyone, the selected agents, off; no timing", () => {
  let on = false, selected = false;
  const seen = [];
  for (let i = 0; i < 4; i++) {
    const t = boltTap({ on, selected });
    seen.push(t.mode);
    if (t.mode === "regular") (on = true), (selected = false);
    else if (t.mode === "select") selected = true;
    else (on = false), (selected = false);
  }
  assert.deepEqual(seen, ["regular", "select", "off", "regular"]);
});

test("never chosen: the agent on screen alone (today's one-agent round); the sheet opens with it", () => {
  const p = parsePick(undefined);
  assert.equal(p.mode, FIRST);
  assert.equal(parsePick("first").mode, FIRST);
  const shown = pickShown(p, rowKey(flex));
  assert.deepEqual(keys.filter((k) => pickHas(shown, k)), [rowKey(flex)]);
  assert.equal(pickPlan(shown, keys).kind, "one");
  assert.equal(pickShown(p, "").mode, "all"); // nobody on screen: everyone
});

test("storing: all checked is all; fewer than half is only these; else everyone but these; none is nobody", () => {
  assert.equal(encodePick(keys, keys), "all");
  assert.equal(encodePick(keys, [rowKey(biz)]), "only:deskbot@redmac");
  assert.equal(encodePick(keys, [rowKey(biz), rowKey(flex), rowKey(pcb)]), "except:demobot@redmac");
  assert.equal(encodePick(keys, [rowKey(biz), rowKey(flex)]), "except:pcb@greenmac|demobot@redmac"); // exactly half: not fewer
  assert.equal(encodePick(keys, []), "only:");
  const none = parsePick("only:");
  assert.deepEqual(pickCounts(none, keys), { in: 0, of: 4 });
  assert.equal(pickPlan(none, keys).n, 0);
});

test("a new agent appears: out of an 'only these' round, in an 'everyone but these' round", () => {
  const nova = rowKey(row("nova1", "Nova"));
  assert.equal(pickHas(parsePick(encodePick(keys, [rowKey(biz)])), nova), false);
  assert.equal(pickHas(parsePick(encodePick(keys, [rowKey(biz), rowKey(flex), rowKey(pcb)])), nova), true);
});

test("the round's stops, order and numbers follow the selection; the counts equal what it offers", () => {
  const p = parsePick(encodePick(keys, [rowKey(biz), rowKey(pcb), rowKey(demo)])); // Flex out
  const open = openItems({ rows, attention: [ask("a1", "biz1"), ask("a2", "flex1"), ask("a3", "pcb1")], now: DEC8 });
  const { list, skipped } = pickedList(open, p, rows);
  assert.deepEqual(list.map((c) => c.sid).sort(), ["biz1", "pcb1"]);
  assert.deepEqual(skipped.map((c) => c.sid), ["flex1"]);
  assert.deepEqual(rotate(list).map((c) => c.sid), rotate(open).map((c) => c.sid).filter((s) => s !== "flex1")); // the same order, Flex taken out
  const feed = [loop("DeskBot", "biz1", "L-1"), loop("Flex", "flex1", "L-2"), loop("Flex", "flex1", "L-3"), loop("PCB", "", "L-4", "greenmac")];
  const out = pickedLoopOut(p, rows);
  const loops = feed.filter((it) => !out(it));
  assert.deepEqual(loops.map((it) => it.id), ["L-1", "L-4"]); // PCB's loop by name and Mac, no session
  const items = [...list.filter((c) => c.needs), ...loopAgents(loops, { now: DEC8, here: true })];
  const c = roundCounts({ items, rows });
  // PCB's loop has no session he can be put in: the round cannot ask it, so since Dec 9 (Casey, 12:36
  // PM) it is not on the bolt either (count equals what the round asks).
  assert.equal(c.stops, list.filter((x) => x.needs).length + loops.filter((it) => it.sid).length);
  assert.equal(c.rows.get("flex1"), undefined);
});

test("one agent selected is the round for one agent; two or more, or none, the regular rules over them", () => {
  assert.deepEqual(pickPlan(parsePick("only:flex@redmac"), keys), { kind: "one", key: "flex@redmac", n: 1 });
  assert.deepEqual(pickPlan(parsePick("except:flex@redmac"), keys), { kind: "some", n: 3 });
  assert.deepEqual(pickPlan(parsePick("only:"), keys), { kind: "some", n: 0 });
});

test("a list stop of an agent left out is left out; its owner is the item's own agent", () => {
  const p = parsePick("only:deskbot@redmac");
  const feedCB = { agent: "DemoBot", machine: "redmac" };
  const sid = ownerRow({ id: "m1" }, feedCB, { rows });
  assert.equal(sid, "demo1");
  assert.equal(pickHas(p, rowKey(rows.find((r) => r.session_id === sid))), false);
  // Since Dec 9, 7:55 PM no list item is a stop: its agent is asked to prepare, unless it is left out.
  assert.match(app, /skip: only \? \(\) => false : rapidLoopSkipped/);
});

test("a blocked agent outside the selection still reaches him: notices come from the unfiltered list", () => {
  const p = parsePick("only:deskbot@redmac");
  const open = openItems({ rows, attention: [{ ...ask("b1", "flex1"), tier: "blocked" }], now: DEC8 });
  assert.equal(open.length, 1); // what the notices and the prompt card are built from
  assert.equal(pickedList(open, p, rows).list.length, 0); // only the round's own list drops it
  assert.equal((app.match(/rapidPicked\(/g) || []).length, 2, "the filter is used in rapidNoOperator alone (and defined once)");
  assert.equal((app.match(/rapidPickLoopOut\(/g) || []).length, 2, "the loop filter is used in rapidLoopSkipped alone (and defined once)");
});

test("the one select-or-deselect-all control", () => {
  assert.equal(allToggle(4, 4), "none");
  assert.equal(allToggle(1, 4), "all");
  assert.equal(allToggle(0, 4), "all");
  assert.equal(allToggle(0, 0), "all");
  assert.deepEqual(ALL_LABELS, { all: "Select all", none: "Deselect all" });
});

test("the sheet lists each agent once, in the list's order, the operator left out when asked", () => {
  const op = { ...row("op1", "operator"), persona: "operator" };
  const twice = [biz, { ...biz, session_id: "biz2" }, op, flex];
  assert.deepEqual(pickAgents(twice).map((a) => a.sid), ["biz1", "op1", "flex1"]);
  assert.deepEqual(pickAgents(twice, { skip: (r) => r.persona === "operator" }).map((a) => a.sid), ["biz1", "flex1"]);
});

test("persistence: roundPick is a synced global setting, default first; the hold opens it only in the selected round", () => {
  assert.equal(SYNCED.roundPick, "global");
  const py = readFileSync(join(here, "..", "..", "bridge", "app", "settings.py"), "utf8");
  assert.match(py, /"roundPick": \{"scope": "global", "type": "text", "max": 2000, "default": "first"/);
  assert.match(app, /if \(flowOn\(\) \|\| rapidSelected\(\)\) return void openRoundPick\("hold"\);[^\n]*\n\s*void openLoopsList\("hold"\);/);
  assert.match(app, /if \(t\.mode === "select"\) return rapidSelect\("tap"\);/);
});
