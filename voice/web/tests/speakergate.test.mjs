// The one speaker gate on the page (routewatch.js rules 6 and 7, 2026-11-30: the operator's
// [attention] reply played out loud in the shower after his AirPods came out, because a swipe
// on the page told the shell "speaker chosen" and the shell's background voice then spoke).
//  A. Every sound path in web/*.js passes the gate: each place that makes an audio element, a
//     Web Audio source or arms the shell's voice is either gated (routeWatch.gate / allows) or
//     listed below with the reason it cannot sound on its own. A new path fails this test.
//  B. Only his choices say routeOK to the shell: a touch, a key, a send, a listen release the
//     shell's hold without it; "Play on this phone" and a dictated send post it.
//  C. The gate: nothing starts while held (speech waits, cues dropped), the shell's voice is not
//     armed (BgVoiceLink gate), and a hold tells app.js (onHold) to take the shell's voice back.
//  D. The port names the shell sends on a play-time loss ("BluetoothHFP:Zest's AirPods") count.
//   node web/tests/speakergate.test.mjs
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const web = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---------- A. the sound paths ----------
// A pattern that makes sound (or hands sound to the shell), and the files where it is allowed
// without a gate on the same or next lines, with why.
const PATHS = [
  { re: /new Audio\(/, allowed: { "native-engine.js": "makeAudio itself and HybridAudio's inner WebKit element (callers gate the wrapper)", "cues.js": "the default createAudio; app.js passes a gated one", "audio.js": "the queue's default createAudio; app.js passes a gated one" } },
  { re: /makeAudio\(\)/, allowed: { "native-engine.js": "its own definition" } },
  { re: /AudioContext\b/, allowed: { "vad.js": "the microphone's analysis context: no output", "grokvoice.js": "GrokCall._play asks its gate first (app.js passes routeWatch.allows)" } },
  { re: /createOscillator|createBufferSource|speechSynthesis\.speak/, allowed: { "grokvoice.js": "GrokCall._play asks its gate first (app.js passes routeWatch.allows)" } },
  { re: /bgLink\.arm\(|Plugins\?\.BgVoice/, allowed: { "bgvoice.js": "BgVoiceLink.arm checks its gate first" } },
];
const GATED = /routeWatch\.gate\(|routeWatch\.allows\(|shellMaySpeak\(|createAudio: \(\) => routeWatch\.gate|gate: \(\) => routeWatch\.allows/;
const files = readdirSync(web).filter((f) => f.endsWith(".js"));
const bad = [];
for (const f of files) {
  const lines = readFileSync(join(web, f), "utf8").split("\n");
  lines.forEach((line, i) => {
    const code = line.replace(/\/\/.*$/, "");
    for (const p of PATHS) {
      if (!p.re.test(code)) continue;
      if (p.allowed[f]) continue;
      // Gated on this line or the next few (const a = makeAudio(); ... return routeWatch.gate(a)),
      // or inside a top-level function that asked the gate first (bgArm, bgFollow: shellMaySpeak).
      let start = i;
      while (start > 0 && !/^(async )?function /.test(lines[start])) start--;
      const fnSoFar = lines.slice(start, i).join("\n");
      if (GATED.test(lines.slice(i, i + 4).join("\n")) || (/bgLink\.arm\(/.test(code) && /if \(!shellMaySpeak\(/.test(fnSoFar))) continue;
      bad.push(`${f}:${i + 1}: ${line.trim()}`);
    }
  });
}
assert.deepEqual(bad, [], "every sound path passes the speaker gate:\n" + bad.join("\n"));

// The queue's and the cues' players are gated where they are made (app.js).
const app = readFileSync(join(web, "app.js"), "utf8");
assert.match(app, /createAudio: \(\) => routeWatch\.gate\(makeAudio\(\), "cue"\)/, "cues are gated");
assert.match(app, /return routeWatch\.gate\(a, "speech"\);/, "reply clips are gated");
assert.match(app, /gate: \(\) => routeWatch\.allows\("shell"\)/, "the shell's voice is gated");
assert.match(app, /function bgArm\(why = "hide"\) \{\n[^\n]*\n\s*if \(!shellMaySpeak\(why\)\) return false;/, "bgArm asks the gate first");
assert.match(app, /routeWatch\.onHold\(/, "a hold takes the shell's voice back");
assert.match(app, /!routeWatch\.stallExempt\(\)/, "a held reply is not handed over as silent");

// ---------- B to D: the live gate with a fake shell ----------
const posted = [];
const events = [];
let fvn = null;
// The shell's injected fvNative (FleetVoiceShell.swift), as it is on build 2611290753.
const fv = {
  interrupted: false,
  _routeHold: false,
  _emit(type) {
    if (type === "audioRouteLost") {
      this._routeHold = true;
      this.interrupted = true;
    }
  },
  _release(why) {
    if (this._routeHold && why !== "headset back") posted.push({ op: "routeOK" });
    this._routeHold = false;
    this.interrupted = false;
    events.push("release:" + (why || ""));
  },
};
globalThis.window = {
  fvNative: fv,
  webkit: { messageHandlers: { fvaudio: { postMessage: (m) => posted.push(m) } } },
  addEventListener: (n, f) => n === "fvnative" && (fvn = f),
};
globalThis.Capacitor = { Plugins: { AgentAudio: { addListener: () => Promise.resolve(), position: () => Promise.resolve({ time: 0 }) } } };
globalThis.setInterval = () => 0; // no polling in the test
const { RouteWatch, routeClass, portType, RouteDecider } = await import("../routewatch.js");
const { BgVoiceLink } = await import("../bgvoice.js");

// D. port names
assert.equal(portType("BluetoothHFP:Zest’s AirPods Pro #2"), "BluetoothHFP");
assert.equal(routeClass({ outputs: ["BluetoothHFP:Zest’s AirPods Pro #2"] }), "headset");
assert.equal(routeClass({ outputs: ["Speaker:Speaker"] }), "builtin");
{
  const d = new RouteDecider(); // a page loaded after the loss: only the native play-time event
  d.route("builtin");
  assert.equal(d.lost("BluetoothHFP:Zest’s AirPods Pro #2").action, "hold", "the native play-time loss holds a fresh page");
}

const logs = [];
const rw = new RouteWatch();
let holds = 0;
rw.start({ log: (ev, d) => logs.push([ev, d]), held: () => 0 });
rw.onHold(() => holds++);
const fire = (d) => fvn({ detail: d });
const route = (outputs) => fire({ type: "audioRoute", outputs, headphones: outputs.some((o) => o.startsWith("Bluetooth")) });

route(["BluetoothHFP"]);
assert.equal(rw.allows("speech"), true);
// 8:34:28: the AirPods come out ("device gone").
fire({ type: "audioRouteLost", previous: "BluetoothHFP:Zest’s AirPods Pro #2" });
fv._emit("audioRouteLost");
route(["Speaker"]);
assert.equal(rw.holding, true);
assert.equal(holds, 1, "app.js is told once");
for (const k of ["speech", "cue", "shell"]) assert.equal(rw.allows(k), false, `${k} is held`);

// 8:35:08: a swipe on the page (app.js releaseNativeHold("tap") and the shell's own tap listener).
fv._release();
assert.deepEqual(posted, [], "a touch never says routeOK");
assert.equal(rw.holding, true, "the page still holds");
assert.ok(logs.some(([ev, d]) => ev === "route-shell-release" && d.routeOK === false));
// A typed send, a key, a listen: the same.
fv._routeHold = true;
fv._release();
assert.deepEqual(posted, []);

// The shell's voice is not armed while held.
let armed = 0;
const link = new BgVoiceLink({ plugin: { arm: async () => armed++ }, log: (ev) => logs.push([ev, {}]), gate: () => rw.allows("shell") });
assert.equal(await link.arm({ sid: "s" }, []), false);
assert.equal(armed, 0, "the shell's arm is never called");
assert.equal(link.armed, false);

// Elements: speech waits, cues are dropped.
class El {
  constructor() {
    this.paused = true;
    this.ended = false;
    this.src = "";
    this.volume = 1;
    this.plays = 0;
  }
  play() {
    this.plays++;
    this.paused = false;
    return Promise.resolve();
  }
  pause() {
    this.paused = true;
  }
}
const sp = rw.gate(new El(), "speech");
const cue = rw.gate(new El(), "cue");
sp.src = "blob:attention";
let played = false;
const waiting = sp.play().then(() => (played = true));
await cue.play();
assert.equal(cue.plays, 0, "a cue is dropped on the speaker");
await new Promise((r) => setTimeout(r, 10));
assert.equal(played, false, "speech waits");
assert.equal(sp.plays, 0);
assert.equal(rw.heldCount(), 1, "the waiting clip counts for the line");

// "Play on this phone": routeOK once, and what waited plays.
rw.playOnPhone();
await waiting;
assert.equal(played, true);
assert.deepEqual(posted, [{ op: "routeOK" }], "his choice says routeOK, once");
assert.ok(logs.some(([ev, d]) => ev === "route-native-ok" && d.why === "phone"));
assert.equal(rw.allows("shell"), true);

// Headset back, out again: held again; the headset coming back releases without routeOK.
posted.length = 0;
route(["BluetoothHFP"]);
route(["Speaker"]);
assert.equal(rw.holding, true);
assert.equal(holds, 2);
route(["BluetoothHFP"]);
assert.equal(rw.holding, false);
assert.deepEqual(posted, [], "the headset back is not his choice of the speaker");

// A dictated send ends the hold and says routeOK (rule 3b).
route(["Speaker"]);
assert.equal(rw.holding, true);
rw.voiceSent();
assert.deepEqual(posted, [{ op: "routeOK" }]);
assert.ok(logs.some(([ev, d]) => ev === "route-native-ok" && d.why === "voice"));

console.log("speakergate tests passed");
process.exit(0);
