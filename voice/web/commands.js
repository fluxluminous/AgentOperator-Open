// commands.js: client-side voice commands ("switch to <name>", "talk to <name>").
// Pure functions, testable in node.
import { parseRedirect } from "./wrongagent.js";

const NUMBER_WORDS = {
  zero: "0", one: "1", two: "2", to: "2", too: "2", three: "3", four: "4", for: "4",
  five: "5", six: "6", seven: "7", eight: "8", nine: "9", ten: "10",
};

/** Lowercase, map number words to digits, drop everything but letters and digits. */
export function squash(s) {
  return String(s || "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((w) => NUMBER_WORDS[w] ?? w)
    .join("");
}

/** Same as squash but leaves number words alone (for names that spell numbers). */
function squashLiteral(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/**
 * The command wake word (the owner 2026-11-22)
 * Only a message that starts with it is parsed as a command
 * (switch, tell, voice and speed, driving mode, ...); every other message goes to the agent
 * verbatim. The live value is the global setting commandWake (bridge settings.py); this is
 * its default. The bridge mirrors the matcher (wake.py command_wake_rest).
 */
export const DEFAULT_COMMAND_WAKE = "Hey Command";

// How each wake word may come back from a transcriber. Only the words of the wake phrase
// itself are tolerated; nothing else is fuzzy-matched. Keep in step with wake.py.
const WAKE_WORD_VARIANTS = {
  hey: ["hey", "hay", "hei", "hi"], // not "a": "a command to run X" is ordinary speech
  command: ["command", "commands", "comand"],
};

/**
 * The words after the command wake word, or null when the text does not start with it.
 * "Hey Command, mute" -> "mute"; "Hey, command." -> ""; "hey commander" -> null;
 * -> null. Case and punctuation around the words do not matter.
 */
export function commandWakeRest(text, wake = DEFAULT_COMMAND_WAKE) {
  const words = String(wake || "").trim().toLowerCase().split(/[^a-z0-9']+/).filter(Boolean);
  const phrase = words.length ? words : DEFAULT_COMMAND_WAKE.toLowerCase().split(" ");
  const esc = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const alt = (w) => `(?:${(WAKE_WORD_VARIANTS[w] || [w]).map(esc).join("|")})`;
  const re = new RegExp(`^[\\s,.!?;:-]*${phrase.map(alt).join("[\\s,.!?;:-]+")}(?=$|[\\s,.!?;:-])`, "i");
  const s = String(text || "");
  const m = s.match(re);
  if (!m) return null;
  return s.slice(m[0].length).replace(/^[\s,.!?;:-]+/, "").trim();
}

/**
 * A message as the app reads it: null (no command wake word: a message for the agent, word
 * for word) or {rest, voice, switchTo}: the words after the wake word, the voice command they
 * make (parseVoiceCommand) and the switch target they name (parseSwitchCommand); both null is
 * "didn't catch a command". "tell X ..." is matched on the bridge (wake.py match_relay).
 */
export function parseCommand(text, wake = DEFAULT_COMMAND_WAKE) {
  const rest = commandWakeRest(text, wake);
  if (rest === null) return null;
  return { rest, voice: rest ? parseVoiceCommand(rest) : null, switchTo: rest ? parseSwitchCommand(rest) : null };
}

/**
 * If the utterance is a switch command, return the spoken target name, else null.
 * Accepts "switch to X", "talk to X", "switch over to X", "change to X", with optional
 * leading "ok"/"hey"/"please" and trailing punctuation.
 */
export function parseSwitchCommand(text) {
  const t = String(text || "").trim();
  const filler = "(?:(?:ok(?:ay)?|hey|please|now|just|can you|could you)[,\\s]+)*";
  const m =
    t.match(new RegExp(`^${filler}(?:switch|talk|change|go|connect(?:\\s+me)?|take\\s+me|put\\s+me|get\\s+me)(?:\\s+(?:over|back))?\\s+(?:to|with|through)\\s+(.+?)[\\s.!?,]*$`, "i")) ||
    t.match(new RegExp(`^${filler}(?:go\\s+)?back\\s+to\\s+(.+?)[\\s.!?,]*$`, "i")) ||
    t.match(new RegExp(`^${filler}put\\s+(.+?)\\s+on\\s+the\\s+(?:line|phone)[\\s.!?,]*$`, "i")) ||
    t.match(new RegExp(`^${filler}get\\s+me\\s+(?!to\\b)(.+?)[\\s.!?,]*$`, "i"));
  if (!m) return null;
  const target = m[1].replace(/^(?:(?:the|my)\s+)?/i, "").replace(/\s+(?:session|bot session|please|for me|now)$/i, "").trim();
  return target || null;
}

/** An unmistakable switch ("connect me to", "switch to", "back to"): a failed match is
 * reported instead of the words being sent on to the current session. */
export function isExplicitSwitch(text, target) {
  const words = String(target || "").split(/\s+/).filter(Boolean).length;
  return words <= 3 && /^(?:(?:ok(?:ay)?|hey|please|now|just|can you|could you)[,\s]+)*(?:switch|connect|back|go\s+back)\b/i.test(String(text || "").trim());
}

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length) return b.length;
  if (!b.length) return a.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = cur;
  }
  return prev[b.length];
}

export function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const longest = Math.max(a.length, b.length);
  let score = 1 - levenshtein(a, b) / longest;
  if (b.startsWith(a) || a.startsWith(b)) score = Math.max(score, 0.85);
  else if (b.includes(a) && a.length >= 3) score = Math.max(score, 0.75);
  return score;
}

/**
 * Fuzzy-match a spoken name against sessions. Candidates are the session name and
 * the last path segment of its cwd. Returns {session, score} or null under threshold.
 */
export function matchSession(spoken, sessions, threshold = 0.6) {
  const q = squash(spoken);
  const qLit = squashLiteral(spoken);
  if (!q) return null;
  let best = null;
  for (const s of sessions) {
    // name, folder, then aliases (tmux window name, persona name, Claude's own name), summary last
    const names = [s.name, (s.cwd || "").split("/").filter(Boolean).pop(), ...(s.aliases || []), s.summary];
    for (const [i, n] of names.entries()) {
      if (!n) continue;
      const weight = i === names.length - 1 ? 0.9 : 1; // summary counts a bit less
      const score = Math.max(similarity(q, squash(n)), similarity(qLit, squashLiteral(n))) * weight;
      if (!best || score > best.score) best = { session: s, score };
    }
  }
  return best && best.score >= threshold ? best : null;
}

/**
 * All sessions that plausibly match a spoken name, best first, one entry per session:
 * [{session, score}]. "fitbot on mac mini" also narrows by machine.
 */
export function matchSessions(spoken, sessions, threshold = 0.6) {
  let name = spoken;
  let pool = sessions;
  const on = String(spoken || "").match(/^(.+?)\s+on\s+(?:the\s+)?(.+)$/i);
  if (on) {
    const mq = squashLiteral(on[2]);
    const byMachine = sessions.filter((s) => [s.machine, s.machine_display].some((m) => m && similarity(mq, squashLiteral(m)) >= 0.7));
    if (byMachine.length) {
      name = on[1];
      pool = byMachine;
    }
  }
  const out = [];
  for (const s of pool) {
    const m = matchSession(name, [s], threshold);
    if (m) out.push(m);
  }
  return out.sort((a, b) => b.score - a.score);
}

/** "one"/"first"/"two"/"second" or a name, against the offered options -> index or -1. */
export function pickOption(text, options) {
  const t = String(text || "").toLowerCase().replace(/[\s.!?,]+$/g, "").replace(/^(?:the\s+|number\s+|option\s+)/, "");
  if (/^(?:one|1|first|the first one|first one)$/.test(t)) return 0;
  if (/^(?:two|2|too|to|second|the second one|second one)$/.test(t)) return 1;
  let best = -1;
  let bestScore = 0.7;
  options.forEach((o, i) => {
    const sc = Math.max(similarity(squashLiteral(t), squashLiteral(o)), 0);
    if (sc > bestScore) [best, bestScore] = [i, sc];
  });
  return best;
}

/**
 * True when a transcript looks like the mic picked up our own TTS output
 * (the text closely matches something spoken recently).
 */
export function looksLikeEcho(heard, recentSpoken) {
  const h = squashLiteral(heard);
  if (h.length < 6) return false;
  const joined = recentSpoken.map(squashLiteral).join("");
  if (h.length >= 12 && joined.includes(h)) return true;
  return recentSpoken.some((s) => {
    const t = squashLiteral(s);
    return t && 1 - levenshtein(h, t) / Math.max(h.length, t.length) >= 0.8;
  });
}

/**
 * Voice and speed commands. Returns null, or one of
 *   {kind: "speed", delta: +0.1 | -0.1}, {kind: "speed", value: 1}, {kind: "voice", name}
 * Accepts "speak faster", "talk slower", "speed up", "slow down", "normal speed",
 * "reset speed", "use voice nova", "use the nova voice", "change voice to nova",
 * "change the voice to nova", "switch voice to nova", with optional "ok"/"hey"/"please".
 */
export function parseVoiceCommand(text) {
  let t = String(text || "").trim().toLowerCase().replace(/[\s.!?,]+$/g, "");
  t = t.replace(/^(?:(?:ok(?:ay)?|hey|please|now|can you|could you)[,\s]+)+/, "").replace(/\s+please$/, "");
  // His last message to the agent it was meant for: "that was for X", "send that to X", "wrong agent"
  // (wrongagent.js, Dec 10). {kind: "redirect", name} (name null: the agent he talked to before).
  const rd = parseRedirect(t);
  if (rd) return rd;
  // Plan usage: "usage", "how much usage is left", "plan usage"
  if (/^(?:(?:how much|what(?:'s| is)(?: my)?)\s+)?(?:plan\s+)?usage(?:\s+(?:is\s+)?left)?(?:\s+do i have(?:\s+left)?)?$/.test(t) ||
      /^how much (?:of (?:my|the) plan|quota) is left$/.test(t)) {
    return { kind: "usage" };
  }
  // Roster sort: "sort by recent" (his own latest message, the list's Recent since Dec 17), "sort by manual",
  // "sort by activity" (the agents' own), "sort by attention", "sort by name", "sort by machine"
  const sortm = t.match(/^sort(?:\s+(?:the\s+)?(?:sessions|roster|list))?\s+by\s+(attention|needs attention|recent|recency|activity|manual|hand|name|names|machine|machines|computer|my latest interaction|my latest|my interaction|mine)$/);
  if (sortm) {
    const by = { attention: "attention", "needs attention": "attention", recent: "mine", recency: "mine", manual: "manual", hand: "manual",
      activity: "recent", name: "name", names: "name", machine: "machine", machines: "machine", computer: "machine",
      "my latest interaction": "mine", "my latest": "mine", "my interaction": "mine", mine: "mine" }[sortm[1]];
    return { kind: "sort", by };
  }
  // Pins: "pin sproutbot", "pin fitbot to the top", "unpin the operator" (pins.js)
  const pinm = t.match(/^(un)?pin\s+(?:the\s+)?(.+?)(?:\s+(?:to\s+the\s+top|at\s+the\s+top|on\s+top))?$/);
  if (pinm && pinm[2].split(/\s+/).length <= 3 && !/^(?:it|this|that|them|this one|that one)$/.test(pinm[2])) {
    return { kind: "pin", name: pinm[2], on: !pinm[1] };
  }
  // Replay: "say that again", "repeat that", "repeat the last sentence"
  if (/^(?:repeat|say|read)\s+(?:the\s+)?last\s+sentence(?:\s+again)?$/.test(t)) return { kind: "replay", what: "sentence" };
  if (/^(?:say\s+(?:that|it)\s+again|repeat(?:\s+that|\s+it|\s+(?:the\s+)?last\s+(?:reply|answer|message))?|read\s+(?:that|it)\s+again|come\s+again)$/.test(t)) {
    return { kind: "replay", what: "reply" };
  }
  // Hands-free on: "hands-free", "hands-free mode".
  if (/^(?:(?:go\s+(?:to|back\s+to)\s+|switch\s+to\s+|start\s+)?hands[\s-]?free(?:\s+mode)?(?:\s+on)?)$/.test(t)) return { kind: "handsfree" };
  // Back to Waiting for Hey ("standby" must not leave the app deaf):
  // "stop hands-free", "hands-free off", "standby", "go to standby".
  if (/^(?:(?:stop|end|leave|exit)\s+hands[\s-]?free(?:\s+mode)?|hands[\s-]?free\s+off|(?:go\s+(?:to|on)\s+)?stand\s*by(?:\s+mode)?)$/.test(t)) return { kind: "idle" };
  // Driving mode (driving.js): "driving mode on", "turn off driving mode", "stop driving mode".
  // It also follows the phone's motion (2026-11-29); a spoken one is a hand set (bridge driving.py).
  const drv = t.match(/^(?:(?:turn|switch|put)\s+(on|off)\s+driving\s+mode|(?:(?:turn|put)\s+)?driving\s+mode(?:\s+(on|off))?|(start|stop|end|exit|leave|enter)\s+driving\s+mode|(?:switch|go)\s+(?:in)?to\s+driving\s+mode)$/);
  if (drv) {
    const w = drv[1] || drv[2] || drv[3] || "on";
    return { kind: "driving", on: ["on", "start", "enter"].includes(w) };
  }
  // Errands (L-254, Dec 12, 2026; the owner, Dec 10):
  // "errands", "errands on", "start errands", "doing errands", "I'm doing errands", "errands mode";
  // "errands off", "end errands", "done with errands", "back from errands". The bridge keeps the run
  // (errands.py); it also ends when his phone arrives at the shop or home.
  const err = t.match(/^(?:(?:i'?m|i am|we'?re)\s+)?(?:(start|starting|begin|end|ending|stop|stopping|finish|finished|done with|back from)\s+)?(?:(?:doing|running|going on|on)\s+)?(?:an?\s+|the\s+|my\s+)?errands?(?:\s+(?:run|mode|day))?(?:\s+(on|off|done|over))?$/);
  if (err) {
    const w = err[1] || "";
    const off = /^(?:end|ending|stop|stopping|finish|finished|done with|back from)$/.test(w) || ["off", "done", "over"].includes(err[2] || "");
    return { kind: "errands", on: !off };
  }
  // "voice off", "turn the voice off", "mic off", "turn the mic off": mute (Mic off is retired, 2026-11-19)
  if (/^(?:turn\s+)?(?:the\s+)?(?:voice|mic|microphone)\s+off$/.test(t)) return { kind: "micoff" };
  // Talk-back mute: "mute", "unmute", "mute talk back", "unmute the talkback"
  const mute = t.match(/^(un)?mute(?:\s+(?:the\s+)?(?:talk[\s-]?back|voice|speech))?$/);
  if (mute) return { kind: "mute", on: !mute[1] };
  // Send pause: "wait longer", "wait less", "set pause to 3 seconds", "set the pause to 2.5"
  if (/^wait\s+(?:a\s+(?:bit|little)\s+)?longer$/.test(t)) return { kind: "pause", delta: 0.5 };
  if (/^wait\s+(?:a\s+(?:bit|little)\s+)?(?:less|shorter)$/.test(t)) return { kind: "pause", delta: -0.5 };
  const p = t.match(/^set\s+(?:the\s+)?pause\s+(?:to\s+)?([a-z0-9.\s]+?)(?:\s+seconds?)?$/);
  if (p) {
    const value = spokenNumber(p[1]);
    if (value !== null) return { kind: "pause", value };
  }
  if (/^(?:(?:speak|talk|go|read)\s+(?:a\s+(?:bit|little)\s+)?(?:faster|quicker)|speed\s+(?:it\s+)?up)$/.test(t)) {
    return { kind: "speed", delta: 0.1 };
  }
  if (/^(?:(?:speak|talk|go|read)\s+(?:a\s+(?:bit|little)\s+)?slower|slow\s+(?:it\s+)?down)$/.test(t)) {
    return { kind: "speed", delta: -0.1 };
  }
  if (/^(?:(?:use\s+|go\s+back\s+to\s+|back\s+to\s+)?normal\s+(?:speed|pace)|reset\s+(?:the\s+)?speed)$/.test(t)) {
    return { kind: "speed", value: 1 };
  }
  const m =
    t.match(/^(?:use|try)\s+(?:the\s+)?voice\s+(.+)$/) ||
    t.match(/^(?:use|try)\s+(?:the\s+)?(.+?)\s+voice$/) ||
    t.match(/^(?:change|switch|set)\s+(?:the\s+|your\s+)?voice\s+to\s+(.+)$/);
  if (m) {
    const name = m[1].replace(/^(?:the\s+)/, "").replace(/\s+voice$/, "").trim();
    // Voice names are one to three words; anything longer is an ordinary sentence.
    return name && name.split(/\s+/).length <= 3 ? { kind: "voice", name } : null;
  }
  return null;
}

const SMALL = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

/** "3", "2.5", "three", "two and a half", "two point five" -> number, else null. */
export function spokenNumber(s) {
  const t = String(s || "").trim().toLowerCase();
  if (/^\d+(?:\.\d+)?$/.test(t)) return Number(t);
  let m = t.match(/^([a-z]+)(?:\s+and\s+a\s+half)?$/);
  if (m && SMALL[m[1]] !== undefined) return SMALL[m[1]] + (t.includes("half") ? 0.5 : 0);
  m = t.match(/^([a-z]+)\s+point\s+([a-z]+|\d)$/);
  if (m && SMALL[m[1]] !== undefined) {
    const d = /^\d$/.test(m[2]) ? Number(m[2]) : m[2] === "zero" ? 0 : SMALL[m[2]];
    if (d !== undefined && d < 10) return SMALL[m[1]] + d / 10;
  }
  if (t === "a half" || t === "half") return 0.5;
  return null;
}

/**
 * "...cancel that", "never mind, cancel", "scratch that" at the END of an utterance
 * drop the whole utterance. Returns true if the utterance should be discarded.
 */
export function endsWithCancel(text) {
  const t = String(text || "").trim().toLowerCase().replace(/[\s.!?,]+$/g, "");
  return /(?:^|[\s,.;:!?-])(?:cancel that|never\s?mind,?\s+cancel(?: that| it)?|scratch that|never\s?mind,?\s+scratch that)$/.test(t);
}

/** Fuzzy-match a spoken voice name ("nova", "british george") to a Kokoro voice id. */
export function matchVoice(spoken, voiceIds, threshold = 0.6) {
  const q = squashLiteral(spoken);
  if (!q) return null;
  let best = null;
  for (const id of voiceIds) {
    const parts = id.split("_");
    const bare = squashLiteral(parts.slice(1).join(" ") || id);
    const score = Math.max(similarity(q, bare), similarity(q, squashLiteral(id)));
    if (!best || score > best.score) best = { id, score };
  }
  return best && best.score >= threshold ? best.id : null;
}

/** "af_nova" -> "Nova" */
export function voiceLabel(id) {
  if (String(id || "").startsWith("my:")) return id.slice(3).replace(/-/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
  const bare = String(id || "").includes("_") ? id.split("_").slice(1).join(" ") : String(id || "");
  return bare.replace(/\b\w/g, (c) => c.toUpperCase());
}

