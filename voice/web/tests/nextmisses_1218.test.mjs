// Next misses agents waiting on him (Dec 18, 2026, audit item B7; reported six times on Dec 17).
// Built from his phone's client.log of Dec 18 (its address left out) and GET api/waiters at 2:12 PM.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { roundCounts, countReach, reachableItems, rowOf } from "../roundcounts.js";
import { openItems, verdictKey } from "../rapidfire.js";
import { markView } from "../nextmark.js";
import { onceLog } from "../logonce.js";

const app = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "app.js"), "utf8");

// ---- 1. the tight repeat: line-reach and rapid-reason-dropped several times a second ----
test("12:36 PM on: line-reach and plan-empty for one stop are each logged once, not every tick", () => {
  const drop = onceLog();
  const reach = onceLog();
  let lines = 0;
  for (let tick = 0; tick < 50; tick++) {
    if (drop.first("ask:339dd16f", "plan-empty")) lines++;
    if (reach.first("ask:339dd16f", "line-reach")) lines++;
  }
  assert.equal(lines, 2); // the shared map logged 100 (1980 pairs for The Examiner today)
  assert.equal(drop.first("ask:339dd16f", "before-send"), true); // a new reason logs again
});

test("app.js: line-reach keeps its own record, apart from rapidDropLogged", () => {
  const at = app.indexOf('clog("line-reach"');
  const block = app.slice(app.lastIndexOf("for (const c of qr.slice(q.length))", at), at);
  assert.ok(block.includes("lineReachLogged.first"), "line-reach must use its own once-log");
  assert.ok(!/rapidDropLogged\.(get|set)/.test(block), "sharing rapidDropLogged made both lines repeat");
});

// ---- 2. the bolt counts only what next can reach, in every mode ----
const rows = [
  { session_id: "02bc8a53", persona: "OperatorLab", machine: "goldmac" },
  { session_id: "339dd16f", persona: "TheExaminer", machine: "goldmac" },
  { session_id: "781fdb2b", persona: "Sketch2CNC", machine: "goldmac" },
  { session_id: "8552dc7e", persona: "FitBot", machine: "goldmac" },
];
const ro = (c) => rowOf(typeof c === "string" ? { sid: c } : c, { rows });

test("2:08:45 PM, Flow: The Examiner's loop counted 1 while his next had nobody: now 0", () => {
  const items = [{ sid: "339dd16f", kind: "loop", n: 1 }];
  const counts = roundCounts({ items, rows });
  assert.equal(counts.stops, 1); // what the bolt showed
  const reach = countReach({ rows: counts.rows, line: [], holders: [], here: "02bc8a53", hereLive: true, rowOf: ro });
  assert.deepEqual(reach.unreachable, ["339dd16f"]);
  const kept = reachableItems(items, reach, ro);
  assert.equal(roundCounts({ items: kept, rows }).stops, 0);
});

test("11:28 AM, round: Sketch2CNC unreachable, FitBot in the line: the bolt shows FitBot's only", () => {
  const items = [{ sid: "781fdb2b", kind: "ask" }, { sid: "8552dc7e", kind: "ask" }, { sid: "8552dc7e", kind: "loop", n: 2 }];
  const counts = roundCounts({ items, rows });
  const reach = countReach({ rows: counts.rows, line: ["8552dc7e"], holders: [], here: "02bc8a53", rowOf: ro });
  const kept = reachableItems(items, reach, ro);
  assert.equal(roundCounts({ items: kept, rows }).stops, 3);
  assert.equal(reach.lost, 1);
});

test("the agent he is on keeps its own count (he is there)", () => {
  const items = [{ sid: "02bc8a53", kind: "loop", n: 2 }];
  const counts = roundCounts({ items, rows });
  const reach = countReach({ rows: counts.rows, line: [], holders: [], here: "02bc8a53", hereLive: true, rowOf: ro });
  assert.equal(roundCounts({ items: reachableItems(items, reach, ro), rows }).stops, 2);
});

test("app.js: the bolt applies the reach in every mode, the press is unchanged outside a live round", () => {
  assert.match(app, /const reach = roundReachNow\(q, counts0, \{ count: true \}\);/);
  assert.match(app, /const roundItems = reach \? reachableItems\(roundItems0, reach,/);
  assert.match(app, /if \(!count\) return null;/);
  assert.match(app, /left: rapidRoundCounts\(r\.countAll \|\| r\.countItems \|\| \[\]\)\.stops/);
});

// ---- 3. a question he heard that is still open stays reachable by his next ----
const T = 1797625000000; // 1:16 PM Dec 18
const examiner = { session_id: "339dd16f", persona: "TheExaminer", machine: "goldmac", state: "blocked", need: "Wait for the joined version, or range bars now?", status_at: T / 1000, last_user_active: (T - 60000) / 1000 };
const base = { rows: [examiner], canGo: () => true, now: T + 60000 };

test("13:19 PM: The Examiner's verdict, heard (retired by his visit), still open: offered to next, flagged heard", () => {
  const retired = new Set([verdictKey(examiner)]);
  assert.equal(openItems({ ...base, retired }).length, 0); // before: gone from his line (pool-differs 339dd16f:page)
  const got = openItems({ ...base, retired, heardOpen: true });
  assert.equal(got.length, 1);
  assert.equal(got[0].sid, "339dd16f");
  assert.equal(got[0].heard, true);
});

test("answered (his message there after it) or skipped (his next marked it read): no longer offered", () => {
  const retired = new Set([verdictKey(examiner)]);
  const answered = { ...examiner, last_user_active: (T + 5000) / 1000 };
  assert.equal(openItems({ ...base, rows: [answered], retired, heardOpen: true }).length, 0);
  const marked = markView([{ sid: "339dd16f", at: T + 10000 }]);
  assert.equal(openItems({ ...base, retired, marked, heardOpen: true }).length, 0);
});

test("app.js: a heard question is next's only (once, at the back), never the round's own move", () => {
  assert.match(app, /heardOpen: true \}\), unguarded \? "next" : "queue"\)/);
  assert.match(app, /q0\.filter\(\(c\) => !c\.heard && rapidPresents\(c\)\.ok/);
  assert.match(app, /c\.reach && \(askOnceOnly\(c\) \|\| c\.skipped \|\| c\.heard\) \? \{ \.\.\.c, once: true \}/);
});
