// spokenlog.js: the spoken log. One record for every line the app turns into speech, on every
// device and whatever its source, with the exact words (the owner, Dec 10 about 12:30 PM: [the owner's words, omitted]
//
// ).
//
// client.log says that speech happened (a turn id and a character count); this says what was said,
// by which code path, why, and how it ended. It holds his conversation text, so it never goes into
// client.log: the page posts it to the bridge's own endpoint (POST api/spoken), which keeps it in
// ~/.agentoperator/voice/spoken/<day>.jsonl on the bridge Mac (bridge app/spokenlog.py), local only.
// Read it with `fleet.py spoken` or the fleet tool spoken_log.
//
// Where the records come from (app.js):
//  - the speech queue (audio.js SpeechQueue onEvent): "queued" as each clip is queued (speak(), a
//    resume after a barge-in, Previous), "started" as it sounds, then "finished", "cut" (begun,
//    not heard to its end: why and seconds played) or "dropped" (never sounded: which guard);
//  - speak() itself: "refused" (a guard said no, and which) or "held" (kept for later: a talk, the
//    quiet return, another session's chip, the shell away), since those never reach the queue;
//  - lines said on the cue player over a reply ("Updated.", "Received."), outside the queue.
// The bridge logs each clip it makes (api/tts) as stage "tts" with the same `said` id, so a line is
// on record even if the page's post is lost. Nothing here may delay speech: records are batched,
// posted fire and forget, bounded (drop-oldest, counted in the next batch's `dropped`).

/** Flags of a speak() meta worth keeping on a record (which path and rule it came by). */
export const FLAGS = [
  "force", "pressed", "replay", "system", "sysVoice", "earlier", "fromStart", "owed", "heldNeverHeard",
  "whileTalking", "agentRound", "live", "outage", "urgent", "brief", "pile", "listround", "received",
  "fastAck", "handoffOpening", "roundOpening", "rapidText", "agentName", "greeting", "blocked",
  "attention", "updateLine", "preview", "nameCheck", "convLead", "loopQ", "notDoomed",
];

/** What kind of line this is, from the flags its caller set (an explicit meta.spokenKind wins). */
export function kindOf(meta = {}) {
  const m = meta || {};
  if (typeof m.spokenKind === "string" && m.spokenKind) return m.spokenKind;
  if (m.agentName) return "name";
  if (m.greeting) return "greeting";
  if (m.handoffOpening) return "handoff-opening";
  if (m.roundOpening) return "opening";
  if (m.loopQ != null) return "loop-question";
  if (m.convLead) return "lead-in";
  if (m.rapidText) return "round-line";
  if (m.fastAck || m.received) return "ack";
  if (m.blocked) return "blocked";
  if (m.attention) return "attention";
  if (m.updateLine) return "update";
  if (m.outage) return "back-online";
  if (m.preview) return "test";
  if (m.nameCheck) return "name-check";
  if (m.pile) return "summary";
  if (m.listround) return "list-round";
  if (m.turn_id != null && !m.system && !m.sysVoice) return "reply";
  if (m.system || m.sysVoice) return "system";
  return "line";
}

/** His action (a press, a replay, Previous, a test in Settings) or the app by itself. */
export const byOf = (meta = {}) => (meta && (meta.force || meta.pressed || meta.replay || meta.preview) ? "him" : "app");

/** The explicit reason the caller gave, if any (arrival route, unheard-<why>, a plan). */
export function whyOf(meta = {}) {
  for (const k of ["why", "via", "planned", "reason"]) {
    const v = meta?.[k];
    if (typeof v === "string" && v) return v.slice(0, 80);
  }
  return null;
}

export const flagsOf = (meta = {}) => FLAGS.filter((k) => meta && meta[k] != null && meta[k] !== false && meta[k] !== "");

export const TEXT_MAX = 2000;

/** One record. stage: queued, started, finished, cut, dropped, refused, held, handed. */
export function recordOf(stage, { text = "", lead = null, voice = null, sid = null, name = null, meta = {}, said = null, path = null, t = Date.now(), ...extra } = {}) {
  const m = meta || {};
  const r = { t, stage, said, kind: kindOf(m), text: String(text || "").slice(0, TEXT_MAX) };
  if (lead) r.lead = String(lead).slice(0, 200);
  if (sid) r.sid = String(sid);
  if (name) r.name = String(name).slice(0, 60);
  if (voice) r.voice = String(voice).slice(0, 80);
  if (m.turn_id != null) r.turn = String(m.turn_id);
  if (m.index != null) r.index = Number(m.index);
  if (path) r.path = String(path).slice(0, 160);
  const why = whyOf(m);
  if (why) r.why = why;
  r.by = byOf(m);
  const flags = flagsOf(m);
  if (flags.length) r.flags = flags;
  for (const [k, v] of Object.entries(extra)) if (v != null && v !== "") r[k] = v;
  return r;
}

let seq = 0;
/** A short id for one queued line, joinable with the bridge's api/tts record of its clip. */
export function newSaidId(device = "") {
  seq = (seq + 1) % 1e9;
  const dev = String(device || "").replace(/^dev-/, "").slice(0, 4) || "x";
  return `${dev}-${Date.now().toString(36)}-${seq.toString(36)}`;
}

/** The batcher: never blocks, never throws, bounded. post(body) returns a promise. */
export class SpokenLog {
  constructor({ post, max = 400, batch = 100, delayMs = 2000, retryMs = 10000, setTimer = (f, ms) => setTimeout(f, ms), clearTimer = (h) => clearTimeout(h) } = {}) {
    this.post = post;
    this.max = max;
    this.batch = batch;
    this.delayMs = delayMs;
    this.retryMs = retryMs;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.buf = [];
    this.dropped = 0; // records lost to the bound since the last batch that went
    this.sending = false;
    this.timer = null;
  }

  add(rec) {
    try {
      this.buf.push(rec);
      this._trim();
      this._schedule(this.buf.length >= this.batch ? 0 : this.delayMs);
    } catch {}
  }

  _trim() {
    const over = this.buf.length - this.max;
    if (over > 0) {
      this.buf.splice(0, over);
      this.dropped += over;
    }
  }

  _schedule(ms) {
    if (this.timer != null) {
      if (ms > 0) return;
      this.clearTimer(this.timer);
    }
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.flush();
    }, ms);
  }

  /** Send one batch now (if none is on its way). */
  flush() {
    if (this.sending || !this.buf.length || typeof this.post !== "function") return;
    const recs = this.buf.splice(0, this.batch);
    const dropped = this.dropped;
    this.dropped = 0;
    this.sending = true;
    let p;
    try {
      p = Promise.resolve(this.post({ recs, dropped }));
    } catch (e) {
      p = Promise.reject(e);
    }
    p.then(
      () => {
        this.sending = false;
        if (this.buf.length) this._schedule(200);
      },
      () => {
        this.sending = false;
        this.buf.unshift(...recs); // kept for after the gap, still bounded
        this.dropped += dropped;
        this._trim();
        this._schedule(this.retryMs);
      },
    );
  }

  /** What is left, for a last send as the page goes away (sendBeacon). Empties the buffer. */
  takeAll() {
    const recs = this.buf.splice(0);
    const dropped = this.dropped;
    this.dropped = 0;
    return { recs, dropped };
  }
}
