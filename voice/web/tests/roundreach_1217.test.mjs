// The number is where next can take him (Dec 17, 2026, 9:11 PM, round ab9f43d9; roundcounts.js countReach).
// Built from the round's own log: he was on PostBot (97a4a924) with its four loops counted while it
// prepared its next opening; ZestFX (a11898e4) still counted L-84 after its prepare timed out.
import { test } from "node:test";
import assert from "node:assert/strict";
import { roundCounts, countReach, rowOf } from "../roundcounts.js";

const rows = [
  { session_id: "97a4a924", persona: "PostBot", machine: "goldmac" },
  { session_id: "a11898e4", persona: "ZestFX", machine: "goldmac" },
  { session_id: "02bc8a53", persona: "OperatorLab", machine: "goldmac" },
];
const ro = (sid) => rowOf({ sid }, { rows });

test("9:10:07 PM: four loops of the agent he is on, preparing: the press waits here, never the end sound", () => {
  const items = [{ sid: "97a4a924", kind: "loop", n: 4 }];
  const { rows: per } = roundCounts({ items, rows });
  const r = countReach({ rows: per, line: [], holders: ["97a4a924"], here: "97a4a924", rowOf: ro });
  assert.deepEqual(r.inPlace, ["97a4a924"]);
  assert.equal(r.stops, 4);
  assert.equal(r.press, "wait-here");
  assert.deepEqual(r.unreachable, []);
});

test("9:10:02 PM: ZestFX's L-84 counted after its prepare timed out: unreachable, off the bolt, logged", () => {
  const items = [{ sid: "97a4a924", kind: "loop", n: 4 }, { sid: "a11898e4", kind: "loop", n: 1 }];
  const { rows: per } = roundCounts({ items, rows });
  // ZestFX timed out (not waitable): only PostBot, the agent he is on, holds and prepares
  const r = countReach({ rows: per, line: [], holders: ["97a4a924"], here: "97a4a924", rowOf: ro });
  assert.deepEqual(r.unreachable, ["a11898e4"]);
  assert.equal(r.stops, 4);
  assert.equal(r.lost, 1);
});

test("the same with ZestFX still preparing (its refused nothing restarted its clock): reachable, next moves", () => {
  const items = [{ sid: "97a4a924", kind: "loop", n: 4 }, { sid: "a11898e4", kind: "loop", n: 1 }];
  const { rows: per } = roundCounts({ items, rows });
  const r = countReach({ rows: per, line: [], holders: ["a11898e4", "97a4a924"], here: "97a4a924", rowOf: ro });
  assert.deepEqual(r.reach, ["a11898e4"]);
  assert.equal(r.stops, 5);
  assert.equal(r.press, "move");
});

test("the agent he is on, neither preparing nor live, with nothing else: counted nowhere, the end", () => {
  const { rows: per } = roundCounts({ items: [{ sid: "97a4a924", kind: "loop", n: 2 }], rows });
  const r = countReach({ rows: per, line: [], holders: [], here: "97a4a924", rowOf: ro });
  assert.equal(r.stops, 0);
  assert.equal(r.press, "end");
  const live = countReach({ rows: per, line: [], holders: [], here: "97a4a924", hereLive: true, rowOf: ro });
  assert.equal(live.stops, 2);
});

test("a stop in the line is reached; nothing counted is cleared", () => {
  const { rows: per } = roundCounts({ items: [{ sid: "02bc8a53", kind: "answer" }], rows });
  assert.equal(countReach({ rows: per, line: ["02bc8a53"], here: "97a4a924", rowOf: ro }).press, "move");
  assert.equal(countReach({ rows: new Map(), here: "97a4a924", rowOf: ro }).press, "cleared");
});
