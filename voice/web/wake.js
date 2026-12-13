// wake.js: standby listening and wake phrases, the pure parts (node-testable).
// The wake phrase itself is matched on the bridge (bridge/app/wake.py): the page sends a
// short standby clip with purpose=wake and the targets below, and hears back only which
// target matched and the words after it.

import { similarity, commandWakeRest, DEFAULT_COMMAND_WAKE, endsWithCancel } from "./commands.js";

export const WAKE_CONFIG = {
  minSpeechMs: 400, // voiced time of a standby utterance worth a wake check
  // A standby clip the detector dropped as too short (a misfire: under its own 400 ms of
  // speech) is still wake-checked from this much voiced time. 2026-12-08 12:16 PM: three
  // "Hey FitBot" in Waiting for Hey were each dropped this way, unheard and unlogged; his
  // FitBot wakes that did work measured 416 to 544 ms, so a brisk one falls under 400.
  misfireMinMs: 250,
  maxSpeechMs: 4000,
  longPrefixMs: 5000, // a longer standby clip: only its first 5 s are wake-checked (then the whole clip, on a match)
  minMeanProb: 0.6, // detector mean over the voiced span (the hands-free gates)
  dedupeMs: 3000, // the same wake twice within this is one wake
  standbyRedemptionMs: 1000, // standby: a wake phrase is checked 1 s after it ends
  confirmWaitMs: 5000, // "Send or cancel?" waits this long for the answer
  defaultSilenceSec: 20,
  defaultEndPhrases: ["send it", "over", "that's all", "end message"],
  // After a wake, these start a conversation (hands-free that stays on) instead of one message.
  openers: ["let's talk", "let us talk", "open a conversation", "conversation mode", "go hands free"],
  // In a conversation, these (the whole utterance) go back to standby listening.
  defaultLeavePhrases: ["standby", "that's all for now"],
};

/** Is this standby utterance worth a wake check? {ok, why}. stats from the detector
 * (speechMs, meanProb, marginDb). standby: Waiting for Hey (wakeGateAfterEarly), where a clip
 * the detector kept needs only misfireMinMs of voiced time, as a misfire does. */
export function wakeGate(stats = {}, cfg = WAKE_CONFIG, minMarginDb = 10, { standby = false } = {}) {
  const ms = stats.speechMs ?? 0;
  if (ms < (stats.misfire || standby ? cfg.misfireMinMs ?? cfg.minSpeechMs : cfg.minSpeechMs)) return { ok: false, why: "short" };
  if (ms > cfg.maxSpeechMs) return { ok: false, why: "long" };
  if ((stats.meanProb ?? 0) < cfg.minMeanProb) return { ok: false, why: "weak" };
  if (stats.marginDb != null && stats.marginDb < minMarginDb) return { ok: false, why: "quiet" };
  return { ok: true };
}

/** The detector dropped an open clip as a misfire (too little speech for it): should the clip
 * still go to the standby wake check? Only in Waiting for Hey (standby, no hold, no message
 * open), and only with misfireMinMs of voiced time (stats.speechMs, vad.js segmentStats).
 * The usual gate (wakeGate, with stats.misfire) then applies the rest. */
export function misfireWakeDue({ standby = false, hold = false, speechMs = 0 } = {}, cfg = WAKE_CONFIG) {
  return Boolean(standby && !hold && (speechMs || 0) >= (cfg.misfireMinMs ?? cfg.minSpeechMs));
}

/** The standby gate for a clip whose early check (wakeprobe.js) already heard a wake in it:
 * a clip the bridge matched by name is checked whole even when the detector's mean is low or
 * its voiced time short (2026-11-26 21:48: the bridge matched an agent's name on the open clip twice,
 * then the clip ended with meanProb 0.38 and was skipped as "weak"). Too long stays as before.
 * Waiting for Hey only (app.js standbyUtterance): a clip the detector kept is held to the same
 * voiced floor as one it dropped as a misfire (misfireMinMs). 2026-12-09 6:25 PM: of the seven
 * clips before his third "Silently FitBot" worked, two (352 and 384 ms of speech, kept by
 * the detector) were never checked, while a 320 ms misfire clip was.
 * {ok, why, override} */
export function wakeGateAfterEarly(stats = {}, earlyMatched = false, cfg = WAKE_CONFIG, minMarginDb = 10) {
  const g = wakeGate(stats, cfg, minMarginDb, { standby: true });
  if (g.ok || !earlyMatched || g.why === "long") return g;
  return { ok: true, override: g.why };
}

// The wake trace (bridge wake.wake_trace: the first three heard words, the stage that decided,
// the two best agents). Logged at once for a clip that starts "hey"-like; any other miss is
// held in memory only, and logged only if he switches agent by hand within WAKE_TRACE_HOLD_MS
// (a "Hey X" the transcriber turned into something else, then a tap on X).
export const WAKE_TRACE_HOLD_MS = 20000;
export const WAKE_TRACE_SWITCH_BY = new Set(["row", "chip", "button", "swipe"]);

/** "log" (a hey-like clip, or no words at all), "hold" (a miss: keep until a switch by hand or
 * the hold lapses), or null (a match, or no trace). */
export function wakeTraceDue(trace, matched = false) {
  if (!trace || typeof trace !== "object") return null;
  if (trace.heyish) return "log";
  return matched ? null : "hold";
}

/** The held miss to log for a switch by hand now, or null. held: {trace, at}. */
export function wakeTraceOnSwitch(held, by, now = Date.now(), holdMs = WAKE_TRACE_HOLD_MS) {
  if (!held || !WAKE_TRACE_SWITCH_BY.has(by) || now - held.at > holdMs || now < held.at) return null;
  return { ...held.trace, after: "switch", by, afterMs: now - held.at };
}

/** Hands-free: is this utterance's detector evidence good enough to honour a wake phrase in
 * it? The standby gate without the length cap (a wake may open a long message).
 * No stats (typed, hold) is not hands-free. {ok, why}. */
export function handsFreeWakeGate(stats, cfg = WAKE_CONFIG, minMarginDb = 10) {
  if (!stats) return { ok: false, why: "nostats" };
  return wakeGate({ ...stats, speechMs: Math.min(stats.speechMs ?? 0, cfg.maxSpeechMs) }, cfg, minMarginDb);
}

const lc = (s) => String(s || "").trim();

/** The session that is "the operator": aliased operator, named Agent Operator, or in
 * ~/.agentoperator/operator. */
export function isOperator(s) {
  if (!s) return false;
  if ((s.aliases || []).some((a) => String(a).toLowerCase() === "operator")) return true;
  if (/^agent operator$/i.test(lc(s.name))) return true;
  return /\/\.agentoperator\/operator\/?$/.test(s.cwd || "");
}

/**
 * Who can be woken: [{id, names, label, machine}] from the roster. Reachable sessions
 * only (attachable, live or relayed, not scratch), "operator" first, then this Mac's,
 * then the most recent, so a tie on the bridge goes to the likelier one.
 */
export function wakeTargets(sessions = [], { localMachine = null } = {}) {
  const usable = sessions.filter((s) => s && s.attachable === true && (s.live || s.mode === "relay") && !s.scratch);
  const when = (s) => (typeof s.last_active === "number" ? s.last_active : Date.parse(s.last_active || "") || 0);
  const rank = (s) => [isOperator(s) ? 0 : 1, localMachine && s.machine && s.machine !== localMachine ? 1 : 0, -when(s)];
  usable.sort((a, b) => {
    const ra = rank(a);
    const rb = rank(b);
    for (let i = 0; i < ra.length; i++) if (ra[i] !== rb[i]) return ra[i] - rb[i];
    return 0;
  });
  const out = [];
  for (const s of usable) {
    const folder = (s.cwd || "").split("/").filter(Boolean).pop();
    const names = [...new Set([s.name, ...(s.nicknames || s.alternates || []), ...(s.aliases || []), folder].map(lc).filter((n) => n.length >= 3))];
    if (isOperator(s)) names.unshift("operator");
    if (!names.length) continue;
    out.push({ id: s.session_id, names: [...new Set(names)], label: isOperator(s) ? "Operator" : lc(s.name) || names[0], machine: s.machine || null });
  }
  return out;
}

/** The wake words (the bridge's WAKE_WORDS, bridge/app/wake.py, matches them; its test
 * test_wake_words_match_the_page reads this line as JSON and fails if the two differ, so keep
 * it one line of JSON). quiet: the message is sent confirm only (its reply shown, not spoken),
 * a soft cue instead of the wake tone and greeting, and the agent says RECEIVED_LINE in its own
 * voice once it is delivered. brief (the owner, 2026-12-03: [the owner's words, omitted]
 ): the message carries BRIEF_NOTE (the bridge adds it), its own cue (palette.js
 * "brief"), no greeting, and the agent's one-line answer is spoken (only its first sentence).
 * "Quickly" is the same as "Briefly" (the owner, 2026-12-08: [the owner's words, omitted]
 ). Neither quiet nor brief switches him to that agent (wakeSwitches). Only the first word of an
 * utterance wakes. */
export const WAKE_WORDS = {"hey": {"quiet": false}, "quietly": {"quiet": true}, "silently": {"quiet": true}, "briefly": {"brief": true}, "quickly": {"brief": true}};
/** Switch-only wake phrases (the owner, 2026-12-09: [the owner's words, omitted]
 ; [the owner's words, omitted]). "Go to FitBot" or
 * "Show FitBot" as the whole utterance switches to that agent and does nothing else: the switch
 * sound, no message, no greeting, no listening turn (app.js gotoWake). Matched on the bridge
 * (wake.py GOTO_WORDS, whose keys test_goto_words_match_the_page checks against this line: keep it
 * one line of JSON); a match carries {via: "goto", goto: true, word}. */
export const GOTO_WORDS = ["go to", "show"];
export const RECEIVED_LINE = "Received.";
/** The line the bridge puts after his words for a "Briefly" message (bridge/app/brief.py
 * BRIEF_NOTE; test_brief.py checks the two match). The page strips it from his bubbles
 * (receipts.js stripBridgeNote). */
export const BRIEF_NOTE = "[One line: answer in one short spoken sentence, a confirmation or a single quick answer, nothing else.]";

const cap = (w) => w[0].toUpperCase() + w.slice(1);

/** The quiet wake words, capitalised, for Settings: ["Quietly", "Silently"]. */
export function quietWakeWords(words = WAKE_WORDS) {
  return Object.entries(words).filter(([, v]) => v.quiet).map(([w]) => cap(w));
}

/** The one-liner wake words, capitalised, for Settings: ["Briefly", "Quickly"]. */
export function briefWakeWords(words = WAKE_WORDS) {
  return Object.entries(words).filter(([, v]) => v.brief).map(([w]) => cap(w));
}

/** The switch-only phrases, capitalised, for Settings: ["Go to", "Show"]. */
export function gotoWakeWords(words = GOTO_WORDS) {
  return words.map(cap);
}

/** What kind of wake a match (or an open message) is: "goto", "brief", "quiet" or "hey". */
export function wakeKind(m) {
  if (m?.goto) return "goto";
  if (m?.brief) return "brief";
  if (m?.quiet) return "quiet";
  return "hey";
}

/** Does this wake switch him to the agent it names? "Hey <name>" and "Go to / Show <name>" do.
 * "Quietly", "Silently" and "Briefly" send to that agent and leave him where he was (the owner,
 * 2026-12-03, asked 'Should [the owner's words, omitted] and [the owner's words, omitted] both send without switching you over?': [the owner's words, omitted]). */
export function wakeSwitches(m) {
  const k = wakeKind(m);
  return k === "hey" || k === "goto";
}

/** Does this wake only switch (no message, no listening turn, no greeting)? "Go to / Show <name>". */
export function wakeOnlySwitches(m) {
  return wakeKind(m) === "goto";
}

/** "Go to FitBot" / "Show FitBot" as the whole utterance, against the agents' names (a page
 * side check of the bridge's match, for the echo filter: isControlPhrase). Leading filler and
 * trailing politeness allowed; a leave phrase ("go to standby") never. {word, name} or null. */
export function gotoPhrase(text, names = []) {
  const toks = [...String(text || "").matchAll(/[A-Za-z0-9’']+/g)].map((m) => m[0].toLowerCase().replace(/[’']/g, ""));
  let i = 0;
  while (i < 2 && i < toks.length - 1 && GOTO_LEAD.has(toks[i])) i++; // the bridge's LEAD_FILLER (wake.py)
  let word = null;
  for (const w of GOTO_WORDS) {
    const ws = w.split(" ");
    if (ws.every((x, k) => toks[i + k] === x)) {
      word = w;
      i += ws.length;
      break;
    }
  }
  if (!word && toks[i] === "goto") [word, i] = ["go to", i + 1];
  if (!word) return null;
  let end = toks.length;
  while (end > i && GOTO_TRAIL.has(toks[end - 1])) end--;
  const said = toks.slice(i, end);
  if (!said.length || said.length > 4) return null;
  const q = said.join("");
  if (q === "standby") return null;
  for (const n of names) {
    const t = squashed(n);
    if (t && closeness(q, t) >= 0.8) return { word, name: n };
  }
  return null;
}
/** 1 - edit distance / the longer length: the whole of both, no prefix credit ("healthbotthelogs"
 * is not FitBot). */
function closeness(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return 1 - prev[b.length] / Math.max(a.length, b.length, 1);
}
const GOTO_LEAD = new Set(["um", "uh", "er", "erm", "uhm", "so", "well", "alright", "and"]);
const GOTO_TRAIL = new Set(["please", "um", "uh", "er", "now", "thanks", "thank", "you", "okay", "ok"]);

/** The flash when a wake opens a message: "Listening for X", "Quietly to X", "Briefly to X"
 * ("Quickly X" flashes "Briefly to X" too: the flash is by kind, not by word). */
export function wakeFlash(kind, name) {
  if (kind === "brief") return `Briefly to ${name}`;
  if (kind === "quiet") return `Quietly to ${name}`;
  return `Listening for ${name}`;
}

/** The open message's draft line. Before any words: "Brief message to FitBot...". With words
 * for an agent that is not the one on screen (aside), labelled with it: "To FitBot: two eggs". */
export function draftText({ kind = "wake", wake = "hey", name = "", words = "", aside = false } = {}) {
  if (words) return aside ? `To ${name}: ${words}` : words;
  const what = kind === "followup" ? "Follow-up" : wake === "brief" ? "Brief message" : wake === "quiet" ? "Quiet message" : "Message";
  return `${what} to ${name}...`;
}

/** A brief message's reply: is this sentence spoken? Only the first one of the turn (first: the
 * index of the first sentence seen, null before any); the rest are shown, not spoken. */
export function briefSpeaks(first, index) {
  return first == null || index == null || index === first;
}

/** A wake match with no name ("Quietly, check the logs": id null) is for the session on
 * screen, as a bare hold is; null when there is none. A match with a name is returned as is. */
export function addressWake(m, { activeId = null, activeName = "" } = {}) {
  if (!m) return null;
  if (m.id) return m;
  if (!(m.quiet || m.brief) || !activeId) return null;
  return { ...m, id: activeId, name: activeName || m.name || "", onScreen: true };
}

/** "Hey Operator", "Hey FitBot", ... for Settings (read-only). */
export function wakePhrases(targets = []) {
  const seen = new Set();
  const out = [];
  for (const t of targets) {
    const p = `Hey ${t.label}`;
    if (seen.has(p.toLowerCase())) continue;
    seen.add(p.toLowerCase());
    out.push(p);
  }
  return out;
}

/** Words for Apple's recognizer to expect (its contextual strings, phonestt.js): "Hey <name>"
 * for every target first, then "Briefly <name>" for every target, then every name. On Nov 12
 * it wrote "Hey FitBot" as "Our FitBot" and "I help but": with the names alone it hears
 * the name and loses the "hey". (phonestt.js contextWords keeps the first 100.) */
export function wakeContext(targets = []) {
  const said = (w) => targets.map((t) => (t.label ? `${w} ${t.label}` : "")).filter(Boolean);
  return [...said("Hey"), ...said("Briefly"), ...targets.flatMap((t) => [t.label, ...(t.names || [])])];
}

function norm(s) {
  return String(s || "").toLowerCase().replace(/[’']/g, "'").replace(/[^a-z0-9' ]+/g, " ").replace(/\s+/g, " ").trim();
}

/** Parse the Settings field "send it, over, that's all" -> ["send it", "over", "that's all"]. */
export function parsePhraseList(s) {
  return [...new Set(String(s || "").split(/[,;\n]/).map(norm).filter(Boolean))];
}

/**
 * The end of a dictation chunk: {body, ended}. "...and the tests, send it." ->
 * {body: "...and the tests", ended: true}. Only at the very end of what was said.
 */
export function stripEndPhrase(text, phrases = WAKE_CONFIG.defaultEndPhrases) {
  const raw = String(text || "").trim();
  const n = norm(raw);
  for (const p of [...phrases].map(norm).filter(Boolean).sort((a, b) => b.length - a.length)) {
    if (n === p || n.endsWith(" " + p)) {
      // Cut the same number of words off the original text, keeping its punctuation.
      const words = p.split(" ").length;
      const toks = [...raw.matchAll(/[A-Za-z0-9’']+/g)];
      const cutAt = toks.length >= words ? toks[toks.length - words].index : 0;
      const body = raw.slice(0, cutAt).replace(/[\s,;:\-]+$/g, "").trim();
      return { body, ended: true };
    }
  }
  return { body: raw, ended: false };
}

// An end phrase ends the clip early (2026-11-11): the detector waits its whole pause (2.5 s)
// before a clip ends, and only then was "send it" seen. Now, once he has been quiet for
// END_PROBE_MS, the clip so far is transcribed; if it ends with an end phrase, the clip is
// ended once the quiet has lasted endPhraseWait() (the phrase must end the utterance: speech
// before then means it was mid-sentence, "it's over there", and the clip goes on).
export const END_PROBE_MS = 600;
export const END_SURE_MS = 800; // "send it", "end message": quiet this long after it ends the clip
export const END_UNSURE_MS = 1300; // one word ("over"), or the start of a longer phrase ("that's all" for now)

/** How long the quiet after `text` must last before its end phrase ends the clip, or null
 * when it does not end with one. */
export function endPhraseWait(text, { endPhrases = WAKE_CONFIG.defaultEndPhrases, leavePhrases = WAKE_CONFIG.defaultLeavePhrases } = {}) {
  const n = norm(text);
  const hit = [...endPhrases].map(norm).filter(Boolean).sort((a, b) => b.length - a.length).find((p) => n === p || n.endsWith(" " + p));
  if (!hit) return null;
  const longer = [...endPhrases, ...leavePhrases].map(norm).some((p) => p !== hit && p.startsWith(hit + " "));
  return hit.split(" ").length < 2 || longer ? END_UNSURE_MS : END_SURE_MS;
}

/** "cancel that", "never mind", "scratch that" (alone or at the end): drop the message. */
export function isCancelPhrase(text) {
  const n = norm(text);
  return /(?:^|\s)(?:cancel that|cancel the message|cancel it|never ?mind|scratch that|forget it)$/.test(n) || n === "cancel";
}

/** The answer to "Send or cancel?": "send" | "cancel" | null (anything else is more
 * of the message). */
export function sendOrCancel(text) {
  const n = norm(text);
  if (/^(?:yes|yeah|yep|send|send it|send that|please send|go ahead|yes send it?)$/.test(n)) return "send";
  if (/^(?:no|nope|cancel|cancel it|cancel that|never ?mind|don't send|do not send|scratch that|forget it)$/.test(n)) return "cancel";
  return null;
}

/** One message from the dictated chunks, in the order they were said. */
export function joinParts(parts) {
  return [...parts].sort((a, b) => a.seq - b.seq).map((p) => lc(p.text)).filter(Boolean).join(" ").replace(/\s+([,.!?])/g, "$1");
}

/** Same target woken twice within dedupeMs (two overlapping clips of one wake): one wake. */
export class WakeDedupe {
  constructor(ms = WAKE_CONFIG.dedupeMs) {
    this.ms = ms;
    this.last = null;
  }
  accept(id, now = Date.now()) {
    if (this.last && this.last.id === id && now - this.last.t < this.ms) return false;
    this.last = { id, t: now };
    return true;
  }
}

const squashed = (s) => norm(s).replace(/[' ]/g, "");
const FILLER = new Set(["ok", "okay", "so", "please", "now", "um", "uh", "er", "alright", "well", "and", "hey", "yeah", "just"]);
const FILLER_PAIRS = ["can we", "could we", "shall we", "i want to", "i'd like to", "id like to", "we can", "time to"];

/** Leading filler ("ok so", "can we") as a count of word tokens. */
function fillerLength(words) {
  let i = 0;
  for (;;) {
    if (i < words.length && FILLER.has(words[i])) {
      i++;
      continue;
    }
    const pair = FILLER_PAIRS.find((p) => p.split(" ").every((w, k) => words[i + k] === w.replace("'", "")));
    if (pair) {
      i += pair.split(" ").length;
      continue;
    }
    return i;
  }
}

/**
 * The words after a wake phrase: a conversation opener first? {after} with what followed
 * the opener ([the owner's words, omitted] -> {after: [the owner's words, omitted]}), else null.
 * Fuzzy (edit distance on the squashed words), filler tolerated ([the owner's words, omitted]).
 */
export function parseOpener(rest, openers = WAKE_CONFIG.openers) {
  const raw = String(rest || "");
  const toks = [...raw.matchAll(/[A-Za-z0-9\u2019']+/g)];
  const words = toks.map((m) => m[0].toLowerCase().replace(/[\u2019']/g, ""));
  const i = fillerLength(words);
  let best = null;
  for (const o of openers) {
    const target = squashed(o);
    for (let k = 1; k <= 5 && i + k <= words.length; k++) {
      const sc = similarity(words.slice(i, i + k).join(""), target);
      if (sc >= 0.8 && (!best || sc > best.sc + 1e-9)) best = { sc, end: i + k };
    }
  }
  if (!best) return null;
  const after = raw.slice(toks[best.end - 1].index + toks[best.end - 1][0].length).replace(/^[\s,.;:!?-]+/, "").trim();
  return { after: after.replace(/^(?:(?:and|please|so|then|now)\b[\s,.;:!?-]*)+/i, "").trim() };
}

/** Is the whole utterance a "leave the conversation" phrase ("standby", "go to standby",
 * "ok, that's all for now")? */
export function isLeavePhrase(text, phrases = WAKE_CONFIG.defaultLeavePhrases) {
  const words = norm(text).replace(/'/g, "").split(" ").filter(Boolean);
  let i = fillerLength(words);
  if (words[i] === "go" || words[i] === "back") i += words[i + 1] === "to" ? 2 : 1;
  const q = words.slice(i).join("");
  if (!q) return false;
  return phrases.some((p) => {
    const t = squashed(p);
    return t && similarity(q, t) >= (t.length <= 8 ? 0.9 : 0.85) && Math.abs(q.length - t.length) <= 3;
  });
}

/** A leave phrase as the final words of what was said: {body, ended}. The whole utterance
 * may be a fuzzy one ("go to standby", "ok, that's all for now"); otherwise only an exact
 * phrase at the very end counts ("check the logs, that's all for now"), and the same words
 * mid-sentence are ordinary text. */
export function stripLeavePhrase(text, phrases = WAKE_CONFIG.defaultLeavePhrases) {
  if (isLeavePhrase(text, phrases)) return { body: "", ended: true };
  return stripEndPhrase(text, phrases);
}

/**
 * True when a final transcript is one of the app's own control phrases (a "Hey Command"
 * command, end phrases, leave phrases, cancel phrases, send/cancel answers). The echo
 * filter must never drop these: the app often speaks a hint just before the user says
 * the command. Pass the live (Settings) end and leave lists; defaults are used otherwise.
 * wakeNames: the agents' names, for "Go to <agent>" / "Show <agent>" (gotoPhrase).
 */
export function isControlPhrase(text, { endPhrases = WAKE_CONFIG.defaultEndPhrases, leavePhrases = WAKE_CONFIG.defaultLeavePhrases, commandWake = DEFAULT_COMMAND_WAKE, wakeNames = [] } = {}) {
  if (!String(text || "").trim()) return false;
  if (commandWakeRest(text, commandWake) !== null) return true; // "Hey Command, ..." (commands.js)
  if (gotoPhrase(text, wakeNames)) return true; // "Go to FitBot", "Show FitBot"
  if (isCancelPhrase(text) || endsWithCancel(text) || sendOrCancel(text)) return true;
  if (stripEndPhrase(text, endPhrases).ended) return true;
  if (isLeavePhrase(text, leavePhrases)) return true;
  return false;
}

// No one's real name: the app ships to other people. "Hey, there." until the user types a name in Settings.
export const DEFAULT_USER_NAME = "there";
export const DEFAULT_GREETING = "Hey, {name}.";

/** What was said after a wake phrase once leading filler ("um", "ok so") is dropped.
 * "" means nothing was said: a bare wake, answered with the session's greeting. */
export function wakePayload(rest) {
  const raw = String(rest || "");
  const toks = [...raw.matchAll(/[A-Za-z0-9\u2019']+/g)];
  const words = toks.map((m) => m[0].toLowerCase().replace(/[\u2019']/g, ""));
  const i = fillerLength(words);
  if (i >= toks.length) return "";
  return raw.slice(toks[i].index).trim();
}

// "Hey X" and then a pause: the agent says its name (or its greeting). "Hey X" and he keeps
// talking: nothing is said, the wake tone alone confirms the switch (the owner, 2026-11-12: [the owner's words, omitted]
// ). Decided from what he does, not
// guessed: speech after the name within the pause means he is talking.
// The pause (setting wakeNamePauseSec) defaults to 1.0 s: the time the app already takes as the
// end of a wake phrase (standbyRedemptionMs), above a comma pause, and well under the 3 s he
// waited before talking after a bare "Hey X" in his client.log (2026-11-12).
export const WAKE_PAUSE = { defaultSec: 1.0, minSec: 0.5, maxSec: 2.5, talkMs: 250 };
// talkMs: detector-voiced speech after the name that counts as talking (longer than the wake
// tone, so the tone leaking into the mic can never pass for him).

export function clampWakePause(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return WAKE_PAUSE.defaultSec;
  return Math.round(Math.min(WAKE_PAUSE.maxSec, Math.max(WAKE_PAUSE.minSec, n)) * 10) / 10;
}

/** After a bare wake: "talking" (no name said), "announce" (he paused) or "wait" (ask again).
 * nameEndAt: when the name ended (ms); voicedMs: his voiced speech since then; words: words after
 * the name are already heard; speaking: the detector has a clip open that began after the name
 * (not yet long enough to call: never announce over it). */
export function wakeAnnounce({ now, nameEndAt, voicedMs = 0, words = false, speaking = false, pauseMs = WAKE_PAUSE.defaultSec * 1000, talkMs = WAKE_PAUSE.talkMs } = {}) {
  if (words || voicedMs >= talkMs) return "talking";
  if (speaking) return "wait";
  return now - nameEndAt >= pauseMs ? "announce" : "wait";
}

/** Voiced detector frames of the last seconds, by time: how much he spoke since a moment. */
export class VoicedLog {
  constructor(keepMs = 15000) {
    this.keepMs = keepMs;
    this.items = []; // [t, ms]
  }

  add(t, ms) {
    this.items.push([t, ms]);
    while (this.items.length && this.items[0][0] < t - this.keepMs) this.items.shift();
  }

  msSince(t) {
    let n = 0;
    for (let i = this.items.length - 1; i >= 0 && this.items[i][0] > t; i--) n += this.items[i][1];
    return n;
  }
}

/** The line a session says when woken with nothing after its name (its own, else the default). */
export function greetingFor(session, name = DEFAULT_USER_NAME) {
  const g = String(session?.greeting ?? "").trim() || DEFAULT_GREETING;
  return g.replace(/\{name\}/gi, String(name || "").trim() || DEFAULT_USER_NAME);
}

/**
 * The safety net for a spoken utterance that did not wake (bridge: wake null). Never lets a
 * failed wake ("high coin butter", "Hey, Bob.") reach the session as a message.
 *   near: the bridge's near miss {text, prefix, candidates: [{id, name, score}], best}
 *   gated: a real wake match the hands-free detector gate turned down (maybe talk-back echo):
 *     a bare one is asked about, never acted on; one with a message after it stays text.
 *   reachable: Set of target ids that can still be woken (others are not offered).
 * Returns {action: "send"} (an ordinary message), {action: "wake", target, fuzzy: true}
 * (exactly one plausible target), {action: "ask", options} (two or more, or a gated wake:
 * "Did you mean ...?") or {action: "drop", options: []} (a "hey ..." with no name close).
 */
export function wakeSafetyNet({ near = null, gated = null } = {}, { reachable = null } = {}) {
  const ok = (c) => c && c.id && (!reachable || reachable.has(c.id));
  if (gated && ok(gated) && !wakePayload(gated.rest || "")) {
    return { action: "ask", options: [{ id: gated.id, name: gated.name, score: gated.score }], why: "gate" };
  }
  if (!near) return { action: "send" };
  const opts = (near.candidates || []).filter(ok);
  if (opts.length === 1) return { action: "wake", target: opts[0], fuzzy: true, why: "near" };
  if (opts.length > 1) return { action: "ask", options: opts.slice(0, 3), why: "close" };
  if (near.prefix) return { action: "drop", options: [], why: "hey" };
  return { action: "send" }; // every near target is gone: an ordinary message
}

/** "Did you mean FitBot or CoinBot?" for the chip. */
export function didYouMean(options = []) {
  const names = options.map((o) => o.name).filter(Boolean);
  if (!names.length) return "";
  if (names.length === 1) return `Did you mean ${names[0]}?`;
  return `Did you mean ${names.slice(0, -1).join(", ")} or ${names[names.length - 1]}?`;
}

/**
 * What to do with the bridge's relay match ("tell FitBot the build failed"):
 *   {action: "pass"}            not a relay (or the target is gone): an ordinary message
 *   {action: "send-active"}     the target is the current session: send the note normally
 *   {action: "relay", target, note}  send the note to that session, no switch
 *   {action: "ask-name", options}    two plausible targets: "Did you mean ...?", nothing sent
 *   {action: "ask-note", target}     no note: "Tell X what?" and open a dictation window
 */
export function relayDecision(relay, { activeId = null, reachable = null } = {}) {
  if (!relay) return { action: "pass" };
  const ok = (c) => c && c.id && (!reachable || reachable.has(c.id));
  if (!relay.id) {
    const options = (relay.ambiguous || []).filter(ok);
    if (options.length > 1) return { action: "ask-name", options };
    if (options.length === 1) return relayDecision({ ...relay, id: options[0].id, name: options[0].name, ambiguous: [] }, { activeId, reachable });
    return { action: "pass" };
  }
  if (!ok({ id: relay.id })) return { action: "pass" };
  const target = { id: relay.id, name: relay.name };
  if (relay.need_note || !String(relay.note || "").trim()) return { action: "ask-note", target };
  const note = String(relay.note).trim();
  if (relay.id === activeId) return { action: "send-active", target, note };
  return { action: "relay", target, note };
}

/** The text the target receives: the owner's words verbatim behind a context prefix. */
export function relayText(note, fromName, now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  const when = `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())} ${p(now.getHours())}:${p(now.getMinutes())}`;
  const from = String(fromName || "").trim();
  return `[relayed by voice${from ? ` from the ${from} session` : ""}, ${when}] ${String(note || "").trim()}`;
}

export const relayAck = (name) => `Sent to ${name}.`;
export const relayAsk = (name) => `Tell ${name} what?`;
