// Run: node web/tests/mutemic.test.mjs
// Mute mutes both mic and speech (mutemic.js, 2026-11-19), and the always-on mic's settings.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { MUTED_BANNER, MUTED_PRESS_RECORDS, MUTED_PRESS_TEXT, MUTE_LABEL, alwaysOnLine, micStateOf, mutedRefusesPress, muteLabel, restoreTarget, muteAction, muteKeepsSentence, muteHoldAtUnmute } from "../mutemic.js";
import { SpeechQueue } from "../audio.js";
import { mutedBlocks } from "../talkback.js";
import { playAction } from "../transport.js";
import { SYNCED } from "../settings.js";

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`ok - ${name}`);
}

await test("the one line: a press while muted records nothing (and it can be flipped)", () => {
  assert.equal(MUTED_PRESS_RECORDS, false);
  assert.equal(mutedRefusesPress(true), true);
  assert.equal(mutedRefusesPress(false), false);
  assert.equal(mutedRefusesPress(true, true), false); // flipped: records
});

await test("the shell has the same switch, set the same way", () => {
  const swift = readFileSync(new URL("../../ios/native/App/App/OwnMicPure.swift", import.meta.url), "utf8");
  assert.match(swift, new RegExp(`static let records = ${MUTED_PRESS_RECORDS}\\b`));
});

await test("the mic state remembered at mute, and what unmute brings back", () => {
  assert.equal(micStateOf({ voiceOff: true, standby: true }), "off");
  assert.equal(micStateOf({ voiceOff: false, standby: true }), "standby");
  assert.equal(micStateOf({ voiceOff: false, standby: false }), "handsfree");
  for (const s of ["standby", "handsfree"]) assert.equal(restoreTarget(s), s);
  assert.equal(restoreTarget("off"), "standby"); // a tap no longer leaves Mic off: unmute never strands him there
  assert.equal(restoreTarget(null), "standby"); // muted before this build: the app's default
  assert.equal(restoreTarget("weird"), "standby");
});

await test("the button's words say it covers both, the same on phone and Mac", () => {
  assert.equal(muteLabel(true), "Muted: mic and voice off");
  assert.equal(muteLabel(false), "Mic and voice on");
  assert.match(MUTED_BANNER, /mic and voice off/);
  assert.match(MUTED_PRESS_TEXT, /mic is off/);
  const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");
  assert.ok(html.includes(`id="muteLabel">${MUTE_LABEL.on}<`), "index.html starts with the same label");
  assert.ok(html.includes(MUTED_BANNER), "index.html banner");
  const rs = readFileSync(new URL("../../desktop/src-tauri/src/lib.rs", import.meta.url), "utf8");
  assert.ok(rs.includes('"Mute (mic and voice off)"'), "the Mac's menu bar item");
  assert.ok(!/Talk-back muted|"Mute talk-back"/.test(html + rs), "no old wording left");
});

await test("agents can read and set mute and the always-on mic (synced per device)", () => {
  assert.equal(SYNCED.talkMuted, "device");
  assert.equal(SYNCED.outsideCapture, "device");
  assert.equal(SYNCED.alwaysOnMic, "device");
  const py = readFileSync(new URL("../../bridge/app/settings.py", import.meta.url), "utf8");
  assert.match(py, /"outsideCapture": \{"scope": "device", "type": "enum", "values": \["always", "ptt"\], "default": "always"/);
  assert.match(py, /"alwaysOnMic": \{"scope": "device", "type": "enum", "values": \["phone", "headset"\], "default": "phone"/);
  assert.match(py, /"talkMuted": \{"scope": "device", "type": "bool", "default": False/);
});

await test("the Settings line follows the shell's words", () => {
  assert.equal(alwaysOnLine(null), "");
  assert.equal(alwaysOnLine({ text: "On: your button records at once outside the app" }), "Now: On: your button records at once outside the app.");
});

await test("app.js: every mute goes through one path that closes the mic, and listening refuses while muted", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  const fn = app.slice(app.indexOf("function setTalkMuted("), app.indexOf("function mutedRefused("));
  assert.match(fn, /voiceOff\("mute"\)/, "mute turns the mic off (wake word and hands-free off)");
  assert.match(fn, /shareAlwaysOn\(why\)/, "the shell's always-on mic follows");
  assert.match(fn, /restoreTarget\(prefs\.get\("mutedMicWas"/, "unmute restores");
  assert.match(app, /function startHandsFree\(\) \{\n\s*\/\/[^\n]*\n\s*if \(state\.talkMuted\) return/, "no listening mode starts while muted");
  // Before the refusal only the trace, the list round's cancel of an armed action (records
  // nothing) and comments may run: nothing that could open the mic.
  const press = app.slice(app.indexOf("function micPress("));
  const head = press.slice(press.indexOf(") {\n") + 3, press.indexOf("if (mutedRefusesPress(state.talkMuted && !state.mutedTalk))")); // a muted talk past its buildup (2026-12-16) records
  assert.ok(head.length > 0 && head.length < 1200, "a press while muted is refused first");
  for (const line of head.split("\n").map((l) => l.trim()).filter(Boolean))
    assert.match(line, /^(?:\/\/|trace\.action\("mic-press"|listRoundPress\(\);)/, `only harmless lines before the muted refusal: ${line}`);
});

// Mute keeps the reply's place (Casey, 2026-11-19)
await test("at mute: an agent's reply or a replay is held where it is; anything else stops", () => {
  assert.equal(muteAction({ turn_id: "T", index: 2, sid: "S" }), "hold");
  assert.equal(muteAction({ replay: true, turn_id: null }), "hold");
  assert.equal(muteAction({ turn_id: "T", index: 0, replay: true }), "hold");
  assert.equal(muteAction({ system: true }), "flush", "a system line (Hands-free on) is not resumed later");
  assert.equal(muteAction({ sysVoice: true, turn_id: "T" }), "flush");
  assert.equal(muteAction({ preview: true }), "flush", "a Settings preview");
  assert.equal(muteAction({ sid: "S" }), "flush", "a line of no turn");
  assert.equal(muteAction(null), "flush", "nothing loaded");
  assert.equal(muteAction(undefined), "flush");
});

await test("while muted, sentences of the held reply wait with it; others are not its", () => {
  const hold = { turn: "T", sid: "S", more: [] };
  assert.equal(muteKeepsSentence(hold, "T", true), true);
  assert.equal(muteKeepsSentence(hold, "U", true), false, "another turn: muted as before");
  assert.equal(muteKeepsSentence(hold, "T", false), false, "unmuted: the normal path queues it behind");
  assert.equal(muteKeepsSentence({ turn: null, more: [] }, null, true), false, "a replay collects nothing");
  assert.equal(muteKeepsSentence(null, "T", true), false);
});

await test("at unmute: the late sentences go behind the paused reply, or are unheard if it went", () => {
  const hold = { turn: "T", sid: "S", more: [{ text: "D." }] };
  assert.equal(muteHoldAtUnmute(hold, { active: true, paused: true, playingTurn: "T" }), "queue");
  assert.equal(muteHoldAtUnmute(hold, { active: false, paused: false, playingTurn: null }), "unheard", "stopped meanwhile");
  assert.equal(muteHoldAtUnmute(hold, { active: true, paused: true, playingTurn: "U" }), "unheard", "replaced by another");
  assert.equal(muteHoldAtUnmute(hold, { active: true, paused: false, playingTurn: "T" }), "unheard", "never resumed by itself: not paused means not the held one");
  assert.equal(muteHoldAtUnmute({ turn: "T", more: [] }, { active: true, paused: true, playingTurn: "T" }), "none");
});

/** A fake element with a position, as the native player keeps one (native-engine.js _pos). */
class PosAudio {
  static all = [];
  constructor() { PosAudio.all.push(this); this.src = ""; this.paused = true; this.currentTime = 0; this.plays = 0; }
  play() { this.paused = false; this.plays++; return Promise.resolve(); }
  pause() { this.paused = true; }
  removeAttribute() {}
  load() { this.currentTime = 0; }
  end() { this.paused = true; this.ended = true; this.onended?.(); }
}
const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
const until = async (cond, ms = 5000) => {
  for (const t0 = Date.now(); !cond(); await tick(5)) if (Date.now() - t0 > ms) throw new Error("timed out");
};

await test("mute, unmute, Play: the same reply goes on from the sentence and spot where it stopped", async () => {
  let muted = false;
  const played = [];
  const q = new SpeechQueue({
    createAudio: () => new PosAudio(),
    fetchAudio: (text) => Promise.resolve(new Blob([text])),
    shouldPlay: (item) => !mutedBlocks(muted, item.meta), // app.js: the last word on mute
    onPlay: (item) => played.push(item.text),
  });
  const meta = (i) => ({ turn_id: "T", index: i, sid: "S" });
  q.enqueue("A.", {}, meta(0));
  q.enqueue("B.", {}, meta(1));
  q.enqueue("C.", {}, meta(2));
  await until(() => played.length === 1);
  q.audio.end(); // A heard
  await until(() => played.length === 2);
  const el = q.audio;
  el.currentTime = 0.8; // 0.8 s into B
  // Mute (app.js setTalkMuted): held, not flushed.
  assert.equal(muteAction(q.playing.meta), "hold");
  q.pause();
  muted = true;
  const hold = { turn: "T", sid: "S", more: [] };
  assert.equal(muteKeepsSentence(hold, "T", muted), true);
  hold.more.push({ text: "D.", meta: meta(3) }); // the rest of the reply came while muted
  await tick(50);
  assert.ok(el.paused && q.paused && q.playing.text === "B.", "muted: B paused where it was, nothing sounds");
  // Unmute: nothing starts by itself; the late sentence joins behind.
  muted = false;
  assert.equal(muteHoldAtUnmute(hold, { active: q.isActive, paused: q.paused, playingTurn: q.playing.meta.turn_id }), "queue");
  for (const x of hold.more) q.enqueue(x.text, {}, x.meta);
  await tick(50);
  assert.ok(el.paused && q.paused, "unmuted: still paused (unmute alone says nothing)");
  assert.deepEqual(played, ["A.", "B."]);
  // Play (the bar, a single button press, the lock screen): resume, not another reply.
  assert.equal(playAction({ active: q.isActive, paused: q.paused, routeHeld: false, hasUnheard: true, hasReplies: true }), "resume");
  const plays = el.plays;
  q.resume();
  assert.equal(q.audio, el, "the same element");
  assert.equal(el.plays, plays + 1);
  assert.equal(el.currentTime, 0.8, "from 0.8 s into B, not from its start");
  assert.equal(q.playing.text, "B.");
  el.end();
  await until(() => played.length === 3);
  q.audio.end();
  await until(() => played.length === 4);
  q.audio.end();
  await until(() => !q.isActive);
  assert.deepEqual(played, ["A.", "B.", "C.", "D."], "then the rest of the same reply, in order, the late sentence too");
});

await test("muted, a Play would not sound the held clip (app.js tpResume asks first)", () => {
  const app = readFileSync(new URL("../app.js", import.meta.url), "utf8");
  assert.match(app, /function tpResume\([^)]*\) \{\n(?:\s*\/\/[^\n]*\n)*\s*if \(mutedBlocks\(state\.talkMuted\)\)/, "tpResume refuses while muted");
  assert.match(app, /const hold = muteAction\(queue\.playing\?\.meta\) === "hold";/, "setTalkMuted asks muteAction");
  assert.match(app, /if \(!hold\) \{\n\s*dropMuteHold\("mute"\);\n\s*state\.replay = null;\n\s*queue\.flush\(\);/, "only what is not held is flushed");
});

console.log(`${passed} passed`);

// Dec 16, 11:19 PM: muted, the button showed "ed: mic and voice", its words clipped at both ends.
{
  const css = readFileSync(new URL("../styles.css", import.meta.url), "utf8");
  assert.match(css, /\.mute-label > span \{[^}]*white-space: normal/, "the label's words wrap inside the button");
  assert.match(css, /\.mute-label \{ max-width: 100%/, "the label is never wider than the button");
  assert.equal(MUTE_LABEL.muted, "Muted: mic and voice off");
  console.log("ok: the muted label wraps, never clipped");
}
