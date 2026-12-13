// Run: node web/tests/linkjudge.test.mjs
// When the link to the Mac counts as down (web/linkjudge.js), with the page's polling simulated
// on a relayed path (reconnect-causes-2026-11-19.md): health polls every 15 s with a 4 s
// timeout, a recheck 3 s after a failed one, the stream's pings every 5 s. During a stall every
// request waits; it is answered when the stall ends if its timeout has not passed.
import assert from "node:assert/strict";
import { LinkJudge, LINK_JUDGE } from "../linkjudge.js";

let passed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);

/** Run the page's checks against one stall. stall: {at, ms} in ms; ws: the stream stalls too
 * (true) or keeps answering (false). Returns what the page would have done. */
function simulate({ at = 20000, ms, ws = true, endAt = 200000, pollEvery = 15000, start = 0 }) {
  const judge = new LinkJudge({ now: () => t });
  let t = start;
  const log = [];
  const stalled = (x) => x >= at && x < at + ms;
  /** When a request sent at x is answered (null: it times out first). */
  const answeredAt = (x, timeout) => {
    const done = stalled(x) ? at + ms + 100 : x + 100;
    return done - x <= timeout ? done : null;
  };
  const events = []; // [time, fn]
  const later = (when, f) => events.push([when, f]);
  let recheck = null;
  const poll = (x) => {
    const done = answeredAt(x, LINK_JUDGE.healthTimeoutMs);
    if (done != null) {
      later(done, () => {
        const r = judge.alive("health");
        if (r) log.push({ t, ...r });
      });
      return;
    }
    later(x + LINK_JUDGE.healthTimeoutMs, () => {
      const r = judge.fail("health", { startedAt: x, err: "Fetch is aborted" });
      if (!r) return;
      if (r.event === "down") log.push({ t, ...r });
      if (recheck == null || recheck <= t) {
        recheck = t + (judge.down ? 3000 : LINK_JUDGE.recheckMs);
        later(recheck, () => poll(t));
      }
    });
  };
  for (let x = start; x < endAt; x += pollEvery) later(x, () => poll(x));
  // While down the page polls every 3 s (setLinkDown); covered by the recheck above.
  // The stream: a ping every 5 s, its pong 100 ms later unless stalled (then at the end).
  if (ws) {
    for (let x = start; x < endAt; x += 5000) {
      const done = stalled(x) ? at + ms + 100 : x + 100;
      later(done, () => {
        const r = judge.alive("ws");
        if (r) log.push({ t, ...r });
      });
    }
  } else {
    for (let x = start; x < endAt; x += 5000) later(x + 100, () => {
      const r = judge.alive("ws");
      if (r) log.push({ t, ...r });
    });
  }
  for (;;) {
    events.sort((a, b) => a[0] - b[0]);
    const e = events.shift();
    if (!e || e[0] > endAt) break;
    t = e[0];
    e[1]();
  }
  return { log, downs: log.filter((x) => x.event === "down"), ups: log.filter((x) => x.event === "up"), ridden: log.filter((x) => x.event === "ridden"), judge };
}

// A stall that starts just before a health poll is the worst case for the health path.
for (const sec of [1, 3, 8]) {
  test(`a ${sec} s stall (stream stalled too): ridden out, never down`, () => {
    for (const at of [14900, 16000, 22000]) {
      const r = simulate({ at, ms: sec * 1000 });
      assert.equal(r.downs.length, 0, `at ${at}: ${JSON.stringify(r.log)}`);
      assert.equal(r.judge.down, false);
      for (const x of r.ridden) assert.ok(x.ms <= sec * 1000 + 4200, JSON.stringify(x));
    }
  });
}
test("an 8 s stall that catches a poll is logged as ridden out, with its length", () => {
  const r = simulate({ at: 15000, ms: 8000 });
  assert.equal(r.downs.length, 0);
  assert.ok(r.ridden.length >= 1, JSON.stringify(r.log));
});
test("a 20 s stall: down, dated from the first failed check, with its evidence; up when it ends", () => {
  const r = simulate({ at: 14900, ms: 20000 });
  assert.equal(r.downs.length, 1, JSON.stringify(r.log));
  const d = r.downs[0];
  assert.ok(d.since >= 14900 && d.since <= 15000, `since ${d.since}`);
  assert.ok(d.t - d.since >= LINK_JUDGE.downAfterMs && d.t - d.since <= 13000, `declared after ${d.t - d.since} ms`);
  assert.ok(d.evidence.fails >= LINK_JUDGE.minFails);
  assert.deepEqual(d.evidence.srcs, ["health"]);
  assert.equal(r.ups.length, 1);
  assert.ok(r.ups[0].t <= 14900 + 20000 + 500, "back as soon as anything answers");
});
test("a real outage (2 min): down within about 12 s, one down and one up, up when it is back", () => {
  const r = simulate({ at: 30000, ms: 120000 });
  assert.equal(r.downs.length, 1, JSON.stringify(r.log));
  assert.ok(r.downs[0].t - 30000 <= 16000, `down ${r.downs[0].t - 30000} ms into it`);
  assert.equal(r.ups.length, 1);
  assert.ok(r.ups[0].t >= 150000 && r.ups[0].t <= 150500);
  assert.ok(r.ups[0].ms >= 110000);
});
test("health fails but the stream keeps answering (17 of Nov 19's 37 episodes): never down", () => {
  const r = simulate({ at: 14900, ms: 60000, ws: false });
  assert.equal(r.downs.length, 0, JSON.stringify(r.log));
});
test("one failed check is never enough, however long it took", () => {
  let t = 0;
  const j = new LinkJudge({ now: () => t });
  t = 30000;
  assert.equal(j.fail("health", { startedAt: 0 }).event, "suspect");
  assert.equal(j.down, false);
  t = 30100;
  assert.equal(j.fail("sessions").event, "down");
});
test("a sign of life between failures starts the count over; evidence never predates it", () => {
  let t = 0;
  const j = new LinkJudge({ now: () => t });
  t = 4000;
  j.fail("health", { startedAt: 0 });
  t = 5000;
  assert.equal(j.alive("ws").event, "ridden");
  t = 9000;
  assert.equal(j.fail("health", { startedAt: 4500 }).event, "suspect");
  assert.equal(j.since, 5000, "not before the pong at 5 s");
  t = 13000;
  assert.equal(j.fail("health", { startedAt: 9500 }).event, "suspect");
  t = 15100;
  assert.equal(j.fail("health", { startedAt: 13500 }).event, "down");
});
test("markDown / markUp: other evidence (the stream did not come back) keeps the judge in step", () => {
  let t = 1000;
  const j = new LinkJudge({ now: () => t });
  j.markDown(500);
  assert.equal(j.down, true);
  assert.equal(j.fail("health"), null, "already down");
  t = 9000;
  const r = j.alive("health");
  assert.equal(r.event, "up");
  assert.equal(r.ms, 8500);
  assert.equal(j.alive("ws"), null);
});

for (const [n, f] of tests) {
  f();
  passed++;
  console.log(`ok - ${n}`);
}
console.log(`${passed} passed`);
