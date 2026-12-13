// delivery.js: the outbox owns every message until the bridge says the terminal has it.
//
// A message (typed or spoken, any mode) is written to the durable outbox (IndexedDB, key
// "msg:<id>") before it is posted, and stays there until the bridge reports "delivered"
// for its id (bridge delivery.py). Network errors, 5xx, "bridge updating", reconnects and
// reloads all lead to the same post again with backoff, under the same id, so the bridge
// never types it twice. A refusal (4xx) or a bridge "failed" is final: the words are kept
// with the reason, never dropped silently.
//
// States: posting (not yet accepted: offline, updating, retrying), queued, typing (with a
// code and a plain reason when it waits on the terminal), delivered, failed, unknown (a posted
// message older than a day the bridge has forgotten: never posted again). An old bridge
// (no `state` in the 202, no /api/delivery) counts as delivered on acceptance, as before.
//
// In order, per session (2026-11-13, driving out of service): a message waits while an older
// one of the same session is not yet accepted, so the Mac gets them in the order he said them
// (before, each kept its own retry timer and a newer one could land first). `order` is when he
// said it (a recording kept offline is said long before it is sent); holdFor(it) lets the page
// hold one back for an older recording still waiting for its words.
//
// Pure: the page passes post/query/store and timers, so tests run it with a fake clock.

export const RETRY_MS = [1000, 2000, 4000, 8000, 15000];
export const POLL_MS = 1000;
// EVERY ATTEMPT HAS ITS OWN END (Dec 10, 2026; the owner: [the owner's words, omitted]
// ): a post the bridge never answers (a dead socket, the Mac
// gone from the network) gives up after SEND_TIMEOUT_MS, so the next attempt goes on a fresh
// connection instead of one request holding the message (before: 20 s, and no end at all where the
// WebView lacks AbortSignal.timeout). A message with attachments may wait on a copy to another Mac
// (bridge farfiles.py) before it is accepted: it gets longer. The bridge drops a repeat of the same
// id (sessions.py send, main.py send), so a retry of a post that did arrive is never typed twice.
export const SEND_TIMEOUT_MS = 8000;
export const SEND_TIMEOUT_ATTS_MS = 30000;
// An attempt this old when the link comes back (online, reconnect, visible) is given up and made
// again at once (retryNow): it most likely went out on the dead connection.
export const KICK_AFTER_MS = 1500;
export const FAILED_KEEP_MS = 24 * 3600 * 1000; // a failed message stays (with its words) this long
// A posted message older than this that the bridge does not know is not posted again: the
// bridge forgets settled ids after 48 h, so a device offline for days would have an old,
// delivered message typed a second time. It becomes "unknown" instead.
export const UNKNOWN_AFTER_MS = 24 * 3600 * 1000;
const PENDING = new Set(["posting", "queued", "typing"]);
/** When he said it: a kept recording's own time, else when the message was made. */
const orderOf = (it) => it.order ?? it.created ?? 0;
// A deploy restarts the bridge: measured 2026-11-12 (10:02), the phone lost it about 11 s (5 s
// for the restart, the rest its own reload into the new version). Retries inside this window
// stay quiet (the bubble is pending, as for any send); past it the bubble says it is kept.
export const QUIET_RETRY_MS = 12000;

/** True once a send (or an upload) has been failing long enough to say so on the bubble. */
export function retryShown(since, now = Date.now()) {
  return since != null && now - since >= QUIET_RETRY_MS;
}

// A recording held this long for its words no longer holds later messages back (it has its own
// "Kept" line and goes by itself; the Mac is out of reach for those too, in practice).
export const VOICE_ORDER_MAX_MS = 30 * 60 * 1000;

/** The oldest of his recordings (uid, sid, created: when he finished saying it) still waiting for
 *  its words that a message must wait behind: same session, said before it, not itself; or null.
 *  Strict order per session (Dec 6, 2:22 PM): a later message never overtakes an earlier one. */
export function heldBehindVoice(it, recordings, { now = Date.now(), maxMs = VOICE_ORDER_MAX_MS } = {}) {
  const at = orderOf(it);
  let first = null;
  for (const r of recordings || []) {
    if (!r || r.uid === it.id || (it.utterance != null && r.uid === it.utterance) || r.sid !== it.sid || !((r.created || 0) < at) || now - (r.created || 0) > maxMs) continue;
    if (!first || (r.created || 0) < (first.created || 0)) first = r;
  }
  return first;
}

/** Worth posting again: no answer at all (offline, link down) or a 5xx (restarting, updating). */
export function retryable(err) {
  const s = err?.status;
  return s === undefined || s === null || s === 0 || s >= 500;
}

/** Why a post is being retried, in one word the page turns into a sentence. */
export function retryCause(err) {
  if (err?.status === 503 && /updating/i.test(String(err?.detail || err?.message || ""))) return "updating";
  return err?.status ? "server" : "offline";
}

export class Deliveries {
  constructor({ post, query, store, now = () => Date.now(), setTimer = (f, ms) => setTimeout(f, ms), clearTimer = (t) => clearTimeout(t), onChange = () => {}, holdFor = () => false, onAttempt = () => {} }) {
    this.onAttempt = onAttempt; // (item, {n, ms, outcome, status}) per real post: "accepted" | "retry" | "timeout" | "kicked" | "refused"
    this.post = post;
    this.holdFor = holdFor; // (item) -> true: an older message of his (not a delivery yet) goes first // (item) -> 202 body {turn_id, state?, ...}; throws {status, detail}
    this.query = query; // (ids) -> {items: {id: view}}; throws {status} (404 on an old bridge)
    this.store = store; // {put(record), del(key)}
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.onChange = onChange; // (item, prevState) for the bubble, the sounds and telemetry
    this.items = new Map();
    this.lifecycle = null; // true: the bridge reports delivery; false: an old bridge
    this.pollTimer = null;
    this.polling = false;
  }

  get(id) {
    return this.items.get(id) || null;
  }

  /** Not yet delivered (and not failed), optionally for one session. */
  pending(sid = null) {
    return [...this.items.values()].filter((it) => PENDING.has(it.state) && (sid == null || it.sid === sid));
  }

  isPending(id) {
    const it = this.items.get(id);
    return Boolean(it && PENDING.has(it.state));
  }

  record(it) {
    const { id, sid, text, shown, utterance, atts, created, order, state, turnId, code, reason, posted, attempts, sound, chimed, confirmOnly, kind, settledAt, brief, talkAt } = it;
    // brief: a "Briefly" message (posted with brief, so a post after a reload keeps the one-line note).
    // talkAt: when his talk or typing for it began (the bridge's send cut; app.js noteMsgStart).
    return { id: `msg:${id}`, msg: true, mid: id, sid, text, shown, utterance, atts, created, order, state, turnId, code, reason, posted: Boolean(posted), attempts, sound, chimed, confirmOnly, kind, settledAt, ...(brief ? { brief: true } : {}), ...(talkAt ? { talkAt } : {}) };
  }

  _save(it) {
    try {
      const r = this.store.put(this.record(it));
      if (r?.catch) r.catch(() => {});
    } catch {}
  }

  _changed(it, prev) {
    try {
      this.onChange(it, prev);
    } catch (e) {
      console.warn("delivery onChange", e);
    }
  }

  /** A new message: kept first, then posted. Resolves after the first attempt:
   * {outcome: "accepted" | "pending" | "refused", res?, err?}. */
  async add(spec) {
    const it = { attempts: 0, ...spec, state: "posting", created: spec.created ?? this.now(), posted: false, retries: 0 };
    this.items.set(it.id, it);
    this._save(it);
    this._changed(it, null);
    return this._post(it);
  }

  /** An older message of the same session that is not yet accepted (it goes first), or null. */
  _older(it) {
    const mine = orderOf(it);
    let first = null;
    for (const o of this.items.values()) {
      if (o === it || o.sid !== it.sid || o.posted || !PENDING.has(o.state)) continue;
      if (orderOf(o) < mine && (!first || orderOf(o) < orderOf(first))) first = o;
    }
    return first;
  }

  /** The oldest message of sid waiting for its turn: posted now. */
  _next(sid) {
    const nx = this.pending(sid).filter((x) => !x.posted && !x.inflight && !x.retryTimer).sort((a, b) => orderOf(a) - orderOf(b))[0];
    if (nx) this._post(nx);
  }

  async _post(it) {
    if (it.inflight || !PENDING.has(it.state)) return { outcome: "busy" };
    let held = false;
    try {
      held = Boolean(this.holdFor(it));
    } catch {}
    const older = this._older(it);
    if (older || held) {
      // Waits its turn; its bubble says what the older one's says (offline, updating).
      this.clearTimer(it.retryTimer);
      it.retryTimer = null;
      const cause = older?.cause ?? null;
      if (cause && (it.cause !== cause || it.failingSince == null)) {
        const prev = it.state;
        it.cause = cause;
        it.failingSince ??= older.failingSince ?? this.now();
        this._changed(it, prev);
      } else if (held && !older && !it.heldBehind) {
        // Behind a recording of his still waiting for its words (Dec 6, 2:22 PM): it never
        // overtakes it, and its bubble says it waits behind the earlier message.
        it.heldBehind = true;
        it.heldSince ??= this.now();
        this._changed(it, it.state);
      }
      return { outcome: "pending", waiting: true };
    }
    it.heldBehind = false;
    it.inflight = true;
    this.clearTimer(it.retryTimer);
    it.retryTimer = null;
    it.attempts = (it.attempts || 0) + 1;
    const n = it.attempts;
    const t0 = this.now();
    const attempt = this._attempt(it);
    let res;
    try {
      res = await attempt.done;
      attempt.end();
    } catch (err) {
      attempt.end();
      it.inflight = false;
      const prev = it.state;
      const ms = Math.max(0, this.now() - t0);
      if (retryable(err)) {
        it.retries = (it.retries || 0) + 1;
        it.cause = err?.timeout || err?.kicked ? it.cause || "offline" : retryCause(err);
        it.failingSince ??= this.now(); // the bubble stays quiet through a short outage (QUIET_RETRY_MS)
        this._tried(it, { n, ms, outcome: err?.timeout ? "timeout" : err?.kicked ? "kicked" : "retry", status: err?.status ?? null });
        if (err?.kicked) {
          this._changed(it, prev);
          this._post(it); // the link is back: again now, on the new connection
        } else {
          this._schedule(it);
          this._changed(it, prev);
        }
        // The ones waiting behind it say why too (their bubbles, past the quiet window).
        for (const w of this.pending(it.sid)) if (w !== it && !w.posted && !w.inflight && !w.retryTimer && w.cause !== it.cause) this._post(w);
        return { outcome: "pending", err };
      }
      this._tried(it, { n, ms, outcome: "refused", status: err?.status ?? null });
      it.state = "failed";
      it.code = "refused";
      it.reason = String(err?.detail || err?.message || "refused");
      it.settledAt = this.now();
      this._save(it);
      this._changed(it, prev);
      this._next(it.sid);
      return { outcome: "refused", err };
    }
    it.inflight = false;
    this._tried(it, { n, ms: Math.max(0, this.now() - t0), outcome: "accepted", status: 202 });
    it.posted = true;
    it.cause = null;
    it.failingSince = null;
    if (res?.turn_id) it.turnId = res.turn_id;
    if (res?.session_id) it.sid = res.session_id;
    if (res && res.state) {
      this.lifecycle = true;
      this._apply(it, res);
    } else {
      // An old bridge: accepted is all it can say (today's behaviour).
      if (this.lifecycle == null) this.lifecycle = false;
      it.legacy = true;
      this._settle(it, "delivered");
    }
    this._next(it.sid); // the next one of this session, in order
    return { outcome: "accepted", res };
  }

  /** One real post of it, with its own end: settles with the bridge's answer, or fails after
   *  SEND_TIMEOUT_MS ({timeout}) or when the link comes back ({kicked}, retryNow); either aborts the
   *  request (its signal), so WebKit drops that connection. A late answer of an attempt given up is
   *  ignored (the next attempt, same id, gets the bridge's answer about it). */
  _attempt(it) {
    const ctl = typeof AbortController !== "undefined" ? new AbortController() : null;
    let fail = () => {};
    const lost = new Promise((_, bad) => (fail = bad));
    const give = (why) => {
      try {
        ctl?.abort();
      } catch {}
      fail(Object.assign(new Error(why === "timeout" ? "send timed out" : "send made again on the new link"), { [why]: true }));
    };
    const timer = this.setTimer(() => give("timeout"), it.atts?.length ? SEND_TIMEOUT_ATTS_MS : SEND_TIMEOUT_MS);
    let sent;
    try {
      sent = Promise.resolve(this.post(it, { signal: ctl?.signal }));
    } catch (e) {
      sent = Promise.reject(e);
    }
    it.attemptAt = this.now();
    it.kick = () => give("kicked");
    return {
      done: Promise.race([sent, lost]),
      end: () => {
        this.clearTimer(timer);
        it.kick = null;
        sent.catch(() => {}); // a late failure of an attempt given up: nothing to do
        lost.catch(() => {});
      },
    };
  }

  _tried(it, a) {
    try {
      this.onAttempt(it, a);
    } catch {}
  }

  _schedule(it) {
    const ms = RETRY_MS[Math.min((it.retries || 1) - 1, RETRY_MS.length - 1)];
    it.retryAt = this.now() + ms;
    it.retryTimer = this.setTimer(() => {
      it.retryTimer = null;
      this._post(it);
    }, ms);
  }

  _apply(it, v) {
    const prev = it.state;
    const before = `${it.state}|${it.code || ""}|${it.reason || ""}`;
    if (v.turn_id) it.turnId = v.turn_id;
    if (v.session_id) it.sid = v.session_id;
    if (v.waited) it.waited = v.waited;
    it.ahead = v.ahead ?? null;
    // The bridge tries it again by itself (its session was not there, the words never typed): it shows
    // as "Trying again" until delivered, or failed once the bridge gives up (Dec 12).
    it.again = Boolean(v.again);
    if (v.state === "delivered") return this._settle(it, "delivered", v);
    if (v.state === "failed") {
      it.code = v.code || "failed";
      it.reason = v.reason || null;
      return this._settle(it, "failed", v);
    }
    it.state = v.state === "typing" ? "typing" : "queued";
    it.code = v.code || null;
    it.reason = v.reason || null;
    if (it.code && it.code !== "behind" && !it.waited) it.waited = it.code;
    if (before !== `${it.state}|${it.code || ""}|${it.reason || ""}`) {
      this._save(it);
      this._changed(it, prev);
    }
    this._ensurePoll();
  }

  _settle(it, state, v = null) {
    if (!PENDING.has(it.state)) return;
    const prev = it.state;
    it.state = state;
    it.settledAt = this.now();
    if (state === "delivered") {
      it.code = null;
      it.reason = null;
      it.deliveredAt = v?.delivered_at ? v.delivered_at * 1000 : this.now();
      try {
        const r = this.store.del(`msg:${it.id}`);
        if (r?.catch) r.catch(() => {});
      } catch {}
    } else {
      this._save(it); // failed or unknown: the words stay until he dismisses them (or a day passes)
    }
    this._changed(it, prev);
  }

  /** A `delivery` stream event or one entry of a query answer. */
  apply(v) {
    if (!v) return;
    let it = v.id ? this.items.get(v.id) : null;
    if (!it && v.turn_id) it = [...this.items.values()].find((x) => x.turnId === v.turn_id) || null;
    if (!it || !PENDING.has(it.state) || !it.posted) return;
    this.lifecycle = true;
    this._apply(it, v);
  }

  _ensurePoll() {
    if (this.pollTimer || this.lifecycle === false) return;
    if (!this.pending().some((it) => it.posted)) return;
    this.pollTimer = this.setTimer(() => {
      this.pollTimer = null;
      this.poll();
    }, POLL_MS);
  }

  /** Ask the bridge about every posted, undelivered message (any session). */
  async poll() {
    if (this.polling) return;
    const ask = this.pending().filter((it) => it.posted && !it.inflight);
    if (!ask.length) return;
    this.polling = true;
    try {
      const r = await this.query(ask.map((it) => it.id));
      const got = r?.items || {};
      this.lifecycle = true; // an answer at all: this bridge reports delivery (an old one 404s)
      for (const it of ask) {
        const v = got[it.id];
        if (v) this._apply(it, v);
        else if (this.lifecycle && this.now() - (it.created || 0) > UNKNOWN_AFTER_MS) {
          // Too old to post again safely: it may have been delivered long ago.
          it.code = "unknown";
          it.reason = null;
          this._settle(it, "unknown");
        } else if (this.lifecycle) {
          // The bridge does not know it (accepted by an older bridge, or its record was lost):
          // post it again under the same id; the bridge never types an id twice.
          it.posted = false;
          it.state = "posting";
          this._post(it);
        }
      }
    } catch (err) {
      if (err?.status === 404 || err?.status === 405) {
        // An old bridge: no delivery truth to ask for; accepted counts as delivered.
        this.lifecycle = false;
        for (const it of ask) this._settle(it, "delivered");
      }
    } finally {
      this.polling = false;
      this._ensurePoll();
    }
  }

  /** The link is back (online, reconnect, visible, reload): try every waiting post now. */
  retryNow() {
    // An attempt started a while ago most likely went out on the dead connection: given up and made
    // again at once (its catch posts it), rather than waiting out its timeout.
    for (const it of this.pending()) if (it.inflight && it.kick && this.now() - (it.attemptAt || 0) >= KICK_AFTER_MS) it.kick();
    // Oldest first: each session's oldest goes now, the rest follow it in order (_next).
    for (const it of this.pending().sort((a, b) => orderOf(a) - orderOf(b))) if (!it.posted && !it.inflight) this._post(it);
    this.poll();
  }

  /** After a reload: the messages the outbox kept. Failed ones come back as failed (older
   * than a day: forgotten); posted ones are asked about; the rest are posted again. */
  restore(records) {
    const out = [];
    for (const r of records || []) {
      if (!r?.msg || !r.mid || this.items.has(r.mid)) continue;
      if (r.state === "failed" && r.code !== "stale" && this.now() - (r.created || 0) > FAILED_KEEP_MS) {
        this.store.del(r.id);
        continue;
      }
      if (r.state === "unknown" && this.now() - (r.settledAt || r.created || 0) > FAILED_KEEP_MS) {
        this.store.del(r.id);
        continue;
      }
      const it = { ...r, id: r.mid, restored: true, retries: 0 };
      delete it.msg;
      delete it.mid;
      if (it.state !== "failed" && it.state !== "unknown") it.state = it.posted ? "queued" : "posting";
      this.items.set(it.id, it);
      out.push(it);
    }
    for (const it of out) {
      this._changed(it, null);
      if (it.state === "posting") this._post(it);
    }
    this.poll();
    return out;
  }

  /** Words kept on the phone that are not sent by themselves (a recording from over a day
   * ago): shown as not sent, with his words, until he puts them back or discards them. */
  keep(spec) {
    if (!spec?.id || this.items.has(spec.id)) return this.items.get(spec?.id) || null;
    const it = { attempts: 0, retries: 0, ...spec, state: "failed", code: spec.code || "stale", reason: null, posted: false, restored: true, settledAt: this.now() };
    this.items.set(it.id, it);
    this._save(it);
    this._changed(it, null);
    return it;
  }

  /** A message not yet accepted by the bridge, taken back by him (put back in the text field,
   * or discarded): never posted again. False when it may already be on its way (a post in
   * flight, or accepted): then it goes as it is. */
  withdraw(id) {
    const it = this.items.get(id);
    if (!it || it.inflight || it.posted || it.state !== "posting") return false;
    this.clearTimer(it.retryTimer);
    it.retryTimer = null;
    it.state = "withdrawn";
    it.settledAt = this.now();
    this.items.delete(id);
    try {
      const r = this.store.del(`msg:${id}`);
      if (r?.catch) r.catch(() => {});
    } catch {}
    this._changed(it, "posting");
    this._next(it.sid);
    return true;
  }

  /** A failed (or unknown) message he has taken care of (copied back, dismissed). */
  dismiss(id) {
    const it = this.items.get(id);
    if (!it || PENDING.has(it.state)) return;
    this.items.delete(id);
    try {
      const r = this.store.del(`msg:${id}`);
      if (r?.catch) r.catch(() => {});
    } catch {}
  }

  /** Forget settled items from memory after a while (their bubbles are already final). */
  prune(maxAgeMs = 10 * 60 * 1000) {
    const now = this.now();
    for (const [id, it] of this.items) if (it.state === "delivered" && now - (it.settledAt || 0) > maxAgeMs) this.items.delete(id);
  }
}
