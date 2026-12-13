// forwardgate.js: within a session, playback that starts on its own only ever moves forward in time
// (the owner, Dec 6, about 2:55 PM: [the owner's words, omitted]
// ).
//
// The third "jumps back" of the day, and the general rule that closes the class: once a reply of a
// session has been spoken here (fully or partly), nothing older than it starts by itself, whatever
// store it comes from (the unheard catch-up, held replies, the kept and owed answers, "From
// earlier", the Lightning round's arrival, a pile's fallback). An older reply stays outlined and
// unheard: one press of its play button or of Previous plays it, and the bridge counts it into the
// catch-up summary at the next entry. His own press is never stopped.
//
// What happened (client.log, Dec 6, PromoBot 8e6d56cf): 14:47:28 he entered from the session
// list. Two replies there were unheard: 38e1b558b810 ("Yes, the audience is set.", 14:20:17, held
// while he was in another session) and ext-dfd8dd54fd ("It's ready for you to pay ...", 14:29:37).
// The entry catch-up (app.js checkUnheard) put the receipts' unheard reply first and appended the
// held one after it without sorting, so the newest played first (14:47:30) and the 27 minutes older
// one right after it (14:47:48). No guard applied: no message of his since 14:20:08, so the
// after-send hold (old-reply-held) did not engage; two replies, so no pile summary; neither had been
// said, so speech-restart-blocked did not either.
//
// Pure here (tests/forwardgate.test.mjs); app.js wires it at the one place every clip passes before
// it sounds (SpeechQueue shouldPlay) and notes the mark as each clip starts (onPlay).

/** Clocks: a reply's time comes from the Mac (receipts) or the phone (first sight). Within this, two
 *  different replies are not judged older or newer. */
export const FORWARD_SLACK_MS = 2000;
/** Sessions whose mark is kept (oldest dropped). */
export const MARKS_MAX = 300;

/** Why this clip is not judged at all, or null when it is: his press (force, a replay, Previous),
 *  not an agent's reply (a system line, a preview, a pile's summary: no turn), or a round for one
 *  agent, which says each item on his own next or answer. */
export function exemptWhy(meta = {}) {
  const m = meta || {};
  if (m.force || m.replay || m.pressed) return "press";
  if (m.turn_id == null || m.system || m.sysVoice || m.preview || m.pile) return "not-a-reply";
  if (m.agentRound) return "agent-round";
  return null;
}

/** The path that queued it, from its meta (for the log). */
export function pathOf(meta = {}) {
  const m = meta || {};
  if (m.via) return String(m.via);
  if (m.outage) return "catch-up";
  if (m.whileTalking) return "held-release";
  if (m.heldNeverHeard) return "kept";
  if (m.earlier) return "unheard";
  return "live";
}

/** Is this clip older than the newest reply already spoken in its session (mark: {turn, at})? Returns
 *  null (it may play) or {turn, at, markTurn, markAt, behindMs}. A sentence of the same reply as the
 *  mark is never judged here (restartguard.js judges restarts). */
export function backwardBlock(meta = {}, mark = null, { slackMs = FORWARD_SLACK_MS } = {}) {
  const m = meta || {};
  if (exemptWhy(m)) return null;
  if (!mark || mark.at == null || m.at == null) return null;
  if (String(m.turn_id) === String(mark.turn)) return null;
  const behind = Number(mark.at) - Number(m.at);
  if (!(behind > slackMs)) return null;
  return { turn: m.turn_id, at: Number(m.at), markTurn: mark.turn, markAt: Number(mark.at), behindMs: behind };
}

/** Per session, the newest reply spoken there: {turn, at} (at: when that reply began, ms). Kept with
 *  load()/save(obj) (app.js: prefs "forwardMarks"), like the other per-session state. */
export class ForwardMarks {
  constructor({ load = () => ({}), save = () => {}, max = MARKS_MAX } = {}) {
    this.save = save;
    this.max = max;
    let m = {};
    try {
      m = load() || {};
    } catch {}
    this.marks = m && typeof m === "object" ? m : {};
  }

  get(sid) {
    return sid ? this.marks[sid] || null : null;
  }

  /** A clip started sounding (meta: its speak meta, with sid). A reply's later sentences keep the
   *  time it began; a newer reply moves the mark forward; never backward. Returns true if it moved. */
  note(sid, meta = {}) {
    const m = meta || {};
    if (!sid || m.turn_id == null || m.at == null || m.system || m.sysVoice || m.preview || m.pile) return false;
    const cur = this.marks[sid];
    if (cur && String(cur.turn) === String(m.turn_id)) return false;
    if (cur && Number(m.at) <= Number(cur.at)) return false;
    delete this.marks[sid]; // newest last, for the cap
    this.marks[sid] = { turn: String(m.turn_id), at: Number(m.at) };
    const keys = Object.keys(this.marks);
    for (const k of keys.slice(0, Math.max(0, keys.length - this.max))) delete this.marks[k];
    try {
      this.save(this.marks);
    } catch {}
    return true;
  }
}

/** Replies about to be said on entering a session: oldest first, then forward (never newest first
 *  and then back). An unknown time counts as newest; stable for equal times. */
export function forwardOrder(items = [], atOf = (x) => x.at) {
  const t = (v) => (v == null || !Number.isFinite(Number(v)) ? Infinity : Number(v));
  return (items || [])
    .map((x, i) => ({ x, i, at: t(atOf(x)) }))
    .sort((a, b) => (a.at !== b.at ? (a.at < b.at ? -1 : 1) : a.i - b.i))
    .map((e) => e.x);
}
