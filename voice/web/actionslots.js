// actionslots.js: the Action button's slots (pure, node tested). The page half of
// voice/ios/native/App/App/ActionSlotsPure.swift: the same slot kinds, limits and defaults
// (web/tests/actionslots.test.mjs and ios/scripts/test-actionslots.sh fail when they differ).
//
// The press cycle: presses before the owner speaks choose, a press after the owner has spoken sends.
// Press 1 selects slot 1 and says its name; another press before any speech moves to the next
// slot, wrapping after the last. An agent slot listens at once; an action slot runs when the
// selection settles (no further press for the settle time). The app does the cycle
// (SlotCycle, natively, also locked); the page only edits the list and sends it resolved.
//
// A stored slot: {kind} plus n (pin: 1-based) or key and name (agent: the agent's stable
// identity, as a pin's: its fleet persona, else machine plus project folder, so /clear or a
// restart keeps it). A resolved slot adds sid, name, voice, speed (agent kinds; sid "" when
// that agent has no session now: the cycle skips it).

import { dirKey } from "./pins.js";
import { slotKinds } from "./buttonactions.js";

/** kind -> { agent, label (Settings), word (said by the system voice), shortcutOnly }: the slot
 *  kinds of the one button catalogue (buttonactions.js), so the Action button's slots and the
 *  Bluetooth buttons' pickers offer the same actions under the same words. */
export const KINDS = slotKinds();
export const MAX_SLOTS = 6;
export const MAX_PIN = 9;
export const DEFAULT_SLOTS = [{ kind: "current" }, { kind: "pin", n: 1 }, { kind: "flashlight" }];

const norm = (x) => String(x || "").trim().toLowerCase();

/** The stable identity of a row's agent: "p:<persona>" or "d:<machine>:<folder>", or null. */
export function agentKey(s) {
  if (s?.persona) return `p:${norm(s.persona)}`;
  const d = dirKey(s);
  return d ? `d:${d}` : null;
}

function cleanSlot(o) {
  if (!o || typeof o !== "object" || !KINDS[o.kind]) return null;
  if (o.kind === "pin") {
    const n = Math.round(Number(o.n));
    return n >= 1 && n <= MAX_PIN ? { kind: "pin", n } : null;
  }
  if (o.kind === "agent") {
    const key = String(o.key || "");
    return /^[pd]:./.test(key) ? { kind: "agent", key, name: String(o.name || "").slice(0, 80) } : null;
  }
  return { kind: o.kind };
}

/** One identity per slot: the same thing twice in the list is one press wasted. */
export function slotValue(s) {
  return s.kind === "pin" ? `pin:${s.n}` : s.kind === "agent" ? `agent:${s.key}` : s.kind;
}

/** A select's value back into a slot (names: key -> name for agent slots). */
export function slotFromValue(v, names = {}) {
  const str = String(v || "");
  if (str.startsWith("pin:")) return cleanSlot({ kind: "pin", n: Number(str.slice(4)) });
  if (str.startsWith("agent:")) return cleanSlot({ kind: "agent", key: str.slice(6), name: names[str.slice(6)] || "" });
  return cleanSlot({ kind: str });
}

/** The stored list, cleaned: known kinds only, no duplicates, at most MAX_SLOTS. Not a list
 *  (never set): the defaults. An empty list stays empty only if the owner emptied it themselves, and
 *  the app then falls back to its defaults too, so Settings never lets the last slot go. */
export function normalizeSlots(raw) {
  if (!Array.isArray(raw)) return DEFAULT_SLOTS.map((s) => ({ ...s }));
  const seen = new Set();
  const out = [];
  for (const o of raw) {
    const s = cleanSlot(o);
    if (!s || seen.has(slotValue(s))) continue;
    seen.add(slotValue(s));
    out.push(s);
    if (out.length >= MAX_SLOTS) break;
  }
  return out.length ? out : DEFAULT_SLOTS.map((s) => ({ ...s }));
}

/** The first choice not in the list yet, for "Add a slot" (null: full, or nothing left). */
export function nextNewSlot(slots, pinCount = 0) {
  if (slots.length >= MAX_SLOTS) return null;
  const have = new Set(slots.map(slotValue));
  const order = [{ kind: "current" }];
  for (let n = 1; n <= Math.min(MAX_PIN, Math.max(1, pinCount)); n++) order.push({ kind: "pin", n });
  order.push({ kind: "lastSpoke" }, { kind: "operator" }, { kind: "flashlight" }, { kind: "stop" }, { kind: "repeat" }, { kind: "cancel" });
  for (let n = 1; n <= MAX_PIN; n++) order.push({ kind: "pin", n });
  return order.find((s) => !have.has(slotValue(s))) || null;
}

export function addSlot(slots, slot) {
  const s = cleanSlot(slot);
  if (!s || slots.length >= MAX_SLOTS || slots.some((x) => slotValue(x) === slotValue(s))) return slots;
  return [...slots, s];
}

/** The last slot stays: a button with nothing on it is a dead button. */
export function removeSlot(slots, i) {
  return slots.length > 1 && i >= 0 && i < slots.length ? slots.filter((_, j) => j !== i) : slots;
}

export function moveSlot(slots, i, delta) {
  const j = i + delta;
  if (i < 0 || i >= slots.length || j < 0 || j >= slots.length) return slots;
  const out = [...slots];
  [out[i], out[j]] = [out[j], out[i]];
  return out;
}

/** Slot i becomes `slot`; if that choice is already in another slot, the two swap places. */
export function setSlot(slots, i, slot) {
  const s = cleanSlot(slot);
  if (!s || i < 0 || i >= slots.length) return slots;
  const out = [...slots];
  const other = out.findIndex((x, j) => j !== i && slotValue(x) === slotValue(s));
  if (other >= 0) out[other] = out[i];
  out[i] = s;
  return out;
}

/** The session of an agent slot now: its newest live row, else its newest. */
function rowFor(key, rows) {
  const c = (rows || []).filter((r) => agentKey(r) === key);
  if (!c.length) return null;
  return c.reduce((a, b) => (Boolean(b.live) !== Boolean(a.live) ? (b.live ? b : a) : (b.last_active || 0) > (a.last_active || 0) ? b : a));
}

/** What the app gets: each slot with its session now.
 *  ctx: current (sid of "Talk goes to"), pinned [{sid, name, voice, speed}] in pin order,
 *  lastSpoke (sid), operator (sid), rows (the roster), nameOf(sid), voiceFor(sid) -> {voice, speed}. */
export function resolveSlots(slots, { current = "", pinned = [], lastSpoke = "", operator = "", rows = [], nameOf = () => "", voiceFor = () => ({}) } = {}) {
  const agent = (sid, name) => {
    if (!sid) return { sid: "", name: String(name || "") };
    const v = voiceFor(sid) || {};
    return { sid, name: String(nameOf(sid) || name || ""), voice: String(v.voice || ""), speed: Number(v.speed ?? 1) };
  };
  const has = (sid) => Boolean(sid) && rows.some((r) => r.session_id === sid);
  return normalizeSlots(slots).map((s) => {
    if (s.kind === "current") return { ...s, ...agent(current || "") };
    if (s.kind === "lastSpoke") return { ...s, ...agent(has(lastSpoke) ? lastSpoke : "") };
    if (s.kind === "operator") return { ...s, ...agent(has(operator) ? operator : "") };
    if (s.kind === "pin") {
      const p = pinned[s.n - 1];
      return p ? { ...s, sid: p.sid, name: String(p.name || ""), voice: String(p.voice || ""), speed: Number(p.speed ?? 1) } : { ...s, sid: "", name: "" };
    }
    if (s.kind === "agent") {
      const r = rowFor(s.key, rows);
      return { ...s, ...agent(r?.session_id || "", s.name) };
    }
    return { ...s };
  });
}

/** The slots a press can land on, in order (as SlotCycle.usable natively): agent slots with
 *  a session, each session once; the flashlight only when the Shortcut runs the press. */
export function usableSlots(resolved, { shortcut = true } = {}) {
  const sids = new Set();
  const out = [];
  resolved.forEach((s, index) => {
    if (KINDS[s.kind].agent) {
      if (!s.sid || sids.has(s.sid)) return;
      sids.add(s.sid);
    } else if (KINDS[s.kind].shortcutOnly && !shortcut) return;
    out.push({ ...s, index });
  });
  return out;
}

/** Settings: what one slot is called ("Pinned agent 1: Operator"). */
export function slotLabel(s) {
  const k = KINDS[s.kind];
  if (s.kind === "pin") return `${k.label} ${s.n}${s.name ? `: ${s.name}` : ""}`;
  if (s.kind === "agent") return s.name || "Agent";
  if (k.agent && s.name) return `${k.label}: ${s.name}`;
  return k.label;
}

/** Settings: why a slot is passed over now ("" when a press can land on it). */
export function skipNote(resolved, i) {
  const s = resolved[i];
  if (!KINDS[s.kind].agent) return "";
  if (!s.sid) return s.kind === "pin" ? `No pinned agent ${s.n} yet: skipped.` : s.kind === "operator" ? "No operator session now: skipped." : "No session now: skipped.";
  return resolved.findIndex((x) => KINDS[x.kind].agent && x.sid === s.sid) < i ? "Same agent as a slot above: skipped." : "";
}
