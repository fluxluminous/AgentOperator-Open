// routewatch.js: the route decision and the progress tracker (pure), and the element gate
// with a fake shell (no browser).
//   node web/tests/routewatch.test.mjs
import assert from "node:assert/strict";
import { routeClass, RouteDecider, ProgressTracker, RouteWatch, SILENT_MS, clearsRouteHold } from "../routewatch.js";

// Classes from today's shell audioRoute.
assert.equal(routeClass({ outputs: ["BluetoothHFP"], headphones: true }), "headset");
assert.equal(routeClass({ outputs: ["BluetoothA2DPOutput"] }), "headset");
assert.equal(routeClass({ outputs: ["Headphones"], headphones: false }), "headset");
assert.equal(routeClass({ outputs: ["Speaker"], headphones: false }), "builtin");
assert.equal(routeClass({ outputs: ["Receiver"] }), "builtin");
assert.equal(routeClass({ outputs: ["HDMI"] }), "other");
assert.equal(routeClass({ outputs: [] }), "none");
assert.equal(routeClass(null), "none");

const H = "headset", S = "builtin";
{
  // Headset, then the speaker with no choice of his: hold; headset back: release.
  const d = new RouteDecider();
  assert.equal(d.route(H).action, null);
  assert.deepEqual(d.route(S), { action: "hold", from: "headset", to: "builtin" });
  assert.equal(d.holding, true);
  assert.equal(d.route(S).action, null, "a second speaker report holds no twice");
  assert.equal(d.route("none").action, null, "an empty route changes nothing");
  assert.equal(d.holding, true);
  assert.deepEqual(d.route(H), { action: "release", why: "headset" });
  assert.equal(d.holding, false);
}
{
  // Speaker from the start: nothing ever holds.
  const d = new RouteDecider();
  assert.equal(d.route(S).action, null);
  assert.equal(d.route(S).action, null);
  assert.equal(d.lost("Speaker").action, null);
  assert.equal(d.holding, false);
}
{
  // Play on this phone: released, and the speaker is fine until a headset returns.
  const d = new RouteDecider();
  d.route(H);
  d.route(S);
  assert.deepEqual(d.playOnPhone(), { action: "release", why: "phone" });
  assert.equal(d.playOnPhone().action, null);
  assert.equal(d.route(S).action, null);
  // The headset comes back, then is taken again: held again.
  assert.equal(d.route(H).action, null);
  assert.equal(d.route(S).action, "hold");
}
{
  // The shell's unplug event: holds at once; the speaker route after it does not hold twice.
  const d = new RouteDecider();
  d.route(H);
  assert.deepEqual(d.lost("BluetoothHFP"), { action: "hold", from: "headset", to: "lost" });
  assert.equal(d.route(S).action, null);
  assert.equal(d.route(H).action, "release");
  // Lost with no route seen yet, but the previous port was a headset.
  const e = new RouteDecider();
  assert.equal(e.lost("BluetoothA2DPOutput").action, "hold");
}
{
  // Headset to something else (HDMI): not the speaker, no hold; then the speaker: no hold
  // either (the last route was not a headset).
  const d = new RouteDecider();
  d.route(H);
  assert.equal(d.route("other").action, null);
  assert.equal(d.route(S).action, null);
}

// Rule 3b (2026-11-25): only a dictated message that went out ends the hold.
assert.equal(clearsRouteHold({ uid: "u1", text: "hello there", outcome: "sent" }), true, "a dictation sent");
assert.equal(clearsRouteHold({ uid: "u1", text: "hello there", outcome: "pending" }), true, "a dictation kept to send (offline): accepted");
assert.equal(clearsRouteHold({ uid: "u1", text: "hello there", outcome: "refused" }), false, "a failed send");
assert.equal(clearsRouteHold({ uid: "u1", text: "   ", outcome: "sent" }), false, "an empty dictation");
assert.equal(clearsRouteHold({ uid: null, text: "typed words", typed: true }), false, "typed text");
assert.equal(clearsRouteHold({ uid: null, text: "words moved to the text field, then sent", typed: true }), false, "a dictation moved to the text field");
assert.equal(clearsRouteHold({ uid: "u1", text: "", typed: true }), false, "attachments only from the text field");
assert.equal(clearsRouteHold({}), false, "nothing sent");
{
  const d = new RouteDecider();
  assert.equal(d.voiceSent().action, null, "not holding: nothing to clear");
  d.route(H);
  d.route(S);
  assert.deepEqual(d.voiceSent(), { action: "release", why: "voice" });
  assert.equal(d.holding, false);
  assert.equal(d.route(S).action, null, "the speaker is fine after it, until a headset returns");
  d.route(H);
  assert.equal(d.route(S).action, "hold", "taken again: held again");
}

// Progress: silent once nothing moved for SILENT_MS, only after the source proved itself.
{
  const p = new ProgressTracker();
  p.sample("a1", 0, 0);
  p.sample("a1", 0, 500);
  p.sample("a1", 0, 2000);
  assert.equal(p.silent(2000), false, "not proven: a stubbed position() never trips it");
  p.sample("a1", 0.5, 2500);
  assert.equal(p.proven, true);
  p.sample("a1", 1.0, 3000);
  assert.equal(p.silent(3000 + SILENT_MS - 1), false);
  assert.equal(p.silent(3000 + SILENT_MS), true);
  assert.equal(p.silentMsAt(3000 + SILENT_MS + 10), SILENT_MS + 10);
  // A new play (new key) starts its own clock.
  p.sample("a2", 1.0, 5000);
  assert.equal(p.silent(5000 + 100), false);
  assert.equal(p.silent(5000 + SILENT_MS), true, "a play that never renders is silent too");
  p.sample("a2", 1.2, 6600);
  assert.equal(p.silent(6700), false, "moving again: audible again");
}

// The gate, with a fake shell and a fake element.
const events = [];
globalThis.window = {
  fvNative: { interrupted: false, _release() { this.interrupted = false; events.push("shell-release"); } },
  addEventListener: (n, f) => n === "fvnative" && (globalThis.__fvn = f),
};
globalThis.Capacitor = { Plugins: { AgentAudio: { addListener: () => Promise.resolve(), position: () => Promise.resolve({ time: 0 }) } } };
class FakeAudio {
  constructor() { this.paused = true; this.ended = false; this.src = ""; this.volume = 1; this.plays = 0; this._id = "a1"; this._playToken = 0; }
  get audible() { return !this.paused && !this.ended; }
  play() { this.plays++; this.paused = false; this._playToken++; return Promise.resolve(); }
  pause() { this.paused = true; this._playToken++; }
}
const rw = new RouteWatch();
const logs = [];
let heldN = 0;
rw.start({ log: (e, d) => logs.push([e, d]), held: () => heldN });
const fire = (d) => globalThis.__fvn({ detail: d });
const sp = rw.gate(new FakeAudio(), "speech");
const cue = rw.gate(new FakeAudio(), "cue");
const route = (outputs) => fire({ type: "audioRoute", reason: "device gone", outputs, headphones: outputs.some((o) => o.startsWith("Bluetooth")) });

route(["BluetoothHFP"]);
sp.src = "blob:one";
await sp.play();
assert.equal(sp.plays, 1);
heldN = 2;
route(["Speaker"]);
assert.equal(sp.paused, true, "the reply playing pauses at once");
assert.equal(rw.holding, true);
assert.deepEqual(logs.find((l) => l[0] === "route-lost")[1], { from: "headset", to: "Speaker", playing: true, reason: "device gone" });
// A cue during the hold: no sound.
await cue.play();
assert.equal(cue.plays, 0);
// The next clip about to start waits.
let started = false;
sp.src = "blob:two";
const waiting = sp.play().then(() => (started = true));
await new Promise((r) => setTimeout(r, 10));
assert.equal(started, false);
assert.equal(sp.plays, 1);
assert.equal(rw.stallExempt(), true);
// Headset back: what waited plays (the paused one was replaced by a new src: not resumed).
route(["BluetoothHFP"]);
await waiting;
assert.equal(started, true);
assert.equal(sp.plays, 2);
assert.equal(logs.at(-1)[0], "route-back");
assert.equal(logs.at(-1)[1].held, 2);

// A clip paused mid-play resumes from where it was on headset return.
route(["Speaker"]);
assert.equal(sp.paused, true);
route(["BluetoothHFP"]);
assert.equal(sp.paused, false);
assert.equal(sp.plays, 3);

// Play on this phone.
route(["Speaker"]);
assert.equal(sp.paused, true);
rw.playOnPhone();
assert.equal(sp.paused, false);
assert.equal(logs.at(-1)[0], "route-play-on-phone");
await cue.play();
assert.equal(cue.plays, 1, "cues play again");

// The shell's unplug hold is released with ours on headset return.
route(["BluetoothHFP"]);
fire({ type: "audioRouteLost", previous: "BluetoothHFP" });
window.fvNative.interrupted = true; // the shell's _hold(false) after the event
assert.equal(rw.holding, true);
route(["BluetoothHFP"]);
assert.ok(events.includes("shell-release"));

// A voice send ends the hold (rule 3b) and what waited plays on the current route; words said
// before the headset left (a kept recording sent later) do not.
route(["BluetoothHFP"]);
route(["Speaker"]);
assert.equal(rw.holding, true);
sp.src = "blob:voice";
let afterVoice = false;
const waitingVoice = sp.play().then(() => (afterVoice = true));
rw.voiceSent(rw.heldAt - 5000);
assert.equal(rw.holding, true, "said before the hold: still held");
assert.equal(logs.at(-1)[0], "route-voice-before-hold");
rw.voiceSent();
await waitingVoice;
assert.equal(afterVoice, true, "what waited plays");
assert.equal(rw.holding, false);
assert.equal(logs.at(-1)[0], "route-voice-sent");
rw.voiceSent();
assert.equal(logs.at(-1)[0], "route-voice-sent", "not holding: a second send logs nothing");

// "audible" follows the element and the progress.
assert.equal(sp.audible, true);
console.log("routewatch tests passed");
process.exit(0);
