// replykind.js: what kind of reply an agent gave him (2026-12-05, reply kinds).
//
// The proposal he approved ("Sounds great."): the
// agent declares the kind of each reply with a marker alone on its first line (the same scheme as
// [quiet], background.js MARKS; the bridge strips it and sends it on as `declared`):
//   needs  ([needs you]) a question or a block: in the Lightning round rotation;
//   news   ([news])      information he would want: waits in the session, plays when he visits;
//   ack    ([ack])       "got it, deferred": shown, never spoken in Lightning round, never pulls him;
//   quiet  ([quiet])     a background progress note, as before: never spoken, never counts.
// Nothing is ever hidden; the kind only decides what pulls him over and what is spoken.
//
// Unlabeled (and [attention], which says "for him" but not which kind): a reply ending in a question
// to him needs him; a short one (at most SHORT_CHARS characters and SHORT_SENTENCES sentences) with
// no question is an acknowledgement; anything else is news. A closing question to him always makes
// it "needs", whatever the label (fail toward him, like the bridge's needs_him lift). A permission
// prompt, a hard block or an ask_owner ask is "needs" whatever the text (blocked).
//
// Pure. Node tested (tests/replykind.test.mjs).

export const KINDS = ["needs", "news", "ack", "quiet"];
/** An unlabeled reply this short, with no question, is an acknowledgement. */
export const SHORT_CHARS = 200;
export const SHORT_SENTENCES = 2;

// The question test, as the bridge's quietmode.py needs_him (question part only): a question
// mark outside code, links and quoted text, in one of the reply's last two sentences, not a
// sentence about him in the third person ("a question for the owner").
const CODE = /```[\s\S]*?```|`[^`\n]*`/g;
const LINK = /\w+:\/\/\S+|\[[^\]\n]*\]\([^)\n]*\)/g;
const QUOTED = /"[^"\n]*"|“[^”\n]*”|^\s*>.*$/gm;
const QUESTION = /\w[\w)\]'’"]*\?+(?=[\s)*_"'’”]|$)/;
const SPLIT = /(?<=[.?!])\s+|\n+/;
const FOR_HIM = /\b(?:for|to|ask|tell|asks|tells|asking|telling|waiting for|waiting on) him\b/i;

function aboutHim(sentence, name) {
  if (FOR_HIM.test(sentence)) return true;
  const n = String(name || "").trim();
  if (!n) return false; // no name configured: only "for him" and the like count
  const re = new RegExp(`\\b${n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`, "ig");
  for (let m; (m = re.exec(sentence)); ) {
    if (!/^\W*(?:(?:hi|hey|hello|ok|okay|thanks)\W*)?$/i.test(sentence.slice(0, m.index))) return true;
  }
  return false;
}

const joined = (texts) => (Array.isArray(texts) ? texts : [texts]).filter(Boolean).join("\n");

/** Does this reply (its sentences, in order, or one text) end by asking him something? */
export function asksHim(sentences = [], name = "") {
  const clean = joined(sentences).replace(CODE, " ").replace(LINK, " ").replace(QUOTED, " ");
  const parts = clean.split(SPLIT).map((s) => s.trim()).filter((s) => /\w/.test(s));
  return parts.slice(-2).some((s) => QUESTION.test(s) && !aboutHim(s, name));
}

/** Short: at most SHORT_CHARS characters (markdown marks and spacing folded) and SHORT_SENTENCES sentences. */
export function isShort(texts = []) {
  const plain = joined(texts).replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim();
  if (plain.length > SHORT_CHARS) return false;
  return sentenceCount(texts) <= SHORT_SENTENCES;
}

// Sentences counted as the bridge counts a long [ack] (quietmode.spoken_sentences, Dec 10 trial
// code blocks left out, each list item one sentence.
// Until Dec 10 a code block counted as a sentence and a list item as many as it held.
const BULLET = /^\s*(?:[-*+•]|\d+[.)])\s+\S/;
/** How many sentences a reply (its sentences, or one text) holds, as the two-sentence rule counts. */
export function sentenceCount(texts = []) {
  let items = 0;
  const rest = joined(texts).replace(CODE, " ").split("\n").filter((l) => (BULLET.test(l) ? (items += 1, false) : true));
  return items + rest.join("\n").split(SPLIT).filter((s) => /\w/.test(s)).length;
}

/** The kind a marker declares: "[needs you]" -> "needs", "[news]", "[ack]", "[quiet]"; else null
 *  (none, or [attention], which says only that it is for him). Takes the mark name (background.js
 *  parseMarker, the bridge's `declared`) in any case. */
export function declaredKind(mark) {
  const m = String(mark || "").trim().toLowerCase();
  return KINDS.includes(m) ? m : null;
}

/** The unlabeled rule alone: "needs" | "ack" | "news". */
export function fallbackKind(texts = [], name = "") {
  if (asksHim(texts, name)) return "needs";
  return isShort(texts) ? "ack" : "news";
}

// ---- Acknowledgements are never circled back to (the owner, Dec 6, 2026, about 10:45 PM)
// roundAck says whether a reply is one: then it is never a
// stop, never owed, never counted, never unheard or unread; it is shown only (at the stop he is on,
// the answer to his send may still be spoken once, as before).
//   declared [ack]: always (the agent said so, whatever its length; since the Dec 10 trial the bridge
//     sends an [ack] past two sentences, or one asking him something, on as [news]: quietmode.long_ack,
//     setting longAckIsNews, so such a reply reaches here declared "news");
//   declared [news], at most CONFIRM_NEWS_WORDS words, that only confirms (confirmsOnly): a guess;
//   unmarked (or [attention]), at most CONFIRM_WORDS words, that only confirms: a guess;
//   [needs you], [quiet], a question to him, or anything else: not one (when unsure, not an ack).
export const CONFIRM_WORDS = 20;
export const CONFIRM_NEWS_WORDS = 12;
export const CONFIRM_TAIL_WORDS = 6; // words after the confirming phrase
// Opens with a confirming phrase ("Got it", "Noted", "Understood", "Will do", "Okay", "On it").
// Not a bare "Yes": that is how a real answer to his yes/no question begins ("Yes, the fix is in.").
const CONFIRM_OPEN = /^(?:got it|noted|understood|will do|ok(?:ay)?|thanks|thank you|on it|sounds good|roger|yes,? got it)\b/i;
// A new fact: a number, a link or path, code, or a money or percent sign.
const NEW_FACT = /\d|https?:\/\/|www\.|[\/\\][\w.-]+[\/\\]|`|[$%€£]/;
const plainWords = (texts) => joined(texts).replace(/[*_`#>]+/g, " ").split(/\s+/).filter((w) => /\w/.test(w));

/** Does this reply only confirm: at most maxWords words, no question mark, no number or other new
 *  fact pattern, and it opens with a confirming phrase? Returns the reason it does not, or "". */
export function confirmsOnly(texts = [], maxWords = CONFIRM_WORDS) {
  const raw = joined(texts);
  const plain = raw.replace(/[*_#>]+/g, " ").replace(/\s+/g, " ").trim();
  if (!plain) return "empty";
  if (plainWords(texts).length > maxWords) return "long";
  if (raw.includes("?")) return "question";
  if (NEW_FACT.test(raw)) return "fact";
  const body = plain.replace(/^[^A-Za-z]+/, "");
  const m = CONFIRM_OPEN.exec(body);
  if (!m) return "opening";
  // Little after the confirming phrase ("Got it, will do."): more is likely a new fact
  // and when unsure it is not an ack.
  if (body.slice(m[0].length).split(/\s+/).filter((w) => /\w/.test(w)).length > CONFIRM_TAIL_WORDS) return "tail";
  return "";
}

/** Is this reply an acknowledgement for the round (see above)? Returns {ack, how: "declared" |
 *  "guessed" | null, why}. why for a guess: "confirm" (unmarked) or "news-confirm" (marked [news]). */
export function roundAck({ texts = [], declared = null, name = "" } = {}) {
  const d = declaredKind(declared);
  if (d === "ack") return { ack: true, how: "declared", why: "declared" };
  if (d === "needs" || d === "quiet") return { ack: false, how: null, why: d };
  if (asksHim(texts, name)) return { ack: false, how: null, why: "asks" };
  const no = confirmsOnly(texts, d === "news" ? CONFIRM_NEWS_WORDS : CONFIRM_WORDS);
  if (no) return { ack: false, how: null, why: no };
  return { ack: true, how: "guessed", why: d === "news" ? "news-confirm" : "confirm" };
}

// ---- The live Lightning round's prepare acknowledgement (Dec 9, 2026; bridge quietmode.py
// prepare_ack): an agent asked to prepare its opening ends that turn with "[quiet]" and "Opening
// ready." (or "Nothing for him.", "Opening not kept."). Never a reply to him: quiet in every view,
// never spoken, never counted, whatever started the turn and wherever its marker sits. At 7:48 PM a
// one-line "[quiet] Opening ready." (a marker counts only alone on its line) was spoken to him at a
// live stop and shown as a reply.
const PREPARE_ACK = /^\s*(?:\[quiet\]\s*)?(?:opening ready|nothing for him|opening not kept)\s*[.!]?\s*$/i;
/** Is this reply (its sentences, or one text) the round's prepare acknowledgement? */
export function prepareAck(texts = []) {
  return PREPARE_ACK.test(joined(texts));
}

// Dec 15, 2026, 10:28 AM: The Courier wrote "[quiet]", "Opening ready." and then, in the same reply,
// (his own message had reached it during the prepare turn). The app took the first line for the
// whole turn and kept the question silent.
// The prepare line itself is never said; what follows it in the
// same reply is a normal reply, judged and spoken by the usual rules.
/** The reply without its prepare acknowledgement lines (each line or sentence that is one). */
export function withoutPrepare(texts = []) {
  const lines = (Array.isArray(texts) ? texts : [texts]).filter(Boolean).flatMap((t) => String(t).split("\n")).filter((l) => /\w/.test(l));
  if (!lines.some((l) => PREPARE_ACK.test(l))) return lines;
  return lines.filter((l) => !PREPARE_ACK.test(l) && !/^\s*\[quiet\]\s*$/i.test(l)); // its marker line goes with it
}
/** A turn whose first words were the prepare line: still only that (true), or more came (false). */
export function prepareOnly(sentences = []) {
  return withoutPrepare(sentences).length === 0;
}

/** The kind of one reply. texts: its sentences (or its text); declared: the marker's kind (or
 *  null); quiet: the bridge folded it (receipts quiet, a quiet turn); blocked: a permission
 *  prompt, a hard block or an ask_owner ask stands behind it. Returns {kind, declared, fallback,
 *  why}: fallback is what the unlabeled rule says (for the reply-kind log: mislabels show as a
 *  declared kind that differs from it). */
export function replyKind({ texts = [], declared = null, quiet = false, blocked = false, name = "" } = {}) {
  const d = declaredKind(declared);
  const rest = withoutPrepare(texts); // what follows a prepare line is a normal reply (Dec 15)
  if (!rest.length && joined(texts)) return { kind: "quiet", declared: d, fallback: fallbackKind(texts, name), why: "prepare" };
  if (rest.length < joined(texts).split("\n").filter((l) => /\w/.test(l)).length) texts = rest;
  const fallback = fallbackKind(texts, name);
  const asks = fallback === "needs";
  const out = (kind, why) => ({ kind, declared: d, fallback, why });
  if (blocked) return out("needs", "blocked");
  if (asks) return out("needs", d && d !== "needs" ? "question-over-label" : d ? "label" : "question");
  if (quiet || d === "quiet") return out("quiet", quiet ? "folded" : "label");
  if (d) return out(d, "label");
  return out(fallback, fallback === "ack" ? "short" : "long");
}
