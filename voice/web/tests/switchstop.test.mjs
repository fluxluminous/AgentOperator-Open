// switchstop.js: the shell's stop for a switch never cuts what the new session says first (its
// name in Lightning round, then its reply), on every arrival path; it still ends speech of the
// session he left. Casey, Dec 6, 2:06 AM: [the owner's words, omitted]
//   node --test web/tests/switchstop.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { switchStopSpares } from "../switchstop.js";

const NEW = "56e90419";
const OLD = "dc83b964";
const name = (sid) => ({ text: "OperatorLab.", meta: { sid, system: true, agentName: true } });
const said = (sid, kind, i = 0) => ({ text: `${kind} sentence ${i}`, meta: { sid, turn_id: `${kind}-turn`, index: i } });

test("the name of the agent he was brought to, then its words, on every arrival path: spared", () => {
  // needs (a question), news, a verdict line, a summary line, an older open item: all are the
  // same queue shape at arrival, the name first and the session's words after it.
  for (const kind of ["needs", "news", "verdict", "summary", "loop"]) {
    const items = [name(NEW), said(NEW, kind, 0), said(NEW, kind, 1)];
    assert.equal(switchStopSpares({ act: "stop", by: "switch", items, activeId: NEW }), true, kind);
  }
  // Only the name queued yet (its words still on their way, or prefetched and about to follow).
  assert.equal(switchStopSpares({ act: "stop", by: "switch", items: [name(NEW)], activeId: NEW }), true);
  // A line of the page's own with no session: his session's too.
  assert.equal(switchStopSpares({ act: "stop", by: "switch", items: [{ text: "Nothing new.", meta: {} }], activeId: NEW }), true);
});

test("speech of the session he left is still stopped by the switch stop, as before", () => {
  assert.equal(switchStopSpares({ act: "stop", by: "switch", items: [said(OLD, "reply")], activeId: NEW }), false);
  assert.equal(switchStopSpares({ act: "stop", by: "switch", items: [said(OLD, "reply"), name(NEW)], activeId: NEW }), false);
});

test("nothing queued, or any other stop: unchanged", () => {
  assert.equal(switchStopSpares({ act: "stop", by: "switch", items: [], activeId: NEW }), false);
  assert.equal(switchStopSpares({ act: "stop", by: "switch", items: [null], activeId: NEW }), false);
  // His own stop (lock screen, AirPods, Control Center): always stops.
  assert.equal(switchStopSpares({ act: "stop", by: undefined, items: [name(NEW)], activeId: NEW }), false);
  assert.equal(switchStopSpares({ act: "stop", by: "remote", items: [name(NEW)], activeId: NEW }), false);
  assert.equal(switchStopSpares({ act: "pause", by: "switch", items: [name(NEW)], activeId: NEW }), false);
});

test("the page asks before its remote stop, with the playing item first", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const at = src.indexOf("function onNpRemote(");
  assert.ok(at > 0, "onNpRemote exists");
  const body = src.slice(at, at + 2500);
  const spare = body.indexOf("switchStopSpares(");
  const stop = body.indexOf("tpStop()");
  assert.ok(spare > 0 && stop > spare, "the switch check comes before tpStop");
  assert.match(body, /items: \[queue\.playing, \.\.\.queue\.items\]/);
  assert.match(src, /npNative\?\.onRemote\(onNpRemote\)/);
});
