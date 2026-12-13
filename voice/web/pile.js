// pile.js: the catch-up summary bubble of a pile of unseen replies (the owner, 2026-12-05). Pure
// helpers (tests/pile.test.mjs); pileview.js puts them on the page.
//
// His words: [the owner's words, omitted]
// The bubble: [the owner's words, omitted]
//
// Spoken on arrival with no lead-in ("It can just share
// the digest"), only for a real pile ("if it's a single answer or maybe two short answers, then a
// digest is probably not needed").
//
// The bridge decides what a pile is and makes the summary ahead (voice/bridge/app/pilesum.py): three
// or more replies in the session's unheard set (spoken, ended, not heard to their end; quiet ones
// never), with the model's summary when it is ready, else the no-model headlines. It comes with the
// session list and the round's scan; arrival.js plans what is shown and said from it, with no wait.
// The page only finds the pile's bubbles and folds them under one bubble.

/** A burst of new bubbles is looked at once, this long after the last. */
export const REFRESH_MS = 1500;

const WORD = /[a-z0-9]+/g;
/** A text as lowercase words: markdown, punctuation and spacing folded away. */
export const words = (text) => String(text || "").toLowerCase().replace(/`[^`]*`/g, " ").match(WORD) || [];

/** Does this bubble's text belong to this reply (its spoken sentences, as the bridge kept them)?
 *  The bubble is markdown and the reply is its spoken form (code, links and paths said short), so
 *  most, not all, of the bubble's first words must be in the reply. */
export function belongs(bubbleText, turnText, { head = 10, need = 0.7 } = {}) {
  const b = words(bubbleText).slice(0, head);
  if (!b.length) return false;
  const t = words(turnText);
  if (!t.length) return false;
  if (b.length <= 2) return ` ${t.join(" ")} `.includes(` ${b.join(" ")} `);
  const set = new Set(t);
  return b.filter((w) => set.has(w)).length / b.length >= need;
}

/** Which bubbles are the pile's replies. bubbles: [{turnId, text, mine}] in page order (mine: one
 *  of his own messages); turns: the pile's [{turn_id, text}] oldest first. Only bubbles after his
 *  last message are looked at. A live bubble matches by its turn id; a history bubble (no id) by
 *  its words. Returns [{index, turn_id}] in page order. */
export function matchBubbles(bubbles = [], turns = []) {
  let from = 0;
  bubbles.forEach((b, i) => b?.mine && (from = i + 1));
  const ids = new Set(turns.map((t) => String(t.turn_id)));
  const out = [];
  let k = 0; // the reply the next history bubble is tried against first (they come in order)
  for (let i = from; i < bubbles.length; i++) {
    const b = bubbles[i];
    if (!b || b.mine) continue;
    if (b.turnId != null && ids.has(String(b.turnId))) {
      out.push({ index: i, turn_id: String(b.turnId) });
      k = Math.max(k, turns.findIndex((t) => String(t.turn_id) === String(b.turnId)));
      continue;
    }
    if (b.turnId != null) continue; // a live reply of another turn
    for (let j = k; j < turns.length; j++) {
      if (belongs(b.text, turns[j].text)) {
        out.push({ index: i, turn_id: String(turns[j].turn_id) });
        k = j;
        break;
      }
    }
  }
  return out;
}


// THE BUBBLE'S TEXT IS WHAT IS SAID (the summary overhaul, the owner, Dec 6, 2026, about 6:25 PM: [the owner's words, omitted]
// ). Three forms, chosen by the bridge's pile alone, never a
// wait: the ready summary; while a newer summary is made, the older summary (pile.prior) with one
// headline per newer reply; else one headline per reply. Whatever asks him something comes last.
/** The whole bubble at most about this many words (about 20 s spoken; design part 3). */
export const TOTAL_WORDS = 65;
/** At most this many open questions are said, the most recent last. */
export const SPOKEN_QUESTIONS = 2;

// A PILE CONDENSES OR IT IS NOT A PILE (the owner, Dec 6, 6:17 PM, FitBot: [the owner's words, omitted]
// ). The bridge's rules
// (pilesum.py), the same here for replies the bridge's list does not have yet:
/** A headline is a stand-in until the summary comes: at most about this many words. */
export const HEADLINE_WORDS = 8;
/** Replies totalling fewer words are played and shown as they are, never folded into a bubble. */
export const PILE_MIN_WORDS = 40;
/** Replies that make a pile, at the least. */
export const PILE_MIN = 3;

export const nwords = (s) => String(s || "").split(/\s+/).filter(Boolean).length;
/** s cut to n words, "..." where it was cut (pilesum.py cap_words). */
export function capWords(s, n = HEADLINE_WORDS) {
  const w = String(s || "").split(/\s+/).filter(Boolean);
  if (w.length <= n) return w.join(" ");
  return `${w.slice(0, n).join(" ").replace(/[,;:.]+$/, "")}...`;
}
/** Do these replies ([{text}] or word counts) fold into one bubble? */
export function isPile(turns = [], words = null) {
  const n = (turns || []).length;
  const w = words ?? (turns || []).reduce((k, t) => k + nwords(t?.text || ""), 0);
  return n >= PILE_MIN && w >= PILE_MIN_WORDS;
}
const end = (s) => {
  const t = String(s || "").trim();
  return !t || /[.!?…"')\]]$/.test(t) ? t : `${t}.`;
};

/** Headlines in the order said: news first (oldest first), then the questions (at most
 *  SPOKEN_QUESTIONS, the most recent last), within `budget` words: the newest news gives way last.
 *  At least one line when there is any. turns: the pile's [{headline, needs}] oldest first. */
export function headlineLines(turns = [], budget = TOTAL_WORDS) {
  const all = (turns || []).map((t, i) => ({ i, text: end(capWords(t?.headline)), needs: Boolean(t?.needs) })).filter((x) => x.text);
  const asks = all.filter((x) => x.needs).slice(-SPOKEN_QUESTIONS);
  const news = all.filter((x) => !x.needs);
  let left = budget - asks.reduce((n, x) => n + nwords(x.text), 0);
  const keep = [];
  for (let k = news.length - 1; k >= 0; k--) {
    const w = nwords(news[k].text);
    if (w > left && (keep.length || asks.length)) continue;
    keep.unshift(news[k]);
    left -= w;
  }
  return [...keep.sort((a, b) => a.i - b.i), ...asks].map((x) => x.text);
}

/** What the bubble shows: {kind: "summary" | "mixed" | "headlines", text, lines}. The text is the
 *  bubble's markdown and exactly what is said, in that order. */
export function bubbleView(pile) {
  if (!pile) return null;
  if (pile.state === "ready" && pile.summary?.text) return { kind: "summary", text: String(pile.summary.text), lines: [] };
  const turns = pile.turns || [];
  const prior = pile.prior;
  if (prior && (prior.changed || prior.needs) && Array.isArray(prior.covers)) {
    const covered = new Set(prior.covers.map(String));
    const newer = turns.filter((t) => !covered.has(String(t.turn_id)));
    const head = end(prior.changed);
    const ask = end(prior.needs);
    const lines = headlineLines(newer, TOTAL_WORDS - nwords(head) - nwords(ask));
    const newsLines = lines.filter((l) => !newer.some((t) => t.needs && end(capWords(t.headline)) === l));
    const askLines = lines.filter((l) => !newsLines.includes(l));
    // the older summary, the newer replies' news, then every question (the older one first)
    const parts = [head, newsLines.map((l) => `- ${l}`).join("\n"), ask, askLines.map((l) => `- ${l}`).join("\n")].filter(Boolean);
    return { kind: "mixed", text: parts.join("\n\n"), lines };
  }
  const lines = headlineLines(turns);
  return { kind: "headlines", text: lines.map((l) => `- ${l}`).join("\n"), lines };
}

/** The ready summary in sentences, as shown and said: the summary first, the question last. [] when
 *  there is no ready summary. */
export function shownSentences(pile) {
  if (!pile || pile.state !== "ready") return [];
  const s = String(pile.summary?.text || "").trim();
  if (!s) return [];
  return s.split(/(?<=[.?!])\s+(?=[A-Z0-9"'(])/).map((x) => x.trim()).filter(Boolean);
}

/** The bubble's text (its play text, copy text and what is drawn). */
export function bubbleText(pile) {
  return bubbleView(pile)?.text || "";
}

/** The pile the bubble keeps showing (pure). next: the bridge's answer now (null: no pile there any
 *  more, as after he heard it); prev: the one shown. A pile that went away stays shown while its
 *  bubbles are on the page and no message of his came after them. */
export function keepShown(prev, next, { matched = 0, mineAfter = false } = {}) {
  if (next) return next;
  if (!prev || !matched || mineAfter) return null;
  return prev;
}

/** The replies a pile covers, as one key ("" for none). */
export const turnsKey = (pile) => (pile?.turns || []).map((t) => String(t.turn_id)).join("\x1f");

// THE ARRIVAL'S PLAN OWNS THE BUBBLE (Dec 7, 8:55 PM, OPERATOR: [the owner's words, omitted]
// ). The arrival planned a bubble of the one reply left after the replies
// settled at earlier stops; 0.1 s later the bridge's answer (its pile of six replies since his last
// message, five of them settled here) replaced that bubble while its line was being said and folded
// all six, so the line had no text and the screen showed only the "[fleet]" lines between them.
/** Does a pile the bridge sent (refresh) replace the one shown? planned: the arrival's pile for the
 *  session (undefined: no arrival planned one yet, the old behaviour; null: the arrival planned no
 *  bubble). Only the same replies (its summary came, or a newer form of it); never a bubble the plan
 *  did not make, never other replies folded. A null next (no pile there any more) is keepShown's. */
export function refreshTakes(planned, next) {
  if (planned === undefined || !next) return true;
  if (!planned) return false;
  return turnsKey(next) === turnsKey(planned);
}

/** Is the bubble on the page held as it is (not swapped, rebuilt or removed) while it is said?
 *  running: the run being said {sid, hash}; drawnHash: the drawn bubble's hash; sid: the session on
 *  screen; pileHash: the pile to show now (null: none). Its end (endRun) applies the change. */
export function holdsWhileSaid(running, drawnHash, sid, pileHash) {
  return Boolean(running && drawnHash && running.hash === drawnHash && running.sid === sid && pileHash !== drawnHash);
}

/** A real pile (three or more) with something to say. */
export function arrivalSpeaks(pile) {
  return Boolean(pile && pile.count >= PILE_MIN && bubbleText(pile));
}

/** The pile's replies by kind, for the log: {needs: 1, news: 1, answer: 1}. */
export function pileKinds(pile) {
  if (pile?.kinds && typeof pile.kinds === "object") return pile.kinds;
  const out = {};
  for (const t of pile?.turns || []) {
    const k = t.kind || (t.needs ? "needs" : "reply");
    out[k] = (out[k] || 0) + 1;
  }
  return out;
}
