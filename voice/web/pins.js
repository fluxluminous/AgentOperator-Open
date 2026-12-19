// pins.js: agents pinned to the top of the sessions list (pure, node tested).
//
// A pin names an agent, not a session id, so /clear, compact, restart or resume (a new
// Claude session id) keeps it pinned. Identity: the fleet persona name the bridge puts
// on each row (it follows the persona across /clear), else machine plus project dir.
// Entry: {persona, dir, name}. The array order is the pinned order he sets (new pins go
// to the bottom; drag a pinned row's number, or "Move up" / "Move down" in the session sheet,
// reorders). Saved on the
// bridge (GET/PUT /api/roster/pins, every device) and cached on this device.

export const MAX_PINS = 50;

const norm = (x) => String(x || "").trim().toLowerCase();

/** "redmac:/Users/x/code/SproutBot" for a row, or null without a project dir. */
export function dirKey(s) {
  const cwd = String(s?.cwd || "").replace(/\/+$/, "");
  return cwd ? `${s.machine || ""}:${cwd}` : null;
}

/** The entry that pins this row's agent. */
export function pinEntry(s, name = null) {
  return { persona: s?.persona || null, dir: dirKey(s), name: String(name || s?.name || "") };
}

/** Does this row belong to the pinned agent? A persona pin matches its persona; a row
 *  with a different persona never matches. Dir only decides when either side has no persona. */
function matchKind(s, e) {
  if (e.persona && s.persona) return norm(e.persona) === norm(s.persona) ? "persona" : null;
  if (e.persona && !s.persona && !e.dir) return null;
  const d = dirKey(s);
  return d && e.dir && d === e.dir ? "dir" : null;
}

/** Map of session_id -> pin index for the rows shown. Per pin: its live rows (all of them,
 *  two live sessions in one project are both "the agent"), else its single most recent
 *  row, so a pinned agent that is down still shows its last session on top. A persona pin
 *  prefers persona matches over same-folder rows. Each row goes to the first pin claiming it. */
export function pinMap(rows, pins) {
  const out = new Map();
  (pins || []).forEach((e, i) => {
    const free = rows.filter((s) => !out.has(s.session_id));
    const byPersona = e.persona ? free.filter((s) => matchKind(s, e) === "persona") : [];
    const cands = byPersona.length ? byPersona : free.filter((s) => matchKind(s, e));
    if (!cands.length) return;
    const live = cands.filter((s) => s.live);
    const pick = live.length ? live : [cands.reduce((a, b) => ((b.last_active || 0) > (a.last_active || 0) ? b : a))];
    for (const s of pick) out.set(s.session_id, i);
  });
  return out;
}

/** Rows in display order: pinned first in pin order (rows of one pin keep the list's sort),
 *  then the rest in the order given (the current sort). */
export function applyPins(sorted, pins) {
  const m = pinMap(sorted, pins);
  if (!m.size) return [...sorted];
  const pinned = sorted.filter((s) => m.has(s.session_id));
  const order = new Map(sorted.map((s, i) => [s.session_id, i]));
  pinned.sort((a, b) => m.get(a.session_id) - m.get(b.session_id) || order.get(a.session_id) - order.get(b.session_id));
  return [...pinned, ...sorted.filter((s) => !m.has(s.session_id))];
}

/** The pin index for one row, or -1 (rows: everything the list shows). */
export function pinIndexOf(s, rows, pins) {
  const i = pinMap(rows, pins).get(s?.session_id);
  return i === undefined ? -1 : i;
}

/** Pin a row's agent at the bottom of the pinned group (no-op if it is already pinned). */
export function addPin(pins, s, rows, name = null) {
  const list = [...(pins || [])];
  if (pinIndexOf(s, rows.includes(s) ? rows : [...rows, s], list) >= 0) return list;
  const e = pinEntry(s, name);
  if (!e.persona && !e.dir) return list;
  return [...list, e].slice(-MAX_PINS);
}

export function removePin(pins, index) {
  return (pins || []).filter((_, i) => i !== index);
}

/** Move pin `index` one step up (-1) or down (+1) among the pins that are on screen
 *  (shown: Set of indexes; pins of agents not listed are stepped over and keep their slot). */
export function movePin(pins, index, delta, shown = null) {
  const list = [...(pins || [])];
  let j = index + delta;
  while (j >= 0 && j < list.length && shown && !shown.has(j)) j += delta;
  if (index < 0 || index >= list.length || j < 0 || j >= list.length) return list;
  const [e] = list.splice(index, 1);
  list.splice(j, 0, e);
  return list;
}

/** Drag to reorder: the drop position among the other pinned agents on screen. mids: their
 *  vertical centers in display order; y: the dragged row's center now. */
export function dropPos(mids, y) {
  return (mids || []).filter((m) => m < y).length;
}

/** Drag to reorder: put pin `from` at display position `pos` among the other pins on screen
 *  (shown: pin indexes in display order, `from` among them). Pins of agents not listed keep
 *  their place relative to the pin they sat next to. */
export function dropPin(pins, from, pos, shown) {
  const list = [...(pins || [])];
  if (from < 0 || from >= list.length) return list;
  const others = (shown || []).filter((i) => i !== from && i >= 0 && i < list.length);
  if (!others.length) return list;
  const p = Math.max(0, Math.min(pos, others.length));
  const ref = list[p < others.length ? others[p] : others[others.length - 1]];
  const [e] = list.splice(from, 1);
  const at = list.indexOf(ref);
  list.splice(p < others.length ? at : at + 1, 0, e);
  return list;
}

/** Drag a row into the pinned area (Dec 17, 2026; the owner)
 *  pin it at display
 *  position `pos` among the pins on screen (shown: pin indexes in display order). Already pinned: moved. */
export function pinAt(pins, s, rows, pos, shown, name = null) {
  const have = pinIndexOf(s, rows.includes(s) ? rows : [...rows, s], pins);
  if (have >= 0) return dropPin(pins, have, pos, shown.includes(have) ? shown : [...shown, have]);
  const e = pinEntry(s, name);
  if (!e.persona && !e.dir) return [...(pins || [])];
  const list = [...(pins || []), e];
  const at = list.length - 1;
  const moved = dropPin(list, at, pos, [...(shown || []).filter((i) => i < at), at]);
  return moved.slice(-MAX_PINS);
}

/** pin index -> the number his button reaches it with (1: double press), in pinnedAgents order,
 *  so the number on a pinned row is the press count minus one. */
export function pinNumbers(rows, pins) {
  const m = pinMap(rows, pins);
  const idx = pinnedAgents(rows, pins).map((s) => m.get(s.session_id));
  return new Map(idx.map((i, k) => [i, k + 1]));
}

/** Fill in identity learned since pinning: a dir-only pin whose row now has a persona gains
 *  it; a persona pin follows its agent to a new folder or machine (failover). */
export function refreshPins(pins, rows) {
  let changed = false;
  const m = pinMap(rows, pins);
  const next = (pins || []).map((e, i) => {
    const s = rows.find((r) => m.get(r.session_id) === i && r.live) || rows.find((r) => m.get(r.session_id) === i);
    if (!s) return e;
    const kind = matchKind(s, e);
    const d = dirKey(s);
    if (kind === "dir" && !e.persona && s.persona) return (changed = true), { ...e, persona: s.persona };
    if (kind === "persona" && d && d !== e.dir && s.live) return (changed = true), { ...e, dir: d };
    return e;
  });
  return { pins: changed ? next : pins, changed };
}

/** Pins to use: the bridge's list once it has one; this device's while the bridge cannot
 *  be reached or has never been set (then `push` says to seed the bridge with it). */
export function resolvePins({ bridge = null, local = null } = {}) {
  const loc = Array.isArray(local) ? local : [];
  if (!bridge || !Array.isArray(bridge.pins)) return { pins: loc, push: false };
  if (!bridge.updated && !bridge.pins.length && loc.length) return { pins: loc, push: true };
  return { pins: bridge.pins, push: false };
}

/** The operator by role, never by its display name (a renamed operator still counts; other
 *  users get their own): the fleet's operator persona, or a session in the operator's home
 *  folder (~/.agentoperator/operator). */
export function isOperatorRow(s) {
  if (!s) return false;
  if (norm(s.persona) === "operator") return true;
  return /\/\.agentoperator\/operator\/?$/.test(String(s.cwd || ""));
}

/** First run: pins never set for this account (the bridge has no record of any pin change)
 *  and none here: the operator is pinned, once. Returns the new list, or null (pins were set
 *  before, even to nothing, or the operator is not in the roster yet: try again later). */
export function operatorFirstPin({ bridge = null, pins = [], rows = [], name = (s) => s?.name } = {}) {
  if (!bridge || !Array.isArray(bridge.pins) || bridge.updated || bridge.pins.length) return null;
  if ((pins || []).length) return null;
  const ops = rows.filter(isOperatorRow);
  if (!ops.length) return null;
  const op = ops.find((s) => s.live) || ops.reduce((a, b) => ((b.last_active || 0) > (a.last_active || 0) ? b : a));
  const e = pinEntry(op, name(op));
  return e.persona || e.dir ? [e] : null;
}

/** The pinned agents in pin order, one session each (its newest live row, else its newest):
 *  what the Bluetooth button's multi-press counts (2 presses: the first). Pins of agents with
 *  no row are skipped, so the numbers match the pinned rows on screen. */
export function pinnedAgents(rows, pins) {
  const m = pinMap(rows, pins);
  const by = new Map();
  for (const s of rows) {
    const i = m.get(s.session_id);
    if (i === undefined) continue;
    const cur = by.get(i);
    const better = !cur || (s.live && !cur.live) || (Boolean(s.live) === Boolean(cur.live) && (s.last_active || 0) > (cur.last_active || 0));
    if (better) by.set(i, s);
  }
  return [...by.keys()].sort((a, b) => a - b).map((i) => by.get(i));
}
