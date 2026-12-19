// outofusage.js: an agent that cannot work right now (its account is out of usage, or its Mac is signed
// out of Claude) is never a round stop, never on his round number, and he is told once, in plain words.
//
// greenmac's account had used its week; the four counted
// loops were all TeamClip's, the round took him there as a wait stop (a new round had not yet seen it
// fail to wake), held him with nothing to say, and "You've hit your weekly limit" was spoken twice.
//
// The bridge decides it (bridge outofusage.py) and puts `cannot_work: {why, until, at}` on the roster row
// (why: week, hours, usage, signin; until: epoch seconds or null). Here:
//  - cannotWork(row): the state while it holds (until passed: null, so it clears by itself);
//  - CannotWorkNotice: one line per Mac and reset (never one per agent, never again after a reload),
//    said through the blocked line's gap path in app.js;
//  - loopLabel: the mark on its loops in the open loops list (they stay listed, nothing is hidden);
//  - sendLine: the line in the chat when he sends it a message (it has the message; it can act on it
//    after the reset).
// Pure (clock injected); node tested (tests/outofusage.test.mjs).

export const SEEN_KEY = "cannotWorkTold";
export const SEEN_MAX = 60;

/** {why, until (ms, 0 when unknown), machine} while the row's agent cannot work, else null. */
export function cannotWork(row, now = Date.now()) {
  const c = row?.cannot_work;
  if (!c || !c.why) return null;
  const until = Number(c.until) > 0 ? Number(c.until) * 1000 : 0;
  if (until && now >= until) return null;
  return { why: String(c.why), until, machine: String(row.machine_display || row.machine || "") };
}

const DAY = 86400000;
const dayStart = (ms) => {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
};
const clock = (d) => {
  const h = d.getHours() % 12 || 12;
  const m = d.getMinutes();
  return `${h}${m ? `:${String(m).padStart(2, "0")}` : ""} ${d.getHours() < 12 ? "AM" : "PM"}`;
};
const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "2 AM", "tomorrow 2 AM", "Wednesday 2 AM", "Dec 16, 2 AM" (this device's clock, 12-hour). */
export function whenText(untilMs, now = Date.now()) {
  const d = new Date(untilMs);
  const days = Math.round((dayStart(untilMs) - dayStart(now)) / DAY);
  if (days <= 0) return clock(d);
  if (days === 1) return `tomorrow ${clock(d)}`;
  if (days < 7) return `${DAYS[d.getDay()]} ${clock(d)}`;
  return `${MONTHS[d.getMonth()]} ${d.getDate()}, ${clock(d)}`;
}

/** "A", "A and B", "A, B and C". */
export function namesText(list = []) {
  const n = list.filter(Boolean);
  if (n.length <= 1) return n[0] || "";
  return `${n.slice(0, -1).join(", ")} and ${n[n.length - 1]}`;
}

/** The agent's name without its Mac's name when the line says the Mac anyway: "tideos greenmac"
 *  (from tideos-greenmac) on greenmac is "tideos on greenmac" (Dec 12, 2026, the notice read
 *  "tideos greenmac on greenmac"). A name that is only the Mac's name stays. */
export function nameWithoutMachine(name, machine) {
  const n = String(name || "").trim();
  const m = String(machine || "").trim();
  if (!n || !m) return n;
  const esc = m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const cut = n
    .replace(new RegExp(`(?:[\\s_-]+|\\s*\\(\\s*)(?:on\\s+)?${esc}\\s*\\)?$`, "i"), "")
    .replace(new RegExp(`^${esc}[\\s_-]+`, "i"), "")
    .trim();
  return cut || n;
}

/** Why, in plain words, after the names ("... can't answer until X: <this>"). */
function reason(why) {
  if (why === "week") return "that account has used its week";
  if (why === "signin") return "that Mac is signed out of Claude";
  return "that account has reached its usage limit for now";
}

/** The one notice for one Mac: "TeamClip, FelixBot and tideos on greenmac can't answer until Wednesday
 *  2 AM: that account has used its week." */
export function noticeLine(g, now = Date.now()) {
  if (g.internal) return checkerLine(g, now);
  const names = (g.names || []).map((n) => nameWithoutMachine(n, g.machine));
  const who = `${namesText([...new Set(names)])}${g.machine ? ` on ${g.machine}` : ""}`;
  if (g.why === "signin") return `${who} can't answer: ${reason(g.why)}.`;
  const until = g.until ? ` until ${whenText(g.until, now)}` : " for now";
  return `${who} can't answer${until}: ${reason(g.why)}.`;
}

/** A Mac whose only row that cannot work is the fleet's own (an internal row: the small checker the
 *  fleet runs with `claude -p` in ~/.agentoperator/fleet to tell whether an agent waits on him). Never its
 *  raw name (Dec 18, 2026, he heard and asked what it
 *  was): "The fleet's own checker on bluemac is paused until tomorrow 1 AM: that account has used its week.
 *  Your agents there still work." */
function checkerLine(g, now = Date.now()) {
  const where = g.machine ? ` on ${g.machine}` : "";
  const until = g.why === "signin" ? "" : g.until ? ` until ${whenText(g.until, now)}` : " for now";
  return `The fleet's own checker${where} is paused${until}: ${reason(g.why)}. Your agents there still work.`;
}

/** The agents that cannot work now, one group per Mac, reason and reset (oldest notice key first).
 *  Internal rows (the fleet's own checker) never stand among his agents' names: they are left out when
 *  an agent of his on that Mac is out too, else that Mac gets one plain checker group (internal: true). */
export function groups(rows = [], nameOf = (r) => r?.name || "", now = Date.now()) {
  const out = new Map();
  const inner = new Map();
  for (const r of rows || []) {
    const c = cannotWork(r, now);
    if (!c || !r.session_id) continue;
    const key = `${r.machine || ""}|${c.why}|${c.until ? Math.round(c.until / 60000) : ""}`;
    const into = r.internal ? inner : out;
    const g = into.get(key) || { key, machine: c.machine, why: c.why, until: c.until, sids: [], names: [] };
    g.sids.push(r.session_id);
    g.names.push(nameOf(r) || r.name || "An agent");
    into.set(key, g);
  }
  const macsOut = new Set([...out.values()].map((g) => g.machine));
  for (const g of inner.values()) {
    if (macsOut.has(g.machine)) continue;
    out.set(`internal|${g.key}`, { ...g, key: `internal|${g.key}`, internal: true });
  }
  return [...out.values()];
}

/** The open loops list's mark on a loop of such an agent: "can't answer until Wednesday 2 AM". */
export function loopLabel(row, now = Date.now()) {
  const c = cannotWork(row, now);
  if (!c) return "";
  if (c.why === "signin") return "can't answer: signed out";
  return c.until ? `can't answer until ${whenText(c.until, now)}` : "can't answer for now";
}

/** The chat line when he sends it a message. */
export function sendLine(name, row, now = Date.now()) {
  const c = cannotWork(row, now);
  if (!c) return "";
  const n = (c.why === "signin" ? nameWithoutMachine(name, c.machine) : name) || "This agent";
  if (c.why === "signin") return `${n} can't answer: ${c.machine || "its Mac"} is signed out of Claude. It has your message for when it is back.`;
  return `${n} can't answer ${c.until ? `until ${whenText(c.until, now)}` : "for now"}: ${reason(c.why)}. It has your message for then.`;
}

/** Once per Mac and reset (persisted: a reload never says it again). storage: prefs (get/set). */
export class CannotWorkNotice {
  constructor(storage = null) {
    this.storage = storage;
    const raw = storage?.get?.(SEEN_KEY, []);
    this.seen = Array.isArray(raw) ? raw.filter((k) => typeof k === "string") : [];
    this.pending = new Map(); // key -> group, waiting for a gap
  }

  told(key) {
    return this.seen.includes(key);
  }

  mark(key) {
    if (!key || this.told(key)) return;
    this.seen.push(key);
    if (this.seen.length > SEEN_MAX) this.seen = this.seen.slice(-SEEN_MAX);
    this.storage?.set?.(SEEN_KEY, this.seen);
  }

  /** The roster now: groups not told yet wait for a gap (a group that clears first is dropped).
   *  Returns how many wait. */
  observe(rows = [], nameOf, now = Date.now()) {
    const gs = groups(rows, nameOf, now);
    const live = new Set(gs.map((g) => g.key));
    for (const k of [...this.pending.keys()]) if (!live.has(k)) this.pending.delete(k);
    for (const g of gs) if (!this.told(g.key)) this.pending.set(g.key, g);
    return this.pending.size;
  }

  /** The next line to say, marked told: {key, line, sids}, or null. */
  take(now = Date.now()) {
    const g = this.pending.values().next().value;
    if (!g) return null;
    this.pending.delete(g.key);
    this.mark(g.key);
    return { key: g.key, line: noticeLine(g, now), sids: g.sids };
  }

  /** The send line for this agent, once per spell (null when said before or it can work). */
  sendOnce(sid, name, row, now = Date.now()) {
    const c = cannotWork(row, now);
    if (!c || !sid) return null;
    const key = `send|${sid}|${c.why}|${c.until ? Math.round(c.until / 60000) : ""}`;
    if (this.told(key)) return null;
    this.mark(key);
    return sendLine(name, row, now);
  }
}
