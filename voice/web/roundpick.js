// roundpick.js: the selected agents' Lightning round (H-048, Dec 8, 2026), pure.
//
//
// The saved selection is the synced setting roundPick (global, like the round's other settings):
// "first" (never chosen: the agent on screen alone, as the one-agent round always was), "all",
// "only:<key>|<key>..." or "except:<key>|<key>...", each key an agent as "<name>@<mac>" (lower case,
// the key roundcounts.js and rapidfire.js use). The one rule for a new agent: when he leaves fewer
// than half the agents checked the round is "only these" and a new agent stays out; otherwise it is
// "everyone but these" and a new agent joins. Everyone checked: "all". None checked: "only:" (the
// round has nobody: 0 on the bolt, nothing offered).
//
// The regular round is always everyone. In the selected round only its list, its next agent and its
// numbers follow the selection (app.js rapidNoOperator, rapidLoopSkipped, startListStop): row bolts,
// notices, the prompt card, owed answers, "Hey <agent>" stay, so a real block outside the selection
// still reaches him. One agent selected: the round for one agent (agentround.js), unchanged.
// Node tested (tests/roundpick_1208.test.mjs).

export const FIRST = "first";
export const ALL = "all";
const low = (v) => String(v || "").trim().toLowerCase();
/** An agent's key from a roster row ({persona, name, machine}). */
export const rowKey = (r) => (low(r?.persona || r?.name) ? `${low(r?.persona || r?.name)}@${low(r?.machine)}` : "");

/** The setting's value -> {mode: "first" | "all" | "only" | "except", keys: Set}. Unset: first; anything else unreadable: all. */
export function parsePick(v) {
  if (v === FIRST || v == null || v === "") return { mode: FIRST, keys: new Set() };
  const m = String(v || "").match(/^(only|except):(.*)$/s);
  if (!m) return { mode: ALL, keys: new Set() };
  return { mode: m[1], keys: new Set(m[2].split("|").map(low).filter(Boolean)) };
}

/** The value to store, from every agent's key and the checked ones (the rule above). */
export function encodePick(all = [], checked = []) {
  const keys = [...new Set((all || []).map(low).filter(Boolean))];
  const on = new Set((checked || []).map(low));
  const inKeys = keys.filter((k) => on.has(k));
  if (inKeys.length === keys.length) return ALL;
  if (inKeys.length * 2 < keys.length) return `only:${inKeys.join("|")}`;
  return `except:${keys.filter((k) => !on.has(k)).join("|")}`;
}

/** Is this agent in the round? */
export function pickHas(pick, key) {
  const k = low(key);
  if (!pick || pick.mode === ALL || pick.mode === FIRST || !k) return true;
  return pick.mode === "only" ? pick.keys.has(k) : !pick.keys.has(k);
}

/** The selection the line follows now (the owner, Dec 18, 2026, at the shop)
 *  Flow, One and every Lightning round follow
 *  his saved selection, never chosen being everyone; only a round for one agent has its own wall, and
 *  with nothing running there is no line. Until Dec 18 a Lightning round outside the selected state
 *  (resumed from One, or the moment before the selected state was set) ran over everyone.
 *  on: Flow or a round running; picking: the selected round (rapidAgent "pick"); agentRound: a round
 *  for one agent; saved: parsePick of the setting. */
export function pickInForce({ on = false, picking = false, agentRound = false, saved = null } = {}) {
  const p = saved || { mode: FIRST, keys: new Set() };
  if (!on || (agentRound && !picking)) return { mode: ALL, keys: new Set() };
  if (picking) return p;
  return p.mode === FIRST ? { mode: ALL, keys: new Set() } : p;
}

/** The agents the sheet lists, once each, in the rows' order: [{key, sid, row}]. skip(row): left out
 *  (the operator while the round leaves it out). */
export function pickAgents(rows = [], { skip = () => false } = {}) {
  const seen = new Set();
  const out = [];
  for (const r of rows || []) {
    const key = rowKey(r);
    if (!key || seen.has(key) || skip(r)) continue;
    seen.add(key);
    out.push({ key, sid: r.session_id, row: r });
  }
  return out;
}

/** The selection the sheet opens with: the saved one, or never chosen, the agent on screen alone
 *  (onScreen: its key; none, everyone). */
export const pickShown = (pick, onScreen = "") => (pick?.mode === FIRST ? (low(onScreen) ? { mode: "only", keys: new Set([low(onScreen)]) } : { mode: ALL, keys: new Set() }) : pick);

/** The one select-or-deselect-all control: every box checked, it clears them all; else it checks all. */
export const allToggle = (checked = 0, total = 0) => (total > 0 && checked >= total ? "none" : "all");
/** Its label, by what a press would do. NEW wording, awaiting his yes. */
export const ALL_LABELS = { all: "Select all", none: "Deselect all" };

/** What the selected round runs with these agents in: "one" (the round for one agent, its key),
 *  "some" (the regular round's rules over them, possibly none). */
export function pickPlan(pick, keys = []) {
  const ins = (keys || []).filter((k) => pickHas(pick, k));
  return ins.length === 1 ? { kind: "one", key: ins[0], n: 1 } : { kind: "some", n: ins.length };
}

/** How many of keys are in ({in, of}: the log's counts, never names). */
export function pickCounts(pick, keys = []) {
  const ks = keys || [];
  return { in: ks.filter((k) => pickHas(pick, k)).length, of: ks.length };
}

/** (sid, who) => in the pick. sid resolves through the roster; else who ("<name>@<mac>"); an item
 *  neither names stays in (nothing to judge it by). */
export function pickMatch(pick, rows = []) {
  if (!pick || pick.mode === ALL || pick.mode === FIRST) return () => true;
  const bySid = new Map((rows || []).filter((r) => r?.session_id).map((r) => [r.session_id, rowKey(r)]));
  return (sid, who) => {
    const key = (sid && bySid.get(sid)) || low(who);
    return key ? pickHas(pick, key) : true;
  };
}

/** The round's list without the agents left out: {list, skipped}. Items {sid, who}. */
export function pickedList(list = [], pick, rows = []) {
  const ok = pickMatch(pick, rows);
  const keep = [];
  const skipped = [];
  for (const c of list || []) (ok(c?.sid, c?.who) ? keep : skipped).push(c);
  return { list: keep, skipped };
}

/** A loop feed item ({sid, agent, machine}) of an agent left out of the round. */
export function pickedLoopOut(pick, rows = []) {
  const ok = pickMatch(pick, rows);
  return (it) => Boolean(it && !ok(it.sid || "", low(it.agent) ? `${low(it.agent)}@${low(it.machine)}` : ""));
}
