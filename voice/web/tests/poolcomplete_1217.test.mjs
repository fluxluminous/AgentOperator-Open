// poolcomplete_1217.test.mjs: the pool is complete (Dec 17, L-299, his 5:06 PM report)
// and Flow waits for
// his answer to a question (5:12 PM report, 5:14 PM ruling).
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stayAfterSend, stayGate, questionGate, tuning } from "../flow.js";
import { decide, openItems } from "../rapidfire.js";
import { stopPresents } from "../roundreason.js";
import { reachMoves, reachAll } from "../nextline.js";
import { leaveSettles } from "../jumpcut.js";

const T = 1_800_000_000_000;
const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
const MB = "b9749207", AU = "339dd16f", OP = "7364b097", AR = "02bc8a53";

// The 5:07 PM roster: PromoBot idle, last reply news, its ask open in the ledger; The Examiner a
// verdict ("Is that fine for now?"); OPERATOR waiting (left out by his rule, not here).
const roster = () => [
  { session_id: MB, state: "idle", live: true, last_active: T - 60_000, last_user_active: T - 80_000, ledger_ask: { id: "A-629", text: "May I go ahead with AudD?", at: (T - 25_000_000) / 1000 } },
  { session_id: AU, state: "blocked", need: "Is that fine for now?", live: true, verdict_at: (T - 20_000) / 1000, last_active: T - 20_000 },
  { session_id: AR, state: "idle", live: true, last_active: T - 5_000 },
];

test("5:07 PM roster: PromoBot's ledger ask and The Examiner's verdict are both in the pool", () => {
  const items = openItems({ rows: roster(), activeId: AR, done: new Set(["ask:A-629"]), now: T });
  const sids = items.map((c) => c.sid);
  assert.ok(sids.includes(MB), "the ledger ask survives a later news reply and a page done mark");
  assert.ok(sids.includes(AU));
  assert.equal(items.find((c) => c.sid === MB).kind, "ask");
});

test("Flow after his send at 5:07 PM: with anyone in the pool he moves at once (stay wait 0)", () => {
  const items = openItems({ rows: roster(), activeId: AR, now: T });
  const h = stayAfterSend(null, { sid: AR, sentAt: T }, T + 50, { ...tuning((k) => ({ flowStayWaitSec: 0, flowStayQuietSec: 0, flowBellQuietSec: 30 })[k]) });
  assert.equal(h.hold, false);
  const d = decide({ on: true, visible: true, here: true, committed: true, settled: true, activeId: AR, queue: items, visit: { sid: AR, by: "free", sentAt: T, answeredAt: T + 10 }, now: T + 2000 });
  assert.equal(stayGate(d, h).act, "move");
});

test("a reach-only stop with a live need is one Flow carries him to; a reply-only or answered verdict is not", () => {
  const line = reachAll([], openItems({ rows: roster(), activeId: AR, now: T }), () => true);
  const cut = () => T - 30_000; // his last message there before the verdict
  for (const c of line) assert.equal(reachMoves(c, { cut }), true, c.sid);
  assert.equal(reachMoves({ sid: AU, reach: true, kind: "verdict", kinds: ["verdict"], at: T - 60_000 }, { cut }), false); // he wrote since: answered
  assert.equal(reachMoves({ sid: AU, reach: true, kind: "reply", kinds: ["reply"] }, { cut }), false);
  assert.ok(/lineReachMoves\(c, \{ cut: sendCutOf \}\)/.test(app), "wired at the tick's reach-only rule");
});

test("5:05:45 PM: a stale verdict no longer drops the fresh answer merged into its stop", () => {
  const c = { sid: AU, kind: "verdict", kinds: ["verdict", "answer"], at: T - 60_000, turn: "d148" };
  const got = stopPresents(c, [{ turn: "d148", at: T + 20_000, texts: ["Done.", "Is that fine for now?"] }], { cut: T });
  assert.equal(got.ok, true);
  assert.deepEqual(got.playable, ["d148"]);
  assert.equal(stopPresents({ ...c, kinds: ["verdict"] }, [], { cut: T }).why, "before-send"); // alone: as before
  assert.equal(stopPresents({ ...c, kinds: ["verdict", "ask"] }, [], { cut: T }).ok, true);
});

const tune = { waitMs: 0, quietMs: 0, bellMs: 30_000, holdQuestion: true };
const after = (f, now, o = tune) => stayAfterSend({ sid: "A", sentAt: T, beganAt: T + 5000, engaged: false }, { sid: "A", sentAt: T, replyAt: T + 6000, lastEnd: T + 12_000, ...f }, now, o);

test("5:12 PM: a reply that asks him holds him past the silence, however long", () => {
  assert.equal(after({ asks: true }, T + 12_000 + 600_000).why, "flow-hold-question");
  assert.equal(after({ asks: true }, T + 12_000 + 600_000).hold, true);
});

test("a reply that asks nothing: no move before 30 s of silence, a move after", () => {
  assert.equal(after({}, T + 12_000 + 1500).hold, true); // the 5:08:10 PM move (beat, then at once) is gone
  assert.equal(after({}, T + 12_000 + 29_000).hold, true);
  assert.equal(after({ speechAt: T + 30_000 }, T + 12_000 + 31_000).hold, true, "speech restarts the silence");
  assert.equal(after({}, T + 12_000 + 30_500).hold, false);
  assert.equal(after({ asks: true }, T + 12_000 + 30_500, { ...tune, holdQuestion: false }).hold, false, "the setting off: the silence rule");
});

test("answering releases: his send to the asking agent and someone waiting moves him at once", () => {
  const h = stayAfterSend({ sid: "A", sentAt: T, beganAt: T + 5000 }, { sid: "A", sentAt: T + 60_000, asks: false }, T + 60_050, tune);
  assert.equal(h.hold, false);
});

test("the question gate holds only the tick's own moves; his next never passes through it", () => {
  assert.deepEqual(questionGate({ act: "move", to: "B" }, { on: true, asks: true }), { act: "stay", why: "flow-hold-question", to: "B" });
  assert.equal(questionGate({ act: "move", to: "B" }, { on: false, asks: true }).act, "move");
  assert.equal(questionGate({ act: "move", to: "B" }, { on: true, asks: false }).act, "move");
  assert.equal(tuning(() => undefined).holdQuestion, true);
  const nextFn = app.slice(app.indexOf("function flowQuestionHeld"), app.indexOf("function flowQuestionHeld") + 800);
  assert.ok(/clog\("flow-hold-question"/.test(nextFn));
  assert.equal((app.match(/flowQuestionHeld\(/g) || []).length, 2, "defined once, called only by the tick");
});

test("a reply left with less than half heard stays in the pool; his send settles it", () => {
  const half = (t) => t === "heard";
  assert.deepEqual(leaveSettles({ how: "next", presented: ["heard", "cut"], half }), { settle: ["heard"], owed: [], open: ["cut"] });
  assert.deepEqual(leaveSettles({ how: "send", presented: ["heard", "cut"], half }).settle, ["heard", "cut"]);
  assert.deepEqual(leaveSettles({ how: "next", presented: ["heard", "cut"] }).settle, ["heard", "cut"], "setting off: the Dec 6 rule");
});

test("5:27 PM: an agent entering the pool while the answered agent still thinks takes him there at once", () => {
  const fn = app.slice(app.indexOf("function flowAfterSendPending"), app.indexOf("function flowQuestionHeld"));
  assert.ok(/st\.beganAt \|\| st\.engaged\) return d/.test(fn), "only until the reply begins");
  assert.ok(/"busy", "empty"/.test(fn), "the 5:27 PM decision (stay busy) becomes the move");
  assert.ok(/lineReachMoves\(c, \{ cut: sendCutOf \}\)/.test(fn));
  assert.ok(app.indexOf("d = flowAfterSendPending(d, q, f)") < app.indexOf("d = flowQuestionHeld(d)"));
});
