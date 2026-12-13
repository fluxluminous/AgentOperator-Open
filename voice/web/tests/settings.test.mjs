// Run: node web/tests/settings.test.mjs
// Settings shared through the bridge (settings.js): push what changed here, take what changed
// there, follow a reset, re-seed a bridge that lost them, survive an old bridge or none.
import assert from "node:assert/strict";
import { SettingsSync, placeOf, plan, candidates, META_KEY, SYNCED } from "../settings.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

class Storage {
  constructor(init = {}) {
    this.m = new Map(Object.entries(init));
  }
  get length() {
    return this.m.size;
  }
  key(i) {
    return [...this.m.keys()][i] ?? null;
  }
  getItem(k) {
    return this.m.has(k) ? this.m.get(k) : null;
  }
  setItem(k, v) {
    this.m.set(k, String(v));
  }
  removeItem(k) {
    this.m.delete(k);
  }
}

/** A bridge with the real one's rules that matter here: a stamp per change, phrases tidied,
 *  pauseSec in half seconds, a refused key named in the error, null keeps a reset. */
class Bridge {
  constructor() {
    this.scopes = {};
    this.t = 1000;
    this.puts = [];
    this.down = false;
    this.missing = false;
  }
  async get() {
    if (this.down) throw Object.assign(new Error("offline"), { status: 0 });
    if (this.missing) throw Object.assign(new Error("Not Found"), { status: 404 });
    return { scopes: JSON.parse(JSON.stringify(this.scopes)) };
  }
  set(scope, key, value, by = "agent:operator") {
    const cur = (this.scopes[scope] ||= {});
    cur[key] = { value, updated: ++this.t, by };
  }
  async put(scope, values) {
    if (this.down) throw Object.assign(new Error("offline"), { status: 0 });
    this.puts.push({ scope, values: { ...values } });
    for (const [k, v] of Object.entries(values)) {
      if (k === "userName" && String(v).length > 40) throw Object.assign(new Error("bad"), { status: 400, body: { code: "bad_value", key: k } });
    }
    const out = {};
    for (let [k, v] of Object.entries(values)) {
      if (Array.isArray(v)) v = v.map((x) => x.toLowerCase().trim());
      if (k === "pauseSec") v = Math.round(v * 2) / 2;
      const old = this.scopes[scope]?.[k];
      if (!old || JSON.stringify(old.value) !== JSON.stringify(v)) this.set(scope, k, v, "dev");
      out[k] = this.scopes[scope][k];
    }
    return { values: out };
  }
}

function make(storage, bridge, dev = "dev-1") {
  const changes = [];
  const logs = [];
  const s = new SettingsSync({ storage, get: () => bridge.get(), put: (sc, v) => bridge.put(sc, v), deviceId: () => dev, onChange: (k) => changes.push(...k), log: (e, d) => logs.push([e, d]) });
  return { s, changes, logs };
}
const J = JSON.stringify;

await test("placeOf: global, device, session keys; others are not synced", () => {
  assert.deepEqual(placeOf("fleetvoice.rosterSort", "d"), { scope: "global", key: "rosterSort" });
  assert.deepEqual(placeOf("fleetvoice.sttMode", "d"), { scope: "device:d", key: "sttMode" });
  assert.equal(placeOf("fleetvoice.sttMode", null), null);
  assert.deepEqual(placeOf("fleetvoice.readAll.abc-1", "d"), { scope: "session:abc-1", key: "readAll" });
  for (const k of ["fleetvoice.drafts", "fleetvoice.deviceId", "fleetvoice.pins", "fleetvoice.readAll.", "other.rosterSort", "fleetvoice.read.abc", "fleetvoice.readAll.a/b"]) assert.equal(placeOf(k, "d"), null, k);
  assert.ok(!("deviceId" in SYNCED) && !("pins" in SYNCED));
});

await test("candidates: synced keys, this device's session keys and the bridge's", () => {
  const st = new Storage({ "fleetvoice.readAll.s1": "false", "fleetvoice.read.s1": "{}" });
  const c = candidates(st, { "session:s2": { readAll: { value: true, updated: 1 } }, "session:s3": { bogus: {} } }, "d");
  assert.ok(c.includes("fleetvoice.readAll.s1") && c.includes("fleetvoice.readAll.s2") && c.includes("fleetvoice.rosterSort"));
  assert.ok(!c.some((k) => k.includes("s3") || k === "fleetvoice.read.s1"));
});

await test("first run: local values seed an empty bridge; nothing set stays unset", async () => {
  const st = new Storage({ "fleetvoice.rosterSort": J("name"), "fleetvoice.pauseSec": J(2.3), "fleetvoice.readAll.s1": "false", "fleetvoice.drafts": "{}" });
  const b = new Bridge();
  const { s, changes } = make(st, b);
  const r = await s.sync();
  assert.ok(r.ok);
  assert.equal(b.scopes.global.rosterSort.value, "name");
  assert.equal(b.scopes["device:dev-1"].pauseSec.value, 2.5);
  assert.equal(b.scopes["session:s1"].readAll.value, false);
  assert.equal(st.getItem("fleetvoice.pauseSec"), "2.5", "the bridge's tidy form is kept here");
  assert.deepEqual(changes, ["pauseSec"]);
  assert.ok(!b.scopes.global.showTest && !("drafts" in b.scopes.global));
  // a second pass with nothing changed sends nothing
  b.puts.length = 0;
  await s.sync();
  assert.equal(b.puts.length, 0);
});

await test("an agent's change on the bridge is taken here and the app is told", async () => {
  const st = new Storage({ "fleetvoice.rosterSort": J("name") });
  const b = new Bridge();
  const { s, changes } = make(st, b);
  await s.sync();
  b.set("global", "rosterSort", "machine");
  b.set("global", "wakeEndPhrases", ["over and out"]);
  b.set("device:dev-1", "sttMode", "parakeet");
  b.set("device:dev-OTHER", "sttMode", "apple");
  b.set("session:s9", "readAll", false);
  await s.sync();
  assert.equal(st.getItem("fleetvoice.rosterSort"), J("machine"));
  assert.equal(st.getItem("fleetvoice.wakeEndPhrases"), J(["over and out"]));
  assert.equal(st.getItem("fleetvoice.sttMode"), J("parakeet"), "this device's scope only");
  assert.equal(st.getItem("fleetvoice.readAll.s9"), "false");
  assert.deepEqual(changes.sort(), ["readAll.s9", "rosterSort", "sttMode", "wakeEndPhrases"]);
});

await test("a reset on the bridge removes it here (the app's default applies)", async () => {
  const st = new Storage({ "fleetvoice.showTest": "true" });
  const b = new Bridge();
  const { s, changes } = make(st, b);
  await s.sync();
  b.set("global", "showTest", null);
  await s.sync();
  assert.equal(st.getItem("fleetvoice.showTest"), null);
  assert.deepEqual(changes, ["showTest"]);
  await s.sync(); // stays reset; nothing pushed back
  assert.equal(b.scopes.global.showTest.value, null);
  st.setItem("fleetvoice.showTest", "true"); // he turns it on again here: pushed
  await s.sync();
  assert.equal(b.scopes.global.showTest.value, true);
});

await test("both changed: this device's edit wins (it is the newer intent here)", async () => {
  const st = new Storage({ "fleetvoice.rosterSort": J("name") });
  const b = new Bridge();
  const { s } = make(st, b);
  await s.sync();
  b.set("global", "rosterSort", "recent");
  st.setItem("fleetvoice.rosterSort", J("machine"));
  await s.sync();
  assert.equal(b.scopes.global.rosterSort.value, "machine");
  assert.equal(st.getItem("fleetvoice.rosterSort"), J("machine"));
});

await test("another device that never synced takes the bridge's value, not its old one", async () => {
  const b = new Bridge();
  b.set("global", "rosterSort", "recent");
  const st = new Storage({ "fleetvoice.rosterSort": J("name") });
  const { s, changes } = make(st, b, "dev-2");
  await s.sync();
  assert.equal(st.getItem("fleetvoice.rosterSort"), J("recent"));
  assert.deepEqual(changes, ["rosterSort"]);
  assert.equal(b.puts.length, 0);
});

await test("a bridge that lost its settings is seeded again", async () => {
  const st = new Storage({ "fleetvoice.rosterSort": J("name") });
  const b = new Bridge();
  const { s } = make(st, b);
  await s.sync();
  b.scopes = {};
  await s.sync();
  assert.equal(b.scopes.global.rosterSort.value, "name");
});

await test("a value the bridge refuses stays here, the others still go, and it is not offered again", async () => {
  const st = new Storage({ "fleetvoice.userName": J("x".repeat(50)), "fleetvoice.showTest": "true" });
  const b = new Bridge();
  const { s, logs } = make(st, b);
  await s.sync();
  assert.equal(b.scopes.global.showTest.value, true);
  assert.ok(!b.scopes.global.userName);
  assert.equal(st.getItem("fleetvoice.userName"), J("x".repeat(50)));
  assert.ok(logs.some(([e, d]) => e === "settings-refused" && d.keys.join() === "userName"));
  b.puts.length = 0;
  await s.sync();
  assert.equal(b.puts.length, 0);
  st.setItem("fleetvoice.userName", J("Casey P")); // changed: offered again
  await s.sync();
  assert.equal(b.scopes.global.userName.value, "Casey P");
});

await test("no bridge: nothing changes here; an old bridge (404) stops the asking", async () => {
  const st = new Storage({ "fleetvoice.rosterSort": J("name") });
  const b = new Bridge();
  b.down = true;
  const { s, changes } = make(st, b);
  assert.equal((await s.sync()).ok, false);
  assert.equal(st.getItem("fleetvoice.rosterSort"), J("name"));
  assert.equal(st.getItem(META_KEY), null);
  b.down = false;
  b.missing = true;
  await s.sync();
  assert.equal(s.off, true);
  b.missing = false;
  assert.equal((await s.sync()).why, "off");
  assert.deepEqual(changes, []);
});

await test("overlapping syncs run one after another, never twice at once", async () => {
  const st = new Storage({ "fleetvoice.rosterSort": J("name") });
  const b = new Bridge();
  let inflight = 0;
  let most = 0;
  const get = b.get.bind(b);
  b.get = async () => {
    inflight++;
    most = Math.max(most, inflight);
    await new Promise((r) => setTimeout(r, 10));
    inflight--;
    return get();
  };
  const { s } = make(st, b);
  await Promise.all([s.sync(), s.sync(), s.sync()]);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(most, 1);
});

await test("plan is pure: storage untouched", () => {
  const st = new Storage({ "fleetvoice.rosterSort": J("name") });
  const before = J([...st.m]);
  const p = plan({ storage: st, bridgeScopes: { global: { showTest: { value: true, updated: 5 } } }, meta: {}, deviceId: "d" });
  assert.deepEqual(p.pushes, { global: { rosterSort: "name" } });
  assert.deepEqual(p.take, [{ lsKey: "fleetvoice.showTest", json: "true", u: 5 }]);
  assert.equal(J([...st.m]), before);
});

await test("a change here while its push is out is never overwritten by the bridge's echo (Dec 10)", async () => {
  // Lightning round off, then on again before the bridge answered the off: the answer (off) must
  // not switch it off again here; the newer value goes out on the next pass.
  const st = new Storage({ "fleetvoice.rapidFire": "true" });
  const b = new Bridge();
  const { s, changes } = make(st, b);
  await s.sync();
  st.setItem("fleetvoice.rapidFire", "false");
  const put = b.put.bind(b);
  b.put = async (sc, v) => {
    const out = await put(sc, v);
    if (v.rapidFire === false) st.setItem("fleetvoice.rapidFire", "true"); // his tap while it was out
    return out;
  };
  await s.sync();
  await s.sync(); // the pass it asked for (sync() runs it by itself; awaited here to be sure)
  assert.equal(st.getItem("fleetvoice.rapidFire"), "true", "his newer value stays here");
  assert.equal(b.scopes.global.rapidFire.value, true, "and reached the bridge");
  assert.ok(!changes.includes("rapidFire"), "the app is never told to switch it back");
});

console.log(`${passed} passed`);
