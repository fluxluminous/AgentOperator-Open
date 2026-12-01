// catchup.js: what the app does when the link to the Mac comes back after an outage (for
// example driving through areas with no cell service for many minutes, earbuds in, phone locked). Pure helpers (tests/catchup.test.mjs); app.js wires them up.
//
// The round trip on the way back, in this order:
//   1. what was cut mid-speech by the drop: the rest of that reply, from the sentence that was
//      cut, led by "From earlier:" (the sentences whose audio never came are kept in CutStore)
//   2. replies that arrived while the phone was away, oldest first (the bridge's receipts)
//   3. nothing twice: a sentence already said here (spoken keys) is never planned again
// Replies of other sessions the user was talking to are held as their usual notices (never read
// out), and only their names go into the one spoken line, said only when something happened:
//   "Back online, 2 messages sent, 1 reply, X replied."
// The rule of no voice for the link's state still holds: the drop itself is only the link
// sounds (linkcues.js); this line is about the user's messages and replies, said only when something
// was waiting, never after a deploy restart (Settings: "Say what happened when the Mac is back").

export const CUT_KEEP_MS = 6 * 3600 * 1000; // a cut older than this is not resumed
export const CUT_MARGIN_MS = 45000; // a clip that failed up to this long before the drop was noticed belongs to it
export const CUT_MAX = 120;
export const OTHER_NAMES_MAX = 3;

const keyOf = (turn, index) => `${turn}:${index}`;

/** The reply sentences whose audio never came because the link dropped (the queue gave them
 * up: a failed or stalled fetch). Kept per device (storage {get, set}) so a reload or a kill
 * during the outage does not lose them. */
export class CutStore {
  constructor(storage, now = () => Date.now(), key = "linkCuts") {
    this.storage = storage;
    this.now = now;
    this.key = key;
    this.items = this._load();
  }

  _load() {
    try {
      const v = this.storage.get(this.key, []);
      return Array.isArray(v) ? v.filter((x) => x && x.turn_id != null && x.index != null) : [];
    } catch {
      return [];
    }
  }

  _save() {
    try {
      this.storage.set(this.key, this.items);
    } catch {}
  }

  /** A sentence of a reply that was not heard because its audio failed. */
  add({ sid, turn_id, index, text, at = null }) {
    if (!sid || turn_id == null || index == null || !text) return false;
    const k = keyOf(turn_id, index);
    if (this.items.some((x) => keyOf(x.turn_id, x.index) === k)) return false;
    this.items.push({ sid, turn_id: String(turn_id), index: Number(index), text: String(text), at, t: this.now() });
    this.prune();
    return true;
  }

  prune() {
    const old = this.now() - CUT_KEEP_MS;
    this.items = this.items.filter((x) => x.t >= old).slice(-CUT_MAX);
    this._save();
  }

  /** Cut sentences of sid that failed at or after `since` (ms). */
  forSid(sid, since = 0) {
    return this.items.filter((x) => x.sid === sid && x.t >= since);
  }

  /** Done with these (said, or planned): forgotten. keys: "turn:index". */
  drop(keys) {
    const k = new Set(keys);
    const n = this.items.length;
    this.items = this.items.filter((x) => !k.has(keyOf(x.turn_id, x.index)));
    if (this.items.length !== n) this._save();
  }

  clear(sid = null) {
    this.items = sid ? this.items.filter((x) => x.sid !== sid) : [];
    this._save();
  }
}

const toMs = (s) => (s == null ? null : s < 1e12 ? s * 1000 : s);

/**
 * The spoken catch-up of the session on screen, in order (pure). Returns {items, cutTurns,
 * missedTurns}: items are {text, meta: {turn_id, index, at, lead?, outage: true}}.
 *   cuts: CutStore items of this session from this outage
 *   receipts: the bridge's receipt rows of this session (texts, unheard_index, t0, ended)
 *   outageAt: when the link went down (ms)
 *   markerAtDrop: the owner's newest message to the session when the link went down (ms); a reply
 *     that came after the drop answers something the owner said before it
 *   seen(turn): the highest sentence index this page received of that turn before the drop
 *     (-1 when none): only what the page never had counts as arrived while away
 *   isSpoken(turn, index): said here already, or queued now
 *   skipTurn(row): a reply never caught up (confirm only, a quiet routine row, a say- line)
 */
export function catchUpPlan({ cuts = [], receipts = [], outageAt = 0, markerAtDrop = 0, seen = () => -1, isSpoken = () => false, skipTurn = () => false, margin = CUT_MARGIN_MS } = {}) {
  const items = [];
  const planned = new Set();
  const push = (turn, index, text, at, extra = {}) => {
    const k = keyOf(turn, index);
    if (!text || planned.has(k) || isSpoken(turn, index)) return;
    planned.add(k);
    items.push({ text, meta: { turn_id: turn, index, at, outage: true, ...extra } });
  };
  const rows = new Map((receipts || []).map((r) => [String(r.turn_id), r]));
  // 1. Cut mid-speech: by the time the first sentence of each turn failed, then the sentences
  // in order, then the rest of that turn that came later (only in the receipts).
  const byTurn = new Map();
  for (const c of [...cuts].sort((a, b) => a.t - b.t)) {
    if (!byTurn.has(c.turn_id)) byTurn.set(c.turn_id, []);
    byTurn.get(c.turn_id).push(c);
  }
  const cutTurns = [];
  for (const [turn, list] of byTurn) {
    const row = rows.get(String(turn));
    if (row && skipTurn(row)) continue;
    const first = Math.min(...list.map((c) => c.index));
    const at = list[0].at ?? toMs(row?.t0) ?? null;
    const texts = new Map(list.map((c) => [c.index, c.text]));
    if (row) (row.texts || []).forEach((s, i) => i >= first && s && !texts.has(i) && unheardIn(row, i) && texts.set(i, s));
    const n0 = items.length;
    for (const i of [...texts.keys()].sort((a, b) => a - b)) push(turn, i, texts.get(i), at);
    if (items.length > n0) cutTurns.push(turn);
  }
  if (items.length) items[0].meta.lead = "From earlier:";
  // 2. Replies that came while away: turns that started after the drop (or were still going
  // then: only the sentences this page never received), unheard, after the owner's last message.
  const missedTurns = [];
  const since = outageAt - margin;
  const later = (receipts || []).filter((r) => !cutTurns.includes(String(r.turn_id)) && !byTurn.has(String(r.turn_id)))
    .sort((a, b) => (a.t0 ?? a.ts ?? 0) - (b.t0 ?? b.ts ?? 0));
  for (const r of later) {
    const t0 = toMs(r.t0 ?? r.ts);
    const turn = String(r.turn_id);
    if (turn.startsWith("say-") || r.muted || skipTurn(r)) continue;
    const startedAway = t0 != null && t0 >= since;
    const tail = seen(turn); // what the page had of a turn still going at the drop
    if (!startedAway && !(tail >= 0 && (toMs(r.ts) ?? 0) >= since)) continue;
    if (startedAway && markerAtDrop && t0 <= markerAtDrop) continue; // older than the owner's last message then
    const n0 = items.length;
    (r.texts || []).forEach((s, i) => {
      if (!s || !unheardIn(r, i)) return;
      if (!startedAway && i <= tail) return; // the page had it: its fate is the page's (heard, stopped, or a cut)
      push(turn, i, s, t0);
    });
    if (items.length > n0) missedTurns.push(turn);
  }
  return { items, cutTurns, missedTurns };
}

/** Sentence i of a receipt row was not heard (newer bridges list unheard_index; older ones
 * only count: then a row with no sentence heard is all unheard). */
function unheardIn(row, i) {
  if (Array.isArray(row.unheard_index)) return row.unheard_index.includes(i);
  return !row.heard;
}

/** Replies of other sessions that came while away (pure): {sid, name, turns: [{turn_id, at,
 * sentences: [{index, text}]}]} for each session with at least one. sessions: [{sid, name,
 * receipts}]. Their sentences are held as the session's notice, never spoken. */
export function othersMissed({ sessions = [], outageAt = 0, isSpoken = () => false, skipTurn = () => false, margin = CUT_MARGIN_MS } = {}) {
  const out = [];
  for (const s of sessions) {
    const turns = [];
    for (const r of [...(s.receipts || [])].sort((a, b) => (a.t0 ?? a.ts ?? 0) - (b.t0 ?? b.ts ?? 0))) {
      const t0 = toMs(r.t0 ?? r.ts);
      const turn = String(r.turn_id);
      if (t0 == null || t0 < outageAt - margin || turn.startsWith("say-") || r.muted || skipTurn(r)) continue;
      const sentences = [];
      (r.texts || []).forEach((text, index) => text && unheardIn(r, index) && !isSpoken(turn, index) && sentences.push({ index, text }));
      if (sentences.length) turns.push({ turn_id: turn, at: t0, sentences });
    }
    if (turns.length) out.push({ sid: s.sid, name: s.name, turns });
  }
  return out;
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** The one spoken line on the way back, or "" when nothing happened (pure). sent: the owner's
 * messages kept during the outage and sent now; replies: replies of this session that came
 * while away; others: names of other sessions that replied. */
export function backOnlineLine({ sent = 0, replies = 0, others = [] } = {}) {
  if (!sent && !replies && !others.length) return "";
  const parts = ["Back online"];
  if (sent) parts.push(`${plural(sent, "message", "messages")} sent`);
  if (replies) parts.push(plural(replies, "reply", "replies"));
  const names = others.slice(0, OTHER_NAMES_MAX).map((n) => `${n} replied`);
  if (others.length > OTHER_NAMES_MAX) names.push(`${plural(others.length - OTHER_NAMES_MAX, "other session", "other sessions")} replied`);
  return `${[...parts, ...names].join(", ")}.`;
}

/** Was the owner in the middle of something around the outage, so the catch-up is their business even
 * with the phone locked (pure)? Recording, sending, waiting for or hearing a reply when it
 * dropped or while it was down; a live conversation (the shell keeps audio up). */
export function outageEngaged({ activeAtDrop = false, activeDuring = false, live = false, sentDuring = false } = {}) {
  return Boolean(activeAtDrop || activeDuring || live || sentDuring);
}
