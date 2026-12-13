// askbanner.js: a "Waiting on you" alert lands on the question it is about (the owner, Dec 10, 2026,
// about 2:45 PM: [the owner's words, omitted]
//
// ).
//
// What went wrong: The Surveyor ended a reply at 2:33 PM with a question for him. At 2:45 PM the
// fleet's escalation (fleet.py _owner_wait_escalate) raised the red banner "Waiting on you:
// OperatorLab (19m): One question from it: ... should the older one still...". Two newer replies of
// the same agent without a question had come since (a quiet note and a [news] reply). His tap
// opened the session the way any banner does (switchTo "banner"): nothing new to play, the view at
// the agent's newest reply, the question out of sight.
//
// The rule now: an alert about one agent's open question lands on the reply that holds it: the
// newest reply of that session whose text holds the alert's question (the fleet's "ask" words,
// else the banner's own words after "Waiting on you: NAME (age):"), else the newest reply after
// his latest message there that ends with a question. That bubble is scrolled into view and its
// question sentence lit; it is what plays if anything plays (only when not yet heard); newer
// replies stay below it, unheard as before. A question he has answered since (a message of his to
// that session after it) is stale: the alert never shows, a banner already up goes away.
//
// Pure: app.js builds the items from the bubbles and acts on the answer. node tested
// (tests/askbanner_1210.test.mjs).

import { findText } from "./landing.js";

const CUT = /\s*(?:\.\.\.|…)\s*$/;
// The fleet's one-agent escalation text: "Waiting on you: <name> (<age>): <ask>".
const WAITING_ONE = /^\s*waiting on you:\s*[^:()]+?\s*\(\s*[\d.]+\s*[a-z]*\s*\):\s*(.+)$/is;

/** The open question an alert is about, or null: {ask (its words, a cut "..." taken off), at (ms,
 *  when the alert was raised: the fleet raises it only while the agent still waits, so a message of
 *  his after it answers it), from: "fleet" | "text"}. Only an alert about one agent ("N waiting on
 *  you" names several and stays an ordinary banner). */
export function askOfAlert(a) {
  if (!a || typeof a !== "object") return null;
  const raised = Number(a.raised ?? a.ts);
  const at = raised > 0 ? raised * 1000 : null; // held from quiet hours: "raised" is its own time
  if (a.kind === "ask" && String(a.ask || "").trim()) {
    return { ask: String(a.ask).trim().replace(CUT, ""), at, from: "fleet" };
  }
  if (a.kind === "prompt" || a.approval) return null;
  const m = WAITING_ONE.exec(String(a.text || ""));
  if (!m) return null;
  const ask = m[1].trim().replace(CUT, "");
  return ask ? { ask, at, from: "text" } : null;
}

/** Stale: he has written to that session since the alert was raised (cut: his latest message
 *  there, ms, 0 unknown). The alert is then never shown, and a banner already up goes. */
export function askStale(ask, cut) {
  const since = Number(ask?.at) || 0;
  return Number(cut) > 0 && since > 0 && Number(cut) > since;
}

/** The text ends with a question (quotes, brackets and spaces aside). */
export function endsWithQuestion(text) {
  const t = String(text || "").replace(/[\s"'”’»)\]*_]+$/u, "");
  return t.endsWith("?") || t.endsWith("？");
}

/** Where a tap on a question's alert lands.
 *   items: the transcript's messages in order, [{role: "assistant" | "user" | "other", at (ms or
 *     null), turn, text}] (as landing.js landingTarget).
 *   ask: askOfAlert's answer. cut: his latest message there (ms, 0 unknown).
 *   find(texts, sentence): index of the newest text that holds it, or -1.
 * Returns {index, how: "ask" | "question"} or {index: -1, why: "nothing loaded" | "answered" |
 * "not found"}. A reply with a message of his after it, or older than his latest message, is
 * answered: never landed on. */
export function askTarget(items = [], ask = null, { cut = 0, find = findText } = {}) {
  const list = items || [];
  if (!list.length) return { index: -1, why: "nothing loaded" };
  let lastUser = -1;
  list.forEach((x, i) => x?.role === "user" && (lastUser = i));
  const answered = (i) => i < lastUser || (Number(cut) > 0 && Number(list[i]?.at) > 0 && Number(list[i].at) < Number(cut));
  const asst = list.map((x, i) => (x?.role === "assistant" && String(x.text || "").trim() ? i : -1)).filter((i) => i >= 0);
  const words = String(ask?.ask || "").trim();
  if (words) {
    const k = find(asst.map((i) => list[i].text || ""), words);
    if (k >= 0) return answered(asst[k]) ? { index: -1, why: "answered" } : { index: asst[k], how: "ask" };
  }
  for (let j = asst.length - 1; j >= 0; j--) {
    const i = asst[j];
    if (answered(i)) break;
    if (endsWithQuestion(list[i].text)) return { index: i, how: "question" };
  }
  return { index: -1, why: "not found" };
}

/** The sentence of the reply to light: the alert's question when the text holds it, else the
 *  reply's last sentence ending in a question mark, else "". */
export function askSentence(text, ask) {
  const n = (s) => String(s || "").toLowerCase().replace(/\s+/g, " ").trim();
  const parts = String(text || "").split(/(?<=[.!?？])\s+/).map((s) => s.trim()).filter(Boolean);
  const words = n(ask?.ask);
  if (words) {
    // The sentence that holds the question's opening words, up to the first one after it that asks.
    const head = words.slice(0, 40);
    const i = parts.findIndex((p) => n(p).includes(head) || (n(p).length >= 8 && head.startsWith(n(p))));
    if (i >= 0) {
      let j = i;
      while (j < parts.length - 1 && !endsWithQuestion(parts[j])) j++;
      if (!endsWithQuestion(parts[j])) j = i;
      return parts.slice(i, j + 1).join(" ");
    }
  }
  for (let i = parts.length - 1; i >= 0; i--) if (endsWithQuestion(parts[i])) return parts[i];
  return "";
}
