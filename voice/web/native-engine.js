// native-engine.js: the iPhone app's native microphone and playback (ios/.../AgentAudio.swift).
//
// WebKit manages the iPhone's audio session for the page: every getUserMedia start or
// stop and every <audio> that starts, ends or is created makes it switch the category, and
// every switch mutes the mic (client.log 2026-11-09: 121 route events in an hour). When the
// shell has the native engine (window.fvNative.capture), the page uses it instead:
//  - NativeMic: 16 kHz mono frames from AVAudioEngine (512 samples, 32 ms each); the
//    detector, the hold recorder, the level meter and the noise floor all take them. No
//    getUserMedia, so WebKit never asks for the mic.
//  - HybridAudio: an <audio> stand-in for the speech queue and the cues. In the foreground
//    it plays natively (play, pause, rate, seek, volume, loop, ended); in the background it
//    plays through a real <audio> element, because WebKit suspends a page that is not
//    playing WebKit media and replies must keep coming with the screen locked.
// Background capture (2026-11-11, shells with fvNative.capture.background): when the page is
// hidden while its mic is live (setNativeKeepCaptureWhen: hands-free listening, an utterance
// or a message being said), nothing moves: native keeps capturing and playing through the
// background (and the lock), keeps every frame (backlog, 5 min), and on return the page
// drains the frames it missed (WebKit may freeze a hidden page) before live ones, in order,
// into the detector without dropping. Before this the hand-off to WebKit cut a recording in
// progress (2026-11-10 21:40). Idle (nothing live) still hands off: no mic in the background.
// Older shells: the mic stops in the background, as before.
// Browsers and the Mac app have no fvNative.capture and keep getUserMedia and <audio>.
// Kill switch: localStorage "fleetvoice.nativeAudio" = "off" (or ?nativeaudio=0) goes
// back to the WebKit path on the phone.
//
// Return from another app (2026-11-09 15:14 freeze): the shell now waits for the app to be
// active before it starts the audio hardware, then says "audioResumed" (logged as
// native-audio-resumed) or "audioResumeFailed"; a native call stuck for 4 s says "hung".
// Here: a capture start that never answers is dropped after CAPTURE_START_MS (so the next
// start is not joined to a dead one), the mic is started once again on audioResumed if
// someone still holds it, playback falls back to WebKit while native audio is hung, and
// kickNativeAudio() (play-stalled) asks the shell to resume and re-issues the stuck clip.
//
// Rebuilds (2026-11-10): the page used to rebuild the native engine from a dozen places
// (frame watchdog, taps, resume, playback kicks), each on its own short timer; one
// recovery became 2 to 4 engine starts and a 4.2 s Bluetooth start looked hung. Now every
// page-side rebuild (nativeMic.restart, kickNativeAudio) goes through rebuildFunnel
// (micstart.js): one at a time, at most one per REBUILD_SPACING_MS, never while a start
// or a native op is still running, and only when raw frames (or the shell's status) say
// the engine is dead. A "hung" event means slow: it no longer marks the mic failed or
// moves playback to WebKit (a play the shell refuses still does).

import { RebuildFunnel } from "./micstart.js";
import { hungCounts } from "./micwait.js";

let logFn = () => {};
/** app.js passes its client-log function. */
export function setNativeLog(fn) {
  logFn = fn || (() => {});
}

function killSwitch() {
  try {
    if (/[?&]nativeaudio=0\b/.test(location.search)) return true;
    return localStorage.getItem("fleetvoice.nativeAudio") === "off";
  } catch {
    return false;
  }
}

// ---------- app active gate ----------
// Every return from another app since native audio shipped (14:27, 15:14, 15:48) froze the
// app: the page became visible while iOS still had the app in the background state and at
// once asked the shell for native audio (owner native, capture start); the engine build ran
// on the shell's main thread around the moment the app became active and the main thread
// never came back (no "app active" event ever arrived after a return; it did before native
// audio). So after a return nothing native is touched until the shell says the app is active
// (its appActive event, or Capacitor's appStateChange); the page plays through WebKit
// meanwhile. If no signal comes within ACTIVE_WAIT_MS, it goes ahead.
const ACTIVE_WAIT_MS = 4000;
let appActive = true;
let hiddenAt = 0;
let activeWaiters = [];
function noteActive(src) {
  if (appActive) return;
  appActive = true;
  logFn("native-app-active", { src, ms: hiddenAt ? Date.now() - hiddenAt : null });
  activeWaiters.splice(0).forEach((f) => f());
}
function noteHidden() {
  appActive = false;
  hiddenAt = Date.now();
}
/** Resolves once the app is active (at once if it is), or after ACTIVE_WAIT_MS. */
function whenActive() {
  if (appActive) return Promise.resolve(true);
  return new Promise((ok) => {
    const t = setTimeout(() => {
      activeWaiters = activeWaiters.filter((f) => f !== done);
      logFn("native-app-active-timeout", { ms: ACTIVE_WAIT_MS });
      ok(false);
    }, ACTIVE_WAIT_MS);
    const done = () => {
      clearTimeout(t);
      ok(true);
    };
    activeWaiters.push(done);
  });
}
/** Test hook: the app's active state as the gate sees it. */
export function nativeAppActive() {
  return appActive;
}

const plugin = () => (typeof window !== "undefined" ? window.Capacitor?.Plugins?.AgentAudio : null);

/** One audio owner (iPhone build 18, fvNative.capture.oneOwner): the shell plays and records
 * everything, in the background too. The page then never hands playback to <audio> when hidden
 * and never falls back to WebKit audio (WebKit's own session would switch the app's session and
 * move AirPods between their call and music profiles). Older shells: as before. Read each time:
 * tests swap the shell. */
export function nativeOneOwner() {
  return Boolean(typeof window !== "undefined" && window.fvNative?.capture?.oneOwner === true);
}

/** The shell has the audio lock (alwaysOn({lock})). */
export function nativeAudioLockCapable() {
  return Boolean(typeof window !== "undefined" && window.fvNative?.capture?.audioLock === true);
}

/** The shell can keep a live mic running through the background (AgentAudio background /
 * backlog). Read each time: tests swap the shell. */
export function nativeBackgroundCapable() {
  return Boolean(typeof window !== "undefined" && window.fvNative?.capture?.background === true);
}

let keepWhen = () => false;
/** app.js: is something live that must survive the app leaving the foreground? */
export function setNativeKeepCaptureWhen(fn) {
  keepWhen = typeof fn === "function" ? fn : () => false;
}

let bgTurnWhen = () => false;
/** app.js (bgvoice.js): a turn is handed to the shell while the page is away; native keeps the
 * audio (no WebKit hand-off), so the shell can play the thinking sound and the reply. */
export function setNativeBgTurnWhen(fn) {
  bgTurnWhen = typeof fn === "function" ? fn : () => false;
}

// ---------- VoiceCore switches (shells with fvNative.capture.core, 2026-11-11) ----------
// The shell keeps one long-lived engine (VoiceCore). Three page switches, read once at start
// and passed to the shell (which also remembers them), so a bad morning is fixed from the page
// with no reinstall (Safari Web Inspector: localStorage.setItem(key, value); location.reload()):
//  - "fleetvoice.voiceCore" = "off" (or ?voicecore=0): the shell's old engine code (legacy).
//  - "fleetvoice.micIdle" = "pause" (default) | "stop" | "release": what the engine does with
//    the mic off. pause and stop keep the engine (a press starts it again, no rebuild); release
//    destroys it (the old cold start).
//  - "fleetvoice.headsetMode" = "hfp" (default, today) | "echo" | "hq": the session options
//    (see AudioSessionGuard.Profile in FleetVoiceShell.swift). Only his headset can judge them.
//  - "fleetvoice.liveMinutes" = minutes (default 10) | "off": a conversation is live from a press,
//    Hey or hands-free until Mic off is chosen or this long with no turn; while live the shell
//    holds the voice-chat I/O like a call (foreground, background, locked; the mic indicator is
//    on, as in a call), and a hidden page keeps native audio instead of handing off to WebKit,
//    so another device cannot take the headset (2026-11-11, the owner)
//    "off": the mic goes off between turns as before.
//  - "fleetvoice.headsetHold" = minutes (default off) | "off" | "always": keep the headset link
//    busy between turns with silence from the output engine (no mic, no orange dot), always in
//    the foreground and this long in the background, so a Mac's automatic switching cannot take
//    the AirPods (2026-11-11: 17 minutes of replies on the phone speaker). "always" also holds
//    on the speaker (tests).
//  - "fleetvoice.typingMic" = "on" (default) | "nohold" | "off": the message field lets go of the
//    mic for the keyboard's dictation (typingmic.js); nohold: no silent headset hold meanwhile.
//  - "fleetvoice.routeGuard" = "off" | "on" (default on): a headset that turns into the speaker
//    without his asking pauses playback and holds (tap to play on the speaker); nothing starts
//    on the speaker within 10 minutes of losing the headset.
// Older shells have no configure: nothing is sent, they behave as before.
const coreKeys = { core: "fleetvoice.voiceCore", idle: "fleetvoice.micIdle", headset: "fleetvoice.headsetMode", hold: "fleetvoice.headsetHold", guard: "fleetvoice.routeGuard", live: "fleetvoice.liveMinutes", typing: "fleetvoice.typingMic" };

/** The switches as the page sets them (pure; also used by tests). Unset ones are left out,
 * so the shell keeps what it has. */
export function voiceCoreSettings(get = (k) => localStorage.getItem(k), search = "") {
  const out = {};
  const read = (k) => {
    try {
      return get(k);
    } catch {
      return null;
    }
  };
  const core = read(coreKeys.core);
  if (/[?&]voicecore=0\b/.test(search) || core === "off" || core === "legacy") out.core = "legacy";
  else if (core === "on" || core === "voicecore") out.core = "voicecore";
  const idle = read(coreKeys.idle);
  if (["pause", "stop", "release"].includes(idle)) out.idle = idle;
  const headset = read(coreKeys.headset);
  if (["hfp", "echo", "hq"].includes(headset)) out.headset = headset;
  const hold = read(coreKeys.hold);
  if (hold === "off") out.hold = 0;
  else if (hold === "always") out.hold = -1;
  else if (/^\d{1,3}$/.test(hold || "")) out.hold = Number(hold);
  const live = read(coreKeys.live);
  if (live === "off") out.live = 0;
  else if (/^\d{1,3}$/.test(live || "")) out.live = Number(live);
  const guard = read(coreKeys.guard);
  if (guard === "off" || guard === "on") out.guard = guard === "on";
  const typing = read(coreKeys.typing);
  if (["on", "nohold", "off"].includes(typing)) out.typing = typing;
  return out;
}

/** The shell has the long-lived engine and its configure call. */
export function nativeCoreCapable() {
  return Boolean(typeof window !== "undefined" && window.fvNative?.capture?.core === true && plugin()?.configure);
}

let coreInfo = null;
let configured = false;
/** Once, before the first engine call (calls reach the shell in order). */
function configureCore() {
  if (configured || !nativeCoreCapable()) return;
  configured = true;
  let settings = {};
  try {
    settings = voiceCoreSettings((k) => localStorage.getItem(k), location.search);
  } catch {}
  plugin()
    .configure(settings)
    .then((r) => {
      coreInfo = r || null;
      logFn("native-core", { asked: settings, core: r?.core, idle: r?.idle, headset: r?.headset, headsetActive: r?.headsetActive, echo: r?.echoCancelAvailable, hold: r?.hold, guard: r?.guard, live: r?.live, changed: r?.changed || undefined });
    })
    .catch((err) => logFn("native-core-failed", { err: String(err?.message || err) }));
  // After configure (calls reach the shell in order): adopt the shell's conversation state.
  liveSynced = syncConversationLive("load");
}

let coreLive = false; // the shell says a conversation is live (state "conversation")
let liveSynced = Promise.resolve(false);
/** A conversation is live in the shell (VoiceCore): it holds the call-like I/O. */
export function nativeConversationLive() {
  return coreLive && nativeCoreCapable();
}

/** Adopt a live state the shell reports (status / conversation answers carry `live` as a
 * boolean). Only booleans count: configure's `live` is the minutes setting. */
function adoptLive(live, why) {
  if (typeof live !== "boolean" || live === coreLive) return;
  coreLive = live;
  logFn("native-conversation-sync", { live, why });
}

// 2026-11-11 (background audio): the shell says "conversation" only when the state changes,
// so a page that reloads (every web deploy) during a live conversation never heard it and,
// hidden, handed the audio to WebKit: native stopped, iOS froze the page, the thinking sound
// and the reply stopped until he came back. The page now asks the shell at load and on each
// return, and adopts what every conversation() call answers.
function syncConversationLive(why) {
  const P = plugin();
  if (!nativeCoreCapable() || !P?.status) return Promise.resolve(false);
  return P.status()
    .then((r) => {
      adoptLive(r?.live, why);
      return true;
    })
    .catch(() => false);
}

// A turn (a press, hands-free, an utterance or message being said) starts or extends the
// shell's conversation; said at most every 5 s.
let liveSaidAt = -Infinity;
function noteTurn(why) {
  if (!nativeCoreCapable() || !plugin()?.conversation) return;
  const now = performance.now();
  if (now - liveSaidAt < 5000) return;
  liveSaidAt = now;
  plugin()
    .conversation({ live: true, why })
    .then((r) => adoptLive(r?.live, "turn"))
    .catch(() => {});
}

/** Mic off was chosen: the conversation is over, the shell lets the mic go now. */
export function nativeConversationEnd(why) {
  if (!nativeCoreCapable() || !plugin()?.conversation) return;
  liveSaidAt = -Infinity;
  plugin()
    .conversation({ live: false, why: String(why || "") })
    .then((r) => adoptLive(r?.live, "end"))
    .catch(() => {});
}

/** The shell can let go of its mic while the page's text field has focus (AgentAudio.typing). */
export function nativeTypingCapable() {
  return Boolean(nativeCoreCapable() && window.fvNative?.capture?.typing === true && plugin()?.typing);
}

let typingEndFn = null;
/** Called with the reason when the shell ends typing by itself (a press, Push to Talk). */
export function setNativeTypingEnd(fn) {
  typingEndFn = fn;
}

/** The text field has focus (on) or not: the shell's call-like I/O lets go of the mic or takes it back. */
export function nativeTyping(on, why) {
  if (!nativeTypingCapable()) return Promise.resolve(null);
  configureCore();
  return plugin()
    .typing({ on: Boolean(on), why: String(why || "") })
    .then((r) => {
      logFn("native-typing-call", { on: Boolean(on), why, typing: r?.typing, engine: r?.engine, running: r?.running, input: r?.input, holding: r?.holding, live: r?.live, off: r?.typingOff || undefined });
      return r;
    })
    .catch((err) => (logFn("native-typing-failed", { on: Boolean(on), err: String(err?.message || err) }), null));
}

// ---------- the always-on mic and mute (OwnMic.swift, 2026-11-19) ----------
// The shell keeps its mic on for a Bluetooth button outside the app (the always-on mic) and
// closes it while muted. The page tells it the settings (outsideCapture, alwaysOnMic) and mute;
// the shell answers its state and says every change ("standby" events).
let standbyState = null;
let standbyFn = null;

/** The shell has the always-on mic (a build with AgentAudio.alwaysOn). */
export function nativeAlwaysOnCapable() {
  return Boolean(nativeCoreCapable() && plugin()?.alwaysOn);
}

/** The audio lock's options (OwnMicPure.swift AudioLock); the shell answers each one's label and detail.
 *  The shell still knows music and musicSolo (the iPhone's own mic); they are not offered (2026-11-21). */
export const AUDIO_LOCKS = ["call", "callPlain", "callSolo"]; // picker order: Standard, No echo cancelling (driving mode's), then app audio only

/** The shell's last always-on state ({mode, input, muted, want, phase, text, fallback, ...}) or null. */
export function nativeStandby() {
  return standbyState;
}

/** fn(state) on every change the shell says. */
export function onNativeStandby(fn) {
  standbyFn = fn;
}

function adoptStandby(s, why) {
  if (!s || typeof s !== "object") return;
  const was = standbyState?.text;
  standbyState = s;
  if (s.text !== was) logFn("native-standby", { why, phase: s.phase, text: s.text, muted: s.muted, mode: s.mode, input: s.input });
  try {
    standbyFn?.(s);
  } catch {}
}

/** Tell the shell any of {mode, input, muted, why}; answers its state (null: not this shell). */
export function nativeAlwaysOn(opts = {}) {
  if (!nativeAlwaysOnCapable()) return Promise.resolve(null);
  configureCore();
  const o = { why: String(opts.why || "page") };
  if (opts.mode === "always" || opts.mode === "ptt") o.mode = opts.mode;
  if (opts.input === "phone" || opts.input === "headset") o.input = opts.input;
  if (AUDIO_LOCKS.includes(opts.lock) && nativeAudioLockCapable()) o.lock = opts.lock;
  if (typeof opts.muted === "boolean") o.muted = opts.muted;
  if (typeof opts.storeBackground === "boolean") o.storeBackground = opts.storeBackground; // a store copy only (storegaps.js)
  return plugin()
    .alwaysOn(o)
    .then((s) => (adoptStandby(s, o.why), s))
    .catch((err) => (logFn("native-standby-failed", { err: String(err?.message || err) }), null));
}

/** The shell's VoiceCore state as configure answered it (null on older shells). */
export function nativeCore() {
  return coreInfo;
}

/** A capture stop costs nothing in the shell (VoiceCore: the reply moves to the output engine,
 * no rebuild), so the page can let go of the mic while a reply plays. */
export function nativeCaptureStopIsCheap() {
  return nativeCoreCapable() && coreInfo?.core === "voicecore";
}

let available = null;
/** True inside the iPhone app with the native engine (and not switched off). */
export function nativeAudioAvailable() {
  if (available === null) {
    available = Boolean(typeof window !== "undefined" && window.fvNative?.capture?.native && plugin() && !killSwitch());
  }
  return available;
}

// ---------- PCM helpers (pure) ----------

/** base64 of little-endian Int16 PCM -> Float32Array (-1..1). */
export function decodePcm16(b64) {
  const bin = atob(b64);
  const n = bin.length >> 1;
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let v = bin.charCodeAt(2 * i) | (bin.charCodeAt(2 * i + 1) << 8);
    if (v >= 0x8000) v -= 0x10000;
    out[i] = v / 32768;
  }
  return out;
}

/** Blob -> base64 (no data: prefix). */
function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
    r.onerror = () => reject(r.error || new Error("read failed"));
    r.readAsDataURL(blob);
  });
}

// ---------- microphone ----------

/**
 * The native mic, shared: the detector and the hold recorder each acquire() it and get the
 * same frames; it runs while anyone holds it. Events for the detector's health checks:
 * onEvent(fn) with {type: "captureStarted" | "captureStopped" | "engineRestarted" |
 * "interrupted" | "resumed", ...}.
 */
class NativeMic {
  constructor() {
    this.owners = new Set();
    this.frameFns = new Set();
    this.eventFns = new Set();
    this.running = false; // frames flowing from the engine (as far as we know)
    this.failed = null;
    this.starting = null;
    this.info = null;
    this.wired = false;
    this.lastFrameAt = 0;
    this.startedAt = 0;
    this.startGen = 0;
    this.lastSoundAt = 0; // last raw frame that was not all zero (or something of ours playing)
    this.expectSince = 0; // frames are expected from here (a start, a return); dead counts from it
    this.hung = null; // a native op reported slow (over 4 s); cleared on unhung
    this.hungAt = 0; // when it was marked hung (counts as a start only for HUNG_LIMIT_MS, micwait.js)
    this.seqSeen = 0; // newest native frame seq delivered (backlog drains skip older ones)
    this.draining = false; // a backlog drain is running: live frames wait in held
    this.heldFrames = [];
    this.lateUntil = 0; // late frames (a frozen page catching up): the detector drops none
    this.bgKept = false; // capture was kept running when the page was hidden
    this.survivedUntil = 0; // a kept capture came back running: resume code leaves it alone
    this.stats = { events: 0, frames: 0, gaps: 0, latSum: 0, latMax: 0, since: Date.now(), lastSeq: 0 };
  }

  _wire() {
    if (this.wired) return;
    this.wired = true;
    configureCore();
    const P = plugin();
    P.addListener("frames", (e) => this._onFrames(e));
    P.addListener("state", (e) => this._onState(e));
    P.addListener("stats", (e) => this._onStats(e));
  }

  _onFrames(e) {
    if (this.draining) {
      this.heldFrames.push(e); // after the backlog, in order
      return;
    }
    if (e.seq && e.seq <= this.seqSeen) return; // a backlog drain delivered it already
    this._deliver(e);
  }

  _deliver(e) {
    if (e.seq) this.seqSeen = Math.max(this.seqSeen, e.seq);
    // Sent over 1.5 s ago while the capture was kept through the background: the page was
    // frozen and is catching up (only then: a page that is merely slow still drops to keep up).
    const kept = this.bgKept || performance.now() < this.survivedUntil;
    if (kept && Number.isFinite(e.t) && Date.now() - e.t > 1500) this.lateUntil = performance.now() + 2000;
    const f = decodePcm16(e.pcm);
    const now = Date.now();
    const s = this.stats;
    if (s.lastSeq && e.seq > s.lastSeq + 1) s.gaps += e.seq - s.lastSeq - 1;
    s.lastSeq = e.seq;
    s.events++;
    s.frames += f.length / 512;
    const lat = Math.max(0, now - e.t);
    s.latSum += lat;
    s.latMax = Math.max(s.latMax, lat);
    this.lastFrameAt = performance.now();
    this.running = true;
    try {
      if (keepWhen()) noteTurn("live"); // hands-free, an utterance or a message being said
    } catch {}
    if (this.failed && !this.starting) this.failed = null; // frames flowing: not failed
    let peak = 0;
    for (let i = 0; i < f.length; i += 8) peak = Math.max(peak, Math.abs(f[i]));
    // Echo cancellation zeroes the mic while we play: that is not a deaf mic.
    if (peak > 1e-6 || anyPlaying()) this.lastSoundAt = this.lastFrameAt;
    for (const fn of this.frameFns) {
      try {
        fn(f);
      } catch (err) {
        console.warn("native frame consumer failed", err);
      }
    }
  }

  _onState(e) {
    const t = e.type;
    noteOutput(e);
    if (t === "captureStarted") {
      this.running = true;
      this.failed = null;
      this.info = e;
      logFn("native-capture-start", { why: e.why, ms: e.ms, input: e.input, vp: e.voiceProcessing, restarts: e.restarts, start: e.start, core: e.core });
    } else if (t === "typing") {
      logFn("native-typing", { on: Boolean(e.on), why: e.why });
      if (!e.on) typingEndFn?.(e.why);
    } else if (t === "conversation") {
      coreLive = Boolean(e.live);
      logFn("native-conversation", { live: coreLive, why: e.why, minutes: e.minutes });
    } else if (t === "stalled") {
      // VoiceCore's frame watchdog restarted and rebuilt and still gets no input buffers.
      logFn("native-capture-stalled", { ms: e.ms });
    } else if (t === "captureStopped") {
      this.running = false;
      this.bgKept = false;
      logFn("native-capture-stop", { why: e.why });
    } else if (t === "engineRestarted") {
      logFn("native-engine-restart", { why: e.why, n: e.restarts, input: e.input });
      rebuildFunnel.noteRebuild(); // the shell rebuilt: the page does not pile another on
      this.expectSince = performance.now();
    } else if (t === "interrupted" || t === "resumed") {
      if (t === "interrupted") this.running = this.bgKept = false;
      logFn("native-capture-" + t, { reason: e.reason });
    } else if (t === "audioResumed" || t === "audioResumeFailed") {
      logFn(t === "audioResumed" ? "native-audio-resumed" : "native-audio-resume-failed", {
        reason: e.reason, rebuilt: e.rebuilt, running: e.running, input: e.input, playing: e.playing, waited: e.waited || undefined, err: e.error,
      });
      if (t === "audioResumed") this.foreground("audio-resumed");
    } else if (t === "hung" || t === "unhung") {
      // Shells since 2026-11-11 say slow at 4 s (slow: true) and hung only at 12 s.
      logFn(t === "hung" && e.slow ? "native-audio-slow" : "native-audio-" + t, { op: e.op, ms: e.ms });
      // Slow, not hung: a Bluetooth headset start takes about 4.2 s, the shell calls 4 s
      // "hung". Marking the mic failed and playing through WebKit here started a loop
      // (WebKit audio switches the session, the shell restores it with a rebuild, another
      // slow start). Wait for it; a play the shell refuses (EHUNG) still goes to WebKit.
      if (t === "hung") {
        this.hung = e.op || "op";
        this.hungAt = performance.now();
      } else {
        this.hung = null;
        this.hungAt = 0;
        this.expectSince = performance.now();
        setFallback(false, `${t}: ${e.op}`);
        this.foreground("unhung");
      }
    }
    for (const fn of this.eventFns) {
      try {
        fn(e);
      } catch {}
    }
  }

  /** Native stats every 10 s; logged every 30 s with the page side (latency, lost events). */
  _onStats(e) {
    const acc = (this._acc ||= { sec: 0, frames: 0, drops: 0, gaps: 0, gapMs: 0, n: 0 });
    acc.sec += e.sec;
    acc.frames += e.frames;
    acc.drops += e.drops;
    acc.gaps += e.gaps;
    acc.gapMs += e.gapMs;
    acc.n++;
    acc.last = e;
    if (acc.sec < 29 && e.frames > 0) return;
    const s = this.stats;
    logFn("native-capture-stats", {
      sec: Math.round(acc.sec),
      fps: acc.sec ? Math.round((acc.frames / acc.sec) * 10) / 10 : 0, // 512-sample frames per second (31.25 expected)
      drops: acc.drops, // frames dropped natively because the page fell behind
      gaps: acc.gaps, // breaks in the input timeline (audio iOS did not deliver)
      gapMs: acc.gapMs,
      lostEvents: s.gaps, // frame events that never reached the page
      events: s.events,
      latMs: s.events ? Math.round(s.latSum / s.events) : null, // native send to page receive
      latMaxMs: s.latMax,
      restarts: e.restarts,
      categoryRestores: e.categoryRestores,
      category: e.category,
      mode: e.mode,
      vp: e.vp,
      input: e.input,
    });
    this._acc = null;
    this.stats = { events: 0, frames: 0, gaps: 0, latSum: 0, latMax: 0, since: Date.now(), lastSeq: s.lastSeq };
  }

  onFrames(fn) {
    this.frameFns.add(fn);
    return () => this.frameFns.delete(fn);
  }

  onEvent(fn) {
    this.eventFns.add(fn);
    return () => this.eventFns.delete(fn);
  }

  /** Hold the mic for `owner`; resolves when the engine captures (rejects on a denied permission). */
  acquire(owner) {
    this._wire();
    if (owner === "hold") noteTurn("press");
    this.owners.add(owner);
    this.stopAfterStart = false;
    return this._ensure();
  }

  _ensure() {
    if (this.running && performance.now() - this.lastFrameAt < 1500) return Promise.resolve(this.info);
    if (!this.starting) {
      const t0 = performance.now();
      const gen = ++this.startGen;
      this.startedAt = t0;
      this.expectSince = t0;
      let timer;
      // A start the shell never answers (it hung, 15:14) must not hold every later start.
      const timeout = new Promise((_, bad) => {
        timer = setTimeout(() => bad(Object.assign(new Error("native capture start timed out"), { code: "ETIMEOUT" })), CAPTURE_START_MS);
      });
      const start = () => {
        if (typeof document !== "undefined" && document.visibilityState === "hidden") {
          // The shell refuses it in the background anyway; no native call from here.
          return Promise.reject(Object.assign(new Error("app in background: the mic starts when it is open"), { code: "EBACKGROUND" }));
        }
        return whenActive().then(() => plugin().captureStart());
      };
      this.starting = Promise.race([start(), timeout])
        .then((info) => {
          this.running = true;
          this.failed = null;
          this.info = info;
          this.lastFrameAt = this.expectSince = performance.now();
          if (this.stopAfterStart && !this.owners.size) this._stop("released while starting");
          return info;
        })
        .catch((err) => {
          this.failed = String(err?.message || err);
          logFn("native-capture-failed", { err: this.failed, ms: Math.round(performance.now() - t0) });
          throw err;
        })
        .finally(() => {
          clearTimeout(timer);
          if (this.startGen === gen) this.starting = null;
        });
    }
    return this.starting;
  }

  /** Back in the foreground (visible, or the shell resumed its audio): a refusal from the
   * background no longer counts, a start stuck for over SLOW_START_MS is dropped (a slower
   * one is slow, not stuck: Bluetooth starts take about 4.2 s), and if someone holds the mic
   * and it is not running it is started once (joining any start in flight). */
  foreground(why) {
    if (/background/i.test(this.failed || "")) this.failed = null;
    this.expectSince = performance.now(); // frames had no reason to flow while away
    if (this.starting && performance.now() - this.startedAt > SLOW_START_MS) {
      logFn("native-capture-unstuck", { why, ms: Math.round(performance.now() - this.startedAt) });
      this.startGen++;
      this.starting = null;
      if (this.stopAfterStart && !this.owners.size) this._stop("released while starting");
    }
    if (!this.owners.size || this.running || this.starting || mode !== "native") return null;
    logFn("native-capture-replay", { why, owners: [...this.owners].join(",") });
    return this._ensure().catch(() => {});
  }

  release(owner) {
    this.owners.delete(owner);
    if (this.owners.size) return;
    this.running = false;
    // A start still waiting in the shell (the app not active yet): a stop now would leave it
    // to fail ("microphone did not start") and the next acquire, which joins it, with it.
    // Stop once it lands, unless someone acquires again first (a pipeline reset does).
    if (this.starting) {
      this.stopAfterStart = true;
      return;
    }
    this._stop(owner);
  }

  _stop(why) {
    this.stopAfterStart = false;
    this.running = false;
    plugin()?.captureStop({ why: String(why) }).catch(() => {});
  }

  get held() {
    return this.owners.size > 0;
  }

  /** The detector should take every frame (a backlog or late frames), not drop to keep up. */
  catchingUp() {
    return this.draining || performance.now() < this.lateUntil;
  }

  /** The capture kept through the background is still the one running (just back, or not
   * yet back): the page's resume code must not reset or restart it. */
  keptThroughBackground() {
    return this.running && (this.bgKept || performance.now() < this.survivedUntil);
  }

  /** Back from a kept background: the frames the page missed (it may have been frozen), from
   * the shell's backlog, oldest first, then the live ones that came meanwhile. */
  async drainBacklog() {
    const P = plugin();
    this.draining = true;
    this.lateUntil = performance.now() + 5000;
    let frames = 0;
    let dropped = 0;
    let err = null;
    try {
      for (let page = 0; page < 40; page++) {
        const r = await withTimeout(P.backlog({ after: this.seqSeen }), 5000, "native backlog");
        dropped = r?.dropped || dropped;
        const list = r?.frames || [];
        for (const e of list) {
          if (e.seq > this.seqSeen) {
            this._deliver(e);
            frames++;
          }
        }
        if (!r?.more || !list.length) break;
      }
    } catch (e) {
      err = String(e?.message || e);
    } finally {
      this.draining = false;
      const held = this.heldFrames.splice(0).sort((a, b) => a.seq - b.seq);
      for (const e of held) this._onFrames(e);
    }
    return { frames, dropped, err };
  }

  /** What a rebuild request would get now (see RebuildFunnel.decide), without acting. */
  rebuildVerdict({ force = false } = {}) {
    if (this.owners.size && !this.running && !this.starting && !this._hungNow()) return "start";
    return rebuildFunnel.decide(this._facts(force));
  }

  /** A hung op counts as a start in progress for HUNG_LIMIT_MS only: a shell that never says
   * "unhung" held every rebuild back for good (2026-12-06). */
  _hungNow() {
    if (!this.hung) return false;
    if (hungCounts(this.hungAt || performance.now(), performance.now())) return true;
    logFn("native-hung-expired", { op: this.hung, ms: Math.round(performance.now() - this.hungAt) });
    this.hung = null;
    this.hungAt = 0;
    return false;
  }

  _facts(force = false) {
    const now = performance.now();
    const from = (t) => now - Math.max(t || 0, this.expectSince || 0);
    return { starting: Boolean(this.starting || this._hungNow()), frameAgoMs: from(this.lastFrameAt), soundAgoMs: from(this.lastSoundAt), ...(force ? { force: true } : {}) };
  }

  /** Rebuild the engine (a stalled mic), through the funnel: only when it is proven dead
   * and no rebuild ran lately; not capturing at all gets a start instead. Resolves the
   * verdict ("rebuild", "join", "start", "starting", "alive", "spaced", "idle"); rejects
   * only when the rebuild or start itself failed. */
  async restart(why, { force = false } = {}) {
    this._wire();
    if (!this.owners.size) return "idle";
    if (!this.running && !this.starting && !this._hungNow()) {
      // Not capturing (a start failed, or the shell stopped capture): what it needs is a
      // start, which the shell turns into a restart or a build only if it has to.
      logRebuild("mic: " + why, "start", this._facts());
      await this._ensure();
      return "start";
    }
    const facts = this._facts(force);
    const { verdict } = await rebuildFunnel.request(facts, async () => {
      await whenActive();
      await plugin().restart({ why });
      this.lastFrameAt = this.lastSoundAt = this.expectSince = performance.now();
    });
    logRebuild("mic: " + why, verdict, facts);
    return verdict;
  }
}

/** Page-side native engine rebuilds: one funnel for the mic and playback kicks. */
export const rebuildFunnel = new RebuildFunnel({ spacingMs: 15000, deadMs: 10000, deafMs: 10000 });

// Declines repeat every second while a watchdog waits; log each kind once per 10 s.
const rebuildLogAt = new Map();
function logRebuild(why, verdict, facts) {
  const now = performance.now();
  if (verdict !== "rebuild") {
    const k = why + verdict;
    if (now - (rebuildLogAt.get(k) || -Infinity) < 10000) return;
    rebuildLogAt.set(k, now);
  }
  const ms = (v) => (Number.isFinite(v) ? Math.round(v) : null);
  logFn("native-rebuild", { why, verdict, starting: facts.starting || undefined, frameAgoMs: ms(facts.frameAgoMs), soundAgoMs: ms(facts.soundAgoMs), alive: facts.alive ?? undefined });
}

export const nativeMic = new NativeMic();

// ---------- playback ----------

const CAPTURE_START_MS = 12000;
// A capture start younger than this is slow, not stuck: a return never drops and replaces it.
const SLOW_START_MS = 8000;
const anyPlaying = () => [...players].some((p) => !p.paused);

// Can the native engine sound right now? The shell keeps a slot "playing" through an
// interruption and through a resume that failed to start the engine ("no microphone input
// available": the engine is dropped before the playing slots are scheduled), and sends no
// "ended" until an engine runs again. client.log 2026-11-10 23:31:50: resume failed with
// playing 1, and the pill pulsed "speaking" in silence until the owner tapped stop.
let nativeOutDown = false;
function noteOutput(e) {
  const t = e?.type;
  if (t === "interrupted") nativeOutDown = true;
  else if (t === "audioResumeFailed") nativeOutDown = e.running !== true;
  else if (t === "audioResumed") nativeOutDown = e.running === false;
  else if (t === "engineRestarted" || t === "captureStarted") nativeOutDown = false;
}
/** Test hook: whether native output is down as the page sees it. */
export function nativeOutputDown() {
  return nativeOutDown;
}

let playerSeq = 0;
// Player ids are unique to this page (2026-12-16, L-312): with a wired display the shell ran two
// pages, both named their clips a1, a2..., so one page's stop("a3") cut the other's clip and its
// "player" events landed on the wrong player. A page tag keeps every page's clips apart.
const PAGE_TAG = Math.random().toString(36).slice(2, 6);
let mode = "native"; // "native" (foreground) | "webkit" (background)
let fallback = null; // why playback goes through WebKit in the foreground (native audio hung)
let fallbackRefused = null; // one audio owner: the last WebKit fallback refused (logged once)
/** The backend new clips use: WebKit in the background, or while native audio is hung. */
const playMode = () => (fallback && !nativeOneOwner() ? "webkit" : mode);

/** Native audio stuck (or back): move what plays to WebKit now; new clips follow playMode. */
function setFallback(on, why) {
  if (on && nativeOneOwner()) {
    // One audio owner: WebKit never plays (its session would take the app's). The clip waits for
    // the shell (the play watchdog and kickNativeAudio still act); logged once per reason.
    if (fallbackRefused !== why) logFn("native-audio-fallback-refused", { why });
    fallbackRefused = why;
    return false;
  }
  if (Boolean(fallback) === Boolean(on)) return false;
  fallback = on ? why : null;
  logFn("native-audio-fallback", { on: Boolean(on), why });
  if (!on) return true;
  for (const p of players) {
    if (p._pendingPlay) p._reissue(); // play() still pending: settle it from WebKit
    else if (p._backend === "native" && p._leave()) p._continue();
  }
  return true;
}
/** app.js: force playback through WebKit (true) or back to native (false). */
export function nativeFallback(on, why) {
  setFallback(on, why);
}

const withTimeout = (p, ms, what) =>
  Promise.race([p, new Promise((_, bad) => setTimeout(() => bad(new Error(`${what} timed out`)), ms))]);

/**
 * The shell's own view of its microphone (AgentAudio.status, answered to the caller, unlike the
 * "frames" events, which go to one page only). For a page that hears no frames: when the shell
 * still hears input, the microphone works and another page of the app gets the frames (a second
 * screen, 2026-12-16, L-312), so this page must not call the mic lost nor rebuild it. Null when
 * there is no native audio or the shell does not answer in time.
 */
export async function shellMicStatus() {
  const P = plugin();
  if (!nativeAudioAvailable() || !P?.status) return null;
  try {
    const st = await withTimeout(P.status(), 800, "native status");
    if (!st || st.hung) return null;
    return {
      at: performance.now(),
      running: Boolean(st.running),
      inputAgeMs: Number.isFinite(st.inputAgeMs) ? st.inputAgeMs : -1,
      micOutage: Boolean(st.micOutage),
      interrupted: Boolean(st.interrupted),
    };
  } catch {
    return null;
  }
}

let kicking = null;
/**
 * Playback stalled (play() pending for seconds). The shell's resume always rebuilds the
 * engine (and so the mic), so it goes through the rebuild funnel: if the shell says the
 * engine runs, the stuck clips are only re-issued ("reissued"); if a start or a slow op is
 * still running, or a rebuild ran lately, nothing is done ("starting", "spaced"; the 20 s
 * fallback still follows). Otherwise resume, then re-issue every clip whose play() is still
 * pending; if the shell does not answer in 2.5 s, playback falls back to WebKit.
 * Resolves "resumed" | "reissued" | "fallback" | "deferred" (app not active yet) |
 * "starting" | "spaced" | "unavailable".
 */
export function kickNativeAudio(why) {
  if (!nativeAudioAvailable()) return Promise.resolve("unavailable");
  if (kicking) return kicking;
  kicking = (async () => {
    let res = null;
    let err = null;
    let st = null;
    let slow = false;
    try {
      st = await withTimeout(plugin().status(), 1000, "native status");
    } catch (e) {
      slow = /timed out/.test(String(e?.message || e)); // the engine queue is busy: slow
    }
    const facts = { starting: slow || Boolean(st?.hung) || Boolean(nativeMic.starting), alive: st && !st.hung && typeof st.running === "boolean" ? st.running : null };
    let verdict;
    try {
      ({ verdict, result: res } = await rebuildFunnel.request(facts, () => withTimeout(plugin().resume({ why }), 2500, "native resume")));
    } catch (e) {
      verdict = "rebuild";
      err = String(e?.message || e);
    }
    logRebuild("play: " + why, verdict, facts);
    const stuck = [...players].filter((p) => p._pendingPlay);
    if (verdict === "alive") {
      logFn("native-audio-kick", { why, verdict, stuck: stuck.length });
      for (const p of stuck) p._reissue();
      return "reissued";
    }
    if (verdict !== "rebuild" && verdict !== "join") {
      logFn("native-audio-kick", { why, verdict, stuck: stuck.length });
      return verdict;
    }
    logFn("native-audio-kick", { why, ok: !err, err, deferred: Boolean(res?.deferred), rebuilt: res?.rebuilt, stuck: stuck.length });
    // A new fallback re-issues every pending clip itself.
    if (err && setFallback(true, `kick: ${err}`)) return "fallback";
    if (!err && res?.deferred) return "deferred";
    for (const p of stuck) p._reissue();
    return err ? "fallback" : "resumed";
  })().finally(() => (kicking = null));
  return kicking;
}
const players = new Set();
const loaded = new Map(); // blob URL -> Promise<{duration}> (native buffer cache)

// The clip watchdog (2026-11-12). The shell (AgentAudio.swift play) gives a player's first
// clip no node when that play restarts the paused current engine: the slot counts as playing,
// renders 0 frames and never ends. While it counted as playing, the silent-mic guard read the
// mic's zeros as our own playback and mic recovery never started (simulator, 7th build: the
// unlock clip stuck for minutes). Here: a native clip whose render beats show frames that never
// moved for 1.5 s with the engine running, or one still "playing" its length plus marginMs
// after it started with no beats (deferredMs more when the shell may still settle it), is
// stopped in the shell; never heard, it is played once more (the engine is up by then), else
// settled (ended if it sounded, error if not).
const watchdog = { firstMs: 2000, marginMs: 2000, deferredMs: 10000 };
/** Test hook: the watchdog's times in ms ({ firstMs, marginMs, deferredMs }). */
export function setClipWatchdog(o = {}) {
  Object.assign(watchdog, o);
}

function loadNative(url) {
  if (!loaded.has(url)) {
    const p = (async () => {
      const blob = await (await fetch(url)).blob();
      const data = await blobToBase64(blob);
      return plugin().load({ key: url, data });
    })();
    loaded.set(url, p);
    p.catch(() => loaded.delete(url));
    if (loaded.size > 40) loaded.delete(loaded.keys().next().value);
  }
  return loaded.get(url);
}

let playerWired = false;
function wirePlayer() {
  if (playerWired) return;
  playerWired = true;
  plugin().addListener("player", (e) => {
    if (e.type === "started" && !e.deferred) nativeOutDown = false; // a clip was scheduled on a running engine
    for (const p of players) if (p._id === e.id) p._nativeEvent(e);
  });
}

/**
 * Stand-in for an HTMLAudioElement (the subset SpeechQueue and Cues use): src, play(),
 * pause(), paused, ended, currentTime, duration, playbackRate, volume, loop, onended,
 * onerror, load(), removeAttribute("src"), add/removeEventListener("ended"|"play"|"pause"|"error").
 */
export class HybridAudio {
  constructor() {
    this._id = "a" + ++playerSeq + "-" + PAGE_TAG;
    this._src = "";
    this.paused = true;
    this.ended = false;
    this.loop = false;
    this._volume = 1;
    this._rate = 1;
    this.defaultPlaybackRate = 1;
    this.preservesPitch = true;
    this.webkitPreservesPitch = true;
    this.preload = "auto";
    this.onended = null;
    this.onerror = null;
    this._duration = NaN;
    this._pos = 0; // seconds, while not playing natively
    this._t0 = 0; // performance.now() when native playback (re)started at _pos
    this._backend = null; // "native" | "webkit" while playing
    this._el = null; // real <audio>, background only
    this._listeners = {};
    this._playToken = 0;
    this._watch = null; // the clip watchdog's timer (native backend only)
    this._deferred = false; // the shell scheduled it for when its engine starts
    // A silent unlock clip (audio.js / cues.js unlock() set it after src): never played natively.
    this.unlockClip = false;
    players.add(this);
    try {
      window.__fvHold?.media?.add(this); // the shell's interruption hold pauses and resumes it
    } catch {}
  }

  /** False while play() went through but nothing can be sounding: the native engine is down,
   * or WebKit's element was paused under us (the system does that; no event reaches us).
   * SpeechQueue.audible reads it; a real <audio> has no such field. */
  get audible() {
    if (this.paused || this.ended) return false;
    if (this._backend === "webkit") return Boolean(this._el && !this._el.paused && !this._el.ended);
    if (this._backend === "native") {
      if (nativeOutDown) return false;
      // VoiceCore shells say every 0.5 s how far the clip really rendered: speaking only
      // while that advances (a clip scheduled on a stopped engine or held is not audible).
      return !(this._renderAt && performance.now() - this._renderAt > 1500);
    }
    return false;
  }

  setAttribute() {}
  addEventListener(type, fn) {
    (this._listeners[type] ||= new Set()).add(fn);
  }
  removeEventListener(type, fn) {
    this._listeners[type]?.delete(fn);
  }
  _fire(type) {
    const ev = { type, target: this };
    try {
      if (type === "ended") this.onended?.(ev);
      if (type === "error") this.onerror?.(ev);
    } catch {}
    for (const fn of this._listeners[type] || []) {
      try {
        fn(ev);
      } catch {}
    }
  }

  get src() {
    return this._src;
  }
  set src(url) {
    this._halt();
    this._src = url || "";
    this._pos = 0;
    this.ended = false;
    this._duration = NaN;
    this.unlockClip = false;
    this._watchRetried = false;
  }
  removeAttribute(name) {
    if (name === "src") this.src = "";
  }
  load() {
    this._halt();
  }

  get duration() {
    return this._backend === "webkit" && this._el ? this._el.duration : this._duration;
  }

  get currentTime() {
    if (this._backend === "webkit" && this._el) return this._el.currentTime;
    if (this._backend === "native" && !this.paused) {
      const t = this._pos + ((performance.now() - this._t0) / 1000) * this._rate;
      return Number.isFinite(this._duration) && !this.loop ? Math.min(t, this._duration) : t;
    }
    return this._pos;
  }
  set currentTime(t) {
    t = Math.max(0, Number(t) || 0);
    if (this._backend === "webkit" && this._el) {
      this._el.currentTime = t;
      return;
    }
    this._pos = t;
    this._t0 = performance.now();
    if (this._backend === "native" && !this.paused) plugin().seek({ id: this._id, time: t }).catch(() => {});
    else if (!this._backend && this._el) {
      // Paused: a WebKit resume seeks only to a nonzero _pos, so its element is moved here too.
      try {
        this._el.currentTime = t;
      } catch {}
    }
  }

  get playbackRate() {
    return this._rate;
  }
  set playbackRate(r) {
    r = Number(r) || 1;
    if (this._backend === "native" && !this.paused) {
      this._pos = this.currentTime;
      this._t0 = performance.now();
    }
    this._rate = r;
    if (this._el) {
      this._el.preservesPitch = this._el.webkitPreservesPitch = true;
      this._el.playbackRate = r;
    }
    if (this._backend === "native") plugin().setRate({ id: this._id, rate: r }).catch(() => {});
  }

  get volume() {
    return this._volume;
  }
  set volume(v) {
    this._volume = Math.max(0, Math.min(1, Number(v)));
    if (this._el) this._el.volume = this._volume;
    if (this._backend === "native") plugin().setVolume({ id: this._id, volume: this._volume }).catch(() => {});
  }

  play() {
    const hold = typeof window !== "undefined" ? window.__fvHold : null;
    if (hold?.on) return new Promise((ok, bad) => hold.waiting.push(() => this.play().then(ok, bad)));
    if (!this._src) return Promise.reject(Object.assign(new Error("no source"), { name: "NotSupportedError" }));
    if (this.unlockClip && playMode() === "native") {
      // The silent unlock clip only matters to WebKit's autoplay rule; native playback needs no
      // unlock. Played natively it was a slot like any other: the speech queue's asked the
      // speech floor, and as a player's first clip it could stay "playing" with 0 frames,
      // which kept mic recovery off (2026-11-12, the watchdog below). Done at once, nothing sent.
      this._halt();
      this._pos = 0;
      this.ended = true;
      return Promise.resolve();
    }
    this.paused = false;
    this.ended = false;
    const token = ++this._playToken;
    const p = playMode() === "native" ? this._playNative(token) : this._playWebkit(token);
    // Kept while play() is pending, so kickNativeAudio can re-issue a clip that hangs and
    // settle this same promise from the re-issued play.
    let ok, bad;
    const d = new Promise((a, b) => ((ok = a), (bad = b)));
    const pend = { ok, bad, settled: false };
    this._pendingPlay = pend;
    const settle = (fn, v) => {
      if (pend.settled) return;
      pend.settled = true;
      if (this._pendingPlay === pend) this._pendingPlay = null;
      fn(v);
    };
    pend.resolve = () => settle(ok);
    pend.reject = (e) => settle(bad, e);
    p.then(
      () => {
        if (token === this._playToken) this._fire("play");
        pend.resolve();
      },
      (err) => {
        if (pend.reissued && err?.name === "AbortError") return; // the re-issue settles it
        // Superseded while it still should play: a mode switch (_leave/_continue, e.g. the
        // app became active while the clip was starting on WebKit) carries it on and settles it.
        if (err?.name === "AbortError" && !this.paused && this._pendingPlay === pend) {
          pend.reissued = true;
          return;
        }
        if (token === this._playToken) this.paused = true;
        pend.reject(err);
      }
    );
    return d;
  }

  /** Play the pending clip again from where it is (kickNativeAudio), on today's backend. */
  _reissue() {
    const pend = this._pendingPlay;
    if (!pend || this.paused) return;
    pend.reissued = true;
    if (this._backend === "native") plugin().stop({ id: this._id }).catch(() => {});
    if (this._backend === "webkit" && this._el) this._el.pause();
    this._backend = null;
    const token = ++this._playToken;
    const p = playMode() === "native" ? this._playNative(token) : this._playWebkit(token);
    p.then(
      () => {
        if (token !== this._playToken) return;
        this._fire("play");
        pend.resolve();
      },
      (err) => {
        if (token !== this._playToken || err?.name === "AbortError") return;
        this.paused = true;
        pend.reject(err);
      }
    );
  }

  async _playNative(token, retried = false) {
    wirePlayer();
    const src = this._src;
    let info;
    try {
      info = await loadNative(src);
    } catch (err) {
      throw Object.assign(new Error("native load failed: " + (err?.message || err)), { name: "NotSupportedError" });
    }
    if (token !== this._playToken || src !== this._src) throw Object.assign(new Error("superseded"), { name: "AbortError" });
    if (playMode() !== "native") return this._playWebkit(token); // went to the background (or hung) meanwhile
    this._duration = info.duration;
    this._backend = "native";
    this._t0 = performance.now();
    this._renderAt = 0; // until the first heartbeat (older shells never send one)
    this._renderFrames = -1;
    this._renderMoved = false; // the watchdog: its frames moved at least once
    this._beatAt = 0;
    this._posAsked = false; // the watchdog asked the shell where the clip is (no beats reached us)
    this._posLive = false; // the shell said it plays: its beats go to another page
    // The speech queue's player carries the page's grant (speechowner.js): the shell plays a
    // speech clip only for the current holder of the floor (ENOTOWNER otherwise).
    const grant = typeof this.speechGrant === "function" ? this.speechGrant() : null;
    const owner = grant != null ? { speech: true, grant } : {};
    this._deferred = false;
    let res;
    try {
      res = await plugin().play({ id: this._id, key: src, at: this._pos, rate: this._rate, volume: this._volume, loop: this.loop, ...owner });
    } catch (err) {
      if (/floor/i.test(String(err?.message)) || err?.code === "ENOTOWNER") {
        this._backend = null;
        throw Object.assign(new Error("another voice has the floor"), { name: "NotAllowedError", code: "ENOTOWNER" });
      }
      if (/not loaded/i.test(String(err?.message)) && !retried) {
        loaded.delete(src);
        return this._playNative(token, true);
      }
      if (/not responding/i.test(String(err?.message))) {
        // Native audio is hung (EHUNG): this clip and the next ones play through WebKit (older
        // shells). One audio owner: never WebKit; the clip fails (unheard, kept for later).
        setFallback(true, "play: " + err.message);
        if (nativeOneOwner()) {
          this._backend = null;
          throw Object.assign(new Error("native audio is busy"), { name: "NotAllowedError" });
        }
        this._backend = null;
        if (token !== this._playToken) throw Object.assign(new Error("superseded"), { name: "AbortError" });
        return this._playWebkit(token);
      }
      this._backend = null;
      throw Object.assign(new Error("native play failed: " + (err?.message || err)), { name: "NotAllowedError" });
    }
    this._t0 = performance.now();
    this._playAt = this._t0;
    if (!res?.held) this._armWatch(token, Math.min(watchdog.firstMs, this._dueMs() + watchdog.marginMs));
  }

  /** Wall-clock ms until this clip should end (negative: overdue). A seek or rate change moves it. */
  _dueMs(now = performance.now()) {
    const rate = this._rate || 1;
    return ((this._duration - (this._pos + ((now - this._t0) / 1000) * rate)) / rate) * 1000;
  }

  /** The clip watchdog: look at the clip again in `ms`. */
  _armWatch(token, ms) {
    clearTimeout(this._watch);
    this._watch = null;
    if (this.loop || !Number.isFinite(this._duration)) return;
    this._watch = setTimeout(() => this._checkWatch(token), Math.max(0, ms));
  }

  _checkWatch(token) {
    this._watch = null;
    if (token !== this._playToken || this._backend !== "native" || this.paused || this.ended || this.loop) return;
    const now = performance.now();
    const left = this._dueMs(now);
    // VoiceCore shells beat every 0.5 s while their slot plays. Beats still coming with the
    // engine running, frames not moving for 1.5 s and never moved: the shell holds a slot that
    // renders nothing (a node never scheduled): stuck now, whatever its length. A clip that
    // sounded and then went still, or any clip while the page is hidden, is the page's own
    // business first (audible; app.js keep-silent hands a silent kept reply to BgVoice).
    const beating = this._beatAt > 0 && now - this._beatAt < 1200;
    const still = beating && this._beatRunning && now - this._renderAt > 1500 && !nativeOutDown;
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    const frozen = still && !this._renderMoved && !hidden;
    if (!frozen) {
      const over = -(left + watchdog.marginMs); // ms past its length plus the margin
      if (over < 0) return this._armWatch(token, Math.min(1000, Math.max(200, -over)));
      if (beating && !still) return this._armWatch(token, 1000); // moving: a late start
      // Overdue and not moving. The shell or the page may still settle it: the output is down
      // (an interruption holds it), its start was deferred to its engine, or it beat before
      // (ended or paused there, the event on its way; or sounded and went still, which the
      // page hands to the background voice). Then only after a longer wait.
      const shellMay = nativeOutDown || this._deferred || this._beatAt > 0;
      if (shellMay && over < watchdog.deferredMs) return this._armWatch(token, 1000);
    }
    // No beat ever reached this page, or the shell said it plays: its events may go to another
    // page of the app (a second screen, 2026-12-16 19:16:22: "audio playback failed" for a reply
    // that was playing). Ask the shell itself (position answers the caller) before calling it
    // failed: still playing, look again in a second; done after playing, it ended.
    if ((this._beatAt === 0 && !this._posAsked) || this._posLive) return this._askPosition(token);
    this._watchFail(token, now, frozen);
  }

  _askPosition(token) {
    this._posAsked = true;
    const P = plugin();
    const fail = () => {
      if (token !== this._playToken || this._backend !== "native") return;
      if (this._posLive) return this._ended(); // it played; the shell no longer knows it
      this._watchFail(token, performance.now(), false);
    };
    if (!P?.position) return fail();
    withTimeout(P.position({ id: this._id }), 1000, "native position").then((p) => {
      if (token !== this._playToken || this._backend !== "native" || this.paused || this.ended) return;
      if (p?.playing) {
        if (!this._posLive) logFn("player-beats-elsewhere", { id: this._id, time: +(p.time || 0).toFixed(2), duration: this._duration });
        this._posLive = true;
        if (p.time > 0) this._renderMoved = true;
        return this._armWatch(token, 1000);
      }
      if (this._posLive || p?.time > 0) return this._ended(); // it sounded and stopped
      fail();
    }, fail);
  }

  _watchFail(token, now, frozen) {
    const rendered = this._renderMoved;
    const retry = !rendered && !this._watchRetried;
    logFn("player-watchdog", { id: this._id, duration: this._duration, frames: this._renderFrames, rendered, frozen, retry, ms: Math.round(now - this._playAt) });
    plugin().stop({ id: this._id }).catch(() => {});
    const tok = ++this._playToken;
    this._backend = null;
    if (retry) {
      // Never sounded: once more from where it is. The shell's engine is up by now, so the new
      // slot gets its node (2026-11-12: the first play of a player that restarted the paused
      // engine got none, and rendered 0 frames for good).
      this._watchRetried = true;
      this._playNative(tok).catch((err) => {
        if (tok !== this._playToken || err?.name === "AbortError") return;
        this.paused = true;
        this._fire("error");
      });
      return;
    }
    if (rendered) return this._ended(); // it sounded; only its end never came
    // Never heard: an error, so a reply's sentence counts as unheard (SpeechQueue).
    this.paused = true;
    this._fire("error");
  }

  async _playWebkit(token) {
    const el = (this._el ||= new Audio());
    el.preload = "auto";
    el.setAttribute?.("playsinline", "");
    if (el.src !== this._src) el.src = this._src;
    el.loop = this.loop;
    el.volume = this._volume;
    el.preservesPitch = el.webkitPreservesPitch = true;
    el.defaultPlaybackRate = el.playbackRate = this._rate;
    try {
      if (this._pos) el.currentTime = this._pos;
    } catch {}
    el.onended = () => {
      if (this._backend !== "webkit" || token !== this._playToken) return;
      this._ended();
    };
    el.onerror = () => {
      if (this._backend !== "webkit" || token !== this._playToken) return;
      this._backend = null;
      this.paused = true;
      this._fire("error");
    };
    this._backend = "webkit";
    await el.play();
  }

  _nativeEvent(e) {
    if (this._backend !== "native") return;
    if (e.type === "rendering") {
      const now = performance.now();
      if (e.frames !== this._renderFrames || this._renderAt === 0) this._renderAt = now;
      if ((this._renderFrames >= 0 && e.frames !== this._renderFrames) || (this._pos === 0 && e.frames > 0)) this._renderMoved = true;
      this._renderFrames = e.frames;
      this._beatAt = now;
      this._beatRunning = e.running !== false;
      return;
    }
    if (e.type === "ended") this._ended();
    else if (e.type === "started") {
      if (Number.isFinite(e.duration)) this._duration = e.duration;
      this._deferred = Boolean(e.deferred);
    }
  }

  _ended() {
    clearTimeout(this._watch);
    this._watch = null;
    this._pos = Number.isFinite(this._duration) ? this._duration : this.currentTime;
    this._backend = null;
    this.paused = true;
    this.ended = true;
    this._fire("ended");
  }

  pause() {
    if (this.paused) return;
    this._pos = this.currentTime;
    this.paused = true;
    this._playToken++;
    clearTimeout(this._watch);
    if (this._backend === "native") plugin().pause({ id: this._id }).catch(() => {});
    if (this._backend === "webkit" && this._el) this._el.pause();
    this._backend = null;
    this._fire("pause");
  }

  /** Stop whatever is playing (new src, load()). */
  _halt() {
    this._playToken++;
    clearTimeout(this._watch);
    if (this._backend === "native") plugin().stop({ id: this._id }).catch(() => {});
    if (this._el) {
      try {
        this._el.onended = this._el.onerror = null;
        this._el.pause();
      } catch {}
    }
    this._backend = null;
    this.paused = true;
  }

  /** Mode switch, step 1: stop the clip on its backend, keep its position. True if it was playing. */
  _leave() {
    if (this.paused || !this._backend) return false;
    this._pos = this.currentTime;
    this._playToken++;
    clearTimeout(this._watch);
    if (this._backend === "native") plugin().stop({ id: this._id }).catch(() => {});
    else if (this._el) {
      // Paused, not emptied and kept: emptying or dropping a WebKit element makes WebKit
      // recompute (and switch) the audio session category; a pause keeps its category.
      this._el.onended = this._el.onerror = null;
      this._el.pause();
    }
    this._backend = null;
    return true;
  }

  /** Mode switch, step 2: continue on the current mode's backend from the kept position. */
  async _continue() {
    const token = this._playToken;
    const pend = this._pendingPlay;
    try {
      if (playMode() === "native") await this._playNative(token);
      else await this._playWebkit(token);
      if (pend && token === this._playToken) {
        this._fire("play");
        pend.resolve();
      }
    } catch (err) {
      if (err?.name === "AbortError") return;
      this.paused = true;
      this._fire("error");
      pend?.reject(err);
    }
  }
}

/** The audio element the speech queue and the cues use: HybridAudio in the iPhone app. */
export function makeAudio() {
  return nativeAudioAvailable() ? new HybridAudio() : new Audio();
}

/**
 * Foreground: native plays and captures. Background: <audio> plays (keeps the page alive),
 * the mic is off. Called on every visibility change.
 */
async function applyMode(visible, { noKeep = false } = {}) {
  // Back in view: frames had no reason to flow while away, so "no frames for 10 s" (the
  // rebuild funnel's dead test) counts from now. Before the first await: app.js's resume
  // runs on the same visibilitychange.
  if (visible) {
    nativeMic.expectSince = performance.now();
    // A conversation may have ended (or begun) while away; asked once the app is active.
    whenActive().then(() => syncConversationLive("return"));
  }
  if (!visible) {
    noteHidden();
    // A live mic (hands-free, an utterance, a message) keeps running through the background.
    // Decided before the first await: app.js's own hidden handler (cutCapture) runs next.
    if (!bgKeep && !noKeep && wantBackgroundKeep()) return startBackgroundKeep();
    if (bgKeep) return;
  } else if (bgKeep) {
    return returnFromKeep();
  } else if (!(await whenActive()) && document.visibilityState !== "visible") return;
  if (visible && document.visibilityState !== "visible") return; // hidden again meanwhile
  // One audio owner (build 18 shells): hidden, everything stays native. Nothing moves to <audio>
  // and the shell is never told to let go; its engine renders the replies and cues in the
  // background (and BgVoice speaks for a frozen page, as before).
  if (!visible && nativeOneOwner()) {
    if (!applyMode.keptLogged) logFn("native-audio-owner", { owner: "native", hidden: true, oneOwner: true });
    applyMode.keptLogged = true;
    return;
  }
  if (visible) applyMode.keptLogged = false;
  const want = visible ? "native" : "webkit";
  if (want === mode && applyMode.done) return;
  applyMode.done = true;
  const P = plugin();
  logFn("native-audio-owner", { owner: want, playing: [...players].filter((p) => !p.paused).length });
  // Order matters: WebKit's element is paused before native takes the session (so WebKit has
  // no reason to switch it again), and native lets go only after WebKit is playing.
  const moving = [...players].filter((p) => p._leave());
  mode = want;
  if (want === "native") {
    try {
      await P.setOwner({ native: true, why: "visible" });
    } catch (err) {
      logFn("native-owner-failed", { err: String(err?.message || err) });
    }
    for (const p of moving) await p._continue();
    nativeMic.foreground("visible");
  } else {
    for (const p of moving) await p._continue();
    try {
      await P.setOwner({ native: false, why: "hidden" });
    } catch {}
  }
}

// ---------- background capture ----------

let bgKeep = null; // {at, timer} while the shell keeps the mic through the background
const BG_TICK_MS = 3000;

/** Off switch for background capture alone (no app update needed): localStorage
 * "fleetvoice.bgKeep" = "off", or ?bgkeep=0. The mic then stops in the background as before. */
function bgKeepOff() {
  try {
    if (/[?&]bgkeep=0\b/.test(location.search)) return true;
    return localStorage.getItem("fleetvoice.bgKeep") === "off";
  } catch {
    return false;
  }
}

function wantBackgroundKeep() {
  if (!nativeBackgroundCapable() || mode !== "native" || fallback || bgKeepOff()) return false;
  // A live conversation stays a call through the background: native keeps its I/O and plays
  // the replies; no hand-off to WebKit (its <audio> would switch the session and let the
  // headset go idle, which is when a Mac takes it).
  if (nativeConversationLive()) return true;
  try {
    if (bgTurnWhen()) return true;
  } catch {}
  if (!nativeMic.held || !nativeMic.running) return false;
  try {
    return Boolean(keepWhen());
  } catch {
    return false;
  }
}

/** Hidden, would this page keep running with its clips sounding natively? Only where it is
 * proven on his phone: the shell keeps native audio through the background for a live
 * conversation or a live mic (bgvoice.js keepOnHide). Asked at the hide, before applyMode. */
export function nativeKeepsPageAwake() {
  if (!nativeBackgroundCapable() || mode !== "native" || fallback || bgKeepOff()) return false;
  if (bgKeep) return Boolean(nativeMic.bgKept); // already hidden and kept
  return nativeConversationLive() || Boolean(nativeMic.held && nativeMic.running);
}

/** True while the mic is being kept through the background (cutCapture: nothing is cut). */
export function nativeKeepsCapture() {
  return Boolean(bgKeep) && nativeMic.bgKept;
}

function startBackgroundKeep() {
  const P = plugin();
  bgKeep = { at: Date.now(), timer: setInterval(bgKeepTick, BG_TICK_MS) };
  nativeMic.bgKept = true;
  logFn("native-bg-keep", { on: true, playing: [...players].filter((p) => !p.paused).length, owners: [...nativeMic.owners].join(",") });
  P.background({ keep: true, why: "hidden, mic live" }).catch((err) => {
    logFn("native-bg-keep-failed", { err: String(err?.message || err) });
    endBackgroundKeep("refused").then(() => document.visibilityState !== "visible" && applyMode(false, { noKeep: true }));
  });
}

/** Every few seconds while hidden and kept (if the page runs at all): the heartbeat, and
 * once nothing is live any more (the utterance was sent, listening went off, capture
 * stopped) the ordinary hand-off to WebKit, so the mic is not on in the background for
 * nothing. */
function bgKeepTick() {
  if (!bgKeep || document.visibilityState === "visible") return;
  if (!nativeMic.bgKept || !wantBackgroundKeep()) {
    endBackgroundKeep("idle").then(() => document.visibilityState !== "visible" && applyMode(false, { noKeep: true }));
    return;
  }
  plugin().background({ keep: true, why: "heartbeat" }).catch(() => {});
}

async function endBackgroundKeep(why) {
  const k = bgKeep;
  if (!k) return;
  bgKeep = null;
  clearInterval(k.timer);
  nativeMic.bgKept = false;
  logFn("native-bg-keep", { on: false, why, sec: Math.round((Date.now() - k.at) / 1000) });
  try {
    await plugin().background({ keep: false, why });
  } catch {}
}

/** Visible again after a kept background: drain the frames the page missed, stop keeping,
 * and make sure native is the owner (a keep that expired natively handed off). */
async function returnFromKeep() {
  const k = bgKeep;
  bgKeep = null;
  clearInterval(k.timer);
  const survived = nativeMic.bgKept && nativeMic.running;
  if (survived) nativeMic.survivedUntil = performance.now() + 15000;
  const r = await nativeMic.drainBacklog();
  nativeMic.bgKept = false;
  const P = plugin();
  try {
    await P.background({ keep: false, why: "visible" });
  } catch {}
  logFn("native-bg-return", { awayMs: Date.now() - k.at, survived, drained: r.frames, droppedMs: Math.round((r.dropped || 0) / 16), err: r.err || undefined, running: nativeMic.running });
  await whenActive();
  if (document.visibilityState !== "visible") return;
  mode = "native";
  applyMode.done = true;
  try {
    await P.setOwner({ native: true, why: "visible (kept)" }); // already the owner: nothing to build
  } catch (err) {
    logFn("native-owner-failed", { err: String(err?.message || err) });
  }
  nativeMic.foreground("visible");
}

/** app.js calls this once at start (iPhone app only). */
export function startNativeAudio() {
  if (!nativeAudioAvailable()) return false;
  configureCore(); // before setOwner below and any capture start
  nativeMic._wire();
  document.addEventListener("visibilitychange", () => applyMode(document.visibilityState === "visible"));
  try {
    plugin()?.addListener?.("standby", (s) => adoptStandby(s, "shell"));
  } catch {}
  window.addEventListener("fvnative", (e) => {
    const d = e.detail || {};
    if (d.type === "nativeCategoryRestored") logFn("native-category-restored", { was: d.was, count: d.count });
    if (d.type === "appActive") noteActive("shell");
  });
  try {
    window.Capacitor?.Plugins?.App?.addListener?.("appStateChange", (s) => s?.isActive && noteActive("app-state"));
  } catch {}
  // Loaded while hidden (a reload in the background): know whether a conversation is live
  // before deciding to hand the audio to WebKit (at most 1.5 s).
  if (document.visibilityState !== "visible" && nativeCoreCapable()) {
    Promise.race([liveSynced, new Promise((r) => setTimeout(r, 1500))]).then(() => applyMode(document.visibilityState === "visible"));
  } else applyMode(document.visibilityState === "visible");
  return true;
}
