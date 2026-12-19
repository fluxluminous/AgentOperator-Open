// roundreason.js: the Lightning round never brings him to an agent for a reply that will not play
// (the owner, Dec 6, 2026, 6:04 PM)
//
// The audit (.agent/handoff/summary-overhaul-design-2026-12-06.md, groups G1 and G2): the round
// chose as its reason a reply that a guard then refused at play time. A3 and A19 (OperatorLab): an
// owed answer older than a reply already spoken there, refused by the forward gate
// (speech-backward-blocked). A20 and A21: a reply already heard to its end on this phone, refused by
// the restart guard (speech-restart-blocked). The name was said, then silence; "heard" was counted
// because something had been queued.
//
// The rule, pure here (tests/roundreason_1206.test.mjs), wired in app.js:
//  - A reply that the forward gate or the restart guard would refuse is never a reason, and never
//    queued by the arrival.
//  - A stop that comes for replies and has none that would play is not a stop: it leaves the
//    round's list and the bolt's count. A stop with its own words (a prompt, a loop question, an
//    attention request, a failed send, a verdict line) always stays.
//  - Nothing counts as heard unless a clip of that stop actually sounded (rapidfire.js newsHeard).

import { backwardBlock } from "./forwardgate.js";
import { beforeSendBlock } from "./beforesend.js";

/** Kinds of stop that come for a reply of the agent (rapidfire.js openItems). The others carry their
 *  own words (a prompt, a loop, an ask, a block, a failed send, a verdict). */
export const REPLY_KINDS = new Set(["reply", "unseen", "answer"]);

/** Which guard would refuse this reply if the arrival played it from its first sentence, or null.
 *  r: {turn, at (ms or null), texts}; facts: mark (the session's forward mark {turn, at}),
 *  spoken(turn, index): said on this device before; heardAll: the bridge's receipt says every
 *  sentence was heard (on any device). "no-text": nothing to say. */
export function refusedBy(r = {}, { mark = null, spoken = () => false, heardAll = false, cut = 0, forwardExempt = () => false } = {}) {
  const texts = Array.isArray(r?.texts) ? r.texts : [];
  const idx = texts.map((t, i) => (t && String(t).trim() ? i : -1)).filter((i) => i >= 0);
  if (r?.turn == null || !idx.length) return "no-text";
  // From before his latest message there (beforesend.js; Dec 6, 6:12 PM): never a reason.
  if (beforeSendBlock({ turn_id: r.turn, at: r.at ?? null }, cut)) return "before-send";
  if (!forwardExempt(r.turn) && backwardBlock({ turn_id: r.turn, at: r.at ?? null }, mark)) return "forward-gate"; // a reply cut by his jump is owed (jumpcut.js)
  if (idx.every((i) => spoken(r.turn, i))) return "heard-to-end";
  if (heardAll) return "heard-to-end";
  return null;
}

/** Is a verdict stop (its at: the judged turn's end, s or ms) from before the cut (his latest message, ms)? */
export function verdictBeforeSend(c = {}, cut = 0) {
  const n = Number(c?.at);
  const at = Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : 0;
  return Boolean(at && Number(cut) > 0 && at < Number(cut));
}

/** Can the stop c present anything? c: the round's queue entry; replies: every reply the arrival
 *  could play there ([{turn, at, texts, heardAll}]: the reply it came for, kept and owed answers,
 *  held replies); facts as in refusedBy. Returns {ok, why, refused: {guard: count}, playable: [turns]}. */
export function stopPresents(c = {}, replies = [], { mark = null, spoken = () => false, cut = 0, forwardExempt = () => false } = {}) {
  // A verdict is about the reply its turn ended with; when that turn ended before his latest message he
  // has written since: no stop (Dec 10, 2026, 12:17 PM, a verdict of 12:03 PM after his 12:13 and
  // Only the verdict is old: a reply merged into the same stop (c.kinds "verdict+answer", his 5:06 PM
  // report, Dec 17: The Examiner's answer to his message, 15 s old, dropped with its stale verdict) is
  // judged on its own, and another kind of need (a prompt, an ask, a block) keeps the stop.
  const rest = (c?.kinds || []).filter((k) => k !== "verdict");
  if (c?.kind === "verdict" && verdictBeforeSend(c, cut) && !rest.length) return { ok: false, why: "before-send", refused: { "before-send": 1 }, playable: [] };
  if (c?.kind === "verdict" && rest.some((k) => !REPLY_KINDS.has(k))) return { ok: true, why: "own-words", refused: {}, playable: [] };
  if (!REPLY_KINDS.has(c?.kind) && !(c?.kind === "verdict" && verdictBeforeSend(c, cut))) return { ok: true, why: "own-words", refused: {}, playable: [] };
  const refused = {};
  const playable = [];
  const seen = new Set();
  for (const r of replies || []) {
    if (!r || r.turn == null || seen.has(String(r.turn))) continue;
    seen.add(String(r.turn));
    const why = refusedBy(r, { mark, spoken, heardAll: Boolean(r.heardAll), cut, forwardExempt });
    if (why) refused[why] = (refused[why] || 0) + 1;
    else playable.push(String(r.turn));
  }
  if (playable.length) return { ok: true, why: "playable", refused, playable };
  return { ok: false, why: Object.keys(refused).sort((a, b) => refused[b] - refused[a])[0] || "nothing", refused, playable };
}

/** A receipt row heard to its end (every sentence with words heard), from the bridge's summary row
 *  ({sentences: n, heard: n}) or the raw one ({sentences: [..], heard: [..]}). */
export function rowHeardAll(row) {
  if (!row) return false;
  if (row.summary_heard) return true;
  if (Array.isArray(row.sentences)) {
    const idx = row.sentences.map((t, i) => (t ? i : -1)).filter((i) => i >= 0);
    const h = new Set(row.heard || []);
    return idx.length > 0 && idx.every((i) => h.has(i));
  }
  const n = Number(row.sentences) || 0;
  return n > 0 && Number(row.heard) >= n;
}
