// vad.js: microphone input. Two modes:
//  - HandsFreeVAD: Silero VAD (vendored @ricky0123/vad-web 0.0.31 + onnxruntime-web 1.22.0)
//  - PushToTalkRecorder: raw capture while a button or Space is held
// Both deliver 16 kHz mono Float32 PCM.
// In the iPhone app both take the native mic's frames (native-engine.js) instead of
// getUserMedia, so WebKit never opens the mic and never switches the audio session.

import { resampleLinear } from "./audio.js";
import { Bandpass, NOISE_CONFIG } from "./noise.js";
import { nativeAudioAvailable, nativeMic } from "./native-engine.js";
import { SharedBuild, StaleStart, StartGate } from "./micstart.js";

// Vendored libraries live at a stable path (not under the per-build /v/<hash>/ prefix)
// and are cached for good by the bridge: the 11 MB onnxruntime wasm is fetched once,
// not again after every update (on cellular that refetch failed and broke the mic).
const VENDOR = new URL("/vendor/", import.meta.url).href;

function loadScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[data-src="${src}"]`)) return resolve();
    const el = document.createElement("script");
    el.src = src;
    el.dataset.src = src;
    el.onload = () => resolve();
    el.onerror = () => {
      el.remove(); // a failed script must not satisfy the next try (the mic stayed dead)
      reject(new Error(`failed to load ${src}`));
    };
    document.head.appendChild(el);
  });
}

let vadLibPromise = null;
function loadVadLib() {
  if (!vadLibPromise) {
    vadLibPromise = (async () => {
      // ort.wasm.min.js defines the global `ort` the UMD bundle expects; MicVAD itself uses
      // the onnxruntime copy compiled into bundle.min.js and loads wasm from vendor/ort/.
      await loadScript(VENDOR + "ort/ort.wasm.min.js");
      await loadScript(VENDOR + "vad/bundle.min.js");
      if (!window.vad?.MicVAD) throw new Error("VAD library did not load");
      return window.vad;
    })();
    vadLibPromise.catch(() => (vadLibPromise = null));
  }
  return vadLibPromise;
}

/** Fetch the detector library, model and worklet ahead of the first tap. */
export function preloadVad() {
  return loadVadLib().then(() =>
    Promise.all(["vad/silero_vad_v5.onnx", "vad/vad.worklet.bundle.min.js", "ort/ort-wasm-simd-threaded.wasm"].map((f) => fetch(VENDOR + f)))
  );
}

// Echo cancellation is on for the built-in speaker (the mic hears the reply) and off
// while headphones are the route: there is no echo to cancel, and on iOS it puts
// capture on the voice-processing unit, which changes the output volume while the mic
// runs. The iPhone shell reports the route (app.js calls setEchoCancellation).
let echoCancel = true;
const micConstraints = () => ({
  audio: { channelCount: 1, echoCancellation: echoCancel, noiseSuppression: true, autoGainControl: true },
});

/** Returns true when the setting changed (the mic needs reopening to apply it). */
export function setEchoCancellation(on) {
  const was = echoCancel;
  echoCancel = Boolean(on);
  return was !== echoCancel;
}

const FRAME_MS = 32; // Silero v5: 512 samples at 16 kHz

/** Audio kept from before the detector decides speech began, and prepended to every
 * utterance (wake check and normal send). The detector needs a few frames above the
 * threshold before it fires, so without this the first syllable ("Hey") is lost; the
 * transcriber then wrote "operator" or "he operator" (2026-11-09). vad-web keeps this as a
 * ring buffer of recent frames (preSpeechPadMs); the web mic and the native mic feed the
 * same detector (native: processFrame in _enqueue), so one setting covers both.
 * 800 ms since 2026-11-10: with 450 ms, [the owner's words, omitted] (phone on the table,
 * speaker route) began inside "tell" (the stored clip opens at full speech level; with silence
 * prepended the transcriber hears "L fitbot"): a soft first word never reaches the 0.6
 * threshold, so the pad has to reach back past it. */
export const PRE_ROLL_MS = 800;

/** How speech-like an utterance was: voiced time and mean probability over its voiced
 * span (first to last frame above the threshold), from the detector's own frames. */
export function segmentStats(probs, threshold = 0.6) {
  let first = -1;
  let last = -1;
  let voiced = 0;
  probs.forEach((p, i) => {
    if (p >= threshold) {
      voiced++;
      if (first < 0) first = i;
      last = i;
    }
  });
  const span = first < 0 ? [] : probs.slice(first, last + 1);
  const mean = span.length ? span.reduce((a, b) => a + b, 0) / span.length : 0;
  return { speechMs: voiced * FRAME_MS, meanProb: Math.round(mean * 100) / 100, frames: probs.length };
}

/**
 * Hands-free voice activity detection.
 * callbacks: onSpeechStart(), onSpeechRealStart(), onSpeechEnd(Float32Array 16 kHz), onMisfire(),
 *            onFrame(Float32Array 16 kHz frame)
 */
export class HandsFreeVAD {
  /** getStream: optional () => Promise<MediaStream> to use a source other than the mic (tests). */
  constructor(callbacks, { getStream, redemptionMs = 2500, threshold = 0.6, minSpeechMs = 400 } = {}) {
    this.cb = callbacks;
    this.redemptionMs = redemptionMs;
    this.threshold = threshold; // positive speech probability (Settings: speech sensitivity)
    this.minSpeechMs = minSpeechMs; // voiced time before an utterance counts
    this.playbackThreshold = 0.85; // positive threshold while a reply plays (bargegate.js, app.js sets it)
    this.seg = null; // stats of the utterance in progress: {probs: [], voiced}
    this.getStream = getStream;
    this.vad = null;
    this.running = false;
  }

  /** Our own getUserMedia wrapper, so we can watch the track (iOS ends or mutes it
   * when the audio route changes, eg when playback starts). */
  async _openStream(own = null) {
    const s = this.getStream ? await this.getStream() : await navigator.mediaDevices.getUserMedia(micConstraints());
    if (own) {
      own.raw = s;
      if (own.v && own.v !== this.vad) {
        // A detector that was reset while its mic request waited: never let it keep a live mic.
        if (!this.getStream) s.getTracks().forEach((t) => t.stop());
        return s;
      }
    }
    for (const t of s.getAudioTracks()) {
      t.addEventListener("ended", () => this.cb.onMicEvent?.("track-ended"));
      t.addEventListener("mute", () => this.cb.onMicEvent?.("track-muted"));
      t.addEventListener("unmute", () => this.cb.onMicEvent?.("track-unmuted"));
    }
    this.stream = s;
    return this._bandpassed(s, own);
  }

  /** Speech bandpass (NOISE_CONFIG.bandpass): the detector hears the mic through a high-pass
   * and a low-pass biquad. The raw tracks keep the watchers above; pauseStream stops them. */
  _bandpassed(raw, own = null) {
    const bp = NOISE_CONFIG.bandpass;
    this._bpClose();
    if (!bp?.enabled || !raw.getAudioTracks().length) return raw;
    try {
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      const src = ctx.createMediaStreamSource(raw);
      const hp = ctx.createBiquadFilter();
      hp.type = "highpass";
      hp.frequency.value = bp.highpassHz;
      const lp = ctx.createBiquadFilter();
      lp.type = "lowpass";
      lp.frequency.value = bp.lowpassHz;
      const dest = ctx.createMediaStreamDestination();
      src.connect(hp).connect(lp).connect(dest);
      this._bp = { ctx, raw };
      if (own) own.bp = this._bp;
      return dest.stream;
    } catch (err) {
      console.warn("bandpass unavailable, using the raw mic", err);
      return raw;
    }
  }

  _bpClose() {
    const b = this._bp;
    this._bp = null;
    if (b) b.ctx.close().catch(() => {});
  }

  /** Native mic (iPhone app) instead of getUserMedia + Web Audio. */
  get native() {
    return !this.getStream && nativeAudioAvailable();
  }

  /** State of the VAD's AudioContext ("running", "suspended", "interrupted" on iOS, ...).
   * Native mic: "running" while the engine captures, else "suspended". */
  contextState() {
    if (this._nativeOn) return nativeMic.running ? "running" : "suspended";
    return this.vad?._audioContext?.state || null;
  }

  async resumeContext() {
    if (this._nativeOn) {
      if (!nativeMic.running) await Promise.race([nativeMic.acquire("vad").catch(() => {}), new Promise((r) => setTimeout(r, 1000))]);
      return this.contextState();
    }
    const ctx = this.vad?._audioContext;
    if (ctx && ctx.state !== "running" && ctx.state !== "closed") {
      // resume() can stay pending without a user gesture; never block on it.
      await Promise.race([ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 1000))]);
    }
    return this.contextState();
  }

  /** Re-acquire the mic: pause (drops the stream) and start again; if that fails,
   * rebuild the whole detector. Native mic: one request to the rebuild funnel
   * (native-engine.js), which declines while a start runs or frames still arrive; resolves
   * its verdict. A failed native rebuild is not followed by a stop and a second start (that
   * was two more engine builds); the caller's retry goes through the funnel again. */
  async restart({ force = false } = {}) {
    if (this.native && !this._nativeOn) {
      await this.start(); // not capturing: a start (joins one in flight), nothing to rebuild
      return "start";
    }
    if (this.native && this._nativeOn && this.vad) {
      const verdict = await nativeMic.restart("detector restart", { force }); // force: a stuck "Starting..." (micwait.js)
      this.vad.frameProcessor.resume();
      this.running = true;
      return verdict;
    }
    try {
      if (this.vad) await this.vad.pause();
      await this.start();
      await this.resumeContext();
      return true;
    } catch (err) {
      try {
        await this.destroy();
      } catch {}
      await this.start();
      return true;
    }
  }

  /** One start owner (micstart.js StartGate): concurrent calls share one start, so there is
   * never a second detector on the mic (two meant every utterance was sent twice), and a
   * reset() while it is in flight makes the callers follow the next start rather than fail. */
  start() {
    this._gate ||= new StartGate();
    return this._gate.run((tok) => this._start(tok));
  }

  /** The start in flight (warm-up, a tap, a recovery), or null. */
  get starting() {
    return this._gate?.starting || null;
  }

  /** Library, wasm and model: built once and shared. A start going stale never discards
   * it (2026-11-09: that destroyed the newer start's detector, and the mic never came on). */
  _build() {
    this._builder ||= new SharedBuild(() => this._makeDetector());
    return this._builder.get();
  }

  async _makeDetector() {
    const lib = await loadVadLib();
    // Each detector keeps its own mic stream, so dropping a stale one never stops (or
    // leaks) the stream of the one that replaced it.
    const own = { v: null, raw: null, bp: null };
    const v = await lib.MicVAD.new({
      model: "v5",
      baseAssetPath: VENDOR + "vad/",
      onnxWASMBasePath: VENDOR + "ort/",
      ortConfig: (ort) => {
        ort.env.wasm.numThreads = 1; // no cross-origin isolation, keep it simple
      },
      positiveSpeechThreshold: this.threshold,
      negativeSpeechThreshold: 0.35,
      // Silence that ends an utterance. Speech that resumes inside it joins the same
      // utterance (vad-web's redemption window), so a pause to think does not send.
      redemptionMs: this.redemptionMs,
      preSpeechPadMs: PRE_ROLL_MS, // ring-buffer pre-roll, see PRE_ROLL_MS
      minSpeechMs: this.minSpeechMs,
      submitUserSpeechOnPause: false,
      startOnLoad: false, // loads the model only; no mic until start()
      onSpeechStart: () => {
        this.seg = { probs: [] };
        this.cb.onSpeechStart?.();
      },
      onSpeechRealStart: () => this.cb.onSpeechRealStart?.(),
      onSpeechEnd: (audio) => {
        const stats = segmentStats(this.seg?.probs || [], this.threshold);
        this.seg = null;
        this.cb.onSpeechEnd?.(audio, stats);
      },
      onVADMisfire: () => this.cb.onMisfire?.(),
      // 16 kHz Float32 frames; a hold collects them so it needs no second mic stream.
      onFrameProcessed: (probs, frame) => {
        if (this.seg) this.seg.probs.push(probs.isSpeech);
        this.cb.onFrame?.(frame, probs);
      },
      getStream: () => this._openStream(own),
      resumeStream: () => this._openStream(own),
      pauseStream: async (s) => {
        if (!this.getStream) {
          own.raw?.getTracks().forEach((t) => t.stop());
          s?.getTracks().forEach((t) => t.stop());
          if (own.bp) {
            own.bp.ctx.close().catch(() => {});
            if (this._bp === own.bp) this._bp = null;
            own.bp = null;
          }
        }
      },
    });
    own.v = v;
    return v;
  }

  async _start(tok) {
    if (!this.vad) {
      const v = await this._build();
      // First finished build wins; a second one (after a hung build was dropped) goes.
      if (!this.vad) this.vad = v;
      else if (this.vad !== v) this._destroyVad(v).catch(() => {});
    }
    if (tok.stale()) throw new StaleStart();
    if (this.native) return this._startNative(tok);
    const v2 = this.vad;
    try {
      await v2.start();
    } catch (err) {
      // Browser mic: a failed start leaves a half-built detector (no stream); never reuse it.
      if (!tok.stale() && this.vad === v2) {
        this.vad = null;
        this.running = false;
        try {
          await v2.destroy();
        } catch {}
      }
      throw err;
    }
    if (tok.stale()) {
      // reset() ran while this start was in flight (eg a hung start after a long lock):
      // this detector is stale; drop it instead of reporting a mic that is not there.
      try {
        await v2.destroy();
      } catch {}
      if (this.vad === v2) this.vad = null;
      throw new StaleStart();
    }
    this.running = true;
  }

  // ---------- native mic (iPhone app) ----------
  // The detector's model and frame logic are vad-web's (MicVAD.new loads the model; we never
  // call its start(), so it creates no AudioContext and no stream); the frames come from the
  // native engine through the same bandpass, 512 samples at a time, in order.

  async _startNative(tok) {
    const v = this.vad;
    if (!this._nativeOn) {
      await nativeMic.acquire("vad");
      if (tok.stale() || v !== this.vad) {
        // Leave the mic to a newer start if one is coming (no stop and restart in between).
        if (!this._nativeOn && !this.starting) nativeMic.release("vad");
        throw new StaleStart();
      }
      this._bpN = new Bandpass(16000);
      this._rest = null;
      this._q = 0;
      this._unFrames = nativeMic.onFrames((f) => this._nativeFrames(f));
      this._unEvents = nativeMic.onEvent((e) => this._nativeEvent(e));
      const self = this;
      const track = {
        kind: "audio",
        enabled: true,
        get readyState() {
          return self._nativeOn && !nativeMic.failed ? "live" : "ended";
        },
        stop() {},
        addEventListener() {},
      };
      this.stream = { native: true, active: true, getAudioTracks: () => [track], getTracks: () => [track] };
      this._nativeOn = true;
    }
    v.frameProcessor.resume();
    v.listening = true;
    this.running = true;
  }

  _nativeEvent(e) {
    const t = e.type;
    if (t === "interrupted" || t === "captureStopped") this.cb.onMicEvent?.("track-muted");
    else if (t === "resumed" || t === "captureStarted" || t === "engineRestarted") this.cb.onMicEvent?.("track-unmuted");
  }

  _nativeFrames(f) {
    const v = this.vad;
    if (!v || !this.running) return;
    let x = this._bpN.process(f);
    if (this._rest) {
      const j = new Float32Array(this._rest.length + x.length);
      j.set(this._rest);
      j.set(x, this._rest.length);
      x = j;
    }
    const n = v.frameSamples || 512;
    let i = 0;
    for (; i + n <= x.length; i += n) this._enqueue(v, x.slice(i, i + n));
    this._rest = i < x.length ? x.slice(i) : null;
  }

  /** Frames go through the model one at a time, in order; if it falls 2 s behind, drop.
   * Not while catching up (frames captured in the background, drained on return, or late
   * frames of a page that was frozen): those are words, all of them go through, until
   * the queue is back under 2 s. */
  _enqueue(v, frame) {
    if (nativeMic.catchingUp()) this._catchUp = true;
    else if (this._catchUp && this._q <= 60) this._catchUp = false;
    if (this._q > (this._catchUp ? 12000 : 60)) {
      this.nativeDrops = (this.nativeDrops || 0) + 1;
      return;
    }
    this._q++;
    this._chain = (this._chain || Promise.resolve())
      .then(() => (v === this.vad && this.running ? v.processFrame(frame) : null))
      .catch((err) => console.warn("detector frame failed", err))
      .finally(() => this._q--);
  }

  _stopNative() {
    if (!this._nativeOn) return;
    this._nativeOn = false;
    this._unFrames?.();
    this._unEvents?.();
    this._unFrames = this._unEvents = null;
    this._rest = null;
    nativeMic.release("vad");
  }

  /** MicVAD.destroy() expects its own audio graph; a native-fed one only has the model. */
  async _destroyVad(v) {
    if (!v) return;
    if (this.native) {
      try {
        v.frameProcessor.pause(() => {});
      } catch {}
      await v.model?.release?.();
      return;
    }
    await v.destroy();
  }

  /** Forget everything (also a start that is still in flight) so the next start is fresh.
   * The start in flight is cancelled, not raced: the next start waits for it to unwind.
   * Native mic: the model is kept (it is only arithmetic; rebuilding it on every reset
   * cost seconds and ran two model builds at once); the native capture is released. */
  async reset() {
    this._gate?.cancel();
    this._builder?.dropIfOlder(25000); // a build hung that long is not waited for again
    this.running = false;
    this._stopNative();
    const v = this.vad;
    try {
      this.stream?.getTracks().forEach((t) => t.stop());
    } catch {}
    if (v && this.native) {
      try {
        v.frameProcessor.pause(() => {}); // drop a half-heard utterance
      } catch {}
      this.seg = null;
      return;
    }
    this.vad = null;
    if (v) await Promise.race([this._destroyVad(v).catch(() => {}), new Promise((r) => setTimeout(r, 1500))]);
  }

  /** Forget a half-heard utterance the page has already kept (a cut-off recording): its end
   * must not come later as a new utterance. The mic keeps running. */
  dropUtterance() {
    try {
      this.vad?.frameProcessor?.reset?.();
    } catch {}
  }

  /** Change how long a pause has to be before the utterance is sent (ms). */
  setRedemption(ms) {
    this.redemptionMs = ms;
    if (this.vad) this.vad.setOptions({ redemptionMs: ms });
  }

  get positiveThreshold() {
    return this.strict ? Math.max(this.playbackThreshold, this.threshold) : this.threshold;
  }

  /** Make the detector stricter (eg while TTS is playing, to reduce self-triggering). */
  /** Settings: speech sensitivity (positive threshold) and minimum voiced time. */
  setSensitivity(threshold, minSpeechMs) {
    if (threshold != null) this.threshold = threshold;
    if (minSpeechMs != null) this.minSpeechMs = minSpeechMs;
    if (this.vad) this.vad.setOptions({ minSpeechMs: this.minSpeechMs });
    this.setStrict(this.strict);
  }

  setStrict(strict) {
    this.strict = strict;
    if (!this.vad) return;
    this.vad.setOptions(
      strict
        ? { positiveSpeechThreshold: Math.max(this.playbackThreshold, this.threshold), negativeSpeechThreshold: 0.6 }
        : { positiveSpeechThreshold: this.threshold, negativeSpeechThreshold: Math.max(0.2, this.threshold - 0.25) }
    );
  }

  async pause() {
    this.running = false;
    if (this._nativeOn || (this.native && this.vad)) {
      try {
        this.vad?.frameProcessor.pause(this.vad.handleFrameProcessorEvent);
      } catch {}
      this._stopNative();
      return;
    }
    if (this.vad) await this.vad.pause();
  }

  async destroy() {
    this.running = false;
    this._stopNative();
    if (this.vad) await this._destroyVad(this.vad);
    this.vad = null;
  }
}

/** Raw capture between start() and stop(); stop() resolves to 16 kHz mono Float32 PCM. */
export class PushToTalkRecorder {
  constructor() {
    this.stream = null;
    this.ctx = null;
    this.node = null;
    this.source = null;
    this.chunks = [];
    this.recording = false;
  }

  get native() {
    return nativeAudioAvailable();
  }

  async _ensure() {
    if (this.native) {
      // iPhone app: the native mic's 16 kHz frames (shared with the detector).
      if (!this._unFrames) {
        await nativeMic.acquire("hold");
        this._unFrames = nativeMic.onFrames((f) => {
          if (!this.recording) return;
          this.chunks.push(f);
          this.onLevel?.(f);
        });
      }
      return;
    }
    if (!this.stream || !this.stream.active) {
      this.stream = await navigator.mediaDevices.getUserMedia(micConstraints());
    }
    if (!this.ctx || this.ctx.state === "closed") {
      this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      this.source = this.ctx.createMediaStreamSource(this.stream);
      // ScriptProcessorNode is deprecated but universal and fine for short PTT clips.
      this.node = this.ctx.createScriptProcessor(4096, 1, 1);
      this.node.onaudioprocess = (e) => {
        if (!this.recording) return;
        const data = new Float32Array(e.inputBuffer.getChannelData(0));
        this.chunks.push(data);
        this.onLevel?.(data); // live level meter
      };
      this.source.connect(this.node);
      // Route through a muted gain so the processor runs without echoing the mic.
      const mute = this.ctx.createGain();
      mute.gain.value = 0;
      this.node.connect(mute);
      mute.connect(this.ctx.destination);
    }
    if (this.ctx.state === "suspended") {
      // resume() can stay pending without a user gesture; never block recording on it.
      await Promise.race([this.ctx.resume().catch(() => {}), new Promise((r) => setTimeout(r, 1000))]);
    }
  }

  async start() {
    await this._ensure();
    this.chunks = [];
    this.recording = true;
  }

  /** Audio so far (16 kHz) without stopping, for live partial transcripts. */
  get rate() {
    return this.native ? 16000 : this.ctx?.sampleRate || 16000;
  }

  peek() {
    if (!this.recording || (!this.ctx && !this._unFrames)) return new Float32Array(0);
    const total = this.chunks.reduce((n, c) => n + c.length, 0);
    const pcm = new Float32Array(total);
    let off = 0;
    for (const c of this.chunks) {
      pcm.set(c, off);
      off += c.length;
    }
    return resampleLinear(pcm, this.rate, 16000);
  }

  async stop() {
    if (!this.recording) return new Float32Array(0);
    // Give the processor one more buffer so the tail of the word is kept (the native mic
    // delivers about 100 ms at a time).
    await new Promise((r) => setTimeout(r, this._unFrames ? 230 : 150));
    this.recording = false;
    const total = this.chunks.reduce((n, c) => n + c.length, 0);
    const pcm = new Float32Array(total);
    let off = 0;
    for (const c of this.chunks) {
      pcm.set(c, off);
      off += c.length;
    }
    this.chunks = [];
    return resampleLinear(pcm, this.rate, 16000);
  }

  /** Release the microphone. */
  async release() {
    this.recording = false;
    if (this._unFrames) {
      this._unFrames();
      this._unFrames = null;
      nativeMic.release("hold");
    }
    try {
      this.source?.disconnect();
      this.node?.disconnect();
    } catch {}
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    if (this.ctx && this.ctx.state !== "closed") await this.ctx.close();
    this.ctx = null;
  }
}
