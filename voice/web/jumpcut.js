// jumpcut.js: a reply cut by his own jump to another session is not finished (the owner, Dec 10, 2026).
//
// Asked whether a cut reply should resume where it stopped or start over on his return
// (about 4:05 PM): "It should start over." (his Dec 5 rule: a reply he comes back to plays from its
// first sentence).
//
// Before: his own switch away from a Lightning round stop settled every reply that stop presented
// (app.js settleStop, how "switch"): owed answers closed "skipped", the turn never a stop again,
// never planned on a return, however little of it he heard (Dec 10: 11 replies cut by his own jump,
// 6 never played again). Outside a round, a cut news reply that was half played counted as read and
// left the row and the bolt.
//
// The rule (pure here; app.js wires it; tests/jumpcut_1210.test.mjs):
//  1. A reply of the session he leaves that was playing, paused or queued as he left by his own
//     switch (a row, a chip or notice, a swipe, a pinned button, "Hey <agent>", an agent putting him
//     through) and that he has not heard to its very end stays owed: kept on its agent's row, the
//     notice, the bolt and the round (keptunheard.js entry flagged jump), and never settled by that
//     leave. The round's own moves (after his next, his skip or his send), a reload and the mirror
//     are not his jump.
//  2. On his return (by the round or by himself) the arrival plan says it from its first sentence,
//     then the later unheard replies in order (arrival.js): a return is a new visit.
//  3. It ends only when heard to its end, by his next or skip on it (passed), or by a message of his
//     to that same agent (superseded, the Nov 22 rule). A message to another agent ends nothing.
//  4. A cut in the last sentence is a cut: a sentence is heard only when it played to its end
//     (app.js cutSentences), never because it began.
//  5. A reply from before his latest message to that agent is not owed by the jump (his message
//     ended it).

/** Switch routes (selectSession `by`) that are not his own jump away: the round's moves (his next,
 *  skip and send move him with by "rapid"), the page reopening onto a session, the phone's mirror. */
export const NOT_JUMP = new Set(["rapid", "restore", "mirror"]);

/** Is this switch his own jump away from the session he was in? */
export const isJump = (by) => !NOT_JUMP.has(String(by ?? ""));

/** Indexes of the sentences that have words. */
const wordsIdx = (texts = []) => (Array.isArray(texts) ? texts : []).map((t, i) => (t && String(t).trim() ? i : -1)).filter((i) => i >= 0);

/** Heard to its very end: every sentence with words heard (heard(index)). Nothing known: false. */
export function heardThrough(texts = [], heard = () => false) {
  const idx = wordsIdx(texts);
  return idx.length > 0 && idx.every((i) => heard(i));
}

/** A clip that is an agent's reply sentence (not a line of the app's own, a preview or a pile; not the
 *  round's own words, such as a live opening, which the live round presents again itself). */
const isReplyClip = (m = {}) => m.turn_id != null && m.index != null && !m.system && !m.sysVoice && !m.preview && !m.pile && !m.greeting && !m.rapidText && !m.roundOpening;

/** The replies his jump leaves owed. items: the playing clip and the queued ones ({text, meta});
 *  from: the session he leaves; by: the switch route; cut: his latest message there (ms, 0 none);
 *  heard(turn, texts): heard to its very end. Returns [{turn, at, texts, cutAt}] oldest first
 *  (cutAt: the sentence playing as he left, null for a reply only queued). */
export function cutByJump({ by = "tap", from = "", to = "", items = [], playing = null, cut = 0, heard = () => false } = {}) {
  if (!from || from === to || !isJump(by)) return [];
  const turns = new Map();
  for (const it of [playing, ...(items || [])]) {
    const m = it?.meta || {};
    if (!it || !isReplyClip(m) || (m.sid || from) !== from) continue;
    const t = String(m.turn_id);
    const e = turns.get(t) || turns.set(t, { turn: t, at: m.at ?? null, texts: [], cutAt: null }).get(t);
    if (it.text && !e.texts[m.index]) e.texts[m.index] = it.text;
    if (it === playing) e.cutAt = Number(m.index);
    if (e.at == null && m.at != null) e.at = m.at;
  }
  const out = [];
  for (const e of turns.values()) {
    e.texts = Array.from(e.texts, (x) => x || "");
    if (cut && e.at != null && Number(e.at) < Number(cut)) continue; // ended by his message there
    if (heard(e.turn, e.texts)) continue;
    out.push(e);
  }
  return out.sort((a, b) => (a.at ?? Infinity) - (b.at ?? Infinity));
}

/** What his leave of a round stop settles. how: "next" | "send" | "switch" (app.js settleStop);
 *  jump: the leave was his own switch (isJump); presented: the turns the stop presented;
 *  heard(turn): heard to its very end. His next and his send settle all as before; his own jump
 *  settles only what he heard to its end, the rest stays owed. */
export function leaveSettles({ how = "switch", jump = false, presented = [], heard = () => true, half = null } = {}) {
  const all = [...new Set((presented || []).filter((t) => t != null).map(String))];
  // Dec 17 (L-299, poolUnheardReplies, on by default): a reply he left by next or a switch with less than
  // half heard is not settled (it stays in his pool); his send there answers it and settles all.
  // half(t): at least half of turn t was heard. Without half: the Dec 6 rule (everything presented).
  if (half && how !== "send" && !(how === "switch" && jump)) {
    const settle = all.filter((t) => half(t));
    return { settle, owed: [], open: all.filter((t) => !settle.includes(t)) };
  }
  if (how !== "switch" || !jump) return { settle: all, owed: [] };
  const settle = [];
  const owed = [];
  for (const t of all) (heard(t) ? settle : owed).push(t);
  return { settle, owed };
}
