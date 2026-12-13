// feedbackstate.js: the state record a feedback note carries (Dec 12, 2026; his yes to the design:
// "That sounds perfect."). Ids and refs, never words; planted secrets never leave; a failure never
// holds up the note; an old-style payload (no record) is exactly as before.
//   node --test web/tests/feedbackstate.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { build, scrub, scrubString, itemRefs, refOf, controlOf, pressRecorder, errorsOf, logOf, cap, size, MAX_BYTES, MAX_PRESSES } from "../feedbackstate.js";
import { payload, kindOf } from "../feedback.js";

const JWT = "eyJhbGciOiJIUzI1NiJ9." + "eyJzdWIiOiJicmlhbiJ9.c2lnbmF0dXJlLWhlcmU";
const SK = "sk-" + "ant-api03-" + "PLANTEDsecretVALUE1234567890";
const GH = "ghp_" + "PLANTEDgithubTOKEN1234567890";
const HEX = "a3f9c1d2e4b5a6f7980123456789abcdef012345";
const B64 = "Zm9vYmFyQmF6UXV4MTIz" + "NDU2Nzg5MEFCQ0RFRkdISUpL";
const DEVTOK = "devtok-PLANTED-7a7a7a";
const PW = "miles2-PLANTED";
const EMAIL = "theo.planted@example.com";
const PHONE = "(415) " + "555-0142";
const COORDS = "37.774929, -122.419416";
const OTHER = "Theo wrote: the PLANTED invoice is late again and I am not happy";
const SECRETS = [JWT, SK, GH, HEX, B64, DEVTOK, PW, EMAIL, PHONE, COORDS, "37.774929", "PLANTED", "123456", "miles2"];
const clean = (blob) => SECRETS.forEach((s) => assert.ok(!blob.includes(s), s));

function fakeNode({ cls = "msg assistant", text = "", data = {}, id = "", hidden = false, tag = "DIV", parent = null } = {}) {
  return { className: cls, textContent: text, dataset: data, id, hidden, tagName: tag, parentElement: parent };
}

test("planted secrets never survive the filter; ids and chrome labels do", () => {
  const rec = build({
    screen: () => ({ agent: { id: "11111111-aaaa-4bbb-8ccc-000000000001", name: "FitBot" }, open: ["loopsSheet"] }),
    view: () => ({ items: [{ kind: "reply", ref: "t-2", len: 7, text: OTHER }], status: "Paused", preview: OTHER }),
    voice: () => ({ state: "paused", turn: "t-2", words: OTHER }),
    errors: () => [{ ev: "ui-error", err: `Bearer ${JWT} refused for ${EMAIL}`, status: 502 }],
    log: () => [
      { t: 1, ev: "push-registered", deviceToken: DEVTOK, url: `https://x.test/cb?token=${SK}&a=1` },
      { t: 2, ev: "place", lat: 37.774929, lon: -122.4, where: COORDS },
      { t: 3, ev: "pair", pairingCode: "123456", password: PW, note: OTHER },
      { t: 4, ev: "call", to: PHONE, id: HEX, blob: B64, gh: GH },
      { t: 5, ev: "said", detail: `${OTHER} ${OTHER}` },
    ],
  }, { at: 1796700000000 });
  clean(JSON.stringify(rec));
  assert.equal(rec.screen.agent.id, "11111111-aaaa-4bbb-8ccc-000000000001");
  assert.deepEqual(rec.screen.open, ["loopsSheet"]);
  assert.equal(rec.view.status, "Paused");
  assert.equal(rec.view.items[0].text, `[text ${OTHER.length} chars]`);
  assert.equal(rec.errors[0].err, "Bearer [jwt] refused for [email]");
  assert.equal(rec.log[1].where, "[place]");
  assert.equal(rec.log[3].to, "[phone]");
  assert.ok(!("deviceToken" in rec.log[0]) && !("lat" in rec.log[1]) && !("password" in rec.log[2]));
});

test("scrubString keeps short app words and ids", () => {
  for (const s of ["Hold to talk.", "11111111-aaaa-4bbb-8ccc-000000000001", "L-203", "abc1234", "#activeName", "1796700000000"]) assert.equal(scrubString(s), s);
  assert.equal(scrubString("x".repeat(400)), "[text 400 chars]");
});

test("transcript items become refs: kind, ref, length, never the words", () => {
  const nodes = [
    fakeNode({ cls: "msg user", text: "Log my swim", data: { turnId: "t-1" } }),
    fakeNode({ cls: "msg assistant quiet", text: OTHER, data: { turnId: "t-2" } }),
    fakeNode({ cls: "line error", text: "Couldn't send.", data: { key: "err-1" } }),
    fakeNode({ cls: "msg assistant", text: "hidden one", hidden: true }),
  ];
  const refs = itemRefs(nodes, kindOf);
  assert.deepEqual(refs, [
    { kind: "his message", ref: "t-1", len: 11 },
    { kind: "quiet reply", ref: "t-2", len: OTHER.length, flags: ["quiet"] },
    { kind: "line", ref: "err-1", len: 14 },
  ]);
  assert.ok(!JSON.stringify(refs).includes("swim"));
  assert.deepEqual(refOf(fakeNode({ text: "x" }), () => { throw new Error("no"); }), { kind: "item", len: 1 });
});

test("presses: the control's id or action, never its text; the last MAX_PRESSES", () => {
  const t = new EventTarget();
  let now = 0;
  const rec = pressRecorder(t, { now: () => ++now });
  const btn = fakeNode({ id: "micBtn", text: "Hold to talk", tag: "BUTTON" });
  const inner = fakeNode({ tag: "SPAN", text: OTHER, parent: fakeNode({ data: { action: "pause" }, tag: "BUTTON" }) });
  const fire = (target, type = "click") => {
    const e = new Event(type);
    Object.defineProperty(e, "target", { value: target });
    t.dispatchEvent(e);
  };
  fire(btn);
  fire(inner);
  fire(btn, "contextmenu");
  assert.deepEqual(rec.list().map((p) => p.on), ["#micBtn", "button[pause]", "#micBtn"]);
  assert.equal(rec.list()[2].how, "right-click");
  for (let i = 0; i < 20; i++) fire(btn);
  assert.equal(rec.list().length, MAX_PRESSES);
  assert.ok(!JSON.stringify(rec.list()).includes("Theo"));
  rec.stop();
  fire(btn);
  assert.equal(rec.list().at(-1).t, 23);
  assert.equal(controlOf(fakeNode({ tag: "P" })), "p");
});

test("errors and the 90 s log come from the app's own log", () => {
  const ring = [{ t: 1000, ev: "ws-open" }, { t: 50_000, ev: "ui-error", err: "x" }, { t: 95_000, ev: "send-failed" }, { t: 99_000, ev: "tap" }, { t: 200_000, ev: "later" }];
  assert.deepEqual(errorsOf(ring).map((e) => e.ev), ["ui-error", "send-failed"]);
  assert.deepEqual(logOf(ring, 100_000).map((e) => e.ev), ["ui-error", "send-failed", "tap"]);
});

test("capped: the log is cut first, the newest kept; nothing grows past MAX_BYTES", () => {
  const log = Array.from({ length: 2000 }, (_, i) => ({ t: i, ev: "tick", n: i, ...Object.fromEntries(Array.from({ length: 5 }, (_, j) => [`k${j}`, "v".repeat(150)])) }));
  const rec = build({ screen: () => ({ open: ["a"] }), log: () => log });
  assert.ok(size(rec) <= MAX_BYTES);
  assert.ok(rec.cut.includes("log"));
  assert.equal(rec.log.at(-1).n, 1999);
  assert.deepEqual(rec.screen.open, ["a"]);
  assert.deepEqual(cap({ v: 1, at: 1, x: "y".repeat(100) }, 50).cut, ["all"]);
});

test("a part that fails is named, the rest kept; build never throws", () => {
  const rec = build({ screen: () => ({ open: [] }), view: () => { throw new Error("no DOM"); } }, { at: 5 });
  assert.deepEqual(rec.failed, ["view"]);
  assert.deepEqual(rec.screen, { open: [] });
  const evil = { get boom() { throw new Error("getter"); } };
  assert.doesNotThrow(() => build({ screen: () => evil }));
  const loop = {};
  loop.self = loop;
  assert.doesNotThrow(() => build({ screen: () => loop }));
  assert.doesNotThrow(() => scrub(loop));
});

test("payload: an old-style call (no record) is exactly as before; a record rides as state", () => {
  const base = { words: "hi", at: 1, session: { session_id: "s1", name: "FitBot" }, items: [{ kind: "reply", text: "ok" }] };
  const old = payload(base);
  assert.ok(!("state" in old));
  assert.deepEqual(payload({ ...base, state: null }), old);
  assert.deepEqual(payload({ ...base, state: "nonsense" }), old);
  assert.deepEqual(payload({ ...base, state: [1] }), old);
  const withRec = payload({ ...base, state: { v: 1, at: 1 } });
  assert.deepEqual(withRec.state, { v: 1, at: 1 });
  const { state, ...rest } = withRec;
  assert.deepEqual(rest, old);
});
