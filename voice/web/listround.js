// listround.js: the list round (L-154, Dec 6 2026), pure rules. The items of his lists (the built-in
// to-dos feed, and any list feed an extension registers: extensions.js), one at a time, spoken, one
// answer each; started from the open loops list (the bolt held), never on the bolt's count.
//
// Here, pure (Node tested, tests/listround.test.mjs):
//   todoAnswer / loopAnswer      his words as one decision (or null: not understood, nothing sent)
//   commonAnswer                 stop, skip, repeat, more (every feed's own words)
//   resolveDate / dateWords      "later Tuesday" as YYYY-MM-DD, and read back
//   itemLines                    what is said for an item: the feed's ready line, or what the feed's
//                                lines hook makes of it (never a field marked not aloud: the bridge
//                                does not pass those)
//   feedItems / counts           the items open now (not_before honoured), batches
//   loopAnswer / loopText        an item from a fleet loop (Dec 7: another agent's loop of a list
//                                kind, in its section): the round's own words, else his words as
//                                they are, sent to that agent as "[loop L-n] ..." with the agent-only
//                                note, as Lightning round sends a loop answer
// The bridge (listround.py) checks an answer again and sends the fleet message.

import { answerText as loopAnswerText, loopNote, isQuestionBack } from "./loopround.js";
import { builtinFeed, provideLib, listFeeds, feedHooks, tagOf } from "./extensions.js";
import { SECTION_TODOS } from "./loopslist.js";

export const SETTING = "listRound";
export const DEFAULT_MODE = "all";
/** A change: the feed's new version of an item is looked for this long (every POLL_MS). */
export const CHANGE_WAIT_MS = 90000;
export const POLL_MS = 3000;

export const DOING_LINE = (title) => `Still doing ${String(title || "it").replace(/[.\s]+$/, "")}. Done, or stopped?`;

/** The setting's values now: off, each feed's name, all. */
export const modes = () => ["off", ...listFeeds(), "all"];
/** A stored value as a mode: "both" (the old value) reads as all; anything unknown is the default. */
export const modeOf = (v) => {
  const s = String(v ?? "");
  if (s === "both") return "all";
  return modes().includes(s) ? s : DEFAULT_MODE;
};
/** The feeds a mode turns on, in order. */
export const feedsOf = (v) => {
  const m = modeOf(v);
  return m === "off" ? [] : m === "all" ? listFeeds() : [m];
};

/** Lowercase words only: punctuation dropped, apostrophes joined, spaces collapsed. */
export function normWords(text) {
  return String(text ?? "")
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");
}

const has = (n, re) => re.test(n);
const STOP = /^(?:stop|stop the round|end the round|end round|thats enough|enough|quit)$/;
const SKIP = /^(?:skip|skip it|next|next one|not now|pass|move on)$/;
const REPEAT = /^(?:repeat|repeat that|again|say again|say that again|read it again|what|sorry|come again)$/;
const MORE = /^(?:more|more please|give me more|next batch|keep going)$/;

/** The round's own words, the same at every item: {decision: stop | skip | repeat | more} or null. */
export function commonAnswer(raw) {
  const n = normWords(raw);
  if (!n) return null;
  if (STOP.test(n)) return { decision: "stop" };
  if (SKIP.test(n)) return { decision: "skip" };
  if (REPEAT.test(n)) return { decision: "repeat" };
  if (MORE.test(n)) return { decision: "more" };
  return null;
}

/** A to-do answer: {decision, arg?} or null. kind: "quick" | "project". doing: he is doing it now
 *  (the answers are then done or stopped). raw: his words as said (passed through for a date). */
export function todoAnswer(raw, { kind = "quick", doing = false } = {}) {
  const n = normWords(raw);
  if (!n) return null;
  if (doing) {
    if (has(n, /^(?:done|its done|finished|all done|i finished|i did it|did it|complete|completed)$/)) return { decision: "done", arg: "end" };
    if (has(n, /^(?:stopped|stop|i stopped|paused|not done|not finished|gave up|stopping)$/)) return { decision: "stopped" };
    return null;
  }
  const c = commonAnswer(raw);
  if (c) return c;
  if (has(n, /^(?:done|its done|already done|did it|i did it|i already did it|finished|thats done)$/)) return { decision: "done" };
  if (kind !== "project" && has(n, /^(?:doing it now|doing it|doing|on it|im on it|do it now|now|yes|yeah|yep|sure|ok|okay|lets do it|starting now)$/))
    return { decision: "doing" };
  if (kind === "project" && has(n, /^(?:still on|its still on|keep|keep it|keep it on|yes|yeah|yep|still)$/)) return { decision: "keep" };
  if (has(n, /^(?:drop|drop it|drop that|delete it|remove it|forget it|scrap it|kill it)$/)) return { decision: "drop" };
  const hand = String(raw).trim().match(/^(?:please\s+)?(?:hand|give|pass|send)\s+(?:it|this|that)?\s*(?:off\s+)?to\s+(.+?)[.!?]*$/i);
  if (hand && normWords(hand[1])) return { decision: "hand", arg: hand[1].trim() };
  if (looksLikeDate(n)) return { decision: "date", arg: String(raw).trim().replace(/[.\s]+$/, "") };
  return null;
}

/** His own words at a list stop that the list could not place, as his message to the list's agent
 *  in its own conversation (Dec 8): the item's tag, as its verdicts carry it ("[todo <slug>]", or
 *  the tag a registered feed gives), then "said:" and his words as he said them. */
export function passText(feedName, item, words) {
  const w = String(words ?? "").trim();
  const tag = feedHooks(feedName) ? tagOf(feedName) : "todo";
  return `[${tag} ${item?.id || ""}] said: ${w}`;
}

/** An answer to a fleet loop's item (it.loop): stop, skip, repeat, more as everywhere in the round;
 *  anything else is his answer as he said it ({decision: "answer", arg}), never parsed further: the
 *  loop's own agent reads it, as in Lightning round. null: nothing said. */
export function loopAnswer(raw) {
  const n = normWords(raw);
  if (!n) return null;
  return commonAnswer(raw) || { decision: "answer", arg: String(raw).trim() };
}

/** His answer to a fleet loop as it goes to the agent: "[loop L-n] his words" and the agent-only
 *  note saying which question the app asked (loopround.js answerText, loopNote: the same text a
 *  Lightning round answer carries). */
export function loopText(item, words, name = "the owner") {
  const id = item?.loop?.id || "";
  const w = String(words ?? "").trim();
  // With the loop's title and latest note, and a question back said to be one (Dec 9, L-14);
  // the bridge then does not record it as answered (fleet loopfeed.py asked_back, the same rule).
  return loopAnswerText(w, id, loopNote({ id, line: item?.line || "", name, how: "at", title: item?.title || "", last: item?.loop?.note || "", asked: isQuestionBack(w) }));
}

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"];
const MONTHS = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
const NUMS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, a: 1, couple: 2, few: 3 };
const ORD = { first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14, fifteenth: 15, sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19, twentieth: 20, thirtieth: 30 };

/** Do normalised words (normWords) name a day? */
export function looksLikeDate(n) {
  return /\b(?:today|tonight|tomorrow|weekend|week|month|monday|tuesday|wednesday|thursday|friday|saturday|sunday|january|february|march|april|may|june|july|august|september|october|november|december|in \w+ days?|\d{4} \d{2} \d{2}|days?)\b/.test(n);
}

const iso = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
const addDays = (d, k) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + k);

/** His spoken date as YYYY-MM-DD (local), or "" when it cannot be said for sure. Never in the
 *  past. Understands: today, tonight, tomorrow, the day after tomorrow, a weekday (the next one
 *  after today; "next <day>" the same), this weekend (Saturday), next week (Monday), in N days or
 *  weeks, "<month> <day>", "<day> <month>", "the <day>th", and YYYY-MM-DD. */
export function resolveDate(words, now = new Date()) {
  const n = normWords(String(words).replace(/(\d{4})-(\d{2})-(\d{2})/, "$1 $2 $3"));
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let m;
  if ((m = n.match(/\b(\d{4}) (\d{2}) (\d{2})\b/))) {
    const d = new Date(+m[1], +m[2] - 1, +m[3]);
    return d >= today && d.getMonth() === +m[2] - 1 ? iso(d) : "";
  }
  if (/\bday after tomorrow\b/.test(n)) return iso(addDays(today, 2));
  if (/\b(?:today|tonight|this evening|this afternoon)\b/.test(n)) return iso(today);
  if (/\btomorrow\b/.test(n)) return iso(addDays(today, 1));
  if ((m = n.match(/\bin (\d+|\w+) (day|days|week|weeks)\b/))) {
    const k = /^\d+$/.test(m[1]) ? +m[1] : NUMS[m[1]];
    if (!k) return "";
    return iso(addDays(today, m[2].startsWith("week") ? 7 * k : k));
  }
  if (/\b(?:this|the) weekend\b|\bweekend\b/.test(n)) return iso(addDays(today, ((6 - today.getDay() + 7) % 7) || 7));
  if (/\bnext week\b/.test(n)) return iso(addDays(today, ((1 - today.getDay() + 7) % 7) || 7));
  const mon = MONTHS.findIndex((x) => new RegExp(`\\b${x}\\b`).test(n));
  if (mon >= 0) {
    m = n.match(new RegExp(`\\b${MONTHS[mon]} (\\d{1,2})(?:st|nd|rd|th)?\\b`)) || n.match(new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)? (?:of )?${MONTHS[mon]}\\b`));
    const ordm = n.match(new RegExp(`\\b(${Object.keys(ORD).join("|")}) (?:of )?${MONTHS[mon]}\\b`)) || n.match(new RegExp(`\\b${MONTHS[mon]} (?:the )?(${Object.keys(ORD).join("|")})\\b`));
    const day = m ? +m[1] : ordm ? ORD[ordm[1]] : 0;
    if (!day) return "";
    let d = new Date(today.getFullYear(), mon, day);
    if (d.getMonth() !== mon) return "";
    if (d < today) d = new Date(today.getFullYear() + 1, mon, day);
    return iso(d);
  }
  const wd = DAYS.findIndex((x) => new RegExp(`\\b${x}\\b`).test(n));
  if (wd >= 0) return iso(addDays(today, ((wd - today.getDay() + 7) % 7) || 7));
  if ((m = n.match(/\bthe (\d{1,2})(?:st|nd|rd|th)\b/)) || (m = n.match(new RegExp(`\\bthe (${Object.keys(ORD).join("|")})\\b`)))) {
    const day = /^\d+$/.test(m[1]) ? +m[1] : ORD[m[1]];
    let d = new Date(today.getFullYear(), today.getMonth(), day);
    if (d.getDate() !== day) return "";
    if (d < today) d = new Date(today.getFullYear(), today.getMonth() + 1, day);
    return d.getDate() === day ? iso(d) : "";
  }
  return "";
}

/** "Tuesday, December 8" for a YYYY-MM-DD. */
export function dateWords(s) {
  const m = String(s || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(s || "");
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return `${DAYS[d.getDay()][0].toUpperCase()}${DAYS[d.getDay()].slice(1)}, ${MONTHS[d.getMonth()][0].toUpperCase()}${MONTHS[d.getMonth()].slice(1)} ${d.getDate()}`;
}

/** What is said for an item, in order: [{text, part, copy?}]. part "line" (the feed's ready line);
 *  a feed's lines hook may change them (more parts, a copy text for the card's copy icon). */
export function itemLines(it = {}) {
  const line = String(it.line || "").trim();
  const base = line ? [{ text: line, part: "line" }] : [];
  const h = feedHooks(it.feed);
  return typeof h?.lines === "function" ? h.lines(it, base) || [] : base;
}

const msOf = (s) => {
  const t = Date.parse(String(s || ""));
  return Number.isFinite(t) ? t : 0;
};

/** The items of a feed open now, in the file's order: not answered or skipped in this run
 *  (done: Set of ids), not before their own not_before. The feed's top-level not_before only
 *  keeps the round from being offered unprompted ("he may start it himself"), and this
 *  round is only ever started by him. */
export function feedItems(feed, { done = new Set(), now = Date.now(), skipHeld = false } = {}) {
  if (!feed?.ok || !Array.isArray(feed.items)) return [];
  // skipHeld (the round itself, not its count): another agent's loop tagged for a context he is not
  // in now (ctx_held, bridge herenow.py; GTD pass 1b) waits until it fits.
  return feed.items.filter((it) => it?.id && !done.has(it.id) && !(it.not_before && msOf(it.not_before) > now) && !(skipHeld && it.ctx_held));
}

/** The count on each section's row (never on the bolt): open items now, per feed. */
export function counts(data = {}, { mode = DEFAULT_MODE, now = Date.now(), done = {} } = {}) {
  const out = Object.fromEntries(listFeeds().map((f) => [f, null]));
  for (const f of feedsOf(mode)) out[f] = data?.[f] ? feedItems(data[f], { now, done: done[f] || new Set() }).length : 0;
  return out;
}

/** How many items one batch is: the feed's batch hook, else every item in its file. */
export function batchSize(feedName, feed = {}) {
  const h = feedHooks(feedName);
  return typeof h?.batch === "function" ? h.batch(feed) : Infinity;
}

/** The bridge's answer body for a decision. item: the round item; heard: his words; voice: the
 *  words are this phone's own transcript in the round (never typed). A feed's body hook adds its
 *  own fields. */
export function answerBody(feedName, item, d, { heard = "", at = "", voice = false, name = "the owner" } = {}) {
  if (item?.loop) return { feed: feedName, id: item.id, decision: d.decision, arg: d.arg || "", heard: "", ...(d.decision === "answer" ? { text: loopText(item, d.arg, name) } : {}) };
  const b = { feed: feedName, id: item?.id || "", decision: d.decision, arg: d.arg || "", heard: "" };
  const h = feedHooks(feedName);
  if (typeof h?.body === "function") Object.assign(b, h.body(item, d, { heard }) || {});
  if (at) b.at = at;
  if (voice === true) b.voice = true;
  return b;
}

// The product's own list feed: his to-dos (the to-do agent's round file, bridge listround.py).
builtinFeed("todos", { tag: "todo", loopKind: "to-do", section: SECTION_TODOS, postSaid: true, answer: (raw, { item } = {}) => todoAnswer(raw, { kind: item?.kind }) });
provideLib({ normWords, commonAnswer, looksLikeDate, resolveDate, dateWords });
