// twins.js: one reply is spoken and shown once, even when the bridge sends it twice (Dec 9, 2026).
//
// The owner, Dec 9, 6:26 AM, in PromoBot during a Lightning round (feedback fb-20261209-062648-b703):
// [the owner's words, omitted]. A minute later (fb-20261209-062754-0093) a
// screenshot: his own message twice (his bubble and a "You · terminal" copy) and the reply twice
// ("PromoBot" and "reply · terminal"). The cause was the bridge's: after a clear, two relays
// followed one transcript, so each record became two turns 0.02 to 0.11 s apart (relay.py
// Follower._orphaned, sessions.py _retire_duplicate). This is the page's own guard, so a second copy
// never reaches his ears or the transcript whatever the bridge does:
//
// - Two turns whose text is the same and whose first words came within TWIN_MS of each other are
//   one reply: the later one (its "twin") is dropped, every event of it (sameReply, dropTwins).
// - A "terminal" user message that repeats a message he just sent from this page is an echo, never
//   a second bubble (TwinGuard.check). The reply turn that follows such an echo is held for a
//   moment (at most TWIN_MS after its first words) until it is clear whether the app's own turn
//   carries the same words; it is released untouched when it does not, so a reply is never lost.
// - A twin counts as its original for heard and read (TwinGuard.original, known).
//
// Pure: no DOM, no clock of its own (now is passed in), so tests drive it.

export const TWIN_MS = 2000;
export const ECHO_MS = 10 * 60 * 1000; // his message may wait in a busy terminal's queue that long

const norm = (t) => String(t || "").toLowerCase().replace(/[^\w\s]/g, " ").split(/\s+/).filter(Boolean).join(" ");

/** The words of a reply, for comparing: its non-empty sentences, trimmed, in order. */
export function replyKey(texts) {
  return (Array.isArray(texts) ? texts : [texts]).map((t) => String(t ?? "").trim()).filter(Boolean).join("\n");
}

/** Two replies are one (a twin pair): the same words, first words within ms of each other.
 *  a, b: {texts, at} (at in ms; seconds are read as seconds). Unknown times are never twins. */
export function sameReply(a, b, ms = TWIN_MS) {
  if (!a || !b) return false;
  const k = replyKey(a.texts);
  if (!k || k !== replyKey(b.texts)) return false;
  const at = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : null;
  };
  const x = at(a.at), y = at(b.at);
  return x != null && y != null && Math.abs(x - y) <= ms;
}

/** A list of replies without their twins: the earliest of each pair stays. items: any objects;
 *  id/texts/at read them. Returns {kept, twins: Map(twin id -> kept id)}. */
export function dropTwins(items, { id = (x) => x.turn_id, texts = (x) => x.texts, at = (x) => x.t0, ms = TWIN_MS } = {}) {
  const list = Array.isArray(items) ? items : [];
  const kept = [];
  const twins = new Map();
  for (const x of list) {
    const me = { texts: texts(x), at: at(x) };
    const of = kept.find((k) => id(k) !== id(x) && sameReply({ texts: texts(k), at: at(k) }, me, ms));
    if (of) twins.set(String(id(x)), String(id(of)));
    else kept.push(x);
  }
  return { kept, twins };
}

/** The brief's turns for a plan: each reply once, and none settled (heard, read, left at a stop)
 *  under any of its ids. settled(id): settled here; guard: this page's TwinGuard for sid (a copy it
 *  dropped live is never planned; settled under its original is settled). */
export function onceUnsettled(turns, settled = () => false, guard = null, sid = "") {
  const { kept, twins } = dropTwins(turns);
  const any = (id) => settled(id) || Boolean(guard?.known(sid, id)) || (guard ? settled(guard.original(sid, id)) : false)
    || [...twins].some(([tw, of]) => of === String(id) && settled(tw));
  return kept.filter((t) => !any(t.turn_id));
}

/** The live guard, one per page. check(sid, ev, now) answers each stream event:
 *    null: let it through;
 *    {drop: true, why, of}: never let it through (a twin's event, or an echo of his message);
 *    {hold: true}: kept here for now; release(now) later gives it back (in order) or drops it.
 *  sent(sid, text, now): a message he sent from this page (its words as typed into the terminal and
 *  as shown). original(sid, turn): the turn a twin repeats, else the turn itself. */
export class TwinGuard {
  constructor({ ms = TWIN_MS, echoMs = ECHO_MS, log = () => {} } = {}) {
    this.ms = ms;
    this.echoMs = echoMs;
    this.log = log;
    this.by = new Map(); // sid -> {turns: Map(id -> {key, at, external, own}), twins: Map, sent: [], echo, held: Map}
  }

  _s(sid) {
    const k = String(sid || "");
    let s = this.by.get(k);
    if (!s) this.by.set(k, (s = { turns: new Map(), twins: new Map(), sent: [], echo: 0, held: new Map() }));
    return s;
  }

  sent(sid, text, now = Date.now(), shown = null) {
    const s = this._s(sid);
    const words = [norm(text), norm(shown)].filter(Boolean);
    if (!words.length) return;
    s.sent = s.sent.filter((x) => now - x.at < this.echoMs).concat({ words, at: now });
  }

  original(sid, turn) {
    return this._s(sid).twins.get(String(turn)) || String(turn);
  }

  /** A twin this guard dropped (its original is here another way). */
  known(sid, turn) {
    return this._s(sid).twins.has(String(turn));
  }

  _echo(s, text, now) {
    const w = norm(text);
    if (!w) return false;
    const i = s.sent.findIndex((x) => now - x.at < this.echoMs && x.words.some((v) => v === w || (v.length >= 12 && (w.includes(v) || v.includes(w)))));
    if (i < 0) return false;
    s.sent.splice(i, 1); // each message of his cancels one echo at most
    return true;
  }

  _twinOf(s, id, key, at) {
    for (const [other, t] of s.turns) {
      if (other !== id && t.key && t.key === key && Math.abs(at - t.at) <= this.ms) return other;
    }
    return null;
  }

  _content(ev) {
    if (ev.type === "delta") return String(ev.text || "").trim() ? ev.text : null;
    if (ev.type === "sentence" || ev.type === "quiet_sentence") return ev.text;
    return null;
  }

  check(sid, ev, now = Date.now()) {
    if (!ev || typeof ev !== "object") return null;
    const s = this._s(sid);
    if (ev.type === "user_message") {
      if (ev.source && ev.source !== "background" && this._echo(s, ev.text, now)) {
        s.echo = now; // the reply turn that follows it may be a copy of the app's own turn
        this.log("twin-echo", { sid: String(sid).slice(0, 8), source: ev.source });
        return { drop: true, why: "echo" };
      }
      return null;
    }
    const id = ev.turn_id == null ? "" : String(ev.turn_id);
    if (!id) return null;
    if (s.twins.has(id)) return { drop: true, why: "twin", of: s.twins.get(id) };
    let t = s.turns.get(id);
    if (!t) {
      t = { key: "", at: 0, external: Boolean(ev.external), own: !ev.external, suspect: false };
      // An external turn of his right after an echo of his message: a copy of the app's own turn
      // until its words say otherwise.
      if (ev.external && ev.origin === "him" && s.echo && now - s.echo < this.echoMs) {
        t.suspect = true;
        s.echo = 0;
      }
      s.turns.set(id, t);
      while (s.turns.size > 40) s.turns.delete(s.turns.keys().next().value);
    }
    const text = this._content(ev);
    if (text != null && !t.key) {
      t.key = String(text).trim();
      t.at = now;
      const other = this._twinOf(s, id, t.key, now);
      const o = other ? s.turns.get(other) : null;
      if (o && t.own && o.external) {
        // The app's own turn came second: the external copy goes if it is still held here; one
        // already shown and said cannot be taken back, so both stay (never the app's own turn).
        if (s.held.has(other)) this._twin(s, sid, other, id, "own-after");
        else this.log("twin-kept", { sid: String(sid).slice(0, 8), turn: id, of: other });
      } else if (o) {
        return this._twin(s, sid, id, other, "later"); // the later of the two is the copy
      }
    }
    if (t.suspect) {
      const h = s.held.get(id) || { events: [], since: now, first: 0, endAt: 0 };
      h.events.push(ev);
      if (t.key && !h.first) h.first = now;
      if (ev.type === "turn_end" && !h.endAt) h.endAt = now;
      s.held.set(id, h);
      return { hold: true };
    }
    return null;
  }

  _twin(s, sid, id, of, why) {
    s.twins.set(id, of);
    s.held.delete(id);
    const t = s.turns.get(id);
    if (t) t.suspect = false;
    this.log("twin-dropped", { sid: String(sid).slice(0, 8), turn: id, of, why });
    return { drop: true, why: "twin", of };
  }

  /** Held events whose moment has passed (no own turn with the same words within TWIN_MS of their
   *  first words, or of its end when it had no words): given back in order, for the page now. */
  release(now = Date.now()) {
    const out = [];
    for (const [sid, s] of this.by) {
      for (const [id, h] of s.held) {
        const t = s.turns.get(id);
        const from = h.first || h.endAt;
        const due = from ? now - from > this.ms : now - h.since > this.echoMs;
        if (!due) continue;
        s.held.delete(id);
        if (t) t.suspect = false;
        this.log("twin-released", { sid: String(sid).slice(0, 8), turn: id, n: h.events.length });
        for (const ev of h.events) out.push({ sid, ev });
      }
    }
    return out;
  }
}
