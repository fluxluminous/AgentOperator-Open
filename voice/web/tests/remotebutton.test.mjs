// Run: node web/tests/remotebutton.test.mjs
// Flic (HTTP) buttons, the page side (web/remotebutton.js): which page acts on a press, the
// press targets, the addresses Settings offers, and the press -> run -> ack round trip.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { verdict, targetSid, ADDRESSES, addressFor, seenSet, mountRemoteButtons, STALE_MS } from "../remotebutton.js";
import { ACTIONS_BY_ID } from "../buttonactions.js";

const here = dirname(fileURLToPath(import.meta.url));
let failed = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log("ok  ", name);
  } catch (e) {
    failed++;
    console.log("FAIL", name, "\n   ", e?.message || e);
  }
}

const NOW = 1_000_000;
const ev = (o = {}) => ({ type: "remote_button", id: "p1", action: "toggle", device: "dev-phone", at: NOW - 100, ...o });

await test("only the active device's page acts; unknown device: a visible page", () => {
  const seen = seenSet();
  assert.equal(verdict(ev(), { deviceId: "dev-phone", visible: false, seen, now: NOW }), "act");
  assert.equal(verdict(ev(), { deviceId: "dev-mac", visible: true, seen, now: NOW }), "other-device");
  assert.equal(verdict(ev({ device: "" }), { deviceId: "dev-mac", visible: true, seen, now: NOW }), "act");
  assert.equal(verdict(ev({ device: "" }), { deviceId: "dev-mac", visible: false, seen, now: NOW }), "other-device");
});

await test("a press is run once, and not when it arrives late", () => {
  const seen = seenSet(2);
  seen.add("p1");
  assert.equal(verdict(ev(), { deviceId: "dev-phone", visible: true, seen, now: NOW }), "dup");
  assert.equal(verdict(ev({ id: "p2", at: NOW - STALE_MS - 1 }), { deviceId: "dev-phone", visible: true, seen, now: NOW }), "stale");
  seen.add("p2");
  seen.add("p3"); // p1 falls out of the small set
  assert.equal(seen.has("p1"), false);
  assert.equal(verdict({}, { deviceId: "x", visible: true, seen, now: NOW }), "dup");
});

await test("targets: pinned agents by number, the operator, the last that spoke", () => {
  const o = { pins: ["s1", "s2"], operator: "op", lastSpoke: "ls" };
  assert.equal(targetSid("pin1", o), "s1");
  assert.equal(targetSid("pin2", o), "s2");
  assert.equal(targetSid("pin3", o), null);
  assert.equal(targetSid("operator", o), "op");
  assert.equal(targetSid("lastSpoke", o), "ls");
  assert.equal(targetSid("everyone", o), null);
  assert.equal(targetSid(null, o), null);
});

await test("every address Settings offers is a catalogue press action the bridge accepts", () => {
  for (const a of ADDRESSES) {
    const [id, q] = a.path.split("?");
    const act = ACTIONS_BY_ID[id];
    assert.ok(act && act.press, `${id} is a press action`);
    if (q) assert.ok(id === "toggle" && /^to=(pin[1-9]|operator|lastSpoke)$/.test(q), a.path);
  }
  assert.equal(addressFor("https://mac.example.ts.net:8444/", "toggle"), "https://mac.example.ts.net:8444/api/button/toggle");
});

await test("the bridge's target list matches the page's", () => {
  const py = readFileSync(join(here, "../../bridge/app/remotebutton.py"), "utf8");
  assert.match(py, /TARGETS = \{f"pin\{n\}" for n in range\(1, 10\)\} \| \{"operator", "lastSpoke"\}/);
});

await test("a press runs its action and acks what it did; others are left alone", async () => {
  const ran = [];
  const acks = [];
  const logs = [];
  const rb = mountRemoteButtons({
    deviceId: "dev-phone",
    visible: () => true,
    run: async (action, o) => (ran.push([action, o.to]), "started"),
    ack: async (id, body) => acks.push([id, body]),
    clog: (e, d) => logs.push([e, d]),
  }, { now: () => NOW });
  assert.equal(await rb.onEvent(ev({ to: "pin2" })), "started");
  assert.deepEqual(ran, [["toggle", "pin2"]]);
  assert.deepEqual(acks, [["p1", { result: "started", hidden: false }]]);
  assert.equal(logs[0][0], "remote-button");
  assert.equal(await rb.onEvent(ev()), "dup"); // the same press again (a reconnect replay)
  assert.equal(await rb.onEvent(ev({ id: "p9", device: "dev-mac" })), "other-device");
  assert.equal(ran.length, 1);
  assert.equal(acks.length, 1);
});

await test("a failing action still acks (error), an unknown one is not run", async () => {
  const acks = [];
  let ran = 0;
  const rb = mountRemoteButtons({
    deviceId: "d",
    visible: () => false,
    run: async () => {
      ran++;
      throw new Error("boom");
    },
    ack: async (id, body) => acks.push(body),
  }, { now: () => NOW });
  await rb.onEvent(ev({ id: "a", device: "d" }));
  await rb.onEvent(ev({ id: "b", device: "d", action: "selfdestruct" }));
  assert.equal(ran, 1);
  assert.deepEqual(acks, [{ result: "error", hidden: true }, { result: "unknown", hidden: true }]);
});

await test("every remote press is heard: the press at once, then the release, or the thud when nothing came of it", async () => {
  const heard = [];
  const sounds = { down: (k) => heard.push(["down", k]), up: (k, o) => Promise.resolve(o).then((v) => heard.push(["up", k, v])) };
  const answers = { send: "hold", cancel: "nothing", stop: false, next: undefined, prev: "" };
  const rb = mountRemoteButtons({ deviceId: "d", visible: () => true, sounds, run: async (a) => answers[a], ack: async () => {} }, { now: () => NOW });
  for (const [i, action] of ["send", "cancel", "stop", "next", "prev", "selfdestruct"].entries()) await rb.onEvent(ev({ id: `s${i}`, device: "d", action }));
  await new Promise((r) => setTimeout(r, 0));
  assert.deepEqual(heard.filter((h) => h[0] === "up").map((h) => h[2]), ["release", "nothing", "nothing", "release", "nothing", "nothing"]);
  assert.equal(heard.filter((h) => h[0] === "down").length, 6);
  const order = heard.map((h) => h[0]);
  assert.deepEqual(order.slice(0, 2), ["down", "up"], "press then release, per press");
});

await test("app.js routes remote_button events and shares one action table with the Bluetooth buttons", () => {
  const app = readFileSync(join(here, "../app.js"), "utf8");
  assert.match(app, /case "remote_button":[\s\S]{0,120}remoteButtons\?\.onEvent\(ev\)/);
  assert.match(app, /actions: \{ \.\.\.BUTTON_ACTIONS,/);
  assert.match(app, /run: runRemoteButton/);
});

if (failed) {
  console.log(`${failed} failed`);
  process.exit(1);
}
console.log("all passed");
