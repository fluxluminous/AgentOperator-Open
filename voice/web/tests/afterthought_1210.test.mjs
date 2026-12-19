// Dec 10, 2026: an afterthought for the agent Sam just answered went to the next agent of the round.
// The logged case (phone, 2:20 PM by the Mac's clock): release to builder at 25.010, the round moved
// him to planner at 25.531, planner's name started at 25.659, he pressed again at 26.132 and his words
// went to planner.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createAfterthought, decide, bufferOf, BUFFER_MS, FALLBACK_MS, SETTING, BUFFER_SETTING } from "../afterthought.js";

const T = 1_000_000;
const moved = (spokeAt = null) => {
  const a = createAfterthought();
  a.moved({ from: "builder", to: "planner", at: T, sentAt: T - 500 });
  if (spokeAt != null) a.spoke("planner", spokeAt);
  return a;
};

test("the logged case: pressed 0.6 s after the move, 0.47 s into the new agent's name: the agent he answered", () => {
  const a = moved(T + 128);
  const d = decide(a.last, { startAt: T + 601, startSid: "planner", activeId: "planner" });
  assert.deepEqual(d, { to: "builder", why: "window", ms: 601, spoke: 473 });
});

test("before the new agent sounds at all: his words are an afterthought", () => {
  const a = moved();
  assert.equal(decide(a.last, { startAt: T + 300, startSid: "planner", activeId: "planner" })?.to, "builder");
});

test("one second into the new agent speaking, and no later (default buffer)", () => {
  const a = moved(T + 200);
  assert.equal(decide(a.last, { startAt: T + 200 + BUFFER_MS, startSid: "planner", activeId: "planner" })?.to, "builder");
  assert.equal(decide(a.last, { startAt: T + 201 + BUFFER_MS, startSid: "planner", activeId: "planner" }), null);
});

test("the buffer is a setting in milliseconds", () => {
  const a = moved(T + 200);
  assert.equal(decide(a.last, { startAt: T + 2000, startSid: "planner", activeId: "planner", bufferMs: 2000 })?.to, "builder");
  assert.equal(decide(a.last, { startAt: T + 700, startSid: "planner", activeId: "planner", bufferMs: 0 }), null);
  assert.equal(bufferOf("x"), BUFFER_MS);
  assert.equal(bufferOf(-1), BUFFER_MS);
  assert.equal(bufferOf(99999), 10000);
  assert.equal(SETTING, "afterthought");
  assert.equal(BUFFER_SETTING, "afterthoughtMs");
});

test("nothing spoken at that stop (muted, a wait stop): 4 s after the move", () => {
  const a = moved();
  assert.equal(decide(a.last, { startAt: T + FALLBACK_MS, startSid: "planner", activeId: "planner" })?.to, "builder");
  assert.equal(decide(a.last, { startAt: T + FALLBACK_MS + 1, startSid: "planner", activeId: "planner" }), null);
});

test("only the first sound of the agent he was moved to counts; another agent's sound never does", () => {
  const a = moved();
  a.spoke("builder", T + 100);
  assert.equal(a.last.spokeAt, null);
  a.spoke("planner", T + 300);
  a.spoke("planner", T + 900);
  assert.equal(a.last.spokeAt, T + 300);
});

test("setting off: the window is gone, but a talk started before the move still belongs to the agent he started it with", () => {
  const a = moved(T + 100);
  assert.equal(decide(a.last, { startAt: T + 300, startSid: "planner", activeId: "planner", on: false }), null);
  assert.deepEqual(decide(a.last, { startAt: T - 2000, startSid: "builder", activeId: "planner", on: false }), { to: "builder", why: "before-move", ms: -2000 });
});

test("a hold that started before the move and ends after it: the agent he was answering", () => {
  const a = moved(T + 100);
  assert.equal(decide(a.last, { startAt: T - 50, startSid: "builder", activeId: "planner" })?.why, "before-move");
});

test("he has left where the round put him, or there was no move of his send: nothing changes", () => {
  const a = moved(T + 100);
  assert.equal(decide(a.last, { startAt: T + 300, startSid: "planner", activeId: "someone" }), null);
  a.clear();
  assert.equal(decide(a.last, { startAt: T + 300, startSid: "planner", activeId: "planner" }), null);
  assert.equal(createAfterthought().moved({ from: "builder", to: "builder", at: T }), null);
});

test("app.js wires it: the hold and the speech keep where they began, the move and the first sound feed it, and the late path sends it with the chip", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.match(src, /startedAt: Date\.now\(\) - Math\.max\(0, performance\.now\(\) - pressAt\),\n\s+startSid: state\.activeId \|\| null,/);
  assert.match(src, /startAt: h\.startedAt, startSid: h\.startSid/);
  assert.match(src, /const sid0 = to \|\| after\?\.to \|\| pressedIn \|\| state\.activeId;/);
  assert.match(src, /afterthought\.moved\(\{ from: r\.lat\.from, to: id, at: r\.lat\.movedAt/);
  assert.match(src, /if \(item\?\.meta\?\.sid\) afterthought\.spoke\(item\.meta\.sid\)/);
  assert.match(src, /clog\(after \? "afterthought-sent" : "late-transcript-to-own-session"/);
  assert.match(src, /if \(late && after\?\.why === "window"\) settleBargeIn\(false, \{ interrupt: false, why: "afterthought" \}\);/);
  // Declared before any switch can run (start-up restores a session).
  assert.ok(src.indexOf("const afterthought = createAfterthought();") < src.indexOf("function rapidSwitched("));
  assert.ok(src.indexOf("const afterthought = createAfterthought();") < src.indexOf("const MOCK ="));
});

test("the setting is synced, on by default, with the buffer at 1000 ms", () => {
  const web = readFileSync(new URL("../settings.js", import.meta.url), "utf8");
  assert.match(web, /afterthought: "global"/);
  assert.match(web, /afterthoughtMs: "global"/);
  const py = readFileSync(new URL("../../bridge/app/settings.py", import.meta.url), "utf8");
  assert.match(py, /"afterthought": \{"scope": "global", "type": "bool", "default": True,/);
  assert.match(py, /"afterthoughtMs": \{"scope": "global", "type": "number", "min": 0, "max": 10000, "default": 1000,/);
});

// Dec 16, 2026: a hold begun in PromoBot, a row tapped while holding (The Surveyor), released:
// his "Sounds good." went to The Surveyor. A hold belongs to the session he pressed in.
import { pressOwner } from "../afterthought.js";

test("a hold goes to the session on screen at the press when he is elsewhere at release", () => {
  assert.equal(pressOwner({ startSid: "marketing", activeId: "surveyor" }), "marketing");
});

test("released where he pressed: nothing to change", () => {
  assert.equal(pressOwner({ startSid: "marketing", activeId: "marketing" }), null);
  assert.equal(pressOwner({ startSid: null, activeId: "marketing" }), null);
});

test("the session he pressed in is gone: the one on screen now", () => {
  assert.equal(pressOwner({ startSid: "closed", activeId: "surveyor", known: () => false }), null);
});

test("app.js routes a hold by its press session, and only a hold", () => {
  const src = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.match(src, /const pressedIn = !to && !dict && !intoField && !stats && uid && !after\?\.to/);
  assert.match(src, /const sid0 = to \|\| after\?\.to \|\| pressedIn \|\| state\.activeId;/);
  assert.match(src, /startAt: h\.startedAt, startSid: h\.startSid/);
});
