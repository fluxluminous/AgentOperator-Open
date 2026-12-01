// Run: node web/tests/models.test.mjs
import assert from "node:assert/strict";
import { parseModelId, prettyModel, sameModel, modelMenu, controlErrorText, FALLBACK_MODELS } from "../models.js";

let passed = 0;
const test = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };

// Shape of the bridge's GET /api/models (studiomac, trimmed).
const DATA = {
  top: [
    { id: "claude-fable-5-2", label: "Fable 5.2", family: "fable" },
    { id: "claude-opus-5-5", label: "Opus 5.5", family: "opus" },
    { id: "claude-sonnet-5-5", label: "Sonnet 5.5", family: "sonnet" },
    { id: "claude-haiku-5-5", label: "Haiku 5.5", family: "haiku" },
  ],
  more: [
    { id: "claude-fable-5-1", label: "Fable 5.1", family: "fable" },
    { id: "claude-opus-4-8", label: "Opus 4.8", family: "opus" },
    { id: "claude-haiku-4-5-20251001", label: "Haiku 4.5", family: "haiku" },
  ],
  source: "live",
};

test("parse ids like the bridge", () => {
  assert.deepEqual(parseModelId("claude-fable-5-2"), { family: "fable", version: [5, 2] });
  assert.deepEqual(parseModelId("claude-opus-5"), { family: "opus", version: [5] });
  assert.deepEqual(parseModelId("claude-haiku-4-5-20251001"), { family: "haiku", version: [4, 5] });
  assert.deepEqual(parseModelId("claude-opus-4-8[1m]"), { family: "opus", version: [4, 8] });
  assert.equal(parseModelId("gpt-4o"), null);
  assert.equal(parseModelId(""), null);
});

test("pretty names", () => {
  assert.equal(prettyModel("claude-fable-5-2"), "Fable 5.2");
  assert.equal(prettyModel("claude-opus-5"), "Opus 5");
  assert.equal(prettyModel("claude-opus-4-8[1m]"), "Opus 4.8");
  assert.equal(prettyModel("odd"), "odd");
});

test("same model ignores [1m] and dates", () => {
  assert.ok(sameModel("claude-opus-4-8[1m]", "claude-opus-4-8"));
  assert.ok(sameModel("claude-haiku-4-5", "claude-haiku-4-5-20251001"));
  assert.ok(!sameModel("claude-opus-5", "claude-opus-5-5"));
});

test("top-level current model is checked, submenu closed", () => {
  const m = modelMenu(DATA, "claude-opus-5-5");
  assert.deepEqual(m.top.map((x) => [x.label, x.on]), [["Fable 5.2", false], ["Opus 5.5", true], ["Sonnet 5.5", false], ["Haiku 5.5", false]]);
  assert.equal(m.moreOpen, false);
  assert.equal(m.current, "Opus 5.5");
});

test("older current model is checked inside an open submenu", () => {
  const m = modelMenu(DATA, "claude-opus-4-8[1m]");
  assert.ok(m.top.every((x) => !x.on));
  assert.deepEqual(m.more.filter((x) => x.on).map((x) => x.label), ["Opus 4.8"]);
  assert.equal(m.moreOpen, true);
});

test("no list from the bridge: family fallback, still checks the family", () => {
  const m = modelMenu(null, "claude-sonnet-5-5");
  assert.deepEqual(m.top.map((x) => x.id), FALLBACK_MODELS.top.map((x) => x.id));
  assert.deepEqual(m.top.filter((x) => x.on).map((x) => x.id), ["sonnet"]);
  assert.equal(m.more.length, 0);
});

test("unknown session model checks nothing", () => {
  const m = modelMenu(DATA, null);
  assert.ok([...m.top, ...m.more].every((x) => !x.on));
});

test("More models row names the current model when it lives there", () => {
  assert.equal(modelMenu(DATA, "claude-opus-4-8").moreLabel, "More models · Opus 4.8");
  assert.equal(modelMenu(DATA, "claude-fable-5-2").moreLabel, "More models");
  assert.equal(modelMenu(DATA, null).moreLabel, "More models");
});

test("per-session unavailable models carry the reason", () => {
  const d = { ...DATA, top: DATA.top.map((m) => (m.id === "claude-fable-5-2" ? { ...m, unavailable: { code: "restart", note: "Restart this session to use it" } } : m)) };
  const m = modelMenu(d, "claude-fable-5-1");
  assert.deepEqual(m.top[0].off, { code: "restart", note: "Restart this session to use it" });
  assert.equal(m.top[1].off, null);
  assert.equal(m.moreLabel, "More models · Fable 5.1");
});

test("control errors read as one plain sentence", () => {
  const e = (status, detail) => Object.assign(new Error(`POST api/sessions/x/control failed (${status}): ${detail}`), { status, detail });
  assert.equal(controlErrorText(e(400, "This session can't switch to Fable 5.2 until it restarts."), "AtlasBot", "model"),
    "AtlasBot can't switch to Fable 5.2 until it restarts.");
  assert.equal(controlErrorText(e(400, "This session's Claude Code does not offer Opus 4.5."), "AtlasBot", "model"),
    "AtlasBot's Claude Code does not offer Opus 4.5.");
  assert.equal(controlErrorText(e(400, "the session is working; try again when it is idle"), "TrailBot", "model"),
    "TrailBot: The session is working; try again when it is idle.");
  assert.equal(controlErrorText(new TypeError("Load failed"), "TrailBot", "model"), "Couldn't reach the Mac to change TrailBot.");
  assert.equal(controlErrorText(e(500, ""), "TrailBot", "effort"), "TrailBot: the effort did not go through.");
  assert.ok(!/POST|failed \(/.test(controlErrorText(e(400, "x"), "A", "model")));
});

console.log(`${passed} passed`);
