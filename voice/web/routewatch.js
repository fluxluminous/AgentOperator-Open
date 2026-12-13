// routewatch.js: a reply never goes out of the phone's speaker because his headset was taken
// away, and "speaking" means sound is coming out (iPhone app only).
//
// 2026-11-11 (handoff airpods-speaker-switching-2026-11-11.md): a Mac took his AirPods
// (automatic switching) while the phone app idled; iOS moved the route to the built-in
// speaker without an "oldDeviceUnavailable" (a hijack is not an unplug), so the shell's
// "headphones lost" hold never fired and 11 replies played on the speaker at low volume
// while the pill said "speaking".
//
// What the shells on his phone today (builds 2611091604 = 63441de and 2611110051 = d628df9)
// let the page see, and all this module uses:
//  - fvnative "audioRoute" {reason, outputs: [portType], inputs, headphones, category, mode,
//    mixable, outputVolume}: on every route change (one per 300 ms burst, last reason only),
//    on "app active" and on fvNative.reportRoute(). No port names or UIDs, no previous route.
//  - fvnative "audioRouteLost" {previous: portType}: only on oldDeviceUnavailable (an unplug,
//    AirPods out of the ears), never on a hijack. The shell then pauses media itself and
//    resumes on the next tap (fvNative._hold(false) / _release()).
//  - AgentAudio "player" events: started {id, duration, deferred}, ended {id}. "started" means
//    scheduled, not rendering.
//  - AgentAudio.position({id}) -> {time, duration, playing}: time comes from the player node's
//    lastRenderTime, so it only moves while the engine really renders. Polled here every
//    500 ms while a native clip plays.
// Not visible without a new native build: which headset (no UID), whether the route that
// renders is one he hears (a speaker in a pocket renders fine), anything while the page is
// frozen in the background. A native render heartbeat (player {type: "rendering", id,
// frames|rendered, port, uid}) is used as soon as a shell sends one: it replaces the polling.
//
// Rules:
//  1. Route headset -> built-in speaker (or receiver) with no choice of his: hold. The clip
//     playing pauses where it is, a clip about to start waits, cues are dropped (no noise on
//     the speaker, no voice). After HOLD_BANNER_MS with something waiting, one line says
//     "Your headphones switched away. Speech is paused so it does not play out loud." with "Play on this phone".
//  2. The headset route comes back: the hold ends and what waited plays in order.
//  3. "Play on this phone": the hold ends and the speaker is fine until a headset returns.
//  3b. (2026-11-25, the owner: [the owner's words, omitted]
//     ) A dictated message said
//     after the hold began and accepted for sending ends it as "Play on this phone" does, on
//     whatever route is current (no headset: the speaker; he spoke, so he is ready to listen).
//     A press, a cancelled, empty or failed dictation, one moved to the text field, typed text,
//     a session switch or a reply never do (clearsRouteHold).
//  4. Speaker from the start (no headset seen this page): nothing changes.
//  5. A native clip that "plays" but whose position has not moved for SILENT_MS is not
//     audible (the pill drops "speaking"), logged once per clip as speak-silent. Only once
//     this page has seen position() move at all (a shell or fake that stubs it never trips it).
// Browsers and the Mac app (no window.fvNative): nothing here runs.
//
// 2026-11-30 (handoff speaker-after-headset-2026-11-30.md): he took the AirPods out at 8:34 AM,
// the page held (route-lost) and "Play on this phone" was never pressed, yet the shell's
// background voice said a held reply and then the operator's [attention] message out loud at
// 8:35 and 8:36. Two leaks: (a) a touch on the page (his swipe home, 8:35:08) released the
// shell's own unplug hold, and the shell's _release told VoiceCore "routeOK" (speaker chosen),
// so the native guard let BgVoice play on the speaker; (b) the hidden page handed the held reply
// to the shell as "kept but not heard" (it was held, not lost). Rules since:
//  6. One gate (allows() here): every page sound passes it (gate() on each element made by
//     makeAudio; tests/speakergate.test.mjs fails on a sound path that does not). The shell's
//     background voice is not armed while it holds (app.js shellMaySpeak), and is disarmed when
//     a hold begins while it is armed.
//  7. Only his choices tell the shell the speaker is fine: "Play on this phone" and a dictated
//     send (rule 3b) post routeOK themselves (route-native-ok). A touch, a key, a send of typed
//     text, a listen or a stalled clip may end the shell's own hold of WebKit audio, but never
//     says routeOK (the shell's _release is wrapped: route-shell-release {why, routeOK: false}).

export const HEADSET_PORTS = new Set(["Headphones", "BluetoothA2DPOutput", "BluetoothHFP", "BluetoothLE", "USBAudio", "LineOut", "AirPlay", "CarAudio"]);
export const BUILTIN_PORTS = new Set(["Speaker", "Receiver"]);
export const HOLD_BANNER_MS = 1200; // the 0.5 to 1.5 s speaker blip at a foreground return shows no banner
export const SILENT_MS = 1500;
const POLL_MS = 500;

/** A port as the shell names it: "Speaker", or "BluetoothHFP:Casey's AirPods" (type, then name). */
export const portType = (p) => String(p ?? "").split(":")[0];

/** "headset" | "builtin" | "other" | "none" for a shell audioRoute (or {outputs}). */
export function routeClass(info) {
  if (!info) return "none";
  const outs = (Array.isArray(info.outputs) ? info.outputs : []).map(portType);
  if (info.headphones === true || outs.some((o) => HEADSET_PORTS.has(o))) return "headset";
  if (outs.some((o) => BUILTIN_PORTS.has(o))) return "builtin";
  return outs.length ? "other" : "none";
}

/**
 * Does this send end the hold (rule 3b)? Pure. uid: the recording's id (null for typed text);
 * typed: sent from the text field; outcome: the delivery's ("refused" did not go out).
 */
export function clearsRouteHold({ uid = null, typed = false, text = "", outcome = "sent" } = {}) {
  return Boolean(uid) && !typed && String(text || "").trim() !== "" && outcome !== "refused";
}

/**
 * The route decision, pure. Each call returns {action: "hold" | "release" | null, ...}.
 * route(cls): an audioRoute; lost(prevPort): an audioRouteLost; playOnPhone(): his choice.
 */
export class RouteDecider {
  constructor() {
    this.last = null; // last known class ("headset" | "builtin" | "other")
    this.holding = false;
    this.phoneOk = false; // he chose the speaker; until a headset is back
  }

  route(cls) {
    if (cls !== "headset" && cls !== "builtin" && cls !== "other") return { action: null };
    const prev = this.last;
    this.last = cls;
    if (cls === "headset") {
      this.phoneOk = false;
      if (!this.holding) return { action: null };
      this.holding = false;
      return { action: "release", why: "headset" };
    }
    if (cls === "builtin" && prev === "headset" && !this.phoneOk && !this.holding) {
      this.holding = true;
      return { action: "hold", from: prev, to: cls };
    }
    return { action: null };
  }

  lost(prevPort) {
    const from = prevPort ? routeClass({ outputs: [prevPort] }) : this.last;
    if (from !== "headset" && this.last !== "headset") return { action: null };
    if (this.phoneOk || this.holding) return { action: null };
    this.holding = true;
    return { action: "hold", from: "headset", to: "lost" };
  }

  playOnPhone() {
    if (!this.holding) return { action: null };
    this.holding = false;
    this.phoneOk = true;
    return { action: "release", why: "phone" };
  }

  /** A dictated message of his went out (rule 3b): as playOnPhone, logged apart. */
  voiceSent() {
    if (!this.holding) return { action: null };
    this.holding = false;
    this.phoneOk = true;
    return { action: "release", why: "voice" };
  }
}

/**
 * Progress of one clip, pure: sample(key, value, now) with the clip's identity (a new key is
 * a new play) and its position (seconds or frames); silent(now) once it has not moved for
 * SILENT_MS since the play began or the last move.
 */
export class ProgressTracker {
  constructor(silentMs = SILENT_MS) {
    this.silentMs = silentMs;
    this.key = null;
    this.value = null;
    this.movedAt = 0;
    this.proven = false; // position moved once on this page: the source is real
    this.logged = false;
  }

  begin(key, now) {
    if (key === this.key) return;
    this.key = key;
    this.value = null;
    this.movedAt = now;
    this.logged = false;
  }

  sample(key, value, now) {
    this.begin(key, now);
    if (!Number.isFinite(value)) return;
    if (this.value != null && value !== this.value) {
      this.movedAt = now;
      this.proven = true;
    }
    this.value = value;
  }

  silent(now) {
    return this.proven && this.key != null && now - this.movedAt >= this.silentMs;
  }

  /** Silence in ms, or 0. */
  silentMsAt(now) {
    return this.silent(now) ? Math.round(now - this.movedAt) : 0;
  }

  reset() {
    this.key = null;
    this.value = null;
    this.logged = false;
  }
}

const plugin = () => globalThis.Capacitor?.Plugins?.AgentAudio || null;
const withTimeout = (p, ms) => Promise.race([p, new Promise((_, bad) => setTimeout(() => bad(new Error("timeout")), ms))]);
const abortError = () => Object.assign(new Error("superseded"), { name: "AbortError" });

/**
 * The page side: listens to the shell, gates the audio elements app.js creates (gate()), shows
 * the line, and tells the pill whether a clip really sounds.
 */
export class RouteWatch {
  constructor() {
    this.decider = new RouteDecider();
    this.progress = new ProgressTracker();
    this.els = new Map(); // element -> {kind, play: real play}
    this.paused = new Map(); // element -> src it was paused on
    this.waiting = new Map(); // element -> {src, run, abort}: one play() per element waits
    this.log = () => {};
    this.held = () => 0; // how many reply clips wait (app.js)
    this.on = false;
    this.route = null; // last audioRoute
    this.heldAt = 0;
    this.releasedAt = 0;
    this.shellRouteHold = false; // the shell's own audioRouteLost hold is on (tap to release)
    this.heartbeat = false; // the shell sends render heartbeats: no polling
    this.banner = null;
    this.timer = null;
    this.holdFns = []; // app.js: told when a hold begins (the shell's voice is disarmed)
  }

  get holding() {
    return this.decider.holding;
  }

  /** The one gate (rule 6): may a sound of this kind start now? kind: "speech" | "cue" |
   *  "shell" (the shell's background voice). Nothing starts while held. */
  allows(kind = "speech") {
    void kind;
    return !this.holding;
  }

  /** fn(info) when a hold begins. */
  onHold(fn) {
    this.holdFns.push(fn);
  }

  /** Tell the shell the speaker is his choice (rule 7): only "phone" and "voice" do. */
  confirmNative(why) {
    if (why !== "phone" && why !== "voice") return false;
    let ok = false;
    try {
      const h = typeof window !== "undefined" ? window.webkit?.messageHandlers?.fvaudio : null;
      if (h) {
        h.postMessage({ op: "routeOK" });
        ok = true;
      }
    } catch {}
    this.log("route-native-ok", { why, ok });
    return ok;
  }

  /** Wrap the shell's _release (FleetVoiceShell.swift): it says routeOK on any release that is
   *  not "headset back", and a touch anywhere releases. Only confirmNative says routeOK now. */
  wrapShellRelease() {
    const fv = typeof window !== "undefined" ? window.fvNative : null;
    if (!fv || typeof fv._release !== "function" || fv._release.__routeWrapped) return false;
    const orig = fv._release;
    const log = (ev, d) => this.log(ev, d);
    const wrapped = function (why) {
      if (this._routeHold && why !== "headset back") {
        this._routeHold = false; // the shell's _release then posts no routeOK
        log("route-shell-release", { why: why || "tap", routeOK: false });
      }
      return orig.call(this, why);
    };
    wrapped.__routeWrapped = true;
    fv._release = wrapped;
    return true;
  }

  /** True while a play() that waits on the hold must not count as stalled. */
  stallExempt(now = Date.now()) {
    return this.holding || now - this.releasedAt < 8000;
  }

  /** app.js, once: {log, held}. Only in the iPhone shell. */
  start({ log, held } = {}) {
    if (this.on || typeof window === "undefined" || !window.fvNative) return false;
    this.on = true;
    if (log) this.log = log;
    if (held) this.held = held;
    this.wrapShellRelease();
    window.addEventListener("fvnative", (e) => this.onNative(e.detail || {}));
    try {
      plugin()?.addListener?.("player", (e) => this.onPlayer(e || {}));
    } catch {}
    setInterval(() => this.tick(), POLL_MS);
    return true;
  }

  onNative(d) {
    if (d.type === "audioRoute") {
      this.route = d;
      this.apply(this.decider.route(routeClass(d)), d);
    } else if (d.type === "audioRouteLost") {
      this.shellRouteHold = true; // the shell holds too, after this event (fvNative._emit)
      this.apply(this.decider.lost(d.previous), { outputs: [], reason: "device gone" });
    } else if (d.type === "audioInterrupted" || d.type === "audioResumed") {
      this.shellRouteHold = false; // an interruption's hold is the shell's business
    }
  }

  onPlayer(e) {
    // A render heartbeat (a later shell): frames or rendered seconds, maybe the port.
    const v = Number.isFinite(e.frames) ? e.frames : Number.isFinite(e.rendered) ? e.rendered : null;
    if (e.type !== "rendering" && e.type !== "firstRender" && v == null) return;
    this.heartbeat = true;
    for (const [el] of this.els) if (el._id === e.id && !el.paused) this.progress.sample(this.clipKey(el), v ?? performance.now(), performance.now());
  }

  apply(r, info) {
    if (r.action === "hold") this.hold(r, info);
    else if (r.action === "release") this.release(r.why);
  }

  playingCount() {
    let n = 0;
    for (const [el, g] of this.els) if (g.kind === "speech" && !el.paused && !el.ended) n++;
    return n;
  }

  hold(r, info) {
    this.heldAt = Date.now();
    const playing = this.playingCount();
    for (const [el, g] of this.els) {
      if (el.paused || el.ended) continue;
      if (g.kind !== "speech") {
        try {
          el.pause(); // a chime or the thinking pad: dropped, not resumed
        } catch {}
        continue;
      }
      if (el._pendingPlay) {
        // Its play() is in flight: muted now, paused as soon as it starts (pausing now would
        // abort the play and the queue would drop the sentence).
        g.pauseOnStart = true;
        g.volume = el.volume;
        try {
          el.volume = 0;
        } catch {}
        continue;
      }
      try {
        el.pause();
        this.paused.set(el, el.src);
      } catch {}
    }
    this.log("route-lost", { from: r.from, to: r.to === "lost" ? "lost" : (info?.outputs || []).join("+") || r.to, playing: playing > 0, reason: info?.reason });
    for (const fn of this.holdFns) {
      try {
        fn(info);
      } catch {}
    }
    this.render();
  }

  release(why) {
    const ms = Date.now() - this.heldAt;
    const held = this.held();
    this.releasedAt = Date.now();
    this.confirmNative(why); // his choice only (rule 7): the native guard lets the speaker play
    if (why === "phone") this.log("route-play-on-phone", { held, ms });
    else if (why === "voice") this.log("route-voice-sent", { held, ms });
    else this.log("route-back", { held, ms, to: (this.route?.outputs || []).join("+") });
    // The shell's own unplug hold would keep every play() waiting until a tap.
    if (this.shellRouteHold && window.fvNative?.interrupted) {
      try {
        window.fvNative._release(why === "headset" ? "headset back" : "route " + why);
      } catch {}
    }
    this.shellRouteHold = false;
    for (const [, g] of this.els) g.unmute?.(); // started meanwhile? it plays on, audibly
    for (const [el, w] of [...this.waiting]) {
      this.waiting.delete(el);
      if (w.src && w.src === el.src) w.run();
      else w.abort();
    }
    for (const [el, src] of [...this.paused]) {
      this.paused.delete(el);
      if (el.paused && !el.ended && src && src === el.src) this.els.get(el).play().catch(() => {});
    }
    this.render();
  }

  playOnPhone() {
    this.apply(this.decider.playOnPhone());
  }

  /** A dictated message was sent (app.js, clearsRouteHold). saidAt: when he said it; words
   * said before the headset left (a kept recording sent later) do not end the hold. */
  voiceSent(saidAt = Date.now()) {
    if (!this.holding) return;
    if (Number.isFinite(saidAt) && saidAt < this.heldAt) return void this.log("route-voice-before-hold", { ms: this.heldAt - saidAt });
    this.apply(this.decider.voiceSent());
  }

  /** Wrap an audio element app.js made (makeAudio): kind "speech" (replies wait) or "cue". */
  gate(el, kind = "speech") {
    if (!el || this.els.has(el) || typeof window === "undefined" || !window.fvNative) return el;
    const real = el.play.bind(el);
    const g = { kind, play: real, pauseOnStart: false, volume: 1 };
    this.els.set(el, g);
    const unmute = () => {
      if (!g.pauseOnStart) return;
      g.pauseOnStart = false;
      try {
        el.volume = g.volume;
      } catch {}
    };
    g.unmute = unmute;
    el.play = () => {
      if (!this.holding) {
        return real().then(
          (v) => {
            if (g.pauseOnStart && this.holding) {
              try {
                el.pause();
                this.paused.set(el, el.src);
              } catch {}
            }
            unmute();
            return v;
          },
          (err) => {
            unmute();
            throw err;
          }
        );
      }
      if (kind !== "speech") return Promise.resolve(); // nothing on the speaker
      return new Promise((ok, bad) => {
        this.waiting.get(el)?.abort(); // a newer play() supersedes, as on a real element
        this.waiting.set(el, { src: el.src, run: () => real().then(ok, bad), abort: () => bad(abortError()) });
        this.render();
      });
    };
    // "Speaking" only while it really sounds: the element's own rule, and its position moves.
    const base = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "audible");
    if (kind === "speech" && base?.get) {
      Object.defineProperty(el, "audible", { configurable: true, get: () => base.get.call(el) && !this.silentNow(el) });
    }
    return el;
  }

  clipKey(el) {
    return `${el._id}:${el._playToken}`;
  }

  silentNow(el) {
    const p = this.progress;
    return p.key === this.clipKey(el) && p.silent(performance.now());
  }

  /** Every 500 ms: sample the playing speech clip, log a silence once, keep the line right. */
  tick() {
    this.render();
    let el = null;
    for (const [e, g] of this.els) if (g.kind === "speech" && !e.paused && !e.ended && e._backend) el = e;
    if (!el) return void this.progress.reset();
    const key = this.clipKey(el);
    const now = performance.now();
    this.progress.begin(key, now);
    if (el._backend === "webkit") this.progress.sample(key, el.currentTime, now);
    else if (!this.heartbeat && plugin()?.position) {
      withTimeout(plugin().position({ id: el._id }), 1000)
        .then((r) => this.progress.sample(key, Number(r?.time), performance.now()))
        .catch(() => {});
    }
    const ms = this.progress.silentMsAt(now);
    if (ms && !this.progress.logged) {
      this.progress.logged = true;
      this.log("speak-silent", { route: (this.route?.outputs || []).join("+") || null, ms, backend: el._backend });
    }
  }

  /** What waits on the hold: the reply queue's (app.js), and any other speech play() waiting. */
  heldCount() {
    let n = 0;
    for (const [el] of this.waiting) if (!el.unlockClip) n++;
    return this.held() + n;
  }

  /** The one line: on while held for a moment with something waiting. */
  render() {
    if (typeof document === "undefined") return;
    const show = this.holding && Date.now() - this.heldAt >= HOLD_BANNER_MS && this.heldCount() > 0;
    if (!show && !this.banner) return;
    if (!this.banner) {
      const b = document.createElement("div");
      b.id = "routeBanner";
      b.className = "route-banner";
      b.setAttribute("role", "status");
      b.hidden = true;
      const t = document.createElement("span");
      t.textContent = "Your headphones switched away. Speech is paused so it does not play out loud.";
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "btn route-play";
      btn.textContent = "Play on this phone";
      btn.addEventListener("click", () => this.playOnPhone());
      b.append(t, btn);
      const after = document.getElementById("linkBanner");
      if (after?.parentNode) after.parentNode.insertBefore(b, after.nextSibling);
      else document.body.prepend(b);
      this.banner = b;
    }
    if (this.banner.hidden === !show) return;
    this.banner.hidden = !show;
    if (show) this.log("route-banner", { held: this.heldCount() });
  }
}

export const routeWatch = new RouteWatch();
