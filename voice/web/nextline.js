// nextline.js: one line for "who is next" and the pills at the top (Dec 17, 12:58 PM, L-299, his yes
// to one order: "the top pill is always who next takes him to"). Before, the pills were newest first
// and next followed the round's own order: two sorts of the same open list.
//
// The line (lineOf) is the mode's own next queue, in order:
//   Lightning round and Flow: the round's queue (app.js rapidNextQueue, the Flow wall applied), so the
//     next-agent button, a swipe forward, the round's own next and the Flow carry all take its first.
//   One: the same line since Dec 17, 4:00 PM (his words)
//     before, One had its own tiers (fully stopped, stopped on him, the rest).
// Blocked first everywhere (blockedFirst): app.js rapidQueue puts a blocked agent (a prompt on its
// terminal, a hard block: the red pill) ahead of the rest before a skip moves one to the bottom, so a
// blocked agent he skipped is not brought straight back. Never the agent on screen.
//
// The pills (setting noticeOrder "line", the default) follow the line (pillsInLine): the top pill is
// the line's first agent, the rest in the line's order; a pill whose agent is not in the line (outside
// the Flow wall, nothing the round would present) comes after, red first. The next-agent button is red
// exactly when the line's first is blocked (nextRed). Pure, node tested (tests/nextline.test.mjs).

/** Blocked on him: a prompt on its terminal or a hard block (the red pill, app.js pillBlocked). */
export function blocked(c) {
  return (c?.kinds?.length ? c.kinds : [c?.kind]).some((k) => k === "prompt" || k === "block") || (c?.attn || []).some((it) => it?.hard_block);
}

/** Blocked first, the rest after, each in its own order (stable). */
export function blockedFirst(items = [], isBlocked = blocked) {
  const up = [], rest = [];
  for (const c of items || []) (isBlocked(c) ? up : rest).push(c);
  return [...up, ...rest];
}

/** The line: who next takes him to, in order. queue: the mode's next queue (blocked first already,
 *  app.js rapidQueue); never activeId. Blocked first again
 *  inside, so the first is blocked whenever anyone in the line is (a skip's bottom aside: the queue
 *  given already has it there, and this keeps it there among the blocked). */
export function lineOf(queue = [], { activeId = "", isBlocked = blocked } = {}) {
  const others = (queue || []).filter((c) => c?.sid && c.sid !== activeId);
  const tier = (c) => (isBlocked(c) && !c.once ? 0 : 1); // once: one the round may not carry him to (a skipped red) keeps its place at the back
  return others.map((c, i) => ({ c, i })).sort((a, b) => tier(a.c) - tier(b.c) || a.i - b.i).map((x) => x.c);
}

/** Where next takes him: the line's first, or null. */
export const nextOf = (queue = [], opts = {}) => lineOf(queue, opts)[0] || null;

/** The pills in the line's order: those whose agent is in the line first, by its first place there;
 *  the rest after, red first, each in its own order. */
export function pillsInLine(pills = [], line = [], isRed = blocked) {
  const at = new Map();
  (line || []).forEach((c, i) => c?.sid && !at.has(c.sid) && at.set(c.sid, i));
  const inLine = (pills || []).filter((c) => at.has(c?.sid)).sort((a, b) => at.get(a.sid) - at.get(b.sid));
  return [...inLine, ...blockedFirst((pills || []).filter((c) => !at.has(c?.sid)), isRed)];
}

/** The next-agent button is red exactly when the agent it would take him to is blocked. */
export const nextRed = (target, isBlocked = blocked) => Boolean(target && isBlocked(target));

/** Every agent that still needs him is reachable by next (L-299, Dec 17, 2026, his words)
 *  line:
 *  the round's stops (those whose arrival presents something), in order; candidates: every open item
 *  in the round's order before the presents filter and the skip's hold (a skip he just made, a guard
 *  refusing each reply: the name-then-silence rule of Dec 6, a reply begun before a reload). needs(c):
 *  it needs him (an unanswered question, a block, an owed answer; not news, not a loop). Such an agent
 *  missing from the line is added at its back, once, marked reach (its pill showed and the bolt counted
 *  it, but next could not reach it). The round never carries him there by itself (app.js). */
export function reachAll(line = [], candidates = [], needs = () => true) {
  const have = new Set((line || []).map((c) => c?.sid).filter(Boolean));
  const out = [...(line || [])];
  for (const c of candidates || []) {
    if (!c?.sid || have.has(c.sid) || !needs(c)) continue;
    have.add(c.sid);
    out.push({ ...c, reach: true });
  }
  return out;
}

/** May Flow carry him by itself to c, an entry only next could reach (reachAll: its arrival has nothing
 *  of the agent's to play)? Yes when it is in his pool by a live need (Dec 17, 5:06 PM, L-299, his words
 *  while The Examiner and PromoBot waited): a prompt or a
 *  hard block, an ask (the ledger's or an attention item), or a verdict newer than his latest message
 *  there (cut(sid), ms). A verdict from before that message is answered (its agent works on his words),
 *  and a reply alone needs a reply to play: those still wait for his own next. The question is on screen
 *  when he lands (app.js roundOwnWordsArrival). */
export function reachMoves(c, { cut = () => 0 } = {}) {
  if (!c?.reach) return true;
  const kinds = c.kinds?.length ? c.kinds : [c.kind];
  if (kinds.some((k) => k === "prompt" || k === "block" || k === "ask")) return true;
  if (!kinds.includes("verdict")) return false;
  const n = Number(c.at);
  const at = Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : 0;
  const k = Number(cut(c.sid)) || 0;
  return Boolean(at) && (!k || at >= k);
}

/** The agents left out of his line (Dec 17, 3:44 PM, L-299: the pills were
 *  got: {list, skipped} of a filter of list (roundpick.js pickedList, his
 *  group; rapidfire.js withoutOperator, the operator); the skipped that break in (a blocked agent the
 *  interrupt rule lets through, V-172) come back, in list's order. Returns {list, skipped, back}. */
export function keepBreakIns(list = [], got = { list: [], skipped: [] }, breaksIn = () => false) {
  const back = (got.skipped || []).filter(breaksIn);
  if (!back.length) return { ...got, back };
  const keep = new Set([...(got.list || []), ...back]);
  return { list: (list || []).filter((c) => keep.has(c)), skipped: got.skipped.filter((c) => !back.includes(c)), back };
}

/** Why the agent of item c is out of the line ("group", "operator"), or "" when next may go there.
 *  groupOut(c), opOut(c): the same filters the queue applies; breaksIn(c): kept though left out. The
 *  pills follow this, so a left-out agent has no pill, no count and is never where next goes. */
export function outOfLine(c, { groupOut = () => false, opOut = () => false, breaksIn = () => false } = {}) {
  if (!c?.sid) return "";
  const why = groupOut(c) ? "group" : opOut(c) ? "operator" : "";
  return why && !breaksIn(c) ? why : "";
}

/** The Sessions list's word on a row from the same pool as the pills and next (Dec 17, 3:55 PM, L-299,
 *  c: the agent's open item in that pool (null: nothing for him, no word); out: why it is out of his
 *  line (outOfLine), or "". A reply (a reply, an owed answer, news he has not heard) is "reply for you",
 *  anything else that needs him "needs you"; an agent left out keeps its word, marked "(left out)". */
export function rowWordOf(c, out = "") {
  if (!c?.sid) return "";
  const kinds = c.kinds?.length ? c.kinds : [c.kind];
  const w = kinds.some((k) => k === "reply" || k === "answer" || k === "unseen") ? "reply for you" : "needs you";
  return out === "muted" ? `${w} (muted)` : out ? `${w} (left out)` : w; // muted: F-178, mute.js
}

/** Agents the bridge says wait on him that the page's line lacks (Dec 17, 4:28 PM, L-299, his words)
 *  rows: the roster; a row waits on him when the fleet says so (fleet_waits: its turn ended asking him
 *  and he has not prompted there since, bridge sessions.py), or a prompt is on its terminal, or the
 *  fleet's verdict (state blocked) names a need. line: the page's line (rapidQueue). canGo(sid): the
 *  page may go there; out(sid): why it is left out on purpose ("group", "operator") or "".
 *  [{sid, why}]: why "group" / "operator" (left out by his choice), else "page" (a mark of this page:
 *  settled, done, retired, read). The page logs it as `pool-differs`; GET api/waiters is the bridge's side. */
export function poolDiffers(rows = [], line = [], { activeId = "", canGo = () => true, out = () => "" } = {}) {
  const inLine = new Set((line || []).map((c) => c?.sid).filter(Boolean));
  const got = [];
  for (const r of rows || []) {
    const sid = r?.session_id;
    if (!sid || sid === activeId || inLine.has(sid) || r.state === "closed" || !canGo(sid)) continue;
    const waits = Boolean(r.fleet_waits) || r.state === "needs_attention" || (r.state === "blocked" && String(r.need || "").trim() && !/^agent\s*:/i.test(String(r.need)));
    if (waits) got.push({ sid, why: out(sid) || "page" });
  }
  return got;
}
