// Run: node web/tests/reconnect.test.mjs
// Reconnect decisions (web/reconnect.js) and BridgeStream (web/api.js) with a fake
// WebSocket, including the 2026-11-09 14:27 phone incident: back from another app the
// socket closed 1006, the reconnect hung in CONNECTING and nothing ever reconnected.
import assert from "node:assert/strict";
import {
  backoffMs, connectTimeoutMs, reconnectAction, watchdogStep, pongMissing, pongOverdue, linkState,
  CONNECT_TIMEOUT_MS, FG_RETRY_MS, FG_RELOAD_MS, PONG_LIMIT_MS, PING_EVERY_MS,
  linkBanner, LINK_QUIET_MS, LINK_LONG_MS, LINK_UPDATING_MS,
} from "../reconnect.js";

let passed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);

test("reconnectAction: a socket stuck connecting is left alone only while young", () => {
  assert.equal(reconnectAction({ readyState: 0, connectAgeMs: 100 }), "wait");
  assert.equal(reconnectAction({ readyState: 0, connectAgeMs: CONNECT_TIMEOUT_MS }), "connect");
});
test("reconnectAction: the foreground replaces a connecting socket and probes an open one", () => {
  assert.equal(reconnectAction({ readyState: 0, connectAgeMs: 50, force: true, probe: true }), "connect");
  assert.equal(reconnectAction({ readyState: 1, force: true, probe: true }), "probe");
  assert.equal(reconnectAction({ readyState: 1 }), "none");
});
test("reconnectAction: closed, closing or no socket connects; a stream closed on purpose never does", () => {
  for (const rs of [2, 3, null]) assert.equal(reconnectAction({ readyState: rs }), "connect");
  assert.equal(reconnectAction({ closed: true, readyState: 3, force: true }), "none");
});
test("reconnectAction: an attempt is young until its own timeout (12 to 15 s on a relayed path)", () => {
  assert.equal(reconnectAction({ readyState: 0, connectAgeMs: 8000, timeoutMs: 13000 }), "wait");
  assert.equal(reconnectAction({ readyState: 0, connectAgeMs: 13000, timeoutMs: 13000 }), "connect");
});
test("watchdogStep: wait, reconnect at 5 s, reload at 30 s, done once open", () => {
  assert.equal(watchdogStep(1000, false), "wait");
  assert.equal(watchdogStep(FG_RETRY_MS, false), "reconnect");
  assert.equal(watchdogStep(FG_RELOAD_MS, false), "reload");
  assert.equal(watchdogStep(FG_RELOAD_MS, true), "done");
});
test("pongMissing: only after 3 s with no message, and only for a bridge that answers pings", () => {
  assert.equal(pongMissing({ sentAt: 0, lastMessageAt: -1, now: 3000, pongSeen: true }), true);
  assert.equal(pongMissing({ sentAt: 0, lastMessageAt: 10, now: 3000, pongSeen: true }), false);
  assert.equal(pongMissing({ sentAt: 0, lastMessageAt: -1, now: 2000, pongSeen: true }), false);
  assert.equal(pongMissing({ sentAt: 0, lastMessageAt: -1, now: 3000, pongSeen: false }), false);
});
test("pongOverdue: a ping unanswered for 10 s (two missed pings), only for a bridge that answers pings", () => {
  assert.equal(PONG_LIMIT_MS, 10000);
  assert.equal(pongOverdue({ pingOutAt: 1000, now: 1000 + PONG_LIMIT_MS - 1, pongSeen: true }), false);
  assert.equal(pongOverdue({ pingOutAt: 1000, now: 1000 + PONG_LIMIT_MS, pongSeen: true }), true);
  assert.equal(pongOverdue({ pingOutAt: 0, now: 1e9, pongSeen: true }), false);
  assert.equal(pongOverdue({ pingOutAt: 1000, now: 1e9, pongSeen: false }), false);
});
test("backoff and connect timeout stay bounded", () => {
  // A10 (2026-12-06): first retry 100 ms (was 400), our own wait capped at 1 s (was 3 s).
  assert.equal(backoffMs(0), 100);
  assert.equal(backoffMs(1), 200);
  assert.equal(backoffMs(3), 800);
  assert.equal(backoffMs(4), 1000);
  assert.equal(backoffMs(20), 1000);
  let at = 0;
  const tries = [];
  for (let n = 0; n < 6; n++) tries.push(Math.round((at += backoffMs(n))));
  assert.deepEqual(tries, [100, 300, 700, 1500, 2500, 3500]); // was 400, 1040, 2064, 3702, 6324, 9324
  assert.equal(CONNECT_TIMEOUT_MS, 12000);
  assert.equal(connectTimeoutMs(0), CONNECT_TIMEOUT_MS);
  assert.equal(connectTimeoutMs(50), 15000);
});
test("linkState", () => {
  assert.equal(linkState(1, true), "open");
  assert.equal(linkState(0, false), "connecting");
  assert.equal(linkState(3, false), "closed");
  assert.equal(linkState(null, false), "closed");
});

// ---- BridgeStream with a fake WebSocket and fake timers ----
let now = 1_000_000;
let timers = [];
let tid = 0;
globalThis.setTimeout = (f, ms = 0) => (timers.push({ id: ++tid, at: now + ms, f }), tid);
globalThis.clearTimeout = (id) => (timers = timers.filter((t) => t.id !== id));
globalThis.setInterval = (f, ms) => {
  const id = ++tid;
  const tick = () => { f(); timers.push({ id, at: now + ms, f: tick }); };
  timers.push({ id, at: now + ms, f: tick });
  return id;
};
globalThis.clearInterval = globalThis.clearTimeout;
Date.now = () => now;
function advance(ms) {
  const end = now + ms;
  for (;;) {
    timers.sort((a, b) => a.at - b.at);
    const t = timers[0];
    if (!t || t.at > end) break;
    timers.shift();
    now = t.at;
    t.f();
  }
  now = end;
}
globalThis.location = { href: "http://bridge.test/v/abc/" };
globalThis.navigator ??= { userAgent: "node" };

const sockets = [];
let hang = false; // new sockets never open or close (the iPhone after a return)
// A relayed path (2026-11-19): with net.autoPong the bridge answers each ping after 50 ms; while
// net.stalled nothing moves (pongs wait, new sockets wait to open) and it all arrives at once
// when the stall ends (stallEnd). net.dead: the path is gone (new sockets never open).
const net = { autoPong: false, stalled: false, dead: false, waiting: [] };
function stallEnd() {
  net.stalled = false;
  const w = net.waiting.splice(0);
  w.forEach((f, i) => setTimeout(f, 50 + i)); // in order: the old socket's pongs first
}
class FakeWS {
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.sent = [];
    this.hangs = hang;
    sockets.push(this);
    if (hang || net.dead) return;
    if (net.stalled) net.waiting.push(() => setTimeout(() => this._open(), 50));
    else setTimeout(() => this._open(), 50);
  }
  _open() { if (this.readyState !== 0) return; this.readyState = 1; this.onopen?.(); }
  send(d) {
    this.sent.push(d);
    if (d !== "ping" || !net.autoPong) return;
    const answer = () => this.readyState === 1 && this.pong();
    if (net.stalled) net.waiting.push(answer);
    else setTimeout(answer, 50);
  }
  close() { this.readyState = 3; }
  die(code = 1006) { this.readyState = 3; this.onclose?.({ code, reason: "", wasClean: false }); }
  pong() { this.onmessage?.({ data: JSON.stringify({ type: "pong" }) }); }
}
globalThis.WebSocket = FakeWS;
const { BridgeStream } = await import("../api.js");

function rig() {
  sockets.length = 0;
  timers = [];
  hang = false;
  Object.assign(net, { autoPong: false, stalled: false, dead: false, waiting: [] });
  const st = [];
  const s = new BridgeStream("sid", () => {}, (status, info) => st.push({ status, ...(info || {}) }));
  advance(100);
  return { s, st, opens: () => st.filter((x) => x.status === "open").length };
}

test("14:27 incident: close 1006 on return, the reconnect hangs; the foreground reconnects at once", () => {
  const { s, st, opens } = rig();
  assert.equal(opens(), 1);
  // away: frozen. Back: the socket dies, the scheduled reconnect hangs in CONNECTING.
  hang = true;
  sockets.at(-1).die(1006);
  advance(500);
  assert.equal(s.ws.readyState, 0);
  assert.equal(opens(), 1);
  hang = false;
  s.foreground("visible");
  advance(100);
  assert.equal(opens(), 2, JSON.stringify(st));
  assert.ok(st.some((x) => x.status === "reconnect" && x.reason === "visible"));
});
test("old behaviour guard: reconnectNow alone also replaces a connect hung past the timeout", () => {
  const { s, opens } = rig();
  hang = true;
  sockets.at(-1).die(1006);
  advance(500);
  hang = false;
  s.reconnectNow("online");
  advance(100);
  assert.equal(opens(), 1, "a young connect is left alone");
  advance(CONNECT_TIMEOUT_MS + 3000); // the connect timeout (6 s on retry 1) fires and retries
  assert.equal(opens(), 2);
});
test("closed right after the foreground: reconnect at once even if that attempt hangs, then the timeout recovers", () => {
  const { s, st, opens } = rig();
  sockets.at(-1).pong();
  s.foreground("app-active");
  hang = true;
  sockets.at(-1).die(1006);
  assert.ok(st.some((x) => x.reason === "closed-after-foreground"));
  advance(1000);
  hang = false;
  advance(CONNECT_TIMEOUT_MS + 1000);
  assert.equal(opens(), 2, JSON.stringify(st));
});
test("foreground with a socket that looks open but is dead: no pong in 3 s counts as closed", () => {
  const { s, st, opens } = rig();
  sockets.at(-1).pong(); // this bridge answers pings
  advance(10);
  const dead = sockets.at(-1);
  s.foreground("visible");
  assert.equal(dead.sent.at(-1), "ping");
  advance(3100);
  assert.ok(st.some((x) => x.status === "closed" && x.reason === "no-pong-visible"), JSON.stringify(st));
  assert.equal(opens(), 2);
});
test("foreground with a live socket: the pong keeps it", () => {
  const { s, st, opens } = rig();
  sockets.at(-1).pong();
  advance(10);
  s.foreground("visible");
  advance(20);
  sockets.at(-1).pong();
  advance(4000);
  assert.equal(opens(), 1);
  assert.ok(!st.some((x) => x.status === "closed"));
});
test("watchdog: a young attempt is left alone at 5 s, its own timeout retries it, at 30 s reports dead", () => {
  const { s, st } = rig();
  hang = true;
  sockets.at(-1).die(1006);
  s.foreground("visible");
  advance(FG_RETRY_MS + 10);
  assert.ok(!st.some((x) => x.status === "reconnect" && x.reason === "watchdog"), "a 5 s old attempt through a stall is not restarted");
  advance(CONNECT_TIMEOUT_MS);
  assert.ok(st.some((x) => x.status === "connect-timeout"), JSON.stringify(st));
  advance(FG_RELOAD_MS);
  const dead = st.find((x) => x.status === "dead");
  assert.ok(dead, JSON.stringify(st));
  assert.equal(dead.link, "connecting");
});
test("foreground events arriving together count once", () => {
  const { s, st } = rig();
  hang = true;
  sockets.at(-1).die(1006);
  advance(500);
  hang = false;
  s.foreground("visible");
  s.foreground("app-active:native-active");
  s.foreground("pageshow");
  assert.equal(st.filter((x) => x.status === "reconnect" && x.reason !== "closed-after-foreground").length, 1);
});
test("a stream closed on purpose never reconnects", () => {
  const { s, opens } = rig();
  s.close();
  s.foreground("visible");
  advance(20000);
  assert.equal(opens(), 1);
});

// ---- stalls on a relayed path (2026-11-19): ridden out quietly, real outages still seen ----
function relayRig() {
  const r = rig();
  net.autoPong = true;
  advance(PING_EVERY_MS + 200); // the first ping and its pong: this bridge answers pings
  r.st.length = 0;
  return r;
}
const said = (st, status) => st.filter((x) => x.status === status);
for (const sec of [1, 3, 8]) {
  test(`a ${sec} s stall: the socket is kept, nothing said closed, no new socket`, () => {
    const { s, st } = relayRig();
    const first = sockets.at(-1);
    net.stalled = true;
    advance(sec * 1000);
    stallEnd();
    advance(PING_EVERY_MS * 3);
    assert.equal(said(st, "closed").length, 0, JSON.stringify(st));
    assert.equal(said(st, "reconnect").length, 0, JSON.stringify(st));
    assert.equal(sockets.length, 1);
    assert.equal(s.ws, first);
    assert.equal(s.linkState(), "open");
    if (sec >= 8) {
      const r = said(st, "stall-ridden");
      assert.equal(r.length, 1, JSON.stringify(st));
      assert.ok(r[0].ms >= 3000 && r[0].ms <= sec * 1000 + 200, JSON.stringify(r));
    }
  });
}
test("a 20 s stall: closed is said at the pong limit (dated from the silence), a replacement connects beside the socket, the old one answering first stays", () => {
  const { s, st } = relayRig();
  const first = sockets.at(-1);
  const t0 = now;
  net.stalled = true;
  advance(20000);
  const closed = said(st, "closed");
  assert.equal(closed.length, 1, JSON.stringify(st));
  assert.ok(closed[0].since >= t0 && closed[0].since <= t0 + PING_EVERY_MS, "since: the first unanswered ping");
  assert.equal(said(st, "stale").length, 1);
  assert.equal(sockets.length, 2, "a replacement beside the old socket");
  assert.equal(first.readyState, 1, "the old socket is not closed");
  assert.ok(said(st, "connect-timeout").length <= 1, "attempts get 12 s, not 5");
  stallEnd();
  advance(500);
  const open = said(st, "open");
  assert.equal(open.length, 1, JSON.stringify(st));
  assert.equal(open[0].revived, true);
  assert.equal(s.ws, first);
  assert.equal(sockets[1].readyState, 3, "the replacement is dropped");
  advance(PING_EVERY_MS * 3);
  assert.equal(said(st, "closed").length, 1, "no flapping after");
});
test("a 20 s stall where the old socket died: the replacement takes over, the old one never delivers again", () => {
  const events = [];
  sockets.length = 0;
  timers = [];
  hang = false;
  Object.assign(net, { autoPong: true, stalled: false, dead: false, waiting: [] });
  const st = [];
  const s = new BridgeStream("sid", (e) => events.push(e), (status, info) => st.push({ status, ...(info || {}) }));
  advance(PING_EVERY_MS + 200);
  const first = sockets.at(-1);
  first.send = (d) => first.sent.push(d); // dead: pings go nowhere
  net.stalled = true;
  advance(20000);
  stallEnd();
  advance(500);
  assert.equal(s.ws, sockets.at(-1));
  assert.notEqual(s.ws, first);
  assert.equal(first.readyState, 3, "the dead socket is closed once the replacement is open");
  first.onmessage?.({ data: JSON.stringify({ type: "delta", text: "old" }) });
  assert.equal(events.length, 0, "nothing from the old socket");
  assert.equal(s.linkState(), "open");
});
test("a real outage (the path is gone for 2 min): said closed once, connect attempts spaced by their 12 to 15 s timeouts, back when the path is", () => {
  const { s, st } = relayRig();
  net.stalled = true;
  net.dead = true;
  advance(120000);
  assert.equal(said(st, "closed").length, 1, JSON.stringify(st.map((x) => x.status)));
  const tos = said(st, "connect-timeout");
  assert.ok(tos.length >= 6 && tos.length <= 10, `connect timeouts: ${tos.length}`);
  assert.ok(tos.every((x) => x.ms >= 12000), JSON.stringify(tos));
  net.dead = false;
  net.waiting = [];
  net.stalled = false;
  advance(16000);
  assert.ok(said(st, "open").length >= 1, JSON.stringify(st.slice(-5)));
  assert.equal(s.linkState(), "open");
});
test("a socket that really closes is said closed at once and reconnects quickly (a bridge restart)", () => {
  const { st } = relayRig();
  sockets.at(-1).die(1012);
  assert.equal(said(st, "closed").length, 1);
  advance(600);
  assert.equal(said(st, "open").length, 1);
});
test("every message tells the page the link is alive (onAlive)", () => {
  const { s } = relayRig();
  let n = 0;
  s.onAlive = () => n++;
  advance(PING_EVERY_MS * 2 + 200);
  assert.ok(n >= 2, String(n));
});

test("linkBanner: up shows nothing", () => {
  assert.deepEqual(linkBanner({ since: 0, now: 1e6 }), { text: "", recheckMs: 0 });
});
test("linkBanner: one missed health poll (the 2026-11-18 phone, about 3 s) shows nothing", () => {
  const b = linkBanner({ since: 1e6, now: 1e6 + 3100 });
  assert.equal(b.text, "");
  assert.ok(b.recheckMs > 0 && b.recheckMs <= LINK_QUIET_MS - 3100 + 50);
});
test("linkBanner: after the quiet window it says reconnecting, then a long drop says why", () => {
  assert.equal(linkBanner({ since: 1e6, now: 1e6 + LINK_QUIET_MS }).text, "Reconnecting to the Mac");
  assert.ok(linkBanner({ since: 1e6, now: 1e6 + LINK_QUIET_MS }).recheckMs > 0);
  assert.deepEqual(linkBanner({ since: 1e6, now: 1e6 + LINK_LONG_MS }), { text: "Can't reach the Mac. Retrying", recheckMs: 0 });
});
test("linkBanner: an announced restart says Updating at once, even with requests failing", () => {
  const now = 2e6;
  assert.equal(linkBanner({ since: now - 1000, restartingAt: now - 1000, now }).text, "Updating. Back in a moment");
  assert.equal(linkBanner({ since: now - 50000, restartingAt: now - 50000, now }).text, "Updating. Back in a moment");
  // A restart that never came back is an outage like any other.
  assert.equal(linkBanner({ since: now - LINK_UPDATING_MS, restartingAt: now - LINK_UPDATING_MS, now }).text, "Can't reach the Mac. Retrying");
});

for (const [n, f] of tests) {
  f();
  passed++;
  console.log(`ok - ${n}`);
}
console.log(`${passed} passed`);
