// keptunheard.js: a reply that came while he was busy in its session (holding to talk, typing,
// dictating) and that he neither heard to its end nor had on screen long enough to read is NOT
// marked read or heard by his send (the owner, Dec 6, 2:07 AM, about a [needs you] reply that landed
// during his 50 s hold in OperatorLab: [the owner's words, omitted]
//
// ). Until then his send marked the newest reply read ("replied"), his marker
// counted it answered, and the bridge was told it was seen: no notice, no bolt, no Lightning round.
//
// The rules (pure; app.js wires them, tests/keptunheard.test.mjs):
//  - At his send, a reply of that session that arrived after his talk or typing began, of which
//    nothing has played and that he has not seen (see below), is KEPT unheard (atSend "keep"). His
//    send still ends whatever was playing (his rule of Nov 22: a sent message ends the interrupted
//    reply), and a reply he was hearing is answered as before.
//  - A kept reply that needs him stays in the one open list (rapidfire.js openItems: notice, bolt,
//    Lightning round) whatever his marker, the roster or the receipts' seen flag say, and is offered
//    again after his send, from its first sentence. A kept news reply stays as unseen news.
//  - It closes only when: heard (played to its end, or half played and then his own stop or next:
//    the read rule of readstate.js), seen (in view long enough to read it with the app in front and
//    no hold open: readstate.js dwell, 2 s minimum scaled by its length), or answered (a later send
//    of his in that session after it had started playing). Or after KEPT_MAX_AGE_MS.
//  - Seen means on screen: mostly in view (VISIBLE_FRAC) for dwellNeededMs(words), which is at least
//    DWELL_MIN_MS (2 s), with the page in front, not while he holds a talk. Merely having the session
//    open, or the bubble being drawn while he talks, is not seen.

export const KEPT_MAX_AGE_MS = 48 * 3600 * 1000; // the backlog's reach (rapidfire.js BACKLOG_MS)
export const KEPT_MAX = 20; // per session
export const PREF = "keptUnheard";
// Owed answers (owedanswers.js, Dec 6, 3:10 AM) live in the same store, flagged owed: the reply of a
// turn his own message started. They close only by these (never by being seen, half heard or by a
// later send that did not cut them); a closed one is remembered so it is never owed again.
// "elsewhere": a Mac-typed one (owedanswers.js macOwed) he saw, half heard, read or answered.
export const OWED_CLOSES = new Set(["heard", "summary", "answered", "skipped", "ack", "none", "not-his", "expired", "gone", "elsewhere", "superseded"]); // superseded: his newer send (Dec 6, 10:40 PM: a stop he left is settled)
// A reply cut by his own jump to another session (jumpcut.js, Dec 10, 2026) is kept flagged jump: it
// closes as an owed answer does (heard, his skip, his newer message there, ...) or when a stop that
// presented it is settled by his next or send; never by being seen or half heard.
export const JUMP_CLOSES = new Set([...OWED_CLOSES, "settled"]);
export const CLOSED_PREF = "owedClosed";
export const CLOSED_MAX = 400;

/** At his send in a session, what happens to one reply of it. r: {busy (it first came while he was
 *  holding, dictating or typing there: "hold" or "typing", else null), heard (played to its end),
 *  started (any of it played here), seen (read on screen), ack (an acknowledgement: never a reason)}.
 *  "keep": stays unheard (not read, not seen, not answered); "answered": as before his send. */
export function atSend({ busy = null, heard = false, started = false, seen = false, ack = false } = {}) {
  if (!busy || heard || started || seen || ack) return "answered";
  return "keep";
}

/** Why a reply is read, in the words of the log's reply-marked: played -> heard, dwelled or
 *  tapped -> seen, replied -> answered (readstate.js reasons). */
export function markedHow(reason) {
  if (reason === "played" || reason === "half-played") return "heard";
  if (reason === "dwelled" || reason === "tapped") return "seen";
  if (reason === "replied") return "answered";
  return reason || "other";
}

/** Needs first, the rest after, each group in its own order (Fix 2, Dec 6: "From earlier" played 9
 *  news sentences before a newer [needs you] reply, and his switch then lost it). items: the held
 *  sentences ({meta: {turn_id, at}}); needs(turn): that turn needs him; earlier(x): it came before
 *  his newest message (only those are reordered: a reply to his new message stays after them). */
export function needsFirst(items = [], needs = () => false, earlier = () => true) {
  const list = Array.isArray(items) ? items : [];
  const early = list.filter((x) => earlier(x));
  const late = list.filter((x) => !earlier(x));
  const isNeeds = (x) => x?.meta?.turn_id != null && needs(x.meta.turn_id);
  return [...early.filter(isNeeds), ...early.filter((x) => !isNeeds(x)), ...late];
}

// OLD REPLIES AFTER HIS SEND (the owner, Dec 6, 2026, about 12:50 PM, OperatorLab: [the owner's words, omitted]
//
// ). His 12:46:42 PM send brought back the
// answer to his 12:00:45 message (566643fd44ce, [needs you], 45 minutes old, 3 of 10 sentences heard
// before the page died in the background at 12:01:50): the owed-answer offer after a send
// (app.js keptToOffer) played it "From earlier". The rule now: after he sends, nothing that arrived
// before that message began is started on its own, whatever its kind or heard state. It stays
// kept (unheard, outlined) and counts toward the catch-up summary (pilesum.py). A reply that came
// while he was talking or typing that very message still plays after it ("From earlier").
/** How long a talk or typing stretch may have begun before his send and still be that message's. */
export const MESSAGE_SPAN_MS = 10 * 60 * 1000;
/** When his newest message to a session began (ms): the busy stretch (talking, dictating, typing)
 *  that led to it when one began at most MESSAGE_SPAN_MS before it was sent, else its send time.
 *  sentAt: his newest message (ReadStore.sentAt); busyStart: the start of his last busy stretch. */
export function messageStart({ sentAt = 0, busyStart = 0, spanMs = MESSAGE_SPAN_MS } = {}) {
  if (!sentAt) return 0;
  return busyStart && busyStart <= sentAt && sentAt - busyStart <= spanMs ? busyStart : sentAt;
}
/** Is this kept or owed entry older than his newest message (null if not)? e: {turn, at, keptAt,
 *  owed}; start: messageStart. Returns {why, ageS} for the log (old-reply-held). */
export function heldAsOld(e = {}, { start = 0, now = Date.now() } = {}) {
  const at = Number(e?.at || e?.keptAt || 0);
  if (!start || !at || at >= start) return null;
  return { why: e.owed ? "answer older than his message" : "kept reply older than his message", ageS: Math.round((now - at) / 1000) };
}

// ---------- a replay of a kept reply's bubble is that reply (the owner, Dec 8, 4:59 PM) ----------
// [the owner's words, omitted]
// A reply drawn from history carries no turn id (its bubble has only a time), while its
// kept or owed entry has the live turn id. A replay of that bubble (a scrub, a tap, a play button)
// then counted for nothing: the owed answer stayed unheard, so the next offer (keptToOffer, the 1 s
// releaseHeld net) queued the whole reply again behind the replay, and it played twice.
const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
/** The turn of the kept or owed entry an untagged bubble shows: most of the entry's sentences are in
 *  the bubble's text (at least half of them, 20 characters or all of it, and half the bubble's words). entries: [{turn, texts}];
 *  textsOf(e): its sentences as known. The best match, or null. */
export function turnForBubble(entries = [], text = "", textsOf = (e) => e.texts) {
  const body = norm(text);
  if (!body) return null;
  let best = null;
  for (const e of entries || []) {
    const sents = (textsOf(e) || []).map(norm).filter(Boolean);
    if (!sents.length) continue;
    const hit = sents.filter((s) => body.includes(s));
    const chars = hit.reduce((n, s) => n + s.length, 0);
    const total = sents.reduce((n, s) => n + s.length, 0);
    if (hit.length * 2 < sents.length || chars < Math.min(20, total) || chars * 2 < body.length) continue;
    if (!best || hit.length > best.n) best = { turn: String(e.turn), n: hit.length };
  }
  return best?.turn ?? null;
}
/** A replay of this turn is playing or queued (items: the queue's playing item and its items):
 *  the reply is being heard now, so it is not offered again behind itself. */
export const replayHas = (items = [], turn = null) => turn != null && (items || []).some((x) => x?.meta?.replay && x.meta.turn_id != null && String(x.meta.turn_id) === String(turn));

/** The kept replies, per session, kept in prefs so a reload or relaunch keeps them:
 *  {sid: [{turn, at, texts, declared, keys, why, keptAt, offeredAt}]}. */
export class KeptUnheard {
  constructor(storage, now = () => Date.now()) {
    this.storage = storage; // {get(k, d), set(k, v)}
    this.now = now;
    this.map = null;
    this.closedOwed = null; // "sid|turn" of owed answers already closed (never owed again)
  }

  _closed() {
    if (!this.closedOwed) {
      const raw = this.storage.get(CLOSED_PREF, []);
      this.closedOwed = Array.isArray(raw) ? raw : [];
    }
    return this.closedOwed;
  }

  _load() {
    if (!this.map) {
      const raw = this.storage.get(PREF, null);
      this.map = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
    }
    return this.map;
  }

  _save() {
    this.storage.set(PREF, this.map);
  }

  /** Drop entries past KEPT_MAX_AGE_MS. Returns the closed ones ({sid, turn}). */
  prune() {
    const m = this._load();
    const gone = [];
    const now = this.now();
    for (const [sid, list] of Object.entries(m)) {
      const keep = (list || []).filter((e) => {
        const old = now - (e.at || e.keptAt || 0) > KEPT_MAX_AGE_MS;
        if (old) gone.push({ sid, turn: e.turn, ...(e.owed ? { owed: true } : {}) });
        if (old && e.owed) this._remember(sid, e.turn);
        return !old;
      });
      if (keep.length) m[sid] = keep;
      else delete m[sid];
    }
    if (gone.length) this._save();
    return gone;
  }

  /** Keep a reply of sid unheard. e: {turn, at, texts, declared, keys, why}. True if new. */
  keep(sid, e) {
    if (!sid || e?.turn == null) return false;
    const m = this._load();
    const list = (m[sid] ||= []);
    const had = list.find((x) => String(x.turn) === String(e.turn));
    if (had) {
      Object.assign(had, { texts: e.texts?.length ? e.texts : had.texts, keys: [...new Set([...(had.keys || []), ...(e.keys || [])])] });
      this._save();
      return false;
    }
    list.push({ turn: String(e.turn), at: e.at || this.now(), texts: e.texts || [], declared: e.declared ?? null, keys: e.keys || [`t:${e.turn}`], why: e.why || null, keptAt: this.now(), offeredAt: 0 });
    while (list.length > KEPT_MAX) list.shift();
    this._save();
    return true;
  }

  /** He sent a message from here and it reached the session (its turn id): its reply is owed to his
   *  ears (owedanswers.js). An owed entry with no words yet ("pending": the agent is working). True
   *  if new. A turn closed before is never owed again. */
  expect(sid, turn, at = this.now()) {
    if (!sid || turn == null) return false;
    if (this._closed().includes(`${sid}|${turn}`)) return false;
    const had = this.get(sid, turn);
    if (had) {
      if (!had.owed) (had.owed = true), this._save();
      return false;
    }
    const m = this._load();
    const list = (m[sid] ||= []);
    list.push({ turn: String(turn), at, texts: [], declared: null, keys: [`t:${turn}`], why: "answer", keptAt: this.now(), offeredAt: 0, owed: true, ended: false, heard: [] });
    while (list.length > KEPT_MAX) list.shift();
    this._save();
    return true;
  }

  /** The owed answers of sid, oldest first (pending ones included). */
  owed(sid) {
    return this.list(sid).filter((e) => e.owed);
  }

  /** A sentence of an owed reply came (spoken or quiet): kept with it. Its first words date it. */
  sentence(sid, turn, index, text) {
    const e = this.get(sid, turn);
    if (!e || index == null || !text) return null;
    const texts = [...(e.texts || [])];
    if (texts[index] === text) return e;
    if (!texts.some(Boolean)) e.at = this.now();
    texts[index] = text;
    e.texts = Array.from(texts, (x) => x || "");
    this._save();
    return e;
  }

  /** One sentence of a kept or owed reply was heard here (played to its end). Returns the entry. */
  heardIndex(sid, turn, index) {
    const e = this.get(sid, turn);
    if (!e || index == null) return null;
    const h = new Set((e.heard || []).map(Number));
    if (!h.has(Number(index))) {
      h.add(Number(index));
      e.heard = [...h].sort((a, b) => a - b);
      this._save();
    }
    return e;
  }

  _remember(sid, turn) {
    const c = this._closed();
    const k = `${sid}|${turn}`;
    if (!c.includes(k)) c.push(k);
    while (c.length > CLOSED_MAX) c.shift();
    this.storage.set(CLOSED_PREF, c);
  }

  /** Update what is known of a kept reply (its whole text at its end, the kind its agent declared). */
  update(sid, turn, patch = {}) {
    const e = this.get(sid, turn);
    if (!e) return false;
    if (Array.isArray(patch.texts) && patch.texts.some(Boolean)) e.texts = patch.texts;
    if (patch.ended != null) e.ended = Boolean(patch.ended);
    if (patch.declared != null) e.declared = patch.declared;
    if (patch.keys) e.keys = [...new Set([...(e.keys || []), ...patch.keys])];
    if (patch.offeredAt != null) e.offeredAt = patch.offeredAt;
    if (patch.mac) e.mac = true; // a turn he started at the Mac (owedanswers.js macOwed)
    if (patch.jump) e.jump = true; // cut by his own jump away (jumpcut.js): stays owed
    this._save();
    return true;
  }

  get(sid, turn) {
    if (!sid || turn == null) return null;
    return (this._load()[sid] || []).find((x) => String(x.turn) === String(turn)) || null;
  }

  has(sid, turn) {
    return Boolean(this.get(sid, turn));
  }

  /** The kept replies of sid, oldest first. */
  list(sid) {
    return [...(this._load()[sid] || [])].sort((a, b) => (a.at || 0) - (b.at || 0));
  }

  /** {sid: entries} of every session (for openItems). */
  all() {
    return this._load();
  }

  /** Close a kept reply (heard, seen, answered, gone). An owed answer closes only by one of
   *  OWED_CLOSES (never seen, half heard ...): null then. Returns the entry, or null. */
  close(sid, turn, how) {
    const m = this._load();
    const list = m[sid] || [];
    const i = list.findIndex((x) => String(x.turn) === String(turn));
    if (i < 0) return null;
    if (list[i].owed && !OWED_CLOSES.has(how)) return null;
    if (list[i].jump && !JUMP_CLOSES.has(how)) return null;
    const [e] = list.splice(i, 1);
    if (!list.length) delete m[sid];
    if (e.owed) this._remember(sid, e.turn);
    this._save();
    return e;
  }

  /** Close the kept replies of sid stored under any of these keys (a bubble's turn id or text hash:
   *  a history bubble has no turn id). Returns the closed entries (an owed answer only by one of
   *  OWED_CLOSES). */
  closeByKeys(sid, keys = [], how) {
    const want = new Set(keys || []);
    const hit = (this._load()[sid] || []).filter((e) => (e.keys || [`t:${e.turn}`]).some((k) => want.has(k)));
    return hit.map((e) => this.close(sid, e.turn, how)).filter(Boolean);
  }

  /** The session's id changed (/clear in the operator pane): its kept replies go with it. */
  rename(old, nw) {
    const m = this._load();
    if (!old || !nw || old === nw || !m[old]) return;
    m[nw] = [...(m[nw] || []), ...m[old]];
    delete m[old];
    this._save();
  }
}
