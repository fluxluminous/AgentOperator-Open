// Run: node web/tests/places.test.mjs
import assert from "node:assert/strict";
import { ACCESS_HINT, agentChoices, agentOf, cleanName, fixBody, mountPlaces, statusWords } from "../places.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("status in words: off, always, while in use, refused", () => {
  assert.match(statusWords(null).text, /cannot/);
  assert.match(statusWords({ available: true, enabled: false }).text, /^Off/);
  const on = statusWords({ available: true, enabled: true, auth: "always", precise: true, watching: ["reading room", "back kitchen"], places: 2 });
  assert.equal(on.text, "On. Watching reading room, back kitchen.");
  assert.equal(on.settings, false);
  assert.match(statusWords({ enabled: true, auth: "always", precise: false, watching: [], places: 0 }).text, /No places yet\. Precise Location is off/);
  const wiu = statusWords({ enabled: true, auth: "whenInUse", queued: 2 });
  assert.match(wiu.text, /Always/);
  assert.match(wiu.text, /2 waiting/);
  assert.equal(wiu.settings, true);
  assert.equal(statusWords({ enabled: true, auth: "denied" }).settings, true);
  assert.match(statusWords({ enabled: true, auth: "notDetermined" }).text, /Waiting/);
});

await test("names as the bridge keeps them", () => {
  assert.equal(cleanName("  The   Back  Kitchen "), "the back kitchen");
  assert.equal(cleanName("Wren’s"), "wren's");
  for (const bad of ["", "state", "a/b", "x".repeat(41), "-x"]) assert.equal(cleanName(bad), "", bad);
});

await test("the answer to places_here: the fix or why not", () => {
  assert.deepEqual(fixBody("r1", "dev-1", { lat: 1.5, lon: 2.5, accuracy_m: 9 }), { req: "r1", device: "dev-1", lat: 1.5, lon: 2.5, accuracy_m: 9 });
  assert.deepEqual(fixBody("r1", "dev-1", { error: "location is not allowed (denied)" }), { req: "r1", device: "dev-1", error: "location is not allowed (denied)" });
  assert.equal(fixBody("r1", "d", null).error, "no fix");
});

await test("the agents list: personas and named sessions by name, anyone allowed kept, all off by default", () => {
  const rows = [
    { session_id: "s1", name: "U", name_source: "persona", persona: "U", machine: "studiomac" },
    { session_id: "s1b", name: "U again", name_source: "claude", persona: "U", machine: "studiomac" }, // same persona: once
    { session_id: "s2", name: "Planner bot", name_source: "persona", persona: "Plannerbot", machine: "travelmac" },
    { session_id: "s3", name: "Rye list", name_source: "claude", machine: "studiomac" },
    { session_id: "s4", name: "AgentOperator", name_source: "default", machine: "studiomac" }, // unnamed: not offered
  ];
  const off = agentChoices(rows, []);
  assert.deepEqual(off.map((a) => [a.label, a.allowed]), [["Plannerbot", false], ["Rye list", false], ["U", false]]);
  assert.deepEqual(agentOf(rows[3]), { key: "s:s3", name: "Rye list", session_id: "s3", machine: "studiomac" });
  assert.equal(agentOf(rows[4]), null);
  const on = agentChoices(rows, [{ name: "U", persona: "u" }, { name: "Old helper", session_id: "gone-1", machine: "travelmac" }]);
  assert.deepEqual(on.map((a) => [a.label, a.allowed]), [["Old helper", true], ["Plannerbot", false], ["Rye list", false], ["U", true]]);
  const twins = agentChoices([{ session_id: "a", name: "Notes", name_source: "claude", machine: "studiomac" },
    { session_id: "b", name: "Notes", name_source: "claude", machine: "travelmac" }], []);
  assert.deepEqual(twins.map((a) => a.label).sort(), ["Notes (studiomac)", "Notes (travelmac)"]);
  assert.match(ACCESS_HINT, /can see when you arrive at or leave saved places/);
});

function fakeDom() {
  class El {
    constructor(tag) { this.tag = tag; this.children = []; this.listeners = {}; this.hidden = true; }
    append(...c) { this.children.push(...c); }
    replaceChildren(...c) { this.children = c; }
    addEventListener(t, f) { this.listeners[t] = f; }
    get text() { return [this.textContent || "", ...this.children.map((c) => (typeof c === "string" ? c : c.text))].join(" "); }
    all(tag) { return [this, ...this.children.filter((c) => typeof c !== "string").flatMap((c) => c.all(tag))].filter((e) => e.tag === tag); }
  }
  globalThis.document = { createElement: (t) => new El(t) };
  return new El("section");
}

await test("no native module (the Mac, a browser): only the agents list; a switch posts to the bridge with the pairing token", async () => {
  const box = fakeDom();
  const posted = [];
  const allowed = [];
  const fetchFn = async (path, init) => {
    posted.push([init.method, path, init.headers, init.body && JSON.parse(init.body)]);
    if (path === "api/places/access") {
      const b = JSON.parse(init.body);
      if (b.allow) allowed.push({ name: b.agent.name, persona: b.agent.persona });
      return { ok: true, status: 200, json: async () => ({ ok: true, allowed }) };
    }
    return { ok: true, status: 200, json: async () => ({ places: [{ name: "back kitchen", radius_m: 150 }], allowed: [] }) };
  };
  const rows = [{ session_id: "s1", name: "U", name_source: "persona", persona: "U", machine: "studiomac" },
    { session_id: "s2", name: "Planner bot", name_source: "persona", persona: "Plannerbot", machine: "travelmac" }];
  const p = mountPlaces({ plugin: null, deviceId: "dev-1", section: box, fetchFn, auth: () => ({ Authorization: "Device t0k" }), agents: () => rows });
  await p.sync();
  assert.equal(box.hidden, false);
  assert.match(box.text, /Agents that may know your location/);
  assert.match(box.text, /can see when you arrive at or leave saved places/);
  assert.doesNotMatch(box.text, /Save this spot|Watch my saved places/); // nothing to watch here
  const boxes = box.all("input");
  assert.equal(boxes.length, 2);
  assert.ok(boxes.every((b) => b.checked === false)); // nobody is on by default
  assert.equal(posted[0][2].Authorization, "Device t0k");
  boxes[1].checked = true; // U (sorted after Plannerbot)
  await boxes[1].listeners.change();
  const post = posted.find(([, path]) => path === "api/places/access");
  assert.deepEqual(post[3], { agent: { name: "U", persona: "U", machine: "studiomac" }, allow: true, by: "dev-1" });
  assert.equal(post[2].Authorization, "Device t0k");
  assert.deepEqual(box.all("input").map((b) => b.checked), [false, true]);
});

await test("an unpaired device: no switches, says where to pair, asks the bridge nothing", async () => {
  const box = fakeDom();
  const posted = [];
  const p = mountPlaces({ plugin: null, deviceId: "d", section: box, fetchFn: async (path) => (posted.push(path), { ok: true, json: async () => ({}) }) });
  await p.sync();
  await p.refresh();
  assert.deepEqual(posted, []);
  assert.equal(box.all("input").length, 0);
  assert.match(box.text, /Only a paired device can choose this/);
});

await test("sync hands the bridge's list to the phone; places_here answers with one fix; logs carry no coordinates", async () => {
  const calls = [];
  const logs = [];
  const plugin = {
    sync: async (a) => (calls.push(["sync", a]), { enabled: true, auth: "always", watching: a.places.map((p) => p.name) }),
    status: async () => ({ enabled: true, auth: "always" }),
    currentFix: async () => ({ lat: 10.101010, lon: 20.202020, accuracy_m: 12 }),
  };
  const posted = [];
  const fetchFn = async (path, init) => {
    posted.push([init.method, path, init.body && JSON.parse(init.body)]);
    const body = path === "api/places" ? { places: [{ name: "back kitchen", lat: 10.1, lon: 20.2, radius_m: 150 }] } : { ok: true };
    return { ok: true, status: 200, json: async () => body };
  };
  const p = mountPlaces({ plugin, deviceId: "dev-1", log: (ev, d) => logs.push([ev, d]), fetchFn });
  await p.sync();
  assert.deepEqual(calls[0][1].device, "dev-1");
  assert.equal(calls[0][1].places[0].name, "back kitchen");
  p.onEvent({ type: "places_here", req: "abc", place: "reading room" });
  await new Promise((r) => setTimeout(r, 10));
  const fix = posted.find(([, path]) => path === "api/places/fix");
  assert.deepEqual(fix[2], { req: "abc", device: "dev-1", lat: 10.101010, lon: 20.202020, accuracy_m: 12 });
  const blob = JSON.stringify(logs);
  assert.ok(!blob.includes("10.10") && !blob.includes("20.20"), blob);
  assert.ok(blob.includes("places-here"));
});

await test("Places off on this phone: places_here is left to another device", async () => {
  const posted = [];
  const plugin = { sync: async () => ({ enabled: false }), status: async () => ({ enabled: false }), currentFix: async () => { throw new Error("asked"); } };
  const p = mountPlaces({ plugin, deviceId: "d", fetchFn: async (path) => (posted.push(path), { ok: true, json: async () => ({}) }) });
  p.onEvent({ type: "places_here", req: "x" });
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(posted, []);
});

console.log(`${passed} passed`);
