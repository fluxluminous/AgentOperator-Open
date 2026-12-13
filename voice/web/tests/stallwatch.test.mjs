// Run: node --test web/tests/stallwatch.test.mjs
// I-071, Dec 10, 11:15 AM: bluemac's Mac app sat on "Starting..." with no sessions for 16 hours
// (its page reloaded into a bridge restart at 7:26 PM the day before and never ran; closing and
// reopening the window only hid and showed it). The page's own watch (stallwatch.js), walked with a
// fake clock: a stall, then the first reads again, then one reload; the backoff; never during his
// talk or a reply. Plus the timeouts that let a hung first read end (api.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  stallStep, stallGapMs, stallHold, reloadHow, readStreak,
  STALL_RETRY_MS, STALL_RELOAD_MS, STALL_GAP_FIRST_MS, STALL_GAP_CAP_MS, STALL_HOLD_RECHECK_MS,
} from "../stallwatch.js";
import { api, GET_TIMEOUT_MS, lastAnswerAt } from "../api.js";

const T0 = 1796926500000; // Dec 10, 11:15 AM MST

/** Walk the watch the way app.js does: check at each returned wait, retry once, stop at reload. */
function walk({ bootDoneAt = Infinity, answerAt = Infinity, streak = { n: 0, at: 0 }, holdUntil = 0, holdWhy = "playing", until = T0 + 10 * 60000 } = {}) {
  const steps = [];
  let now = T0 + 1000;
  let retried = false;
  while (now <= until) {
    const hold = now < holdUntil ? holdWhy : "";
    const r = stallStep({ now, since: T0, bootDone: now >= bootDoneAt, answeredAt: now >= answerAt ? answerAt : 0, retried, streak, hold });
    steps.push({ at: now - T0, step: r.step });
    if (r.step === "ok" || r.step === "reload") break;
    if (r.step === "retry") retried = true;
    now += Math.max(250, r.waitMs + 50);
  }
  return steps;
}
const kinds = (steps) => steps.map((s) => s.step).filter((s, i, a) => s !== a[i - 1]);

test("a healthy start: boot done and an answer since the load ends the watch", () => {
  const s = walk({ bootDoneAt: T0 + 3000, answerAt: T0 + 2500 });
  assert.equal(s.at(-1).step, "ok"); // app.js also checks at once when boot's first reads are back
  assert.ok(s.at(-1).at <= STALL_RETRY_MS + 100);
  assert.ok(!s.some((x) => x.step === "retry"));
});

test("Dec 10: nothing comes back: at 12 s the first reads again, at 24 s one reload", () => {
  const s = walk({});
  assert.deepEqual(kinds(s), ["wait", "retry", "reload"]);
  const retry = s.find((x) => x.step === "retry");
  const reload = s.find((x) => x.step === "reload");
  assert.ok(retry.at >= STALL_RETRY_MS && retry.at < STALL_RETRY_MS + 1000, `retry at ${retry.at}`);
  assert.ok(reload.at >= STALL_RELOAD_MS && reload.at < STALL_RELOAD_MS + 1000, `reload at ${reload.at}`);
  assert.equal(s.filter((x) => x.step === "reload").length, 1, "once");
});

test("the retry heals it: an answer after the retry and boot done, no reload", () => {
  const s = walk({ bootDoneAt: T0 + 15000, answerAt: T0 + 14000 });
  assert.deepEqual(kinds(s), ["wait", "retry", "ok"]);
});

test("an answer from before the watch began does not count (a page that was fine before a network change)", () => {
  assert.equal(stallStep({ now: T0 + 30000, since: T0, bootDone: true, answeredAt: T0 - 5000, retried: true }).step, "reload");
  assert.equal(stallStep({ now: T0 + 30000, since: T0, bootDone: true, answeredAt: T0 + 1, retried: true }).step, "ok");
});

test("boot not done is a stall even with answers (boot threw or hung)", () => {
  assert.equal(stallStep({ now: T0 + 30000, since: T0, bootDone: false, answeredAt: T0 + 2000, retried: true }).step, "reload");
});

test("never during his talk, a dictation or a reply: held, then reloaded when it ends", () => {
  for (const why of ["recording", "talking", "playing", "unsent", "hidden"]) {
    const s = walk({ holdUntil: T0 + 90000, holdWhy: why });
    const held = s.filter((x) => x.step === "held");
    assert.ok(held.length > 10, `${why}: held while it lasts`);
    const reload = s.find((x) => x.step === "reload");
    assert.ok(reload.at >= 90000 && reload.at < 90000 + STALL_HOLD_RECHECK_MS + 100, `${why}: reload right after (${reload.at})`);
  }
});

test("backoff: 1, 2, 4, then 5 minutes between reloads in a row; never faster than a minute", () => {
  assert.equal(stallGapMs(0), 0);
  assert.equal(stallGapMs(1), STALL_GAP_FIRST_MS);
  assert.equal(stallGapMs(2), 120000);
  assert.equal(stallGapMs(3), 240000);
  assert.equal(stallGapMs(4), STALL_GAP_CAP_MS);
  assert.equal(stallGapMs(40), STALL_GAP_CAP_MS);
  // A page that reloaded 30 s ago (n = 1) and stalls again waits out the minute.
  const s = walk({ streak: { n: 1, at: T0 - 30000 } });
  const reload = s.find((x) => x.step === "reload");
  assert.ok(s.some((x) => x.step === "backoff"));
  assert.ok(reload.at >= 30000, `the reload waits for the minute (${reload.at})`);
  assert.ok(reload.at < 31000);
  // Loads in a row, each stalling: reloads at least a minute apart, growing.
  let streak = { n: 0, at: 0 };
  let since = T0;
  const at = [];
  for (let i = 0; i < 6; i++) {
    let now = since + 1000;
    let retried = false;
    for (;;) {
      const r = stallStep({ now, since, retried, streak });
      if (r.step === "retry") retried = true;
      if (r.step === "reload") break;
      now += Math.max(250, r.waitMs + 50);
    }
    at.push(now);
    streak = { n: streak.n + 1, at: now };
    since = now + 2000; // the fresh page loads
  }
  const gaps = at.slice(1).map((t, i) => t - at[i]);
  gaps.forEach((g, i) => assert.ok(g >= Math.max(60000, stallGapMs(i + 1)), `gap ${i + 1}: ${g}`));
});

test("how: the Mac app starts fresh even without an answer; elsewhere only when the bridge answers", () => {
  assert.equal(reloadHow({ native: true, reachable: false }), "native");
  assert.equal(reloadHow({ native: false, reachable: true }), "reload");
  assert.equal(reloadHow({ native: false, reachable: false }), "wait", "no reload into an error page");
});

test("hold reasons in order; none when idle", () => {
  assert.equal(stallHold({}), "");
  assert.equal(stallHold({ playing: true, unsent: true }), "playing");
  assert.equal(stallHold({ recording: true, talking: true }), "recording");
  assert.equal(stallHold({ updating: true }), "updating");
});

test("the stored streak", () => {
  assert.deepEqual(readStreak(null), { n: 0, at: 0 });
  assert.deepEqual(readStreak("garbage"), { n: 0, at: 0 });
  assert.deepEqual(readStreak('{"n":2,"at":5}'), { n: 2, at: 5 });
});

test("api.js: a GET without its own signal gets a timeout; an answer is noted", async () => {
  assert.equal(GET_TIMEOUT_MS, 20000);
  const seen = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (path, init) => {
    seen.push({ path, init });
    return new Response("[]", { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const before = Date.now();
    await api.sessions();
    await api.voices();
    await api.pins();
    await api.settings();
    await api.voiceDefaults();
    await api.attach("s1");
    await api.clientLog({ events: [] });
    for (const s of seen) assert.ok(s.init.signal, `${s.path} has a timeout`);
    assert.ok(lastAnswerAt() >= before, "the answer is noted for the stall watch");
    seen.length = 0;
    await api.createSession("x");
    assert.equal(seen[0].init.signal, undefined, "other posts unchanged");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("app.js: the refreshes start before the first reads, and boot marks when they are back", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const boot = src.slice(src.indexOf("async function boot()"));
  const first = boot.indexOf("await Promise.all([loadSessions(), loadVoices(), pollHealth(), loadSystemVoice()])");
  assert.ok(first > 0);
  assert.ok(boot.indexOf("setInterval(pollHealth, 15000)") < first, "health refresh first");
  assert.ok(boot.indexOf("setInterval(loadSessions, 20000)") < first, "roster refresh first");
  assert.ok(boot.indexOf('stallArm("load")') < first);
  assert.ok(boot.indexOf("state.bootDone = Date.now()") > first);
  assert.match(src, /api\/attention\?device=[^\n]*signal: timeoutSignal\(15000\)/, "the attention read has a timeout");
  for (const by of ['stallArm("online")', 'stallArm("visible")', 'stallArm("wake")']) assert.ok(src.includes(by), by);
});
