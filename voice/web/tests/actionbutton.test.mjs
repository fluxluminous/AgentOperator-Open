// Run: node web/tests/actionbutton.test.mjs
// The page side of the Action button and Siri (web/actionbutton.js): settings cleaning, what the
// app is told (target session, Siri's names), the replies said aloud marked heard, and that a
// page without the native plugin (desktop, an older shell) does nothing.
import assert from "node:assert/strict";
import { END_TALK, normalize, payload, spokenKeys, mountActionButton, DEFAULTS, SHORTCUT_PATH } from "../actionbutton.js";

let failed = 0;
const t = (name, fn) => {
  try {
    fn();
    console.log("ok   " + name);
  } catch (e) {
    failed++;
    console.log("FAIL " + name + ": " + e.message);
  }
};

t("defaults", () => assert.deepEqual(normalize(null), DEFAULTS));
t("bad values fall back", () => assert.deepEqual(normalize({ windowMs: 7, autoSend: "yes", target: "x" }), DEFAULTS));
t("a talk started by a press: stays open until the next press by default; sends after a pause only when chosen", () => {
  assert.equal(normalize({}).endTalk, "press");
  assert.equal(normalize({ autoSend: true }).endTalk, "press", "the old switch is not carried over: the default changed on purpose");
  assert.equal(normalize({ endTalk: "pause" }).endTalk, "pause");
  assert.equal(normalize({ endTalk: "soon" }).endTalk, "press");
  assert.equal(payload({}, {}).endTalk, "press");
  assert.equal(payload({}, {}).autoSendPress, false, "a shell that reads only autoSendPress waits for the press too");
  assert.equal(payload({ endTalk: "pause" }, {}).autoSendPress, true);
  assert.deepEqual(Object.keys(END_TALK), ["press", "pause"]);
});
t("sound switches and level go to the app", () => {
  const p = payload({}, { sounds: { listenSound: false, waitSounds: true, talkBack: false, cueLevelDb: -30 } });
  assert.deepEqual([p.listenSound, p.waitSounds, p.talkBack, p.cueLevelDb], [false, true, false, -30]);
  assert.equal("listenSound" in payload({}, {}), false);
});
t("driving mode and the louder tunables go to the app (cueplan.js); unset tunables go as null", () => {
  const p = payload({}, { sounds: { driving: true, cueLouderThinkingDb: 9, cueLouderListeningDb: "3" } });
  assert.deepEqual([p.driving, p.cueLouderThinkingDb, p.cueLouderListeningDb], [true, 9, 3]);
  const q = payload({}, { sounds: { cueLouderThinkingDb: null, cueLouderListeningDb: "x" } });
  assert.deepEqual([q.driving, q.cueLouderThinkingDb, q.cueLouderListeningDb], [false, null, null]);
  // The pause for navigation directions: a known value goes as is, anything else as null (the app's default).
  assert.equal(payload({}, { sounds: { pauseForNav: "off" } }).pauseForNav, "off");
  assert.equal(payload({}, { sounds: { pauseForNav: "always" } }).pauseForNav, "always");
  assert.equal(payload({}, { sounds: { pauseForNav: "bogus" } }).pauseForNav, null);
  assert.equal(payload({}, { sounds: {} }).pauseForNav, null);
  assert.equal("driving" in payload({}, {}), false);
});
t("good values kept", () => assert.deepEqual(normalize({ windowMs: 2500, endTalk: "pause", target: "operator", slots: [{ kind: "stop" }] }), { windowMs: 2500, endTalk: "pause", autoSend: true, target: "operator", ignoreAccidental: true, slots: [{ kind: "stop" }] }));
t("ignore accidental presses: on by default, sent to the app, can be turned off", () => {
  assert.equal(payload({}, {}).ignoreAccidental, true);
  assert.equal(payload({ ignoreAccidental: false }, {}).ignoreAccidental, false);
});
t("slots never set: Current agent, Pinned agent 1, Flashlight", () => assert.deepEqual(normalize({}).slots, [{ kind: "current" }, { kind: "pin", n: 1 }, { kind: "flashlight" }]));

const sessions = [
  { session_id: "a", name: "Operator", aliases: ["Op"] },
  { session_id: "b", name: "FitBot", aliases: [] },
  { session_id: "c", name: "Gone", attachable: false },
];
const nameOf = (sid) => sessions.find((s) => s.session_id === sid)?.name || "";
t("screen target: the open session", () => {
  const p = payload({}, { activeId: "b", sessions, nameOf });
  assert.equal(p.sid, "b");
  assert.equal(p.name, "FitBot");
});
t("operator target", () => {
  const p = payload({ target: "operator" }, { activeId: "b", sessions, nameOf, isOperator: (s) => s.name === "Operator" });
  assert.equal(p.sid, "a");
});
t("last target, falls back to screen", () => {
  assert.equal(payload({ target: "last" }, { activeId: "b", sessions, nameOf, lastSentTo: "a" }).sid, "a");
  assert.equal(payload({ target: "last" }, { activeId: "b", sessions, nameOf, lastSentTo: "zz" }).sid, "b");
});
t("Siri names: attachable sessions with names and alternates", () => {
  const p = payload({}, { activeId: "a", sessions, nameOf });
  assert.deepEqual(p.agents, [{ sid: "a", name: "Operator", aliases: ["Op"] }, { sid: "b", name: "FitBot", aliases: [] }]);
});
t("slots go to the app resolved, with the settle time", () => {
  const p = payload({ windowMs: 2000, target: "operator" }, {
    activeId: "b", sessions, nameOf, isOperator: (s) => s.name === "Operator",
    pinned: [{ sid: "b", name: "FitBot", voice: "v1", speed: 1.2 }], voiceFor: () => ({ voice: "v0", speed: 1 }),
  });
  assert.deepEqual(p.slots, [
    { kind: "current", sid: "a", name: "Operator", voice: "v0", speed: 1 }, // "Talk goes to": the operator
    { kind: "pin", n: 1, sid: "b", name: "FitBot", voice: "v1", speed: 1.2 },
    { kind: "flashlight" },
  ]);
  assert.equal(p.settleMs, 2000);
});
t("nothing open: empty sid", () => assert.equal(payload({}, { activeId: null, sessions, nameOf }).sid, ""));
t("spoken turns: every sentence of the turn", () => {
  assert.deepEqual(spokenKeys([{ sid: "a", turn: "T1" }], { T1: ["x", "y"] }), [{ sid: "a", turn: "T1", index: 0 }, { sid: "a", turn: "T1", index: 1 }]);
});
t("spoken turn not loaded: its first sentence", () => assert.deepEqual(spokenKeys([{ sid: "a", turn: "T2" }], {}), [{ sid: "a", turn: "T2", index: 0 }]));
t("no turn id: nothing", () => assert.deepEqual(spokenKeys([{ sid: "a", turn: "" }], {}), []));
t("shortcut path is relative", () => assert.ok(!SHORTCUT_PATH.startsWith("/")));
t("no plugin: nothing mounts", () => {
  globalThis.window = {};
  assert.equal(mountActionButton({ clog() {} }), null);
});

console.log(failed ? `FAILED ${failed}` : "PASS");
process.exit(failed ? 1 : 0);
