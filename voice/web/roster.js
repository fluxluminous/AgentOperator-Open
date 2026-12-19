// roster.js: roster sorting and the small facts each row shows (pure, node tested).

/** "mine" shows as Recent: his own last message or visit, newest first (the owner, Dec 17, 2026; see
 *  docs/features V-180). "manual" is his dragged order (rosterOrder). "recent" is the agents' own activity. */
export const SORTS = {
  mine: "Recent", // his own last message; the other order is "Agents' activity" so the two are not confused (Dec 18)
  manual: "Manual",
  attention: "Needs attention",
  recent: "Agents' activity",
  name: "Name",
  machine: "Machine",
  loops: "Open loops",
};

const STATE_RANK = { blocked: 0, needs_attention: 0, working: 1, idle: 2, done: 3, closed: 4 };

const nameOf = (s) => String(s.name || s.summary || s.session_id || "").toLowerCase();
const recency = (s) => -(s.last_active || 0);
const mine = (s) => -(s.last_user_active || 0);
/** The default order for a user who never chose (Dec 17, 2026): Recent, his own interaction. */
export const DEFAULT_SORT = "mine";

/** The bridge says when he last started a turn in each session (last_user_active); an older
 * bridge does not, and "My latest interaction" is then hidden and sorts as Recent. */
export const hasMine = (list) => list.some((s) => s && "last_user_active" in s);

/** loops: each session's count of everything waiting on him (a Map of session_id to number), the
 * same count its row shows (app.js rowLoopsCounts, H-041). Only the "loops" order reads it. */
export function sortSessions(list, by = "attention", localMachine = null, loops = null) {
  const rows = [...list];
  if (by === "manual") by = "mine"; // rows he never placed by hand follow Recent (placement: rosterSections, flatRows)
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
    // Open loops (V-147; the owner, 2026-12-07): most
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
 * until the owner approves the new ones in the Dec 6 move handoff, ). */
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

/** Sidebar sections (Dec 17, 2026; the owner)
 *  Each row's kind comes
 *  from its fleet persona (the bridge's agent_kind; fleet.py kind / set_session_kind): project,
 *  codebase, specialist, service, or none (OTHER). Code bases with no project (The Surveyor, the app's
 *  own) open the list with no heading, as in the approved sketch; a code base linked to a project
 *  (`project`, `project_machine`) sits indented right under that project, even when the two live on
 *  different Macs. Rows keep the order they came in (pins first,
 *  then his sort), so pinned order holds within each section; empty sections are left out.
 *  Returns null when no row has a kind (the list is drawn as before). Items: {head} or {s, under}. */
export const SECTION_HEADS = [
  ["codebase", "Code bases"], // code bases in no project: first, as before, now a bucket of their own (Dec 17) to drag and never look pinned
  ["project", "Projects"],
  ["specialist", "Specialists"],
  ["service", "Services"],
  ["", "Other"],
];
const KINDS = new Set(["project", "codebase", "specialist", "service"]);
const norm = (v) => String(v || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const low = (v) => String(v || "").trim().toLowerCase().replace(/\s+/g, " ");

/** Arranging the list (Dec 17, 2026; the owner)
 *  The
 *  order is only the list's order (nothing about next, bubbles or the line). Two synced settings:
 *  rosterOrder "sections:project,specialist,service,other; rows:<key>|<key>" (rows by arrangeKey; a
 *  row's place counts only among its siblings, rows never placed keep the list's sort after the placed
 *  ones) and rosterCollapsed "<key>|section:<kind>" or "none". */
export const SECTION_KINDS = ["codebase", "project", "specialist", "service", "other"];
export const arrangeKey = (s) => (low(s?.persona || s?.name) ? `${low(s?.persona || s?.name)}@${low(s?.machine)}` : String(s?.session_id || ""));
export const sectionKey = (kind) => `section:${kind}`;
export function parseArrange(v) {
  const out = { sections: [], rows: [], flat: [] };
  for (const part of String(v || "").split(";")) {
    const m = part.match(/^\s*(sections|rows|flat)\s*:(.*)$/i);
    if (!m) continue;
    const which = m[1].toLowerCase();
    out[which] = [...new Set(m[2].split(which === "sections" ? /[,|]/ : "|").map(low).filter(Boolean))];
  }
  out.sections = out.sections.map((k) => k.replace(/s$/, "")).filter((k) => SECTION_KINDS.includes(k));
  return out;
}
export function encodeArrange({ sections = [], rows = [], flat = [] } = {}) {
  const p = [];
  if (sections.length) p.push(`sections:${sections.join(",")}`);
  if (rows.length) p.push(`rows:${rows.join("|")}`);
  if (flat.length) p.push(`flat:${flat.join("|")}`);
  return p.join("; ");
}
export const parseCollapsed = (v) => new Set(String(v || "").split("|").map(low).filter((k) => k && k !== "none"));
export const encodeCollapsed = (set) => [...set].join("|") || "none";
/** A dragged group saved: its keys in their new order (a row's place counts among its siblings only). */
export function placeRows(order, keys) {
  const drop = new Set(keys);
  return { ...order, rows: [...order.rows.filter((k) => !drop.has(k)), ...keys] };
}
/** The flat list's own hand order (kept apart from the grouped one): its keys in their new order. */
export function placeFlat(order, keys) {
  return { ...order, flat: [...new Set(keys)] };
}
/** Switching to Manual (a drag while sorted by Recent): what he sees now becomes the hand order first,
 *  so nothing but the dragged row moves. items: the drawn arrange items (rosterSections or flatRows). */
export function snapshotOrder(order, items, flat) {
  const keys = [];
  for (const it of items || []) {
    if (!it.s || it.sec === "pinned") continue;
    keys.push(it.key);
    for (const c of it.hidden || []) keys.push(arrangeKey(c));
  }
  return flat ? placeFlat(order, keys) : placeRows(order, keys);
}
export function placeSections(order, kinds) {
  return { ...order, sections: [...new Set([...kinds, ...SECTION_KINDS])].filter((k) => SECTION_KINDS.includes(k)) };
}
/** What the hidden rows of a collapsed project or section need from him, lifted onto it, so nothing
 *  that needs him is ever hidden: its row word (reply for you, sending ...), blocked (red), or its
 *  count of things waiting on him. Blocked ones first. */
export function liftNeeds(rows, { markOf = () => "", countOf = () => 0, nameOf = (s) => s.name } = {}) {
  const out = [];
  for (const s of rows || []) {
    const mark = markOf(s.session_id) || "";
    const n = countOf(s.session_id) || 0;
    const red = s.state === "blocked";
    const word = mark || (red ? "blocked" : s.state === "needs_attention" ? "needs you" : "");
    if (!word && !n) continue;
    out.push({ sid: s.session_id, name: nameOf(s), word, n, red });
  }
  return out.sort((a, b) => Number(b.red) - Number(a.red));
}

const kindOf = (s) => (KINDS.has(s?.agent_kind) ? s.agent_kind : "");
/** The row's type for its small icon: project, codebase, specialist, service, or "" (none). */
export const typeOf = kindOf;
const byHand = (keys, on) => {
  const pos = new Map((on ? keys || [] : []).map((k, i) => [k, i]));
  const rank = (s) => pos.get(arrangeKey(s)) ?? 1e9;
  return (rows) => rows.map((s, i) => [s, i]).sort((a, b) => rank(a[0]) - rank(b[0]) || a[1] - b[1]).map((x) => x[0]);
};
/** Each row linked to a project (any kind, by `project`): session id -> the project's row. */
// A project's head: its own project agent, or an existing session leading it under the project's
// name (leads_project, Dec 17: The Examiner leads "ZestFX Audit"). A leader is drawn as the
// project's row in PROJECTS, under the project's name (item `project`), its own name beside it.
const leads = (s) => (kindOf(s) !== "project" && typeof s?.leads_project === "string" && s.leads_project.trim()) || "";
const isHead = (s) => kindOf(s) === "project" || Boolean(leads(s));
export function projectLinks(list, nameOf = (s) => s.name) {
  const projects = list.filter(isHead);
  const keyOf = (p) => [p.persona, nameOf(p), p.name, leads(p), ...(p.aliases || [])].map(norm).filter(Boolean);
  // The link is the project agent's fleet name plus its Mac (project_machine), and the project may
  // live on another Mac than its code base: that Mac's project wins, then an exact name, then any.
  const projectFor = (s) => {
    const want = norm(s.project);
    if (!want) return null;
    const hits = projects.filter((p) => p !== s && keyOf(p).includes(want));
    const mac = s.project_machine;
    return (mac && hits.find((p) => p.machine === mac && norm(p.persona) === want))
      || (mac && hits.find((p) => p.machine === mac))
      || hits.find((p) => norm(p.persona) === want) || hits[0] || null;
  };
  const out = new Map();
  for (const s of list) {
    if (isHead(s)) continue;
    const p = projectFor(s);
    if (p) out.set(s.session_id, p);
  }
  return out;
}

/** The flat list (Grouped off, Dec 17): no headings, every row by the sort; Manual places rows by
 *  order.flat (rows never placed follow, by Recent). A project member carries its project's name. */
export function flatRows(list, nameOf = (s) => s.name, opts = {}) {
  const links = projectLinks(list, nameOf);
  return byHand(opts.order?.flat, opts.manual !== false)(list).map((s) => {
    const p = links.get(s.session_id);
    return { s, under: false, sec: "flat", group: "flat", key: arrangeKey(s), members: 0, proj: p ? nameOf(p) : "" };
  });
}

/** opts: {order: parseArrange(...), collapsed: Set of keys, manual}. Items: {head, kind, collapsed, hidden}
 *  or {s, under, sec, key, parent?, members, collapsed, hidden}. A row of any kind linked to a
 *  project (`project`) sits under it. opts.manual false (sorted by Recent and the rest): rows keep the list's sort inside each bucket;
 *  the buckets' own order (order.sections) holds either way. */
export function rosterSections(list, nameOf = (s) => s.name, opts = {}) {
  if (!list.some((s) => kindOf(s) || leads(s))) return null;
  const sortRows = byHand(opts.order?.rows, opts.manual !== false);
  const shut = opts.collapsed || new Set();
  const links = projectLinks(list, nameOf);
  const under = new Map(); // project session id -> its members, in list order
  const linked = new Set();
  // Members of any kind (move_to_project) sit under their project, code bases first.
  for (const s of [...list.filter((x) => kindOf(x) === "codebase"), ...list.filter((x) => kindOf(x) !== "codebase")]) {
    if (isHead(s)) continue;
    const p = links.get(s.session_id);
    if (p) (under.set(p.session_id, [...(under.get(p.session_id) || []), s]), linked.add(s.session_id));
  }
  const items = [];
  const heads = new Map(SECTION_HEADS.map(([k, h]) => [k || "other", h]));
  const saved = opts.order?.sections || [];
  const first = saved.length && !saved.includes("codebase") ? ["codebase"] : []; // saved before the bucket existed: it stays first
  const order = [...new Set([...first, ...saved, ...SECTION_KINDS])].filter((k) => heads.has(k));
  for (const sec of order) {
    const kind = sec === "other" ? "" : sec;
    const rows = sortRows(list.filter((s) => !linked.has(s.session_id)
      && (kind === "project" ? isHead(s) : !leads(s) && kindOf(s) === kind)));
    if (!rows.length) continue;
    const block = [];
    const all = [];
    for (const s of rows) {
      const key = arrangeKey(s);
      const kids = sortRows(under.get(s.session_id) || []);
      const pShut = kids.length > 0 && shut.has(key);
      all.push(s, ...kids);
      block.push({ s, under: false, sec, key, members: kids.length, collapsed: pShut, hidden: pShut ? kids : [],
        ...(leads(s) ? { project: leads(s) } : {}) });
      if (!pShut) for (const c of kids) block.push({ s: c, under: true, sec, key: arrangeKey(c), parent: key, members: 0 });
    }
    const secShut = shut.has(sectionKey(sec));
    items.push({ head: heads.get(sec), kind: sec, key: sectionKey(sec), collapsed: secShut, hidden: secShut ? all : [], count: all.length });
    if (!secShut) items.push(...block);
  }
  return items;
}

/** The rows in the order the sectioned list draws them (edge swipes follow it), collapsed ones included. */
/** The whole Sessions list (Dec 17, 2026; the owner)
 *  list: the rows in the sort's order, pinned first (applyPins); pinned: session id -> pin index.
 *  Pinned rows sit in their own area on top ({head: "Pinned", kind: "pinned"} then rows with
 *  group "pinned" and their pin); the rest grouped (rosterSections) or flat (flatRows). Manual:
 *  sort === "manual" places rows by hand; any other sort keeps its order inside each bucket. */
export function arrangeItems(list, { nameOf = (s) => s.name, grouped = false, sort = DEFAULT_SORT, order = null, collapsed = null, pinned = new Map() } = {}) {
  const pins = list.filter((s) => pinned.has(s.session_id));
  const rest = list.filter((s) => !pinned.has(s.session_id));
  const links = projectLinks(list, nameOf);
  const out = [];
  if (pins.length) {
    out.push({ head: "Pinned", kind: "pinned", key: sectionKey("pinned"), pinHead: true, count: pins.length });
    for (const s of pins) {
      const p = links.get(s.session_id);
      out.push({ s, under: false, sec: "pinned", group: "pinned", key: arrangeKey(s), pin: pinned.get(s.session_id), members: 0, proj: p ? nameOf(p) : "" });
    }
  }
  const o = order || { sections: [], rows: [], flat: [] };
  const manual = sort === "manual";
  const g = grouped ? rosterSections(rest, nameOf, { order: o, collapsed: collapsed || new Set(), manual }) : null;
  const body = g || flatRows(rest, nameOf, { order: o, manual });
  // A member drawn away from its project (flat, or its project is pinned) names it.
  for (const it of body) if (it.s && !it.under && !it.proj && links.has(it.s.session_id)) it.proj = nameOf(links.get(it.s.session_id));
  out.push(...body);
  return out;
}

/** The rows in drawn order, collapsed ones included (edge swipes follow it). */
export function arrangedRows(list, opts) {
  return arrangeItems(list, { ...opts, collapsed: null }).filter((it) => it.s).map((it) => it.s);
}

export function sectionOrder(list, nameOf, order) {
  const items = rosterSections(list, nameOf, { order });
  return items ? items.filter((it) => it.s).map((it) => it.s) : list;
}
