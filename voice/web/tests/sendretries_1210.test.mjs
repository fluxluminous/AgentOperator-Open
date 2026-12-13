// Dec 10, 2026, about 4:35 PM: Casey approved the round's circle-back line ([the owner's words, omitted]
// ) and added: "Yeah, that sounds great. It should have tried at least a
// couple times before it sends that message, though."
// So: every post of a message has its own end (delivery.js SEND_TIMEOUT_MS, a fresh attempt after it),
// each attempt is logged, and the round circles back only after STUCK_MS AND at least MIN_FAILS failed
// attempts; a bridge restarting for an update gets up to RESTART_CAP_MS; words not in yet are not a
// failed send; a success before he gets there withdraws the stop. Fake clock, fake bridge.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Deliveries, RETRY_MS, SEND_TIMEOUT_MS, SEND_TIMEOUT_ATTS_MS, KICK_AFTER_MS } from "../delivery.js";
import { createRoundSends, STUCK_MS, MIN_FAILS, RESTART_CAP_MS } from "../roundsend.js";

const here = dirname(fileURLToPath(import.meta.url));
const src = (f) => readFileSync(join(here, "..", f), "utf8");
const T0 = Date.parse("2026-12-10T16:35:00");

function clock() {
  let t = T0;
  let timers = [];
  let seq = 0;
  return {
    now: () => t,
    setTimer: (f, ms) => {
      const id = ++seq;
      timers.push({ id, at: t + ms, f });
      return id;
    },
    clearTimer: (id) => {
      timers = timers.filter((x) => x.id !== id);
    },
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at || a.id - b.id);
        const next = timers[0];
        if (!next || next.at > end) break;
        timers.shift();
        t = next.at;
        next.f();
        for (let i = 0; i < 10; i++) await Promise.resolve();
      }
      t = end;
      for (let i = 0; i < 10; i++) await Promise.resolve();
    },
  };
}

const httpErr = (status, detail = "") => Object.assign(new Error(detail || `HTTP ${status}`), { status, detail });

/** A fake bridge: mode "ok" | "down" (no answer at once: offline, link gone) | "hang" (never answers: a
 *  dead socket) | "updating" (503 while it drains) | "500" | "refuse" (404) | "lost" (takes the message,
 *  then the answer never comes back). It never types an id twice (sessions.py send). */
function fakeBridge() {
  const typed = [];
  const known = new Map();
  const b = {
    mode: "ok",
    typed,
    posts: [],
    signals: [],
    async post(it, { signal } = {}) {
      b.posts.push({ id: it.id, mode: b.mode });
      b.signals.push(signal || null);
      if (b.mode === "down") throw httpErr(undefined, "Load failed");
      if (b.mode === "updating") throw httpErr(503, "bridge updating, send again in a moment");
      if (b.mode === "500") throw httpErr(500, "boom");
      if (b.mode === "refuse") throw httpErr(404, "unknown session");
      const take = () => {
        if (known.has(it.id)) return { ...known.get(it.id), duplicate: true };
        typed.push(it.text);
        const v = { id: it.id, turn_id: `t-${it.id}`, session_id: it.sid, state: "queued" };
        known.set(it.id, v);
        return v;
      };
      if (b.mode === "hang") return new Promise(() => {});
      if (b.mode === "lost") {
        take(); // it arrived; its answer is lost on the dead socket
        return new Promise(() => {});
      }
      return take();
    },
    async query(ids) {
      return { items: Object.fromEntries(ids.filter((i) => known.has(i)).map((i) => [i, known.get(i)])) };
    },
  };
  return b;
}

/** The page's wiring (app.js): deliveries report each attempt to the round's records. */
function rig() {
  const c = clock();
  const b = fakeBridge();
  const log = [];
  const clog = (ev, f) => log.push([ev, f]);
  const sends = createRoundSends({ now: c.now, clog });
  const attempts = [];
  const d = new Deliveries({
    post: (it, o) => b.post(it, o),
    query: (ids) => b.query(ids),
    store: { put: () => {}, del: () => {} },
    now: c.now,
    setTimer: c.setTimer,
    clearTimer: c.clearTimer,
    onChange: (it, prev) => {
      if (it.posted && prev === "posting") sends.accepted(it);
      if (it.state === "failed" && prev !== "failed") sends.failed(it);
    },
    onAttempt: (it, a) => {
      attempts.push({ t: c.now() - T0, ...a });
      sends.attempted(it, { failed: a.outcome !== "accepted" && a.outcome !== "refused" });
    },
  });
  /** His round answer, committed and sent (a typed Send: its words are in at once). Settles with the
   *  first attempt's result, or "in-flight" when that attempt is still waiting (a hang: the fake clock
   *  ends it). */
  const answer = (id = "m1", sid = "tideos") => {
    sends.commit({ uid: id, sid, how: "typed" });
    sends.outcome(id, "sent");
    const first = d.add({ id, sid, text: `answer ${id}`, created: c.now() });
    const ticks = (async () => {
      for (let i = 0; i < 10; i++) await Promise.resolve();
      return { outcome: "in-flight" };
    })();
    return Promise.race([first, ticks]);
  };
  const alive = (e) => d.isPending(e.uid);
  return { c, b, d, sends, attempts, log, answer, alive };
}

test("phone offline: attempts at 0, 1, 3, 7, 15, 30, 45 and 60 s; the line only at 60 s, after them", async () => {
  const { c, b, sends, attempts, answer, alive } = rig();
  b.mode = "down";
  await answer();
  await c.advance(STUCK_MS - 1);
  assert.deepEqual(sends.due({ alive }), [], "not before 60 s");
  assert.deepEqual(attempts.map((a) => a.t), [0, 1000, 3000, 7000, 15000, 30000, 45000]);
  assert.ok(attempts.every((a) => a.outcome === "retry"));
  await c.advance(1);
  const due = sends.due({ alive });
  assert.equal(due.length, 1, "60 s and eight failed attempts: circled back");
  assert.equal(due[0].fails, 8);
  assert.equal(sends.stuck("tideos"), true);
  // The retries go on in the background (15 s apart) after the circle back.
  await c.advance(30000);
  assert.equal(attempts.length, 10);
});

test("three failures then the line; fewer than three by 60 s: it waits for the third", async () => {
  const { c, b, sends, attempts, answer, alive, log } = rig();
  b.mode = "hang"; // a dead socket: each attempt ends at its own timeout (8 s), then a fresh one
  await answer();
  await c.advance(17000);
  assert.deepEqual(attempts.map((a) => [a.t, a.outcome]), [[8000, "timeout"], [17000, "timeout"]]);
  assert.ok(b.signals.slice(0, 2).every((s) => s && s.aborted), "every attempt given up is aborted (its connection dropped)");
  await c.advance(STUCK_MS - 17000);
  // Hang: attempts start at 0, 9, 19, 31, 47 s and each ends 8 s later: five failed by 55 s.
  assert.deepEqual(attempts.map((a) => a.t), [8000, 17000, 27000, 39000, 55000]);
  assert.ok(attempts.every((a) => a.ms === SEND_TIMEOUT_MS));
  const due = sends.due({ alive });
  assert.equal(due.length, 1);
  assert.ok(due[0].fails >= MIN_FAILS);
  assert.ok(log.some(([ev, f]) => ev === "round-send-stuck" && f.fails === 5 && f.tries === 5));
});

test("fewer than three failed attempts at 60 s: no line until the third has failed", () => {
  let t = T0;
  const sends = createRoundSends({ now: () => t });
  sends.commit({ uid: "u1", sid: "coinbot", how: "release" });
  sends.outcome("u1", "sent");
  sends.attempted({ id: "u1", sid: "coinbot" }, { failed: true });
  sends.attempted({ id: "u1", sid: "coinbot" }, { failed: true });
  t += STUCK_MS + 5000;
  assert.deepEqual(sends.due(), [], "two failures only");
  sends.attempted({ id: "u1", sid: "coinbot" }, { failed: true });
  assert.equal(sends.due().length, 1, "the third failed: now");
});

test("success on the second try: no line, the answer counts accepted", async () => {
  const { c, b, sends, attempts, answer, alive, log } = rig();
  b.mode = "down";
  await answer();
  b.mode = "ok";
  await c.advance(RETRY_MS[0]);
  assert.deepEqual(attempts.map((a) => a.outcome), ["retry", "accepted"]);
  assert.equal(sends.unsettled(), 0);
  await c.advance(STUCK_MS * 2);
  assert.deepEqual(sends.due({ alive }), []);
  assert.equal(sends.stuck("tideos"), false);
  assert.ok(!log.some(([ev]) => ev === "round-send-stuck"));
  assert.deepEqual(b.typed, ["answer m1"]);
});

test("duplicate delivery prevented: the first post arrived but its answer was lost; the retry is the same id and typed once", async () => {
  const { c, b, d, answer, attempts } = rig();
  b.mode = "lost";
  await answer();
  await c.advance(SEND_TIMEOUT_MS);
  assert.deepEqual(attempts.map((a) => a.outcome), ["timeout"]);
  b.mode = "ok";
  await c.advance(RETRY_MS[0]);
  assert.deepEqual(attempts.map((a) => a.outcome), ["timeout", "accepted"]);
  assert.deepEqual(b.posts.map((p) => p.id), ["m1", "m1"], "same client id on every attempt");
  assert.deepEqual(b.typed, ["answer m1"], "the bridge typed it once");
  assert.equal(d.get("m1").state, "queued");
  // The bridge side: a repeat of a known id is answered from it, and a repeat while the first is
  // still being handled too (bridge tests: test_same_message_id_is_typed_once_across_retry_and_restart,
  // test_retry_while_the_first_post_is_still_handled_is_never_handled_twice).
  const main = readFileSync(join(here, "..", "..", "bridge", "app", "main.py"), "utf8");
  assert.match(main, /if ref and ref in _SENDS_IN_HAND:/);
  assert.match(main, /known = m\.delivery\.find\(ref\) if ref else None/);
});

test("bridge restarting for an update: no line at 60 s; it keeps trying and is withdrawn when the bridge is back", async () => {
  const { c, b, sends, attempts, answer, alive, log } = rig();
  b.mode = "updating";
  await answer();
  await c.advance(STUCK_MS + 5000);
  assert.ok(attempts.length >= MIN_FAILS);
  assert.deepEqual(sends.due({ alive, restarting: true }), [], "the bridge is restarting: not declared failed at 60 s");
  assert.ok(log.some(([ev, f]) => ev === "round-send-wait" && f.why === "restarting"));
  b.mode = "ok"; // back after about 70 s
  await c.advance(15000);
  assert.equal(attempts.at(-1).outcome, "accepted");
  assert.deepEqual(sends.due({ alive, restarting: false }), []);
  assert.equal(sends.unsettled(), 0);
  assert.ok(!log.some(([ev]) => ev === "round-send-stuck"));
});

test("bridge restarting past the cap (3 minutes): the line comes then", async () => {
  const { c, b, sends, answer, alive } = rig();
  b.mode = "down";
  await answer();
  await c.advance(RESTART_CAP_MS - 1);
  assert.deepEqual(sends.due({ alive, restarting: true }), []);
  await c.advance(1);
  assert.equal(sends.due({ alive, restarting: true }).length, 1);
});

test("a permanent error (4xx) goes to the existing failure path at once, with one attempt and no retry", async () => {
  const { c, b, d, sends, attempts, answer, alive } = rig();
  b.mode = "refuse";
  const r = await answer();
  assert.equal(r.outcome, "refused");
  assert.deepEqual(attempts.map((a) => [a.outcome, a.status]), [["refused", 404]]);
  assert.equal(d.get("m1").state, "failed");
  assert.equal(sends.unsettled(), 0, "back at once (roundsend.js failed): the failed bubble and its stop first");
  await c.advance(STUCK_MS * 2);
  assert.equal(attempts.length, 1, "never retried");
  assert.deepEqual(sends.due({ alive }), []);
});

test("words not in yet (transcription pending) is not a failed send: no line at 60 s", () => {
  let t = T0;
  const log = [];
  const sends = createRoundSends({ now: () => t, clog: (ev, f) => log.push([ev, f]) });
  sends.commit({ uid: "v1", sid: "surveyor", how: "release" }); // phase "words", nothing to send yet
  t += STUCK_MS * 2;
  assert.deepEqual(sends.due(), []);
  assert.ok(log.some(([ev, f]) => ev === "round-send-wait" && f.why === "no-words-yet"));
  // His words could not reach the bridge to be checked (a real post of them, failed three times): then it counts.
  for (let i = 0; i < 3; i++) sends.attempted({ id: "v1" }, { failed: true, words: true });
  assert.equal(sends.due().length, 1);
});

test("a later answer to the same agent waits behind a failing one: those failures count for it too", () => {
  let t = T0;
  const sends = createRoundSends({ now: () => t });
  sends.commit({ uid: "a", sid: "coinbot", how: "typed" });
  sends.outcome("a", "sent");
  sends.commit({ uid: "b", sid: "coinbot", how: "typed" });
  sends.outcome("b", "sent");
  for (let i = 0; i < 3; i++) sends.attempted({ id: "a", sid: "coinbot" }, { failed: true });
  t += STUCK_MS;
  assert.deepEqual(sends.due().map((e) => e.uid), ["a", "b"]);
});

test("the link comes back (online, reconnect, visible): an attempt hung on the dead socket is made again at once", async () => {
  const { c, b, d, answer, attempts } = rig();
  b.mode = "hang";
  await answer();
  await c.advance(KICK_AFTER_MS);
  b.mode = "ok";
  d.retryNow();
  await c.advance(0);
  assert.deepEqual(attempts.map((a) => a.outcome), ["kicked", "accepted"]);
  assert.ok(b.signals[0].aborted);
  assert.equal(d.get("m1").state, "queued");
  // A fresh attempt (under KICK_AFTER_MS) is left to finish.
  const r2 = rig();
  r2.b.mode = "hang";
  await r2.answer();
  r2.d.retryNow();
  await r2.c.advance(0);
  assert.equal(r2.b.posts.length, 1);
});

test("circled back, then through before he reaches it: the stop is withdrawn and nothing is said", async () => {
  const { c, b, sends, answer, alive } = rig();
  b.mode = "down";
  await answer();
  await c.advance(STUCK_MS);
  assert.equal(sends.due({ alive }).length, 1);
  assert.equal(sends.stuck("tideos"), true);
  b.mode = "ok";
  await c.advance(15000);
  assert.equal(sends.stuck("tideos"), false, "rapidFailedNow drops the stop before the move reads it");
  const app = src("app.js");
  assert.match(app, /\|\| roundSends\.stuck\(sid\);/);
});

test("attachments get a longer limit; the page passes each attempt its signal and logs it", () => {
  assert.equal(SEND_TIMEOUT_MS, 8000);
  assert.equal(SEND_TIMEOUT_ATTS_MS, 30000);
  const app = src("app.js");
  assert.match(app, /post: \(it, o\) => postMessage\(it, o\),/);
  assert.match(app, /clog\("send-attempt", \{ id: it\.id, sid: String\(it\.sid \|\| ""\)\.slice\(0, 8\), n: a\.n, ms: a\.ms, outcome: a\.outcome/);
  assert.match(app, /roundSends\.due\(\{ alive: roundSendAlive, restarting: bridgeRestarting\(\) \}\)/);
  assert.match(app, /updateCycleOpen\(updateSay\.cycle\(\), Date\.now\(\)\)/);
  assert.match(app, /withNetworkRetry\(\(\) => matchText\(local, \{ meta, wake \}\), "stt", \(n, w\) => wordsTried\(uid, w\), stop\)/);
  const api = src("api.js");
  assert.match(api, /signal: signal \|\| timeoutSignal\(20000\)/);
});
