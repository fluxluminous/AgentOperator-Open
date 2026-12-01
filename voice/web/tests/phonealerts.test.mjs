import assert from "node:assert/strict";
import { AlertGate, alertWords, catchUp, mountPhoneAlerts, MAX_AGE_MS } from "../phonealerts.js";

let n = 0;
const pending = [];
const test = (name, fn) => {
  const r = fn();
  if (r?.then) pending.push(r.then(() => (n++, console.log(`ok - ${name}`))));
  else (n++, console.log(`ok - ${name}`));
};
const mem = () => {
  const m = {};
  return { m, get: (k, d) => (k in m ? JSON.parse(m[k]) : d), set: (k, v) => (m[k] = JSON.stringify(v)) };
};
const NOW = 1_800_000_000_000;
const al = (id, over = {}) => ({ id, ts: NOW / 1000 - 60, priority: 2, text: "needs a look", sid: "s1", from: "Bot", ...over });

test("words: the app's name for the session, else the alert's label, else a plain one", () => {
  assert.equal(alertWords(al("a"), (sid) => (sid === "s1" ? "Quill" : "")), "Quill: needs a look");
  assert.equal(alertWords(al("a")), "Bot: needs a look");
  assert.equal(alertWords(al("a", { sid: "", from: "" })), "An agent: needs a look");
});
test("gate: priority 2 and 3 only", () => {
  const g = new AlertGate(mem());
  assert.equal(g.take(al("a", { priority: 1 }), { nowMs: NOW }), false);
  assert.equal(g.take(al("b", { priority: 0 }), { nowMs: NOW }), false);
  assert.equal(g.take(al("c", { priority: 2 }), { nowMs: NOW }), true);
  assert.equal(g.take(al("d", { priority: 3, ts: NOW / 1000 - 30 }), { nowMs: NOW }), true);
});
test("gate: each alert once, also after a reload", () => {
  const store = mem();
  const g = new AlertGate(store);
  assert.equal(g.take(al("a"), { nowMs: NOW }), true);
  assert.equal(g.take(al("a"), { nowMs: NOW }), false);
  assert.equal(new AlertGate(store).take(al("a"), { nowMs: NOW }), false);
});
test("gate: off shows nothing; too old or empty shows nothing", () => {
  const g = new AlertGate(mem());
  assert.equal(g.take(al("a"), { enabled: false, nowMs: NOW }), false);
  assert.equal(g.take(al("b", { ts: (NOW - MAX_AGE_MS - 1000) / 1000 }), { nowMs: NOW }), false);
  assert.equal(g.take(al("c", { text: "" }), { nowMs: NOW }), false);
  assert.equal(g.take({ ts: NOW / 1000, priority: 3, text: "x" }, { nowMs: NOW }), false); // no id
  assert.equal(g.take(al("a"), { nowMs: NOW }), true); // turned off earlier: not marked, shows once on
});
test("gate: the shell's cursor covers what it already notified; never moves back", () => {
  const g = new AlertGate(mem());
  g.advance(NOW / 1000 - 10);
  assert.equal(g.take(al("a", { ts: NOW / 1000 - 20 }), { nowMs: NOW }), false);
  assert.equal(g.take(al("b", { ts: NOW / 1000 - 5 }), { nowMs: NOW }), true);
  g.advance(1);
  assert.equal(g.cursor, NOW / 1000 - 5);
});
test("catch-up: only the newest shows, the rest are marked handled", () => {
  const g = new AlertGate(mem());
  const list = [al("b", { ts: NOW / 1000 - 10 }), al("a", { ts: NOW / 1000 - 50 }), al("c", { priority: 1, ts: NOW / 1000 - 1 })];
  assert.equal(catchUp(g, list, { nowMs: NOW }).id, "b");
  assert.equal(catchUp(g, list, { nowMs: NOW }), null);
});

function rig({ visible = true, enabled = true, plugin = null, alerts = [] } = {}) {
  const shown = [], opened = [], urls = [];
  const env = { visible, enabled };
  const pa = mountPhoneAlerts({
    gate: new AlertGate(mem()),
    enabled: () => env.enabled,
    visible: () => env.visible,
    show: (text, sid) => shown.push([text, sid]),
    open: (sid) => opened.push(sid),
    plugin,
    fetchFn: async (u) => (urls.push(u), { ok: true, json: async () => ({ alerts }) }),
  });
  return { pa, shown, opened, urls, env };
}
const live = (id, over = {}) => al(id, { ts: Date.now() / 1000, ...over });

test("live: shown in front, once; nothing when hidden or off", () => {
  const r = rig();
  r.pa.onEvent(live("a"));
  r.pa.onEvent(live("a")); // the same event on a second stream
  assert.deepEqual(r.shown, [["Bot: needs a look", "s1"]]);
  r.env.visible = false;
  r.pa.onEvent(live("b"));
  r.env.visible = true;
  r.env.enabled = false;
  r.pa.onEvent(live("c"));
  assert.equal(r.shown.length, 1);
});
test("front: takes the shell's cursor and its tapped session, then shows the newest new one", async () => {
  const t = Date.now() / 1000;
  const plugin = { state: async () => ({ cursor: t - 30, open: "s9" }), configure: () => {} };
  const r = rig({ plugin, alerts: [al("old", { ts: t - 40 }), al("new", { ts: t - 5, text: "fresh" })] });
  await r.pa.front();
  assert.deepEqual(r.opened, ["s9"]);
  assert.match(r.urls[0], /^api\/alerts\?since=/);
  assert.equal(Number(decodeURIComponent(r.urls[0].split("=")[1])), t - 30);
  assert.deepEqual(r.shown, [["Bot: fresh", "s1"]]);
});
test("front: off asks nothing; hand-over gives the shell the setting and the cursor", async () => {
  const sent = [];
  const plugin = { state: async () => ({}), configure: (o) => sent.push(o) };
  const r = rig({ plugin, enabled: false, alerts: [live("a")] });
  await r.pa.front();
  assert.equal(r.urls.length, 0);
  r.pa.handOver();
  assert.deepEqual(sent, [{ enabled: false, cursor: 0 }]);
});

await Promise.all(pending);
console.log(`# ${n} passed`);
