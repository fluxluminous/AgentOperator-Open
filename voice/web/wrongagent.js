// wrongagent.js: his last message went to the wrong agent; move it to the one it was meant for (pure;
// app.js draws the control and sends, node tested).
//
// The owner, Dec 10, 2026, about 3:30 PM: [the owner's words, omitted]
//
// ([the owner's words, omitted] went to CoinBot as his
// answer to its L-87, meant for The Surveyor.)
//
// Two ways, in and out of a round:
//   - the sent chip ("“...” Sent to X") has a "Wrong agent" button: it offers the agent he talked to
//     before first (one tap), then "Other" lists the rest;
//   - "Hey Command, that was for <agent>" (also "send that to <agent>", "move that to <agent>",
//     "wrong agent" alone for the previous agent). Only after the command wake word, like every
//     command: plain words are never read as a command (commands.js).
// Moving sends his exact words to the right agent with one agent-only line (movedText) and tells the
// wrong one in a short visible note to stop and not act on it (disregardText). Nothing the wrong agent
// already did is undone: it may have replied, started work, or noted a loop; the note asks it to stop
// and, for a loop opening it took as answered, to ask it again.

export const WRONG_AGENT_LABEL = "Wrong agent";
export const OTHER_LABEL = "Other";
export const VOICE_MAX_AGE_MS = 30 * 60 * 1000; // "that was for X" moves a send at most this old
export const QUOTE_MAX = 80; // his words quoted in the note to the wrong agent

/** "2:20 PM": his times are 12-hour. */
export function clock(at) {
  const d = new Date(at);
  if (!Number.isFinite(d.getTime())) return "";
  const h = d.getHours();
  return `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

const clip = (s, n) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  if (t.length <= n) return t;
  const cut = t.slice(0, n - 1);
  const sp = cut.lastIndexOf(" ");
  return `${(sp > n * 0.6 ? cut.slice(0, sp) : cut).trimEnd()}…`;
};

/** His recent sends, newest last: {uid, sid, words, at, loop, notedAt, movedFrom, chipped}. */
export function createSendLog(max = 30, now = () => Date.now()) {
  const list = [];
  const api = {
    note({ uid, sid, words, at = now(), loop = null } = {}) {
      if (!uid || !sid) return null;
      const i = list.findIndex((e) => e.uid === uid);
      if (i >= 0) list.splice(i, 1);
      const e = { uid, sid, words: String(words ?? ""), at, loop: loop ? { id: loop.id || "", live: Boolean(loop.live) } : null, notedAt: now(), movedFrom: [], chipped: false };
      list.push(e);
      while (list.length > max) list.shift();
      return e;
    },
    drop(uid) {
      const i = list.findIndex((e) => e.uid === uid);
      if (i >= 0) list.splice(i, 1);
    },
    get: (uid) => list.find((e) => e.uid === uid) || null,
    newest: () => list[list.length - 1] || null,
    /** The newest send to sid (a chip drawn without an utterance id). */
    newestTo: (sid) => [...list].reverse().find((e) => e.sid === sid) || null,
    /** The agent he talked to before the entry's own: the newest earlier send to another agent. */
    prevOf(uid) {
      const i = list.findIndex((e) => e.uid === uid);
      if (i < 0) return null;
      for (let j = i - 1; j >= 0; j--) if (list[j].sid !== list[i].sid) return list[j].sid;
      return null;
    },
    /** It was moved to `to`: it now belongs there (a second move starts from there). */
    moved(uid, to) {
      const e = api.get(uid);
      if (!e || !to || to === e.sid) return null;
      e.movedFrom.push(e.sid);
      e.sid = to;
      e.loop = null; // the loop it answered was the wrong agent's
      return e;
    },
    get size() {
      return list.length;
    },
  };
  return api;
}

/** The words after "Hey Command," that move his last message: {kind: "redirect", name} (name null:
 *  the previous agent), else null. "that was for The Surveyor", "that one was meant for CoinBot",
 *  "send that to The Surveyor", "move it over to FitBot", "wrong agent", "wrong agent, it was for
 *  The Surveyor". */
export function parseRedirect(rest) {
  const t = String(rest ?? "").trim().toLowerCase().replace(/[\s.!?,]+$/g, "").replace(/^(?:(?:ok(?:ay)?|please|oops|sorry|no)[,\s]+)+/, "");
  if (!t) return null;
  const that = String.raw`(?:that|this|it)(?:\s+(?:one|message|last\s+one|last\s+message))?`;
  const name = (s) => {
    const n = String(s || "").replace(/^[,\s]+|[,\s]+$/g, "").trim();
    return n && n.split(/\s+/).length <= 4 ? n : undefined;
  };
  // "that/this ... was for X" ("it was for the best" is not one); "send it to X" is.
  let m = t.match(new RegExp(String.raw`^${that.replace("|it)", ")")}\s+(?:was|is|were)\s+(?:actually\s+)?(?:meant\s+|supposed\s+to\s+be\s+|intended\s+)?for\s+(.+)$`));
  if (m) return name(m[1]) ? { kind: "redirect", name: name(m[1]) } : null;
  m = t.match(new RegExp(String.raw`^(?:send|move|give|forward)\s+${that}\s+(?:over\s+)?to\s+(.+)$`));
  if (m) return name(m[1]) ? { kind: "redirect", name: name(m[1]) } : null;
  m = t.match(/^wrong\s+agent(?:[,.;:\s]+(?:it\s+was|that\s+was|it'?s|that'?s|meant)\s+(?:meant\s+)?for\s+(.+))?$/);
  if (m) return m[1] ? (name(m[1]) ? { kind: "redirect", name: name(m[1]) } : null) : { kind: "redirect", name: null };
  return null;
}

/** His words as they go to the agent they were meant for: his words, then one agent-only line
 *  (hidden from his bubble like every app note, receipts.js APP_NOTE_RE). */
export function movedText(words, { at, wrongName = "" } = {}) {
  const when = clock(at);
  const who = clip(wrongName, 60) || "another agent";
  return `${String(words ?? "").trim()}\n(App note: sent${when ? ` at ${when}` : ""}, first delivered to ${who} by mistake; it was meant for you.)`;
}

/** The note to the agent that got it by mistake: visible in its chat, short, and plain about what to
 *  do. loop: the live opening or loop his words were taken to answer there ({id, live}). */
export function disregardText({ words = "", name = "the owner", rightName = "", at, loop = null } = {}) {
  const who = clip(name, 40) || "the owner";
  const when = clock(at);
  const q = clip(words, QUOTE_MAX);
  const to = clip(rightName, 60) || "another agent";
  const lid = loop?.id ? clip(loop.id, 40) : "";
  const loopLine = lid
    ? ` It was not his answer to your ${lid}: that is still open, so ask it again${loop?.live ? " in your next opening (round_ready)" : ""}.`
    : "";
  return `[App: wrong agent] ${who}'s message${when ? ` at ${when}` : ""} ("${q}") was not meant for you: it reached you by mistake and has been moved to ${to}. Please stop any work on it and do not act on it.${loopLine} If you reply, a one-line [ack] is enough.`;
}

/** The agents to offer, the previous one first: [{id, name, first}]. sessions: [{id, name}] in the
 *  roster's order; recent: session ids, most recent first; current: where the message is now. */
export function moveChoices({ current = "", prev = "", sessions = [], recent = [] } = {}) {
  const byId = new Map(sessions.filter((s) => s?.id && s.id !== current).map((s) => [s.id, s]));
  const out = [];
  const add = (id, first = false) => {
    const s = byId.get(id);
    if (!s || out.some((x) => x.id === id)) return;
    out.push({ id, name: s.name, first });
  };
  if (prev) add(prev, true);
  for (const id of recent) add(id);
  for (const s of byId.values()) add(s.id);
  return out;
}
