// roundsend.js: his answer in a Lightning round finishes in the background; the round never waits for it.
//
// Purpose of Lightning round (the owner, Dec 9, 2026, about 7:55 PM): [the owner's words, omitted]
//
// 
//
// The owner, Dec 10, 2026 (about 3:15 PM by the Mac's clock): [the owner's words, omitted]
//
//
// 
//
// The move itself happens at his commit (rapidfire.js decide, committed). This module keeps the answers
// he left behind, from the commit until the bridge accepts them:
//   commit    his release (after the hold-back window) or Send: the answer is on its way (phase "words"
//             while it is transcribed, "sending" once its words went to the bridge).
//   outcome   what the transcript became: "sent" goes on; anything else (empty, noise, cancelled, a
//             wake, a command) was not an answer: the stop he left comes back unanswered (back).
//   live      the agent's opening it answers (the live round): the bridge is told it was answered
//             (liveround.js answered: the agent counts as preparing its next opening) only when the
//             bridge has accepted his words, never before (the agent is not asked for its next opening
//             before it has his answer, and an answer that never arrives is not counted).
//   accepted  the bridge has it (queued, typing or delivered): the bridge owns it now; any live answer
//             waiting for it is marked once.
//   failed    the bridge refused it or it failed for good: back (the existing failed bubble, Put back /
//             Discard, and the round takes him to it first: app.js onFailed).
//   attempted one real try to get his words to the bridge (a post of the message, delivery.js, or the
//             check of his spoken words, app.js) and whether it failed (no answer, a timeout, a 5xx).
//   stuck     not accepted STUCK_MS after the commit AND at least MIN_FAILS real attempts failed: the
//             round circles back to that agent (once), the message still retried in the background.
//             The owner, Dec 10, 2026 (about 4:35 PM), approving the line: [the owner's words, omitted]
//             So a
//             message still waiting for its words (transcription pending: nothing sent yet) is not a
//             failed send and never circles back by itself; and while the bridge is known to be
//             restarting for an update (restarting), the round waits for it up to RESTART_CAP_MS.
// The words themselves live in the outbox and the deliveries (delivery.js, IndexedDB) until the bridge
// confirms them, also across a reload; this record is kept (store) so the live mark and the circle back
// survive a reload too.
//
// Pure: the page passes the clock, the store and the log. Logs (ids and counts, never words):
// round-send-commit, round-send-back, round-send-accepted, round-send-stuck, round-send-live-later,
// round-send-wait (past STUCK_MS but not circled back yet, and why; once per reason).

export const STUCK_MS = 60000; // his proposal's bound: undelivered this long after the commit, the round circles back
export const MIN_FAILS = 3; // "tried at least a couple times": failed attempts before the line is ever said
export const RESTART_CAP_MS = 3 * 60000; // the bridge restarting for an update: kept trying this long before the line
export const KEEP_MS = 30 * 60000; // a record this old is dropped (the deliveries keep the words)
export const TYPED_MATCH_MS = 3000; // a typed send's delivery is made within this of its Send press
export const STORE_KEY = "roundSends";

/** A transcript outcome that is his answer going out (everything else is not an answer). */
export function answerGoes(outcome) {
  return outcome === "sent";
}

/** The line said when the round circles back to an answer that did not go through (approved style:
 *  plain, the agent's proper name). */
export function backLine(who) {
  return `Your answer to ${who || "that agent"} did not go through.`;
}

export function createRoundSends({ now = () => Date.now(), store = null, clog = () => {} } = {}) {
  let list = []; // [{key, uid, sid, at, phase, live, liveLater, circled, kind}]
  // Openings whose answer came back (back): sid -> {n, loop, at}. His next message to that agent accepted
  // by the bridge (a resend after Put back, or a new answer) counts it answered, so the round does not ask
  // him the same question again.
  let backs = {};
  const noteBack = (e) => {
    const l = e.liveLater || e.live;
    if (l && Number(l.n) > 0) backs = { ...backs, [e.sid]: { n: Number(l.n), loop: l.loop || "", at: now() } };
  };
  const short = (sid) => String(sid || "").slice(0, 8);
  const save = () => {
    try {
      store?.set?.(STORE_KEY, list.map(({ key, uid, sid, at, phase, live, liveLater, circled, kind, tries, fails }) => ({ key, uid, sid, at, phase, live, liveLater, circled, kind, tries, fails })));
    } catch {}
  };
  const drop = (e) => {
    list = list.filter((x) => x !== e);
    save();
  };
  const prune = () => {
    const t = now();
    const n = list.length;
    list = list.filter((e) => t - (e.at || 0) < KEEP_MS);
    if (list.length !== n) save();
  };

  /** Back after a reload: the records the store kept (their words are in the outbox). */
  function restore() {
    try {
      const v = store?.get?.(STORE_KEY, []);
      list = Array.isArray(v) ? v.filter((e) => e && e.sid && e.key).map((e) => ({ ...e, restored: true })) : [];
    } catch {
      list = [];
    }
    prune();
    return list.length;
  }

  /** His answer at sid is committed (the round moves him now). uid: the utterance id (a voice send,
   *  the delivery's id too); null for a typed send (bound to its delivery when it is made). live: the
   *  agent's opening it answers ({n, loop}), else null. kind: the stop's kind (logs). */
  function commit({ uid = null, sid, live = null, kind = "", how = "" } = {}) {
    if (!sid) return null;
    prune();
    const key = uid || `typed:${sid}:${now()}`;
    let e = list.find((x) => x.key === key);
    if (e) return e; // a no-op the second time (release, then its transcript)
    e = { key, uid, sid, at: now(), phase: uid ? "words" : "sending", live: live && Number(live.n) > 0 ? { n: Number(live.n), loop: live.loop || "" } : null, kind: kind || "", circled: false, liveLater: null };
    list.push(e);
    save();
    clog("round-send-commit", { sid: short(sid), how: how || undefined, live: e.live ? e.live.n : undefined, kind: kind || undefined });
    return e;
  }

  /** What the transcript of uid became. Not an answer: the record goes and is returned (back: the stop
   *  he left comes back unanswered); else null. */
  function outcome(uid, o) {
    const e = uid ? list.find((x) => x.uid === uid) : null;
    if (!e) return null;
    if (answerGoes(o)) {
      if (e.phase === "words") (e.phase = "sending"), save();
      return null;
    }
    drop(e);
    noteBack(e);
    clog("round-send-back", { sid: short(e.sid), why: String(o || "not-sent"), live: e.live ? e.live.n : undefined });
    return { ...e, why: String(o || "not-sent") };
  }

  /** The record a delivery {id, sid, created} belongs to (binding a typed one to it), or null. */
  function of(it) {
    if (!it) return null;
    const byId = list.find((x) => x.uid && x.uid === it.id);
    if (byId) return byId;
    const t = Number(it.created) || now();
    const e = list.find((x) => !x.uid && x.sid === it.sid && t >= x.at - TYPED_MATCH_MS && t - x.at <= TYPED_MATCH_MS);
    if (e) (e.uid = it.id), save();
    return e || null;
  }

  /** The live round's answer to sid's opening (n) was built into his message: marked at the bridge
   *  only on acceptance. true: deferred (a record of his answer to sid is on its way); false: none, the
   *  caller marks it now (as before). */
  function liveLater(sid, live) {
    const e = [...list].reverse().find((x) => x.sid === sid && x.phase !== "accepted");
    if (!e || !live || !(Number(live.n) > 0)) return false;
    e.liveLater = { n: Number(live.n), loop: live.loop || "" };
    if (!e.live) e.live = { ...e.liveLater };
    save();
    clog("round-send-live-later", { sid: short(sid), n: e.liveLater.n });
    return true;
  }

  /** The bridge accepted delivery it: the record is done. Returns {sid, n, loop} to mark answered
   *  now (once), or null. */
  function accepted(it) {
    const e = of(it);
    const b = it?.sid ? backs[it.sid] : null;
    if (b && (!e || !e.liveLater) && (Number(it.created) || now()) >= b.at - TYPED_MATCH_MS) {
      const { [it.sid]: _, ...rest } = backs;
      backs = rest;
      if (e) drop(e);
      clog("round-send-accepted", { sid: short(it.sid), back: b.n });
      return { sid: it.sid, n: b.n, loop: b.loop };
    }
    if (!e) return null;
    if (e.liveLater) {
      const { [e.sid]: _, ...rest } = backs;
      backs = rest;
    }
    drop(e);
    clog("round-send-accepted", { sid: short(e.sid), ms: Math.max(0, now() - e.at), live: e.liveLater ? e.liveLater.n : undefined, circled: e.circled || undefined });
    return e.liveLater ? { sid: e.sid, ...e.liveLater } : null;
  }

  /** The delivery failed for good: the record goes and is returned (back), or null. */
  function failed(it) {
    const e = of(it);
    if (!e) return null;
    drop(e);
    noteBack(e);
    clog("round-send-back", { sid: short(e.sid), why: "failed", live: e.live ? e.live.n : undefined });
    return { ...e, why: "failed" };
  }

  /** One real attempt to get his words to the bridge. it: a delivery {id, sid, created} (a post of
   *  the message) or, with words, {id: uid, sid} (the check of his spoken words before it is a
   *  message). failed: no answer, a timeout or a 5xx (a refusal goes through failed(), an acceptance
   *  through accepted()). A failed post also counts for his later answers to the same agent that wait
   *  behind it (sent in order: they are not posted while it fails). Returns the record, or null. */
  function attempted(it, { failed: bad = false, words = false } = {}) {
    if (!it) return null;
    const e = words ? list.find((x) => x.uid && x.uid === it.id) || null : of(it);
    if (e) e.tries = (e.tries || 0) + 1;
    if (bad) {
      if (e) e.fails = (e.fails || 0) + 1;
      if (!words) for (const x of list) if (x !== e && x.sid === it.sid && x.phase === "sending") x.fails = (x.fails || 0) + 1;
    }
    if (e || bad) save();
    return e;
  }

  /** Records not accepted STUCK_MS after their commit, with at least MIN_FAILS failed attempts, and
   *  not circled back yet: marked circled and returned (once each). alive(e): false drops a record
   *  whose delivery is already settled or gone. restarting: the bridge is known to be restarting for
   *  an update (the page's update cycle, a 503 "updating"): it waits up to RESTART_CAP_MS instead. */
  function due({ alive = () => true, restarting = false } = {}) {
    prune();
    const out = [];
    for (const e of [...list]) {
      if (!alive(e)) {
        drop(e);
        continue;
      }
      const age = now() - e.at;
      if (e.circled || age < STUCK_MS) continue;
      const why = (e.fails || 0) < MIN_FAILS ? (e.phase === "words" && !(e.fails > 0) ? "no-words-yet" : "few-attempts") : restarting && age < RESTART_CAP_MS ? "restarting" : "";
      if (why) {
        if (e.waitWhy !== why) (e.waitWhy = why), clog("round-send-wait", { sid: short(e.sid), ms: age, why, tries: e.tries || 0, fails: e.fails || 0, phase: e.phase });
        continue;
      }
      e.circled = true;
      out.push(e);
      clog("round-send-stuck", { sid: short(e.sid), ms: age, phase: e.phase, tries: e.tries || 0, fails: e.fails || 0, restarting: restarting || undefined });
    }
    if (out.length) save();
    return out;
  }

  /** His answers not yet accepted (for one session, or all): the round is not complete meanwhile. */
  function unsettled(sid = null) {
    return list.filter((e) => sid == null || e.sid === sid).length;
  }
  /** sid has an answer of his circled back and still not through. */
  function stuck(sid) {
    return list.some((e) => e.sid === sid && e.circled);
  }

  return { commit, outcome, liveLater, accepted, failed, attempted, due, unsettled, stuck, restore, of, get list() { return list; } };
}
