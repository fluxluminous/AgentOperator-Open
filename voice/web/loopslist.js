// loopslist.js: the open loops list (the lightning bolt held; the owner, Dec 6 about 3 AM), pure.
//
// The owner: "it definitely would be cool to have like an open loops lightning round session that lets
// you literally see in text format all of your open loops which you can like scroll through and
// click maybe Be pressing and holding the lightning round button brings you to a scrollable list of
// all of your open loops, which includes the agent it's associated with, and then a one-liner of
// the open loop, and then you can select, and then it will bring it to that agent." Then: "Yes,
// absolutely" (the list round's feeds as sections under the loops) and
// [the owner's words, omitted]
// 
//
// Rows: {agent, id, line, due, overdue, since, estimate_min, priority, kind, sid}. Here: the due rule
// (dueTier: a due date means urgency only as it approaches, Dec 6), the three orders (sortRows), and
// the small labels (dueLabel, dueStyle, ageLabel, estimateLabel). Estimates are the
// feeds' own (an agent's Estimate: line, a list feed's estimate_min): never
// made up here, never asked of him. Node tested (tests/loopslist.test.mjs).

import { feedHooks } from "./extensions.js";

export const SORT_SETTING = "loopsSort";
export const SORTS = ["priority", "agent", "time"];
export const DEFAULT_SORT = "priority";
/** NEW wording, awaiting his yes: the sheet's title, the sort choice, the to-dos section (a
 *  registered feed names its own: its section hook, extensions.js). */
export const TITLE = "Open loops";
export const SORT_LABELS = { priority: "Priority", agent: "Agent", time: "Time" };
export const SECTION_TODOS = "To-dos";
export const START_LABEL = "Start";
export const HOLD_MS = 600; // the bolt held this long opens the list (a tap still toggles the mode)

export const sortOf = (v) => (SORTS.includes(String(v)) ? String(v) : DEFAULT_SORT);

const dayMs = 86400000;
const dateMs = (s) => {
  const m = String(s || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? new Date(+m[1], +m[2] - 1, +m[3]).getTime() : null;
};
// The loop's Priority line as a number, 1 first ("1", "P2", "high"); 99 when none (fleet/loopfeed.py priority_rank).
const PRIO_WORDS = { urgent: 0, critical: 0, high: 1, medium: 2, normal: 2, low: 3 };
const prio = (p) => {
  const t = String(p ?? "").trim().toLowerCase();
  const m = t.match(/\d+/);
  if (m) return +m[0];
  const w = Object.keys(PRIO_WORDS).find((k) => t.startsWith(k));
  return w ? PRIO_WORDS[w] : 99;
};
const est = (r) => (Number.isFinite(+r?.estimate_min) && +r.estimate_min > 0 ? +r.estimate_min : null);

// A due date means urgency only as it approaches (the owner, Dec 6, about 10:20 AM: [the owner's words, omitted]
//
// ). The one rule on the page, used by
// the list's Priority sort, its labels and Lightning round (loopround.js); the fleet's copy is
// fleet/loopfeed.py due_tier. The window is the synced setting dueSoonDays (default 7).
export const DUE_SOON_SETTING = "dueSoonDays";
export const DUE_SOON_DAYS = 7;
export const DUE_TIERS = ["overdue", "today", "tomorrow", "soon", "later"];
const LATER = DUE_TIERS.length - 1;
let soonSource = () => DUE_SOON_DAYS;
/** Where the window comes from: a number or a function read each time (app.js: the synced setting). */
export function setDueSoonDays(v) {
  soonSource = typeof v === "function" ? v : () => v;
}
const soonOf = (v) => {
  const n = Number(v ?? soonSource());
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : DUE_SOON_DAYS;
};
const dayStart = (ms) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
};
const realDay = (s) => {
  const m = String(s || "").match(/^\s*(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const d = new Date(+m[1], +m[2] - 1, +m[3]);
  return d.getMonth() === +m[2] - 1 && d.getDate() === +m[3] ? d.getTime() : null; // "2026-02-31": none
};

/** A loop's due date as of now, in local calendar days: {tier, name, days}. tier 0 overdue, 1 today,
 *  2 tomorrow, 3 within the window (soon days), 4 later: no date, one that cannot be read, or one
 *  farther out (those are equals: a far date does not lift a loop). days: until due (negative when
 *  overdue), null without a date. */
export function dueTier(due, { now = Date.now(), soon } = {}) {
  const d = realDay(due);
  if (d == null) return { tier: LATER, name: DUE_TIERS[LATER], days: null };
  const days = Math.round((d - dayStart(now)) / dayMs); // round: a daylight saving day is 23 or 25 h
  const tier = days < 0 ? 0 : days <= 1 ? 1 + days : days <= soonOf(soon) ? 3 : LATER;
  return { tier, name: DUE_TIERS[tier], days };
}
/** Overdue, today, tomorrow or within the window: "due" for Lightning round. */
export const dueNear = (due, o = {}) => dueTier(due, o).tier < LATER;

/** Old things get wrapped up (the owner, Dec 10, 2026, about 12:30 PM: [the owner's words, omitted]

 ). A loop open
 *  longer than BOOST_DAYS ranks one importance step higher; one open OLD_DAYS or more is marked old.
 *  The fleet's copy: fleet/loopfeed.py BOOST_DAYS, OLD_DAYS, importance_step. */
export const BOOST_DAYS = 14;
export const OLD_DAYS = 30;
const IMPORTANT_STEPS = { high: 1, normal: 2, low: 3 };

/** Whole days the loop has been open (from Since) as of now, or null without a real date. */
export function ageDays(r, now = Date.now()) {
  const s = realDay(r?.since);
  if (s == null) return null;
  return Math.max(0, Math.round((dayStart(now) - s) / dayMs));
}

/** The loop's importance as a step, 0 most important (fleet/loopfeed.py importance_step): its Important
 *  line (high 1, normal 2, low 3), else its Priority line (urgent 0, high or 1 is 1, 2 is 2, low or 3
 *  and beyond is 3), else normal (2); one step higher when open longer than BOOST_DAYS, never above
 *  high (urgent stays for an explicit line and an owed reply, priority "0"). Until Dec 10 only the
 *  Priority line counted and a loop without one came after every loop with one. */
export function importanceStep(r, now = Date.now()) {
  const imp = String(r?.important ?? "").trim().toLowerCase();
  let step = imp in IMPORTANT_STEPS ? IMPORTANT_STEPS[imp] : prio(r?.priority) === 99 ? 2 : Math.min(prio(r?.priority), 3);
  const a = ageDays(r, now);
  if (a != null && a > BOOST_DAYS && step > 1) step -= 1;
  return step;
}

/** The Priority order as of now: overdue (most overdue first), today, tomorrow, within the window
 *  (soonest first); then everything else as one pool by importance (importanceStep: the Important or
 *  Priority line, one step up for a loop open over BOOST_DAYS), then the oldest (Since), then agent and
 *  id (stable). */
export function priorityOrder({ now = Date.now(), soon } = {}) {
  const s = soonOf(soon);
  return (a, b) => {
    const ta = dueTier(a.due, { now, soon: s }), tb = dueTier(b.due, { now, soon: s });
    if (ta.tier !== tb.tier) return ta.tier - tb.tier;
    if (ta.tier < LATER && ta.days !== tb.days) return ta.days - tb.days;
    return rest(a, b, now);
  };
}
/** The Priority order now (a comparator for sort). */
export const byPriority = (a, b) => priorityOrder()(a, b);

function rest(a, b, now = Date.now()) {
  const ia = importanceStep(a, now), ib = importanceStep(b, now);
  if (ia !== ib) return ia - ib;
  const sa = dateMs(a.since), sb = dateMs(b.since);
  if ((sa != null) !== (sb != null)) return sa != null ? -1 : 1;
  if (sa != null && sa !== sb) return sa - sb;
  return String(a.agent || "").localeCompare(String(b.agent || "")) || String(a.id || "").localeCompare(String(b.id || ""), undefined, { numeric: true });
}

/** Time order: the shortest estimate first, those without one last; at an equal estimate (or none)
 *  answers before conversations (the Kind line, loop timers, Dec 6), then by priority. */
export function timeOrder(o = {}) {
  const byPrio = priorityOrder(o);
  return (a, b) => {
    const ea = est(a), eb = est(b);
    if ((ea != null) !== (eb != null)) return ea != null ? -1 : 1;
    if (ea != null && ea !== eb) return ea - eb;
    const ka = a.kind === "conversation" ? 1 : 0, kb = b.kind === "conversation" ? 1 : 0;
    if (ka !== kb) return ka - kb;
    return byPrio(a, b);
  };
}
export const byTime = (a, b) => timeOrder()(a, b);

/** The rows in the chosen order. agent: grouped by agent, the agent whose most urgent row comes
 *  first by priority leads; inside a group by priority. Returns [{...row, group}] (group: the
 *  agent's name for "agent", else ""). o: {now, soon} (the due window, priorityOrder). */
export function sortRows(rows = [], sort = DEFAULT_SORT, o = {}) {
  const list = [...(rows || [])].filter(Boolean);
  const s = sortOf(sort);
  const byPrio = priorityOrder(o);
  if (s === "time") return list.sort(timeOrder(o)).map((r) => ({ ...r, group: "" }));
  if (s === "priority") return list.sort(byPrio).map((r) => ({ ...r, group: "" }));
  const groups = new Map();
  for (const r of list.sort(byPrio)) {
    const k = String(r.agent || "");
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(r);
  }
  return [...groups.entries()].flatMap(([k, rs]) => rs.map((r) => ({ ...r, group: k })));
}

const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** The row's due date, small: "overdue 3d", "due today", "due Dec 7" (tomorrow, within the window or
 *  farther out; another year adds it: "due Dec 7, 2027"), or "" (no date, or one that cannot be read). */
export function dueLabel(r, now = Date.now(), soon) {
  const t = dueTier(r?.due, { now, soon });
  if (t.days == null) return "";
  if (t.tier === 0) return `overdue ${-t.days}d`;
  if (t.tier === 1) return "due today";
  const x = new Date(realDay(r.due));
  const year = x.getFullYear() !== new Date(now).getFullYear() ? `, ${x.getFullYear()}` : "";
  return `due ${MON[x.getMonth()]} ${x.getDate()}${year}`;
}

/** The urgency style of that label: "urgent" (overdue, today), "soon" (tomorrow, within the window),
 *  "" for a far date (shown plainly) or none. */
export function dueStyle(r, now = Date.now(), soon) {
  const t = dueTier(r?.due, { now, soon }).tier;
  return t <= 1 ? "urgent" : t < LATER ? "soon" : "";
}

/** How long it has been open: "today", "1d", "12d" (from Since), or "". */
export function ageLabel(r, now = Date.now()) {
  const s = dateMs(r?.since);
  if (s == null) return "";
  const today = new Date(now);
  const days = Math.round((new Date(today.getFullYear(), today.getMonth(), today.getDate()).getTime() - s) / dayMs);
  return days <= 0 ? "today" : `${days}d`;
}

/** NEW wording, awaiting his yes (Dec 10): how long a loop has been open, on each row of the open loops
 *  list: "since Dec 2, 8 days" ("since today", "since Dec 9, 1 day"); "old, since Nov 2, 38 days" from
 *  OLD_DAYS on. "" without a Since date. */
export function sinceLabel(r, now = Date.now()) {
  const d = ageDays(r, now);
  if (d == null) return "";
  const x = new Date(realDay(r.since));
  const year = x.getFullYear() !== new Date(now).getFullYear() ? `, ${x.getFullYear()}` : "";
  if (d === 0) return "since today";
  return `${d >= OLD_DAYS ? "old, " : ""}since ${MON[x.getMonth()]} ${x.getDate()}${year}, ${d} ${d === 1 ? "day" : "days"}`;
}

/** NEW wording, awaiting his yes (Dec 10): the count at the top of the open loops list of the loops open
 *  longer than BOOST_DAYS ("3 open more than 14 days"), or "" when none. */
export function agedLine(rows = [], now = Date.now()) {
  const n = (rows || []).filter((r) => !r?.owed && (ageDays(r, now) ?? 0) > BOOST_DAYS).length;
  return n ? `${n} open more than ${BOOST_DAYS} days` : "";
}

/** NEW wording, awaiting his yes: the loop's Kind line, shown small (loop timers, Dec 6). */
export const KIND_LABELS = { answer: "answer", conversation: "conversation" };
export const kindLabel = (r) => (r?.owed ? "" : KIND_LABELS[r?.kind] || ""); // an owed reply says "reply not heard" instead
/** The row's size: its kind and "about 10 min", either alone, or "" (no estimate: none is made
 *  up). The kind rides here so the row builder shows it without a change of its own. */
export const estimateLabel = (r) => [kindLabel(r), est(r) != null ? `about ${est(r)} min` : ""].filter(Boolean).join(" · ");

/** The loops section's rows from the bridge's /api/loops/all items. */
export function loopRows(items = []) {
  return (items || []).filter((it) => it && it.agent).map((it) => ({
    kind: it.loop_kind || it.kind_of || "", agent: it.agent, machine: it.machine || "", id: it.id || "", ref: it.ref || "", line: it.line || "",
    due: it.due || "", overdue: Boolean(it.overdue), since: it.since || "", estimate_min: it.estimate_min ?? null, priority: it.priority || "", important: it.important || "", sid: it.sid || null, why: it.why || "",
    // For "No longer relevant", Later and the held label (loopdismiss.js; F-051, Dec 6).
    sig: it.sig || "", title: it.title || "", held: it.held || null, heldAgent: it.agent,
  }));
}

/** Owed answers as rows (approved Dec 6, "owed rows"): a reply to a message he sent that he has not
 *  heard (owedanswers.js, kind "answer"; flagged owed, since a loop's Kind line can say "answer" too), one row each, from the one open list (rapidfire.js
 *  openItems: each entry's keptNeeds flagged owed). The agent's name and the reply's first line.
 *  Sorted with what needs him: priority "0" (ahead of any loop's own priority; overdue and dated
 *  loops still lead), dated by the reply's day. Picking it takes him to that agent. */
export function owedRows(items = [], { nameOf = (sid) => sid } = {}) {
  const rows = [];
  for (const c of items || []) {
    for (const k of c?.keptNeeds || []) {
      if (!k?.owed || !c.sid) continue;
      const line = (k.texts || []).map((t) => String(t || "").trim()).find(Boolean) || "";
      rows.push({ kind: "answer", owed: true, agent: nameOf(c.sid) || "", id: `answer:${k.turn}`, line, due: "", overdue: false, since: dayOf(k.at), estimate_min: null, priority: "0", sid: c.sid, at: k.at || 0 });
    }
  }
  return rows;
}
const dayOf = (ms) => {
  if (!ms) return "";
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
};

/** A feed's rows (list round items): to-dos by their short title, other feeds by their spoken line
 *  (or the feed's rowLine hook). The agent is the feed's agent hook, else agent (the feed's own, as
 *  the bridge names it). An item from another agent's loop of a list kind (Dec 7, it.loop) carries
 *  that agent's name, shown as the agents' rows show it (fromLoop), and its due date, age and
 *  priority. */
export function feedRows(feed, items = [], { agent = "" } = {}) {
  const h = feedHooks(feed);
  const own = h?.agent || agent || "";
  const lineOf = (it) => (feed === "todos" ? it.title || it.line : typeof h?.rowLine === "function" ? h.rowLine(it) : it.line);
  return (items || []).map((it) => {
    const lp = it.loop;
    return { agent: lp ? lp.agent || "" : own, id: it.id, line: lineOf(it), estimate_min: it.estimate_min ?? null, due: lp ? it.due || "" : "", since: lp ? it.since || "" : "", priority: lp ? it.priority || "" : "", feed, ...(lp ? { fromLoop: true } : {}) };
  });
}
