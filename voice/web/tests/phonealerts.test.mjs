import assert from "node:assert/strict";
import { AlertGate, alertWords, catchUp, mountPhoneAlerts, MAX_AGE_MS, promptBannerWords } from "../phonealerts.js";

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
  assert.equal(alertWords(al("a"), (sid) => (sid === "s1" ? "Nick" : "")), "Nick: needs a look");
  assert.equal(alertWords(al("a")), "Bot: needs a look");
  assert.equal(alertWords(al("a", { sid: "", from: "" })), "An agent: needs a look");
  // Dec 12: the name is said once ([the owner's words, omitted])
  assert.equal(alertWords(al("a", { text: "bluemac is stopped at a prompt (x). Tap to answer." }), () => "bluemac"),
    "bluemac is stopped at a prompt (x). Tap to answer.");
  assert.equal(alertWords(al("a", { text: "2DBot needs your permission. Tap to answer." }), () => "2dbot"),
    "2DBot needs your permission. Tap to answer.");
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

function rig({ visible = true, enabled = true, plugin = null, alerts = [], token, raise } = {}) {
  const shown = [], opened = [], urls = [], banners = [];
  const env = { visible, enabled };
  const pa = mountPhoneAlerts({
    gate: new AlertGate(mem()),
    enabled: () => env.enabled,
    visible: () => env.visible,
    show: (text, sid, approval) => (shown.push([text, sid]), banners.push(approval)),
    open: (sid) => opened.push(sid),
    plugin,
    fetchFn: async (u) => (urls.push(u), { ok: true, json: async () => ({ alerts }) }),
    ...(token ? { token } : {}),
    ...(raise ? { raise } : {}),
  });
  return { pa, shown, opened, urls, env, banners };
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
test("hand-over gives the shell the pairing token when paired, for Allow and Deny on its notification", () => {
  const sent = [];
  const plugin = { state: async () => ({}), configure: (o) => sent.push(o) };
  const r = rig({ plugin, token: () => "tok" });
  r.pa.handOver();
  assert.equal(sent[0].token, "tok");
});
test("an approval alert opens its card (Allow and Deny) and no text banner covers it", async () => {
  const raised = [];
  const r = rig({ raise: async (id) => (raised.push(id), true) });
  r.pa.onEvent(live("a", { approval: "ab12" }));
  await new Promise((res) => setTimeout(res, 0));
  assert.deepEqual(raised, ["ab12"]);
  assert.deepEqual(r.shown, []);
  // caught up on coming back to the front: the same
  const t = Date.now() / 1000;
  const r2 = rig({ raise: async () => true, alerts: [al("b", { ts: t - 5, approval: "cd34" })] });
  await r2.pa.front();
  assert.deepEqual(r2.shown, []);
});
test("an approval this page does not know (or no raise) still shows the banner, naming the approval", async () => {
  const r = rig({ raise: async () => false });
  r.pa.onEvent(live("a", { approval: "ab12" }));
  await new Promise((res) => setTimeout(res, 0));
  assert.deepEqual(r.shown, [["Bot: needs a look", "s1"]]);
  assert.deepEqual(r.banners, ["ab12"]);
  const r2 = rig({ raise: async () => { throw new Error("x"); } });
  r2.pa.onEvent(live("b", { approval: "ab12" }));
  await new Promise((res) => setTimeout(res, 0));
  assert.equal(r2.shown.length, 1);
  const r3 = rig();
  r3.pa.onEvent(live("c", { approval: "ab12" }));
  assert.equal(r3.shown.length, 1);
});

test("a prompt banner: none for a session outside Agent Operator, Tap to answer only where a tap can", () => {
  const w = "bluemac is stopped at a prompt (Claude Code login successful). Tap to answer.";
  // his own Terminal session on bluemac: no persona, the app cannot open it
  assert.equal(promptBannerWords(w, { session_id: "x", attachable: false, persona: null, machine: "bluemac" }), null);
  // a fleet agent the app can open: unchanged
  assert.equal(promptBannerWords("2DBot needs your permission. Tap to answer.", { attachable: true, persona: "2DBot" }),
    "2DBot needs your permission. Tap to answer.");
  // a fleet agent the app cannot open: where to answer it, no tap promise, no terminal words
  const far = promptBannerWords("TideOS is stopped at a prompt (Pick a plan). Tap to answer.",
    { attachable: false, persona: "TideOS", machine: "bluemac", machine_display: "Blue Mac" });
  assert.equal(far, "TideOS is stopped at a prompt (Pick a plan). Answer it on Blue Mac.");
  assert.ok(!/tmux|terminal/i.test(far));
  // not in the roster yet: as it is (the card is looked for on the tap)
  assert.equal(promptBannerWords(w, null), w);
});

await Promise.all(pending);
console.log(`# ${n} passed`);
