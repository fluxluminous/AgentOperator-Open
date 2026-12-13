// roster.js: roster sorting and the small facts each row shows (pure, node tested).

export const SORTS = {
  attention: "Needs attention",
  recent: "Recent",
  mine: "My latest interaction",
  name: "Name",
  machine: "Machine",
  loops: "Open loops",
};

const STATE_RANK = { blocked: 0, needs_attention: 0, working: 1, idle: 2, done: 3, closed: 4 };

const nameOf = (s) => String(s.name || s.summary || s.session_id || "").toLowerCase();
const recency = (s) => -(s.last_active || 0);
const mine = (s) => -(s.last_user_active || 0);

/** The bridge says when he last started a turn in each session (last_user_active); an older
 * bridge does not, and "My latest interaction" is then hidden and sorts as Recent. */
export const hasMine = (list) => list.some((s) => s && "last_user_active" in s);

/** loops: each session's count of everything waiting on him (a Map of session_id to number), the
 * same count its row shows (app.js rowLoopsCounts, H-041). Only the "loops" order reads it. */
export function sortSessions(list, by = "attention", localMachine = null, loops = null) {
  const rows = [...list];
  if (by === "mine" && !hasMine(rows)) by = "recent";
  const attention = (a, b) => (STATE_RANK[a.state] ?? 5) - (STATE_RANK[b.state] ?? 5) || recency(a) - recency(b);
  const owed = (s) => (loops && loops.get(s.session_id)) || 0;
  const cmp = {
    attention,
    recent: (a, b) => recency(a) - recency(b),
    // His own messages only (routine and agent turns never move a row); never addressed: last, by Recent.
    mine: (a, b) => mine(a) - mine(b) || recency(a) - recency(b),
    name: (a, b) => nameOf(a).localeCompare(nameOf(b)),
    machine: (a, b) =>
      (a.machine !== localMachine) - (b.machine !== localMachine) ||
      String(a.machine || "").localeCompare(String(b.machine || "")) ||
      nameOf(a).localeCompare(nameOf(b)),
    // Open loops (V-147; the owner, 2026-12-07: [the owner's words, omitted]): most
    // waiting on him first; ties and rows with none keep the default order (Needs attention).
    loops: (a, b) => owed(b) - owed(a) || attention(a, b),
  }[by] || ((a, b) => 0);
  return rows.sort(cmp);
}

/** Whether the roster shows a row. Behind "Show test sessions": closed or finished scratch
 * sessions, and internal ones (the fleet's own one-shot runs, which can never be opened),
 * live or not. The open session and attached ones always show. */
export function rosterShows(s, { showTest = false, activeId = null } = {}) {
  if (showTest || s.attached || s.session_id === activeId) return true;
  if (s.internal) return false;
  return !s.scratch || !["closed", "done"].includes(s.state);
}

/** "now", "45s", "3m", "2h", "5d" since a millisecond timestamp. */
export function age(ms, now = Date.now()) {
  if (!ms) return "";
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 10) return "now";
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h`;
  return `${Math.floor(s / 86400)}d`;
}

export const STATE_LABEL = {
  blocked: "blocked",
  needs_attention: "needs you",
  working: "working",
  idle: "idle",
  done: "done",
  closed: "closed",
};

/** A hosted session with no process right now (the bridge's `resting`): it is not closed, it
 * resumes when opened. Why, in plain words, for the row's state text and its tooltip. */
export const RESTING = {
  new: ["new", "No messages yet. It starts when you open it."],
  restart: ["resting", "The bridge restarted and is starting it again. It also resumes when you open it."],
  idle: ["resting", "Let go after sitting idle. It resumes when you open it."],
  error: ["resting", "It stopped after an error. It starts again when you open it."],
  detached: ["resting", "It was released. It resumes when you open it."],
};

/** A session the fleet is moving to another Mac (bridge moves.py "move"). Existing words only
 * until the owner approves the new ones in the Dec 6 move handoff ([the owner's words, omitted], [the owner's words, omitted]). */
export function moveText(s) {
  const m = s && s.move;
  if (!m) return null;
  const to = m.to || "the other Mac";
  if (m.state === "moving") return ["resting", `Starting ${s.name || "it"} on ${to}. This can take up to a minute.`];
  if (m.state === "failed") return ["Stopped", String(m.why || "")];
  return null;
}

/** The state text of a roster row and its tooltip: [text, title]. */
export function stateText(s) {
  const mv = moveText(s);
  if (mv) return mv;
  if (s.stopped) return ["Stopped", ""];
  if (s.resting) return RESTING[s.resting] || ["resting", "It resumes when you open it."];
  return [STATE_LABEL[s.state] || s.state || "", ""];
}

/** A row the triage calls "blocked" (or "needs you") whose need says there is none
 *  ("none, the assistant only reports...", "Nothing to do"), or a "blocked" row with no need
 *  at all, needs nothing from the owner: it is shown and sorted as idle (web W39). The proper fix
 *  is in what the agents report; this keeps a "none" from being drawn red meanwhile. */
export function settleNeed(s) {
  if (!s || (s.state !== "blocked" && s.state !== "needs_attention")) return s;
  const need = String(s.need || s.need_hint || "").trim();
  const none = /^(none|nothing)\b/i.test(need) || (!need && s.state === "blocked");
  return none ? { ...s, state: "idle", reported_state: s.state } : s;
}

/** A new session's name that no session already has (W10): "notes" becomes "notes 2", then
 * "notes 3". Case and spacing do not make a name new. */
export function uniqueName(name, taken = []) {
  const base = String(name || "").trim().replace(/\s+/g, " ");
  if (!base) return "";
  const have = new Set(taken.map((t) => String(t || "").trim().replace(/\s+/g, " ").toLowerCase()));
  if (!have.has(base.toLowerCase())) return base;
  let n = 2;
  while (have.has(`${base} ${n}`.toLowerCase())) n++;
  return `${base} ${n}`;
}
