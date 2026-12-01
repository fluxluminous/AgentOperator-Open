// Run: node web/tests/buttonlab.test.mjs
// "Talk buttons" in the Bluetooth lab (web/buttonlab.js): the lines it shows, the learn texts,
// the learn choices, and nothing at all without the native ButtonLink plugin.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pendantLine, TALK_MICS, buttonLine, learnText, learnChoices, mountButtonLab, PRESSES, KNOWN_BUTTONS, knownButton, knownLabel, knownFirst, suggestionLine } from "../buttonlab.js";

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

await test("buttonLine: connected or not, how it is known, pairing", () => {
  assert.equal(buttonLine({ connected: true, confidence: "guessed" }), "Connected, recognised (untested profile).");
  assert.equal(buttonLine({ connected: false, confidence: "learned" }), "Not connected (press it to wake it), learned.");
  assert.equal(buttonLine({ connected: true, confidence: "none", problem: "not recognised: learn its buttons" }), "Connected, not recognised: learn its buttons.");
  assert.match(buttonLine({ connected: true, confidence: "confirmed", pairing: "x" }), /tap Pair/);
  assert.equal(buttonLine(null), "");
});

await test("learnText: listening, progress, done, failed, cancelled", () => {
  assert.equal(learnText({ phase: "listening", label: "Channel up", asked: 3 }), "Press and release Channel up 3 times, holding each about a second.");
  assert.equal(learnText({ phase: "progress", presses: 2, asked: 3 }), "2 of 3 presses.");
  assert.equal(learnText({ phase: "progress", presses: 5, asked: 3 }), "3 of 3 presses.");
  assert.match(learnText({ phase: "done", label: "Button 1" }), /^Learned Button 1\. Now choose what it does\.$/);
  assert.match(learnText({ phase: "done", label: "B", note: "It only sends a press." }), /only sends a press/);
  assert.match(learnText({ phase: "failed" }), /No button found/);
  assert.equal(learnText({ phase: "cancelled" }), "Learning cancelled.");
  assert.equal(PRESSES, 3);
});

await test("learnChoices: its buttons, then another one", () => {
  assert.deepEqual(learnChoices({ buttons: [{ key: "ptt", label: "Talk" }, { key: "ch_up", label: "Channel up" }] }).map((c) => c.key), ["ptt", "ch_up", ""]);
  assert.deepEqual(learnChoices(null), [{ key: "", label: "Another button" }]);
});

await test("no plugin, or an older one: nothing mounts", () => {
  assert.equal(mountButtonLab({}, undefined), null);
  assert.equal(mountButtonLab({}, { status: async () => ({}) }), null); // no use(): an older shell
});

await test("KNOWN_BUTTONS matches the app's ButtonProfiles table (ids, labels, names, services)", () => {
  const swift = readFileSync(new URL("../../ios/native/App/App/ButtonLinkPure.swift", import.meta.url), "utf8");
  const json = swift.split('static let builtinJSON = #"""')[1].split('"""#')[0];
  const native = JSON.parse(json).map((p) => ({ id: p.id, label: p.label, names: p.names, service: p.service }));
  assert.deepEqual(KNOWN_BUTTONS, native);
});

await test("knownButton: names by longest prefix, case ignored; PTT-1 is the BTECH, never a Pryme", () => {
  assert.equal(knownButton("PTT-1")?.id, "btech-bs-ptt");
  assert.equal(knownButton("ptt-1")?.label, "BTECH BS-PTT");
  assert.equal(knownButton("PTT-Z")?.id, "pryme-z"); // the owner's BT-PTT-ZU ring
  assert.equal(knownButton("PTT-U")?.id, "pryme-z");
  assert.equal(knownButton("PTT-M123")?.id, "pryme-smart");
  assert.equal(knownButton("PTT-Z01")?.id, "generic-ffe0");
  assert.equal(knownButton("PTT-2"), null);
  assert.equal(knownButton("HYSHIKRA"), null);
  assert.equal(knownButton("Phone", ["0000FF01-0000-1000-8000-00805F9B34FB"])?.id, "anytone-bp02"); // a unique service
  assert.equal(knownButton("Phone", ["FFE0"]), null); // shared: no guess
});

await test("knownFirst: known buttons on top by product name, unknown ones below in their order", () => {
  const list = [{ id: "a", name: "Speaker" }, { id: "b", name: "PTT-1" }, { id: "c", name: "HYSHIKRA" }, { id: "d", name: "PTT-Z", profile: "Pryme BT-PTT-Z / ZU / Super Mini / Ring" }];
  assert.deepEqual(knownFirst(list).map((d) => d.id), ["b", "d", "a", "c"]);
  assert.equal(knownLabel(list[1]), "BTECH BS-PTT"); // the page knows it on an older shell too
  assert.equal(knownLabel(list[3]), "Pryme BT-PTT-Z / ZU / Super Mini / Ring"); // the app's match
  assert.equal(knownLabel(list[0]), "");
  assert.equal(suggestionLine({ name: "PTT-1", rssi: -60 }), "BTECH BS-PTT · PTT-1 · ready, no learning · -60 dBm");
  assert.equal(suggestionLine({ name: "Clicker", rssi: -70 }), "Clicker · -70 dBm");
});

await test("knownButton: the Omi pendant by name or by its button service", () => {
  assert.equal(knownButton("Omi")?.id, "omi-cv1");
  assert.equal(knownButton("x", ["23BA7924-0000-1000-7450-346EAC492E92"])?.label, "Omi pendant");
  assert.equal(suggestionLine({ name: "Omi", rssi: -50 }), "Omi pendant · Omi · ready, no learning · -50 dBm");
});

await test("pendantLine: what stock and our firmware can do, and which mic talks use", () => {
  assert.equal(pendantLine({}), "");
  assert.match(pendantLine({ pendant: { firmware: "custom" }, talkMic: "pendant", micLive: true }), /^Pendant firmware: hold to talk.*Talks use the pendant's mic\. Keep the Omi app closed/);
  assert.match(pendantLine({ pendant: { firmware: "stock" }, talkMic: "pendant" }), /single and double press only, no hold to talk.*once its audio arrives/);
  assert.match(pendantLine({ pendant: { firmware: "unknown" }, talkMic: "headset" }), /Press it once.*headset or phone mic/);
  assert.deepEqual(TALK_MICS.map((m) => m.label), ["Pendant", "Headset or phone"]);
});

await test("a pendant row: the talk mic choice goes to the app (setTalkMic), no Learn", async () => {
  const made = [];
  const mk = (tag) => {
    const n = { tag, children: [], className: "", textContent: "", attrs: {}, listeners: {}, value: "", id: "", hidden: false,
      appendChild(c) { this.children.push(c); return c; }, setAttribute(k, v) { this.attrs[k] = v; },
      addEventListener(k, f) { this.listeners[k] = f; }, querySelector(q) { return find(this, q); }, after() {}, nextElementSibling: null };
    made.push(n);
    return n;
  };
  const find = (n, q) => { for (const c of n.children || []) { if (q === `#${c.id}`) return c; const r = find(c, q); if (r) return r; } return null; };
  const card = mk("div");
  globalThis.document = { createElement: mk, addEventListener() {}, visibilityState: "visible" };
  const calls = [];
  const dev = { id: "o", name: "Omi", connected: true, confidence: "confirmed", buttons: [{ key: "ptt" }], pendant: { firmware: "custom", holds: true }, talkMic: "pendant", micLive: true };
  const P = { status: async () => ({ devices: [dev] }), use: async () => ({ ok: true }), setTalkMic: async (o) => { calls.push(o); return { ok: true }; }, addListener() {} };
  mountButtonLab({ settingsCard: () => card }, P);
  await new Promise((r) => setTimeout(r, 10));
  const selects = made.filter((n) => n.tag === "select");
  assert.equal(selects.length, 1, "one select: the talk mic (no learn choice)");
  assert.equal(selects[0].value, "pendant");
  assert.ok(!made.some((n) => n.tag === "button" && n.textContent === "Learn a button"));
  selects[0].value = "headset";
  selects[0].listeners.change();
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(calls, [{ mic: "headset" }]);
  delete globalThis.document;
});

process.exit(failed ? 1 : 0);
