// Run: node web/tests/places.test.mjs
import assert from "node:assert/strict";
import { ACCESS_HINT, KINDS_LABEL, NOTE_LABEL, NOTE_MAX, agentChoices, tickedKinds, toggleKind, agentOf, cleanName, fixBody, mountPlaces, statusWords } from "../places.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("status in words: off, always, while in use, refused", () => {
  assert.match(statusWords(null).text, /cannot/);
  assert.match(statusWords({ available: true, enabled: false }).text, /^Off/);
  const on = statusWords({ available: true, enabled: true, auth: "always", precise: true, watching: ["home", "shop"], places: 2 });
  assert.equal(on.text, "On. Watching home, shop.");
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
  assert.equal(cleanName("  The   Shop "), "the shop");
  assert.equal(cleanName("Bob’s"), "bob's");
  for (const bad of ["", "state", "a/b", "x".repeat(41), "-x"]) assert.equal(cleanName(bad), "", bad);
});

await test("the answer to places_here: the fix or why not", () => {
  assert.deepEqual(fixBody("r1", "dev-1", { lat: 1.5, lon: 2.5, accuracy_m: 9 }), { req: "r1", device: "dev-1", lat: 1.5, lon: 2.5, accuracy_m: 9 });
  assert.deepEqual(fixBody("r1", "dev-1", { error: "location is not allowed (denied)" }), { req: "r1", device: "dev-1", error: "location is not allowed (denied)" });
  assert.equal(fixBody("r1", "d", null).error, "no fix");
});

await test("the agents list: personas and named sessions by name, anyone allowed kept, all off by default", () => {
  const rows = [
    { session_id: "s1", name: "U", name_source: "persona", persona: "U", machine: "redmac" },
    { session_id: "s1b", name: "U again", name_source: "claude", persona: "U", machine: "redmac" }, // same persona: once
    { session_id: "s2", name: "OKR bot", name_source: "persona", persona: "OKRbot", machine: "greenmac" },
    { session_id: "s3", name: "Shop list", name_source: "claude", machine: "redmac" },
    { session_id: "s4", name: "AgentOperator", name_source: "default", machine: "redmac" }, // unnamed: not offered
  ];
  const off = agentChoices(rows, []);
  assert.deepEqual(off.map((a) => [a.label, a.allowed]), [["OKRbot", false], ["Shop list", false], ["U", false]]);
  assert.deepEqual(agentOf(rows[3]), { key: "s:s3", name: "Shop list", session_id: "s3", machine: "redmac" });
  assert.equal(agentOf(rows[4]), null);
  const on = agentChoices(rows, [{ name: "U", persona: "u" }, { name: "Old helper", session_id: "gone-1", machine: "greenmac" }]);
  assert.deepEqual(on.map((a) => [a.label, a.allowed]), [["OKRbot", false], ["Old helper", true], ["Shop list", false], ["U", true]]);
  const twins = agentChoices([{ session_id: "a", name: "Notes", name_source: "claude", machine: "redmac" },
    { session_id: "b", name: "Notes", name_source: "claude", machine: "greenmac" }], []);
  assert.deepEqual(twins.map((a) => a.label).sort(), ["Notes (greenmac)", "Notes (redmac)"]);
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
    return { ok: true, status: 200, json: async () => ({ places: [{ name: "shop", radius_m: 150 }], allowed: [] }) };
  };
  const rows = [{ session_id: "s1", name: "U", name_source: "persona", persona: "U", machine: "redmac" },
    { session_id: "s2", name: "OKR bot", name_source: "persona", persona: "OKRbot", machine: "greenmac" }];
  const p = mountPlaces({ plugin: null, deviceId: "dev-1", section: box, fetchFn, auth: () => ({ Authorization: "Device t0k" }), agents: () => rows });
  await p.sync();
  assert.equal(box.hidden, false);
  assert.match(box.text, /Agents that may know your location/);
  assert.match(box.text, /can see when you arrive at or leave saved places/);
  assert.doesNotMatch(box.text, /Save this spot|Watch my saved places/); // nothing to watch here
  const boxes = box.all("input");
  assert.equal(boxes.length, 3); // All agents first, then one per agent
  assert.ok(boxes.every((b) => b.checked === false)); // nobody is on by default, All agents included
  const switches = box.all("label").filter((l) => !String(l.htmlFor || "").startsWith("placeNote-"));
  assert.equal(switches[0].className, switches[1].className); // All agents looks like the rest
  assert.match(switches[0].text, /^\s*All agents\s*$/);
  assert.equal(posted[0][2].Authorization, "Device t0k");
  boxes[2].checked = true; // U (sorted after OKRbot)
  await boxes[2].listeners.change();
  const post = posted.find(([, path]) => path === "api/places/access");
  assert.deepEqual(post[3], { agent: { name: "U", persona: "U", machine: "redmac" }, allow: true, by: "dev-1" });
  assert.equal(post[2].Authorization, "Device t0k");
  assert.deepEqual(box.all("input").map((b) => b.checked), [false, false, true]);
});

await test("All agents: one switch posts all_agents to the bridge; the per-agent switches stay as they were", async () => {
  const box = fakeDom();
  const posted = [];
  const allowed = [{ name: "U", persona: "U" }];
  let all = false;
  const fetchFn = async (path, init) => {
    const b = init.body && JSON.parse(init.body);
    posted.push([init.method, path, init.headers, b]);
    if (path === "api/places/access") {
      all = b.allow;
      return { ok: true, status: 200, json: async () => ({ ok: true, allowed, all_agents: all }) };
    }
    return { ok: true, status: 200, json: async () => ({ places: [], allowed, all_agents: all }) };
  };
  const rows = [{ session_id: "s1", name: "U", name_source: "persona", persona: "U", machine: "" },
    { session_id: "s2", name: "V", name_source: "persona", persona: "V", machine: "" }];
  const p = mountPlaces({ plugin: null, deviceId: "dev-1", section: box, fetchFn, auth: () => ({ Authorization: "Device t0k" }), agents: () => rows });
  await p.sync();
  assert.deepEqual(box.all("input").map((b) => b.checked), [false, true, false]);
  const cb = box.all("input")[0];
  cb.checked = true;
  await cb.listeners.change();
  const post = posted.find(([, path]) => path === "api/places/access");
  assert.deepEqual(post[3], { all_agents: true, allow: true, by: "dev-1" });
  assert.equal(post[2].Authorization, "Device t0k");
  assert.deepEqual(box.all("input").map((b) => b.checked), [true, true, false]);
  const off = box.all("input")[0];
  off.checked = false;
  await off.listeners.change();
  assert.deepEqual(box.all("input").map((b) => b.checked), [false, true, false]);
  await p.refresh();
  assert.deepEqual(box.all("input").map((b) => b.checked), [false, true, false]);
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
    currentFix: async () => ({ lat: 40.123456, lon: -105.654321, accuracy_m: 12 }),
  };
  const posted = [];
  const fetchFn = async (path, init) => {
    posted.push([init.method, path, init.body && JSON.parse(init.body)]);
    const body = path === "api/places" ? { places: [{ name: "shop", lat: 40.1, lon: -105.6, radius_m: 150 }] } : { ok: true };
    return { ok: true, status: 200, json: async () => body };
  };
  const p = mountPlaces({ plugin, deviceId: "dev-1", log: (ev, d) => logs.push([ev, d]), fetchFn });
  await p.sync();
  assert.deepEqual(calls[0][1].device, "dev-1");
  assert.equal(calls[0][1].places[0].name, "shop");
  p.onEvent({ type: "places_here", req: "abc", place: "home" });
  await new Promise((r) => setTimeout(r, 10));
  const fix = posted.find(([, path]) => path === "api/places/fix");
  assert.deepEqual(fix[2], { req: "abc", device: "dev-1", lat: 40.123456, lon: -105.654321, accuracy_m: 12 });
  const blob = JSON.stringify(logs);
  assert.ok(!blob.includes("40.12") && !blob.includes("105.65"), blob);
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

await test("each place has \"What agents should know here\": plain text, saved on change through the paired route", async () => {
  const box = fakeDom();
  const posted = [];
  const logs = [];
  const evil = "<b>No installs</b> & remote in only if needed";
  const plugin = {
    sync: async (a) => ({ enabled: true, auth: "always", watching: a.places.map((x) => x.name) }),
    status: async () => ({ enabled: true, auth: "always" }),
  };
  const fetchFn = async (path, init) => {
    const b = init.body && JSON.parse(init.body);
    posted.push([init.method, path, init.headers, b]);
    if (path.endsWith("/note")) return { ok: true, status: 200, json: async () => ({ ok: true, place: "home", note: b.note, changed: true }) };
    return { ok: true, status: 200, json: async () => ({ places: [{ name: "home", radius_m: 150, note: evil }, { name: "shop", radius_m: 150 }], allowed: [] }) };
  };
  const p = mountPlaces({ plugin, deviceId: "dev-1", section: box, fetchFn, log: (ev, d) => logs.push([ev, d]), auth: () => ({ Authorization: "Device t0k" }) });
  await p.sync();
  const notes = box.all("textarea");
  assert.equal(notes.length, 2);
  assert.equal(notes[0].value, evil); // a value, never markup
  assert.equal(notes[1].value, ""); // empty by default
  assert.equal(notes[0].maxLength, NOTE_MAX);
  assert.equal(NOTE_MAX, 500);
  const labels = box.all("label").filter((l) => l.htmlFor && l.htmlFor.startsWith("placeNote-"));
  assert.deepEqual(labels.map((l) => l.textContent), [NOTE_LABEL, NOTE_LABEL]);
  assert.equal(NOTE_LABEL, "What agents should know here");
  notes[1].value = "Can take calls; no laptop.";
  await notes[1].listeners.change();
  const post = posted.find(([, path]) => path === "api/places/shop/note");
  assert.deepEqual(post[3], { note: "Can take calls; no laptop.", by: "dev-1" });
  assert.equal(post[2].Authorization, "Device t0k");
  assert.equal(box.all("textarea")[1].value, "Can take calls; no laptop."); // kept after the save
  assert.ok(!JSON.stringify(logs).includes("laptop")); // logs carry the length, not the words
});

await test("kinds of work: each place ticks his kinds; the list is added to, renamed and removed through the paired route", async () => {
  const box = fakeDom();
  const posted = [];
  let kinds = [{ id: "desk", name: "Computer work" }, { id: "shop", name: "Hands-on work" }];
  let places = [{ name: "home", radius_m: 150, contexts: ["desk"], contexts_said: false }, { name: "shop", radius_m: 150, contexts: ["desk", "shop"] }];
  const plugin = {
    sync: async (a) => ({ enabled: true, auth: "always", watching: a.places.map((x) => x.name) }),
    status: async () => ({ enabled: true, auth: "always" }),
  };
  const fetchFn = async (path, init) => {
    const b = init.body && JSON.parse(init.body);
    posted.push([init.method, path, init.headers, b]);
    if (path === "api/workkinds") {
      if (b.action === "add") kinds = [...kinds, { id: "phone-calls", name: b.name.trim() }];
      if (b.action === "rename") kinds = kinds.map((k) => (k.id === b.id ? { ...k, name: b.name } : k));
      if (b.action === "remove") {
        kinds = kinds.filter((k) => k.id !== b.id);
        places = places.map((pl) => ({ ...pl, contexts: pl.contexts.filter((c) => c !== b.id) }));
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, kinds, id: b.id || "phone-calls" }) };
    }
    if (path.endsWith("/contexts")) return { ok: true, status: 200, json: async () => ({ ok: true, place: "home", contexts: b.contexts, changed: true }) };
    return { ok: true, status: 200, json: async () => ({ places, kinds, allowed: [] }) };
  };
  const p = mountPlaces({ plugin, deviceId: "dev-1", section: box, fetchFn, auth: () => ({ Authorization: "Device t0k" }) });
  await p.sync();
  assert.equal(KINDS_LABEL, "What you can do here");
  assert.equal(box.text.split(KINDS_LABEL).length - 1, 2); // one line per place
  assert.match(box.text, /Computer work.*Hands-on work/s);
  const ticks = () => box.all("input").filter((i) => i.type === "checkbox").slice(1); // after the Watch switch
  // home: desk only (by its name), shop: both
  assert.deepEqual(ticks().slice(0, 4).map((i) => i.checked), [true, false, true, true]);
  const homeShop = ticks()[1];
  homeShop.checked = true;
  await homeShop.listeners.change();
  const post = posted.find(([, path]) => path === "api/places/home/contexts");
  assert.deepEqual(post[3], { contexts: ["desk", "shop"], by: "dev-1" });
  assert.equal(post[2].Authorization, "Device t0k");
  // the list editor: one box per kind, then an empty one with Add
  const names = () => box.all("input").filter((i) => i.className === "places-kind");
  assert.deepEqual(names().map((i) => i.value), ["Computer work", "Hands-on work", undefined]);
  const add = names()[2];
  add.value = "Phone calls";
  await box.all("button").find((b) => b.textContent === "Add").listeners.click();
  assert.deepEqual(posted.at(-1)[3], { action: "add", id: "", name: "Phone calls", by: "dev-1" });
  assert.deepEqual(names().map((i) => i.value).slice(0, 3), ["Computer work", "Hands-on work", "Phone calls"]);
  const ren = names()[1];
  ren.value = "Bench work";
  await ren.listeners.change();
  assert.deepEqual(posted.at(-1)[3], { action: "rename", id: "shop", name: "Bench work", by: "dev-1" });
  const removeKind = box.all("button").filter((b) => b.textContent === "Remove").at(-1); // the last kind's
  await removeKind.listeners.click();
  assert.ok(posted.some(([, path, , b]) => path === "api/workkinds" && b?.action === "remove" && b.id === "phone-calls"));
  assert.deepEqual(names().map((i) => i.value).slice(0, 2), ["Computer work", "Bench work"]);
});

await test("the Mac or an iPhone with watching off: each place still shows its note and what you can do there", async () => {
  for (const plugin of [null, { sync: async () => ({ enabled: false, auth: "none" }), status: async () => ({ enabled: false }) }]) {
    const box = fakeDom();
    const posted = [];
    const kinds = [{ id: "desk", name: "Computer work" }, { id: "shop", name: "Hands-on work" }];
    const places = [{ name: "home", radius_m: 150, note: "Desk only.", contexts: ["desk"] }, { name: "shop", radius_m: 150, contexts: ["desk", "shop"] }];
    const fetchFn = async (path, init) => {
      const b = init.body && JSON.parse(init.body);
      posted.push([init.method, path, init.headers, b]);
      if (path.endsWith("/note")) return { ok: true, status: 200, json: async () => ({ ok: true, note: b.note }) };
      if (path.endsWith("/contexts")) return { ok: true, status: 200, json: async () => ({ ok: true, contexts: b.contexts }) };
      return { ok: true, status: 200, json: async () => ({ places, kinds, allowed: [] }) };
    };
    const p = mountPlaces({ plugin, deviceId: "dev-1", section: box, fetchFn, auth: () => ({ Authorization: "Device t0k" }) });
    await p.sync();
    assert.equal(box.text.split(KINDS_LABEL).length - 1, 2); // one line per place
    const notes = box.all("textarea");
    assert.deepEqual(notes.map((n) => n.value), ["Desk only.", ""]);
    assert.doesNotMatch(box.text, /Save this spot/); // saving where he stands needs the watching phone
    assert.equal(box.all("button").filter((b) => b.textContent === "Remove").length, kinds.length); // only the kinds list's, no place Remove
    notes[1].value = "Tools and bench.";
    await notes[1].listeners.change();
    assert.deepEqual(posted.find(([, path]) => path === "api/places/shop/note")[3], { note: "Tools and bench.", by: "dev-1" });
    const homeShop = box.all("input").filter((i) => i.type === "checkbox" && i.listeners.change).find((i, n, all) => all.indexOf(i) === 1 + (plugin ? 1 : 0));
    homeShop.checked = true;
    await homeShop.listeners.change();
    assert.deepEqual(posted.find(([, path]) => path === "api/places/home/contexts")[3], { contexts: ["desk", "shop"], by: "dev-1" });
  }
  // not paired: nothing to read, no rows
  const box = fakeDom();
  const p = mountPlaces({ plugin: null, deviceId: "dev-1", section: box, fetchFn: async () => { throw new Error("asked"); } });
  await p.sync();
  assert.equal(box.all("textarea").length, 0);
});

await test("tickedKinds and toggleKind keep his list's order and drop removed kinds", () => {
  const kinds = [{ id: "desk" }, { id: "shop" }, { id: "phone-calls" }];
  assert.deepEqual(tickedKinds({ contexts: ["phone-calls", "gone", "desk"] }, kinds), ["desk", "phone-calls"]);
  assert.deepEqual(toggleKind({ contexts: ["phone-calls"] }, kinds, "desk", true), ["desk", "phone-calls"]);
  assert.deepEqual(toggleKind({ contexts: ["desk", "shop"] }, kinds, "desk", false), ["shop"]);
  assert.deepEqual(tickedKinds({}, kinds), []);
});

console.log(`${passed} passed`);
