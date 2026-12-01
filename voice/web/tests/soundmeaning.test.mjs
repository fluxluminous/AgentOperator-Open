// Run: node web/tests/soundmeaning.test.mjs
// One sound per meaning, in every context (press start, press end, sent, received and failed
// sound the same in the app, on the lock screen or with another app open). The sound the page plays
// in the app is the canonical one; every other context must be that sound. This test fails when
// two contexts use different parameters or assets for the same meaning:
//  - every bundled file the iPhone app plays (ios/www/cues, NATIVE_SOUNDS) against the page's own
//    blob for that meaning, made by cues.js itself (sample for sample at the page's level, or the
//    same samples times one gain for the louder Action button and Push to Talk copies);
//  - the thinking loop the page hands the app on its way to the background (thinkingWavB64);
//  - every file name the Swift code plays, and the desktop dictation helper's three sounds.
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { resolveObjectURL } from "node:buffer";
import { Cues, parseWav, CUE_PEAK_MAX_DB } from "../cues.js";
import { PALETTE, renderCue, RATE } from "../palette.js";
import { NATIVE_SOUNDS, PTT_LISTEN, ACTION_GAIN_DB } from "../../ios/scripts/make-action-sounds.mjs";

const root = new URL("../../", import.meta.url);
const read = (p) => readFileSync(new URL(p, root));
const wavOf = (buf) => parseWav(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
const LSB = 1.5 / 32768;

let passed = 0;
const tests = [];
const test = (n, f) => tests.push([n, f]);

// The page's own Cues, its sounds loaded the way the page loads them (the pad over fetch).
globalThis.fetch = async (url) => ({ arrayBuffer: async () => { const b = read("web/sounds/" + String(url).split("/sounds/")[1]); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); } });
const cues = new Cues({ createAudio: () => ({ setAttribute() {} }) });
await cues._loadOne("listening");
await cues._loadOne("tone");
/** The samples the page plays for this name (the blob cues.js makes, decoded). */
async function pageBlob(name) {
  if (PALETTE[name]) cues.raw[name] ||= renderCue(name);
  const url = cues._blob(name === "thinking" ? "tone" : name);
  return parseWav(await resolveObjectURL(url).arrayBuffer());
}
const corr = (a, b) => { let xy = 0, xx = 0, yy = 0; for (let i = 0; i < a.length; i++) { xy += a[i] * b[i]; xx += a[i] * a[i]; yy += b[i] * b[i]; } return xy / Math.sqrt(xx * yy || 1e-30); };
const peakDb = (x) => 20 * Math.log10(x.reduce((m, v) => Math.max(m, Math.abs(v)), 0) || 1e-12);
const maxDiff = (a, b) => { let d = 0; for (let i = 0; i < a.length; i++) d = Math.max(d, Math.abs(a[i] - b[i])); return d; };

/** Does `file` (samples) carry the page's sound for `spec`? Returns a reason, or "" when it does. */
export async function mismatch(file, spec) {
  const page = await pageBlob(spec.page);
  if (file.rate !== page.rate) return `rate ${file.rate} vs the page's ${page.rate}`;
  let f = file.samples;
  let p = page.samples;
  if (spec.page === "listening" || spec.page === "thinking") {
    // The page's blob is 8 periods with a 1 s fade-in at the start: the file is one plain period.
    const period = f.length;
    if (p.length % period) return `period ${period} does not divide the page's loop (${p.length})`;
    p = p.slice(period, 2 * period);
  }
  const lead = Math.round(((spec.leadMs || 0) / 1000) * file.rate);
  if (lead) {
    if (f.slice(0, lead).some((x) => Math.abs(x) > LSB)) return "sound inside the leading silence";
    f = f.slice(lead);
  }
  if (f.length !== p.length) return `length ${f.length} vs the page's ${p.length} samples`;
  if (spec.level === "page") return maxDiff(f, p) <= LSB ? "" : `not the page's samples (largest difference ${maxDiff(f, p)})`;
  const c = corr(f, p);
  if (c < 0.9999) return `a different waveform (correlation ${c.toFixed(6)})`;
  if (spec.level === "cap" && Math.abs(peakDb(f) - CUE_PEAK_MAX_DB) > 0.1) return `peak ${peakDb(f).toFixed(1)} dBFS, not the cap`;
  if (spec.level === "action") {
    const { samples } = renderCue(spec.page, RATE);
    const want = Math.min(ACTION_GAIN_DB + PALETTE[spec.page].trimDb, CUE_PEAK_MAX_DB - peakDb(samples));
    const got = peakDb(f) - peakDb(samples);
    if (Math.abs(got - want) > 0.1) return `level ${got.toFixed(1)} dB over the design, want ${want.toFixed(1)}`;
  }
  return "";
}

test("every bundled sound is the page's sound for its meaning", async () => {
  const files = readdirSync(new URL("ios/www/cues/", root)).filter((n) => n.endsWith(".wav")).map((n) => n.slice(0, -4));
  assert.deepEqual(files.sort(), Object.keys(NATIVE_SOUNDS).sort(), "every bundled file has a meaning, every meaning a file");
  for (const [name, spec] of Object.entries(NATIVE_SOUNDS)) {
    const why = await mismatch(wavOf(read(`ios/www/cues/${name}.wav`)), spec);
    assert.equal(why, "", `${name} (${spec.page}): ${why}`);
  }
});

test("a sound with another design for the same meaning fails (the thirteenth build's ptt_listen, the lifted pad)", async () => {
  // The old Push to Talk bloop: 560 to 1150 Hz, 290 ms, after the same 130 ms.
  const { tone } = await import("../palette.js");
  const old = new Float32Array(Math.round(0.42 * RATE));
  tone(old, RATE, { at: 0.134, dur: 0.286, f0: 560, f1: 1150, glide: 0.17, attack: 0.01, tau: 0.17, release: 0.05, harm: [[2, 0.1]] });
  assert.notEqual(await mismatch({ samples: old, rate: RATE }, NATIVE_SOUNDS.ptt_listen), "");
  // The pad two octaves up (every 4th sample), tiled back to the period's length.
  const thinking = wavOf(read("ios/www/cues/state_thinking.wav"));
  const up = thinking.samples.map((_, i) => thinking.samples[(i * 4) % thinking.samples.length]);
  assert.notEqual(await mismatch({ samples: up, rate: thinking.rate }, NATIVE_SOUNDS.state_thinking), "");
  // The same design only louder is still a mismatch where the page's level is promised.
  const loud = wavOf(read("ios/www/cues/received.wav"));
  assert.notEqual(await mismatch({ samples: loud.samples.map((x) => x * 2), rate: loud.rate }, NATIVE_SOUNDS.received), "");
});

test("the thinking loop handed to the app away from the page is the in-app loop", async () => {
  const handed = parseWav(Uint8Array.from(atob(cues.thinkingWavB64()), (c) => c.charCodeAt(0)).buffer);
  assert.equal(await mismatch(handed, { page: "thinking", level: "page" }), "");
  const app = read("web/app.js").toString();
  const cuesSrc = read("web/cues.js").toString();
  assert.ok(!/lockThinkingWavB64|octavesUp|lockThinkingSound/.test(app + cuesSrc), "no other thinking version left to hand over");
  assert.match(app, /think = cues\.thinkingWavB64\(/);
});

test("every sound file the Swift code plays has a meaning here", () => {
  const dir = new URL("ios/native/App/App/", root);
  const names = new Set();
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".swift"))) {
    const src = readFileSync(new URL(f, dir)).toString();
    for (const m of src.matchAll(/(?:bundled|cues\.page)\("([a-z_]+)"\)/g)) names.add(m[1]);
    for (const m of src.matchAll(/case \.\w+: return "(action_[a-z]+)"/g)) names.add(m[1]);
    if (/bundled\("btn_\\\(/.test(src) || /"btn_\\\(s\.rawValue\)"/.test(src)) ["btn_press", "btn_release", "btn_nothing"].forEach((n) => names.add(n));
    for (const m of src.matchAll(/loop\("(state_[a-z]+)"\)/g)) names.add(m[1]);
    for (const [, f] of swiftStatusFiles(src)) names.add(f);
  }
  for (const n of ["ptt_listen", "state_thinking", "state_listening", "listen_stop", "action_start"]) assert.ok(names.has(n), `found ${n} in the Swift code`);
  for (const n of names) assert.ok(NATIVE_SOUNDS[n], `Swift plays ${n}.wav, which has no meaning in NATIVE_SOUNDS`);
});

test("the desktop dictation helper uses the page's mic on, mic off and cancel sounds", () => {
  const sh = read("desktop/scripts/build.sh").toString();
  const want = { "start.wav": "listen_start", "stop.wav": "listen_stop", "cancel.wav": "cancel" };
  for (const [dst, cue] of Object.entries(want)) {
    const line = sh.split("\n").find((l) => l.startsWith("cp ") && l.includes(`/dictation/${dst}`));
    assert.ok(line, `build.sh copies ${dst}`);
    assert.ok(line.includes(`../ios/www/cues/${cue}.wav`), `${dst} is the page's ${cue}: ${line}`);
  }
});

// ---- every meaning, in every context (sent, delivered, failed, done and the wait
// sounds away from the app). The in-app sound is the page's cue for the meaning; each context
// below names the code that plays it there, read from the source, and must name the same sound.
const PAGE_CUE = { sending: "sending", shh: "shh", retry: "send_retry", delivered: "received", failed: "send_failed", done: "typed" };
/** The Swift StatusMeaning table: [[meaning, file]] (ActionTalkPure.swift `var file`). */
function swiftStatusFiles(src) {
  const body = src.split("enum StatusMeaning")[1]?.split("static func of(")[0] || "";
  return [...body.matchAll(/case \.(\w+): return "([a-z_]+)"/g)].map((m) => [m[1], m[2]]);
}
/** Every context's sound for every meaning, read from the code. */
function contexts() {
  const app = read("web/app.js").toString();
  const pure = read("ios/native/App/App/ActionTalkPure.swift").toString();
  const action = read("ios/native/App/App/ActionTalk.swift").toString();
  const bgv = read("ios/native/App/App/BgVoice.swift").toString();
  const swift = Object.fromEntries(swiftStatusFiles(pure));
  const one = (re) => { const m = app.match(re); return m ? m[1] : null; };
  const ctx = {
    // In the app (canonical): where the page plays each one.
    app: {
      sending: /tick: \(\) => cues\.chime\("([a-z_]+)"\)/.exec(app)?.[1] ?? null,
      shh: one(/statusChime\("([a-z_]+)", mid\)/),
      retry: one(/statusChime\("([a-z_]+)", it\.id\);/),
      delivered: one(/statusChime\("([a-z_]+)", it\.id\); \/\/ the delivered tick/),
      failed: one(/statusChime\("([a-z_]+)", it\.id, \{ force: true \}\); \/\/ failed for good/),
      done: one(/!state\.talkMuted\) statusChime\("([a-z_]+)", `turn:\$\{ev\.turn_id\}`/),
    },
    // Locked, in the background or behind another app: the app plays the StatusMeaning file
    // (StatusCues), the hidden page hands its own over by the same names (bgvoice.js STATUS_CUES).
    away: { ...swift },
    // The Action button: its sending ticks (ActionSounds, state_sending), the rest as away.
    action: { ...swift, sending: /bundled\("state_(sending)"\)/.test(action) ? "sending" : null },
  };
  // A sound the away context plays must be a bundled file that is the page's cue, at its level.
  for (const [m, f] of Object.entries(ctx.away)) if (!NATIVE_SOUNDS[f] || NATIVE_SOUNDS[f].page !== f || NATIVE_SOUNDS[f].level !== "page") ctx.away[m] = `not the page's ${f}`;
  if (NATIVE_SOUNDS.state_sending?.page !== "sending" || NATIVE_SOUNDS.state_sending?.level !== "page") ctx.action.sending = "state_sending is not the page's sending";
  // The thinking pad away: the bundled loop StatusCues and BgVoice play is the page's (first test).
  const thinkAway = /bundled\("state_thinking"\)/.test(action) && /bundled\("state_thinking"\)/.test(bgv);
  ctx.app.thinking = "thinking";
  ctx.away.thinking = thinkAway && NATIVE_SOUNDS.state_thinking.page === "thinking" ? "thinking" : null;
  ctx.action.thinking = ctx.away.thinking;
  return ctx;
}
/** Every meaning that differs from the in-app sound, or has none, in some context. */
function mismatches(ctx) {
  const out = [];
  for (const [m, cue] of Object.entries({ ...PAGE_CUE, thinking: "thinking" })) {
    if (ctx.app[m] !== cue) out.push(`app ${m}: ${ctx.app[m]} (want ${cue})`);
    for (const c of Object.keys(ctx)) if (ctx[c][m] !== ctx.app[m]) out.push(`${c} ${m}: ${ctx[c][m] ?? "no sound"} (in the app: ${ctx.app[m]})`);
  }
  return out;
}

test("every meaning has one sound in every context: sent, shh, retry, delivered, failed, done, thinking", () => {
  const ctx = contexts();
  assert.deepEqual(mismatches(ctx), []);
  // Swapped or missing in any context fails.
  const swapped = structuredClone(ctx);
  swapped.away.delivered = "typed";
  assert.ok(mismatches(swapped).some((x) => x.startsWith("away delivered")));
  const gone = structuredClone(ctx);
  delete gone.action.failed;
  assert.ok(mismatches(gone).some((x) => x.startsWith("action failed: no sound")));
  const pageOff = structuredClone(ctx);
  pageOff.app.sending = "tone";
  assert.ok(mismatches(pageOff).length > 0);
});

test("the cues the hidden page hands over are exactly the ones the app knows", async () => {
  const { STATUS_CUES, shellTakesCue } = await import("../bgvoice.js");
  const swift = new Set(swiftStatusFiles(read("ios/native/App/App/ActionTalkPure.swift").toString()).map(([, f]) => f));
  assert.deepEqual([...STATUS_CUES].sort(), [...swift].filter((f) => f !== "sending").sort(), "every status one-shot (the ticks stay the page's own)");
  assert.equal(shellTakesCue({ hidden: true, shellCan: true, key: "u1", name: "received" }), true);
  assert.equal(shellTakesCue({ hidden: false, shellCan: true, key: "u1", name: "received" }), false, "in front: the page plays it");
  assert.equal(shellTakesCue({ hidden: true, shellCan: false, key: "u1", name: "received" }), false, "an older shell: the page plays it");
  assert.equal(shellTakesCue({ hidden: true, shellCan: true, key: null, name: "received" }), false, "no key: the page plays it");
  assert.equal(shellTakesCue({ hidden: true, shellCan: true, key: "u1", name: "alert" }), false, "not a status cue");
  // No status one-shot of a message is played around statusChime (the hidden page would bypass the shell).
  const app = read("web/app.js").toString();
  for (const re of [/cues\.chime\("send_failed"/, /cues\.chime\("shh"/, /cues\.chime\("send_retry"/, /cues\.chime\("received"\); \/\/ the delivered tick/]) assert.ok(!re.test(app), `app.js plays ${re} directly`);
});

test("the Push to Talk listening cue is listen_start after its lead, nothing else", () => {
  assert.equal(NATIVE_SOUNDS.ptt_listen.page, "listen_start");
  assert.equal(NATIVE_SOUNDS.ptt_listen.leadMs, PTT_LISTEN.leadMs);
});

for (const [n, f] of tests) { await f(); passed++; console.log(`ok - ${n}`); }
console.log(`${passed} passed`);
