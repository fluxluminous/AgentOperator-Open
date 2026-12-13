// Run: node web/tests/bgvoice.test.mjs
// The page side of the shell's background voice (web/bgvoice.js, 2026-11-11): the switch, when
// a turn is handed over, what is handed over, the link (arm, forward, disarm) and what is said
// again on return (never what the shell already spoke).
import assert from "node:assert/strict";
import { BgVoiceLink, afterReturn, bgArmWhileAway, bgSilentHoldOn, bgSpeakExternal, bgTurnWanted, bgVoiceOn, handoverPayload, keepOnHide, keepSpeakingOn, keptDone, keptReply, keptSilent, KEPT_SILENT_MS } from "../bgvoice.js";

let passed = 0;
const test = async (n, f) => {
  await f();
  passed++;
  console.log("ok", n);
};

await test("switch: on by default; off by localStorage or ?bgvoice=0; a throwing storage is on", () => {
  assert.equal(bgVoiceOn(() => null, ""), true);
  assert.equal(bgVoiceOn((k) => (k === "fleetvoice.bgVoice" ? "off" : null), ""), false);
  assert.equal(bgVoiceOn(() => null, "?mock=1&bgvoice=0"), false);
  assert.equal(bgVoiceOn(() => { throw new Error("x"); }, ""), true);
  assert.equal(bgSilentHoldOn(() => null), true);
  assert.equal(bgSilentHoldOn(() => "off"), false);
});

await test("handed over only with something to do, never when talk-back is muted", () => {
  assert.equal(bgTurnWanted({ awaiting: false, thinking: false, playing: false, queued: false, muted: false }), false);
  assert.equal(bgTurnWanted({ awaiting: true, muted: false }), true);
  assert.equal(bgTurnWanted({ thinking: true }), true);
  assert.equal(bgTurnWanted({ playing: true }), true);
  assert.equal(bgTurnWanted({ awaiting: true, playing: true, muted: true }), false);
});

await test("payload: reply sentences only, the playing clip's buffer key and position, spoken keys of these turns", () => {
  const p = handoverPayload({
    sid: "S", base: "https://b/", voice: "v1", speed: 1.2, rate: 1, turn: "T2", awaiting: true, muted: false,
    quiet: new Set(["Q"]), spokenKeys: new Set(["T1:0", "T2:0", "OLD:3"]),
    queue: [
      { text: "one", meta: { turn_id: "T1", index: 1 } },
      { text: "From earlier:", meta: { system: true } },
      { text: "two", meta: { turn_id: "T1", index: 2 } },
      { text: "replay", meta: { turn_id: "T1", index: 0, replay: { start: 0 } } },
    ],
    clip: { key: "blob:x/1", at: 2.5 }, thinking: "UklGRg==", capMs: 120000.4, silentHold: true, live: true,
  });
  assert.deepEqual(p.items, [{ turn: "T1", index: 1, text: "one", key: "blob:x/1", at: 2.5 }, { turn: "T1", index: 2, text: "two" }]);
  assert.deepEqual(p.spoken.sort(), ["T1:0", "T2:0"]);
  assert.equal(p.turn, "T2");
  assert.deepEqual(p.quiet, ["Q"]);
  assert.equal(p.speak, true);
  assert.equal(p.capMs, 120000);
  assert.equal(p.thinking, "UklGRg==");
  assert.equal(p.live, true);
});

await test("payload: a held reply's preface goes with it, so the shell says \"From earlier:\" too", () => {
  const p = handoverPayload({ sid: "S", queue: [
    { text: "Held one.", opts: { voice: "v", lead: "From earlier:" }, meta: { turn_id: "H", index: 0, lead: "From earlier:" } },
    { text: "Held two.", opts: { voice: "v" }, meta: { turn_id: "H", index: 1 } },
  ] });
  assert.deepEqual(p.items.map((x) => x.text), ["From earlier: Held one.", "Held two."]);
});

await test("payload: the Mac's phonemes of a handed-over sentence go with it (by its own text)", () => {
  const known = { "Held one.": ["hˈɛld wˈʌn."] };
  const p = handoverPayload({ sid: "S", phonemes: (t) => known[t] || null, queue: [
    { text: "Held one.", opts: { voice: "v", lead: "From earlier:" }, meta: { turn_id: "H", index: 0 } },
    { text: "Held two.", opts: { voice: "v" }, meta: { turn_id: "H", index: 1 } },
  ] });
  assert.deepEqual(p.items.map((x) => x.ph), [["hˈɛld wˈʌn."], undefined]);
  assert.equal(p.items[0].text, "From earlier: Held one."); // the shell finds the sentence after the preface
});

await test("payload: a clip key that is not a page blob is not passed (the shell fetches it)", () => {
  const p = handoverPayload({ sid: "S", queue: [{ text: "a", meta: { turn_id: "T", index: 0 } }], clip: { key: "https://x/a.mp3", at: 1 } });
  assert.equal(p.items[0].key, undefined);
  assert.equal(p.awaiting, false);
  assert.equal(p.thinking, undefined);
});

await test("link: arm, forward while armed only, disarm returns spoken and what was held", async () => {
  const calls = [];
  const plugin = {
    arm: (p) => (calls.push(["arm", p.sid]), Promise.resolve({ armed: true })),
    sentence: (e) => (calls.push(["sentence", e.turn, e.index]), Promise.resolve()),
    disarm: (o) => (calls.push(["disarm", o.why]), Promise.resolve({ spoken: ["T:0"], finished: "page back" })),
  };
  const link = new BgVoiceLink({ plugin });
  link.forward({ type: "sentence", turn_id: "T", index: 0, text: "a" });
  assert.equal(calls.length, 0, "not armed: nothing forwarded");
  assert.equal(await link.arm({ sid: "S" }, [{ text: "x", meta: { turn_id: "T", index: 0 } }]), true);
  link.forward({ type: "sentence", turn_id: "T", index: 1, text: "b" });
  link.held.push({ text: "b", meta: { turn_id: "T", index: 1 } });
  const r = await link.disarm();
  assert.deepEqual(r.spoken, ["T:0"]);
  assert.equal(r.held.length, 1);
  assert.equal(r.items.length, 1);
  assert.deepEqual(calls.map((c) => c[0]), ["arm", "sentence", "disarm"]);
  assert.equal(await link.disarm(), null, "a second disarm does nothing");
});

await test("link: a refused arm says so (the page carries on)", async () => {
  const link = new BgVoiceLink({ plugin: { arm: () => Promise.reject(new Error("no")) }, log: () => {} });
  assert.equal(await link.arm({ sid: "S" }), false);
});

await test("return: what the shell spoke is never said again; the rest once, in order", () => {
  const items = [{ text: "a", meta: { turn_id: "T", index: 0 } }, { text: "b", meta: { turn_id: "T", index: 1 } }, { text: "Note.", meta: { system: true } }];
  const held = [{ text: "b", meta: { turn_id: "T", index: 1 } }, { text: "c", meta: { turn_id: "T", index: 2 } }];
  const again = afterReturn({ spoken: ["T:0"], items, held });
  assert.deepEqual(again.map((x) => x.text), ["b", "Note.", "c"]);
  assert.deepEqual(afterReturn({ spoken: ["T:0", "T:1", "T:2"], items: [], held }).map((x) => x.text), []);
});

await test("speakExternal: asked only when the shell can, read-all on, override not off, not muted", () => {
  const ok = { shellCan: true, readAll: true, routineOn: true, muted: false };
  assert.equal(bgSpeakExternal(ok), true);
  assert.equal(bgSpeakExternal({ ...ok, shellCan: false }), false, "older shell: not asked");
  assert.equal(bgSpeakExternal({ ...ok, readAll: false }), false, "read-all off: other turns stay quiet");
  assert.equal(bgSpeakExternal({ ...ok, routineOn: false }), false, "routineUnheard override off: fully quiet");
  assert.equal(bgSpeakExternal({ ...ok, muted: true }), false, "talk-back muted: silent");
  const base = { sid: "S", queue: [], spokenKeys: [] };
  assert.equal(handoverPayload({ ...base, speakExternal: true }).speakExternal, true);
  assert.equal("speakExternal" in handoverPayload(base), false, "not sent unless asked (older payload unchanged)");
  assert.equal(handoverPayload({ ...base, muted: true, speakExternal: false }).speak, false, "muted: speak false");
});

await test("report 4 (2026-11-12 10:42): already away, a turn of his or a reply hands over to the shell", () => {
  const away = { hidden: true, usable: true, armed: false, refused: false };
  // The page went hidden idle (nothing to hand over); his message then went from the lock screen.
  assert.equal(bgArmWhileAway({ ...away, why: "thinking" }), true, "his message went while away: the shell takes the turn");
  assert.equal(bgArmWhileAway({ ...away, why: "speech", kind: "reply" }), true, "a reply about to be said here while away: the shell says it");
  assert.equal(bgArmWhileAway({ ...away, why: "silent" }), true, "the shell took the floor because this page was not heard: hand over");
  assert.equal(bgArmWhileAway({ ...away, why: "speech", kind: "replay" }), false, "what he asked for (a replay, Previous) stays here");
  assert.equal(bgArmWhileAway({ ...away, why: "speech", kind: "reply", system: true }), false, "a system line stays here");
  assert.equal(bgArmWhileAway({ ...away, hidden: false, why: "thinking" }), false, "in front: the page speaks");
  assert.equal(bgArmWhileAway({ ...away, usable: false, why: "speech" }), false, "no background voice (switch off, older shell): the page speaks as before");
  assert.equal(bgArmWhileAway({ ...away, armed: true, why: "thinking" }), false, "already handed over");
  assert.equal(bgArmWhileAway({ ...away, refused: true, why: "speech" }), false, "the shell refused this absence: no loop, the page speaks");
  assert.equal(bgArmWhileAway({ ...away, why: "other" }), false);
});

// 2026-11-12 13:30 (his phone): a reply playing, a replay, or a paused reply went to the shell at
// the hide; the page cut its clip, the shell had nothing (replay) or sounded 6.9 s later, and the
// card went in between (Play then opened Apple Music). A page that stays awake keeps it.
await test("keep on hide: a playing or paused reply stays on an awake page; else handed over", () => {
  assert.equal(keepOnHide({ active: true, muted: false, pageAwake: true }), true);
  assert.equal(keepOnHide({ active: true, muted: false, pageAwake: false }), false, "a page that would freeze hands over");
  assert.equal(keepOnHide({ active: false, muted: false, pageAwake: true }), false, "nothing playing: as before");
  assert.equal(keepOnHide({ active: true, muted: true, pageAwake: true }), false);
  assert.equal(keepOnHide({ active: true, muted: false, pageAwake: true, on: false }), false, "switch off");
  assert.equal(keepSpeakingOn(() => null, ""), true);
  assert.equal(keepSpeakingOn((k) => (k === "fleetvoice.keepSpeaking" ? "off" : null), ""), false);
  assert.equal(keepSpeakingOn(() => null, "?keepspeaking=0"), false);
  assert.equal(keepSpeakingOn(() => { throw new Error("x"); }, ""), true);
});

await test("keeping: the kept reply is not taken by a later hand-over, except when it is not heard", () => {
  const away = { hidden: true, usable: true, armed: false, refused: false, keeping: true };
  assert.equal(bgArmWhileAway({ ...away, why: "speech" }), false);
  assert.equal(bgArmWhileAway({ ...away, why: "thinking" }), false);
  assert.equal(bgArmWhileAway({ ...away, why: "silent" }), true);
  assert.equal(bgArmWhileAway({ ...away, keeping: false, why: "speech" }), true);
});

await test("kept but silent: a started clip with no sound for 3 s goes to the shell", () => {
  const f = { hidden: true, keeping: true, started: true, paused: false, audible: false };
  assert.equal(keptSilent({ ...f, silentMs: KEPT_SILENT_MS }), true);
  assert.equal(keptSilent({ ...f, silentMs: KEPT_SILENT_MS - 1 }), false);
  assert.equal(keptSilent({ ...f, paused: true, silentMs: 9000 }), false, "paused is not silent");
  assert.equal(keptSilent({ ...f, started: false, silentMs: 9000 }), false, "between sentences");
  assert.equal(keptSilent({ ...f, audible: true, silentMs: 9000 }), false);
  assert.equal(keptSilent({ ...f, hidden: false, silentMs: 9000 }), false);
});

await test("kept reply: only its own turn stays on the page; a clip at the gate is always in the queue", () => {
  const k = { kept: true, keptTurn: "t1", active: true };
  assert.equal(keptReply({ ...k, turn: "t1" }), true, "a later sentence of the kept reply");
  assert.equal(keptReply({ ...k, turn: "t2" }), false, "another reply that comes while kept goes to the shell");
  assert.equal(keptReply({ ...k, turn: null }), false, "no turn (a replay, a system line): not the kept reply");
  assert.equal(keptReply({ ...k, turn: undefined }), true, "his turn starts while the kept reply plays: it stays");
  assert.equal(keptReply({ ...k, active: false, turn: undefined }), false, "his turn starts after it ended: the shell takes it");
  assert.equal(keptReply({ ...k, kept: false, turn: "t1" }), false);
});

await test("kept reply done: idle and its turn no longer streaming, while hidden", () => {
  const f = { hidden: true, kept: true, active: false, keptTurn: "t1", openTurn: null };
  assert.equal(keptDone(f), true);
  assert.equal(keptDone({ ...f, active: true }), false, "still playing or paused");
  assert.equal(keptDone({ ...f, openTurn: "t1" }), false, "a gap between two sentences of the kept reply");
  assert.equal(keptDone({ ...f, openTurn: "t2" }), true, "another turn streams: not the kept one");
  assert.equal(keptDone({ ...f, keptTurn: null, openTurn: "t2" }), true, "a kept replay ends when the queue is idle");
  assert.equal(keptDone({ ...f, hidden: false }), false, "in front: nothing to hand over");
  assert.equal(keptDone({ ...f, kept: false }), false);
});

await test("hand-over: his messages on their way go with it (their delivered and failed sounds are the shell's away)", () => {
  const p = handoverPayload({ sid: "S", pending: [{ id: "m1", quiet: false }, { id: 7, quiet: 1 }] });
  assert.deepEqual(p.pending, [{ id: "m1", quiet: false }, { id: "7", quiet: true }]);
  assert.equal("pending" in handoverPayload({ sid: "S", pending: [] }), false, "none: not sent (an older shell sees the same payload)");
  assert.equal("pending" in handoverPayload({ sid: "S" }), false);
});

test("afterReturn: a reply the app parked while away (a button switch) is not said again here", () => {
  const it = (turn, index) => ({ text: `s${index}`, meta: { turn_id: turn, index, sid: "S" } });
  assert.deepEqual(afterReturn({ spoken: ["t:0"], items: [it("t", 0), it("t", 1)], held: [], parked: true }), []);
  assert.equal(afterReturn({ spoken: ["t:0"], items: [it("t", 0), it("t", 1)], held: [] }).length, 1, "not parked: the rest goes on");
});

console.log(`bgvoice: ${passed} passed`);
