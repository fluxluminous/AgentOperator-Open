// presented.js: the stored item the app last put in front of him for a session, and what his next
// words to that session carry about it (pure; Node tested, tests/presented_1209.test.mjs).
//
// The owner, Dec 9, 2026, 1:53 PM (a list item read at 1:51 PM, the round switched off while he held to
// talk, then his next words went bare and the agent asked "Who do you mean"): [the owner's words, omitted]
//
//
// Earlier that day: [the owner's words, omitted]
// 
//
// The rule: whatever stored item the app shows or reads to him as if an agent were asking it (a loop
// question, a list line, a list item, an ask, a round line), his next words to that agent, in any
// form and by any input, carry the item's id and what was shown, as long as it is still the
// presented one. One store, one set of forms (docs/item-wrappers.md):
//   loop     the loop's own "shown" app note (loopround.js loopNote, how "shown"), never the tag
//   <tag>    [<tag> <id>] said: <his words>   a list item: the feed's tag (todo for the to-dos, or
//                                             a registered feed's, extensions.js), listround.js passText
//   ask      his words, then (App note: ... your ask <id> ... "<shown text>" ...)
//   line     his words, then (App note: ... this line about you ... "<shown text>" ...)
// The said forms carry nothing after his words: an agent reading them takes everything after
// "said:" as his words, so a note there would be read as his.
//
// When an item stops being the presented one (presentedNow):
//   1. a newer item is presented for that session (one per session: show replaces it);
//   2. a reply of the agent's came after it (not an [ack], not a quiet background reply);
//   3. a message of his came after it (the first message after it is the one that carries it);
//   4. the stop itself took his words for it (an answer the list or the loop stop acted on): spend;
//   5. PRESENTED_MS after it was shown;
//   6. its line is gone from the screen (the page only; the bridge keeps its copy until 1 to 5).
// Whether his words are about something else cannot be told, so it is never guessed: the forms say
// what was shown, and the agent judges ("It may or may not be about it").

import { loopNote, isQuestionBack, noteQuote, CONTEXT_MS, NOTE_PREFIX } from "./loopround.js";
import "./listround.js"; // the built-in to-dos feed is registered with it
import { wrapperTags, feedHooks, tagOf } from "./extensions.js";

/** How long an item stays the presented one (the same 10 minutes as a loop's shown note, Dec 7). */
export const PRESENTED_MS = CONTEXT_MS;
/** The kinds an item can be: loop, each list feed's tag (todo, and any registered), ask, line. */
export const kinds = () => ["loop", ...wrapperTags(), "ask", "line"];
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** His words already carry an item (the stop's own tag, or a note the page or the bridge added):
 *  nothing is added again. */
export const taggedRe = () => new RegExp(`^\\s*\\[(?:${["loop", ...wrapperTags(), "ask"].map(esc).join("|")}) [^\\]\\s]+\\]`);
export const isTagged = (text) => taggedRe().test(String(text ?? "")) || String(text ?? "").includes(NOTE_PREFIX);
/** A list item's kind (a feed's tag) rather than loop, ask or line. */
const isListKind = (k) => k !== "loop" && k !== "ask" && k !== "line" && wrapperTags().includes(k);
const TEXT_MAX = 600; // 400, cut mid-word with "...", until Dec 10 (loopround.js noteQuote)
const one = (v, max = TEXT_MAX) => noteQuote(v, max);

/** A stored item as presented: {kind, id, text, title?, note?, owner?, at}, or null when it cannot
 *  be told (no kind, no id for a kind that needs one, nothing shown). */
export function presentedItem({ kind = "", id = "", text = "", title = "", note = "", owner = "", ref = "", at = 0 } = {}) {
  const k = String(kind || "");
  const t = String(text ?? "").trim();
  if (!kinds().includes(k) || !t) return null;
  const i = String(id || "").trim();
  if (k !== "line" && !i) return null;
  return { kind: k, id: i, text: t, ...(title ? { title: String(title) } : {}), ...(note ? { note: String(note) } : {}), ...(owner ? { owner: String(owner) } : {}), ...(ref ? { ref: String(ref) } : {}), at: Number(at) || 0 };
}

/** Is p still the presented one at now? q: {replyAfter, hisAfter, spent} (what came after it). */
export function presentedNow(p, q = {}, now = Date.now(), max = PRESENTED_MS) {
  if (!p || !Number.isFinite(p.at) || !p.at || q.spent || q.replyAfter || q.hisAfter) return false;
  return now - p.at < max;
}

/** His words to the session, as they go to the agent while p is the presented one: the text, or ""
 *  when nothing is added (already tagged, nothing said). name: his name in the notes. */
export function presentedText(p, words, { name = "the owner", now = Date.now() } = {}) {
  const w = String(words ?? "").trim();
  if (!p || !w || isTagged(w)) return "";
  const who = String(name || "").trim() || "the owner";
  const ago = Math.max(0, now - (p.at || now));
  const asked = isQuestionBack(w);
  if (isListKind(p.kind)) return `[${p.kind} ${p.id || ""}] said: ${w}`; // the list stop's own form (listround.js passText)
  if (p.kind === "loop") {
    const note = loopNote({ id: p.id, line: p.text, name: who, how: "shown", agoMs: ago, title: p.title || "", last: p.note || "", asked });
    return note ? `${w}\n${note}` : "";
  }
  const when = ago < 60000 ? "just before" : `${Math.round(ago / 60000)} min before`;
  const q = one(p.text);
  const back = asked ? "He is asking you a question back about it: answer him about it." : "It may or may not be about it.";
  if (p.kind === "ask") return `${w}\n${NOTE_PREFIX}the app had shown ${who} your ask ${p.id} ${when} this message: "${q}". ${back})`;
  return `${w}\n${NOTE_PREFIX}the app had shown ${who} this line about you ${when} this message: "${q}". ${back})`;
}

/** A list round line (listroundrun.js speakLines meta.listround) said in the session on screen: the
 *  item it presents, or null. A fleet loop's question line as that loop; an item of the list's own
 *  agent as that item (its feed's tag), only when the session on screen is that agent's (ownerHere: a
 *  list stop always is; the list round on its own may read it elsewhere). A part the feed marks as the
 *  item itself (its parts hook) presents it too, joined to the line before (prev: the item presented
 *  there now; the text he saw is both). Other parts (read-backs, questions, cancel lines, the round's
 *  end) present nothing. */
export function fromListLine(meta, text, { ownerHere = false, prev = null } = {}) {
  const r = meta?.listround;
  const t = String(text ?? "").trim();
  const own = r?.feed ? feedHooks(r.feed) : null;
  const extra = Boolean(r && r.part !== "line" && (own?.parts || []).includes(r.part));
  if (!r?.id || !t || (r.part !== "line" && !extra)) return null;
  const lp = r.loop;
  if (lp?.id) return r.part === "line" ? presentedItem({ kind: "loop", id: lp.id, ref: lp.ref || "", text: t, title: lp.title || "", note: lp.note || "" }) : null;
  if (!ownerHere || !own) return null;
  const kind = tagOf(r.feed);
  const joined = extra && prev && prev.kind === kind && prev.id === r.id ? `${prev.text} ${t}` : t;
  return presentedItem({ kind, id: r.id, text: joined });
}

/** A round's own line for stop c (not a loop's question: rapidfire.js queue kinds ask, block, verdict,
 *  failed...), said at a stop or from a tapped notice: an ask of the ask ledger (key "ask:<id>") as that
 *  ask, any other line as a line. */
export function fromRoundLine(c, line) {
  if (!c || c.kind === "loop") return null;
  const key = String(c.key || "");
  const ask = (c.kind === "ask" || c.kind === "block") && key.startsWith("ask:") ? key.slice(4) : "";
  return ask ? presentedItem({ kind: "ask", id: ask, text: line }) : presentedItem({ kind: "line", text: line });
}

/** The form's name, for the logs (never words). */
export const formOf = (p) => (!p ? "" : isListKind(p.kind) ? "said" : "note");

/** The page's store: sid -> the newest presented item (with its element on the page, el). */
export function createPresented({ now = () => Date.now() } = {}) {
  const m = new Map();
  return {
    /** item presented for sid now (presentedItem fields, plus el): replaces the one before. */
    show(sid, item, extra = {}) {
      const p = item ? presentedItem({ ...item, at: item.at || now() }) : null;
      if (!sid || !p) return null;
      const e = { ...p, ...extra, sid };
      m.set(sid, e);
      return e;
    },
    get: (sid) => m.get(sid) || null,
    /** The stop took his words for it, or it was answered: no longer presented. */
    spend(sid, id = "") {
      const e = m.get(sid);
      if (!e || (id && e.id !== id)) return false;
      m.delete(sid);
      return true;
    },
    clear: () => m.clear(),
    size: () => m.size,
  };
}
