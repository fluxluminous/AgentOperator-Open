// audio.js: WAV encoding, resampling, and an ordered TTS playback queue.
// No DOM access at module top level, so the pure helpers can be tested in node.

/**
 * Encode mono Float32 PCM (-1..1) as a 16-bit PCM WAV file.
 * @param {Float32Array} samples
 * @param {number} sampleRate
 * @returns {ArrayBuffer}
 */
export function encodeWav(samples, sampleRate = 16000) {
  const numChannels = 1;
  const bytesPerSample = 2;
  const blockAlign = numChannels * bytesPerSample;
  const dataSize = samples.length * bytesPerSample;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);
  const writeStr = (offset, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + dataSize, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true); // fmt chunk size
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, numChannels, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true); // byte rate
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, bytesPerSample * 8, true);
  writeStr(36, "data");
  view.setUint32(40, dataSize, true);
  let offset = 44;
  for (let i = 0; i < samples.length; i++, offset += 2) {
    let s = samples[i];
    if (!(s === s)) s = 0; // NaN guard
    s = Math.max(-1, Math.min(1, s));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buffer;
}

/**
 * Linear-interpolation resampler (good enough for speech going to STT).
 * @param {Float32Array} input
 * @param {number} fromRate
 * @param {number} toRate
 * @returns {Float32Array}
 */
export function resampleLinear(input, fromRate, toRate) {
  if (fromRate === toRate) return input;
  const ratio = fromRate / toRate;
  const outLen = Math.max(0, Math.floor(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const i1 = Math.min(i0 + 1, input.length - 1);
    const frac = pos - i0;
    out[i] = input[i0] * (1 - frac) + input[i1] * frac;
  }
  return out;
}

/** Wrap Float32 PCM into a WAV Blob (16 kHz mono by default). */
export function wavBlob(samples, sampleRate = 16000) {
  return new Blob([encodeWav(samples, sampleRate)], { type: "audio/wav" });
}

// The time a clip at the head of the queue may take to arrive (2026-11-12, the owner)
// the Mac
// was overloaded and each clip took 7 to 60 s). slowMs: past it the wait is reported (onSlow
// "slow"). retryMs: ask once more alongside the first ask (a stalled request is rescued; the
// bridge joins a second ask for the same words to the synthesis already running, so the slow
// Mac gets no extra work). skipMs: give up on the clip (both asks aborted), the sentence stays
// unheard and the next one plays. Time paused by him does not count.
export const CLIP_BUDGET = { slowMs: 3000, retryMs: 8000, skipMs: 16000 };
// After this many clips in a row given up as slow, the rest of what is queued is dropped
// unheard too (the replies stay outlined to replay), so a Mac that has stopped making audio
// costs one or two waits, not one per sentence.
export const SLOW_SKIPS_DROP_REST = 2;

/** The reason a waiter is aborted when its clip is given up as stalled (see ttsCached). */
export function stalledReason() {
  const e = new Error("speech stalled");
  e.name = "AbortError";
  e.stalled = true;
  return e;
}

/**
 * Ordered playback queue. Each item is fetched (TTS) as soon as it is within the
 * prefetch window, and played strictly in enqueue order.
 *
 * fetchAudio(text, opts, signal, how) must resolve to a Blob of playable audio; how is
 * {again: true} for the budget's second ask of a clip still being made.
 */
export class SpeechQueue {
  constructor({ fetchAudio, prefetch = 2, prefetchChars = Infinity, onChange = () => {}, onError = () => {}, onPlay = () => {}, onDone = () => {}, onStall = () => {}, onSlow = () => {}, budget = CLIP_BUDGET, tickMs = 250, shouldPlay = () => true, skipEarly = null, gate = null, createAudio = () => new Audio(), rateFor = null, onEvent = null, pathNow = null }) {
    // The spoken log (spokenlog.js; the owner, Dec 10): (stage, item, extra) for every item, as it is
    // queued, starts to sound and ends (finished, cut, dropped). pathNow(): the code path that is
    // calling right now (heardagain.js speakPath), asked at a flush or a skip, whose caller is
    // the reason a clip was cut. Both optional; never allowed to break playback.
    this.onEvent = onEvent;
    this.pathNow = pathNow;
    this.enqueued = 0; // items queued so far (speak() tells "queued" from "refused" by it)
    // (item) => true when shouldPlay is sure to refuse it (a pure check, no side effects): it is
    // never synthesized and never waited for. Dec 6, 3:58 PM (OperatorLab, Lightning round): 30
    // sentences of two older kept replies were each made on the phone, then refused by the forward
    // gate as they came up, 12.5 s of silence after the name before the reply he came for.
    this.skipEarly = skipEarly;
    this.skippedEarly = 0; // count, for the arrival-gap log
    this.budget = budget; // CLIP_BUDGET, or null for no time limit
    this.tickMs = tickMs;
    this.onSlow = onSlow; // (item, stage "slow" | "retry" | "skip" | "drop", ms)
    this._slowSkips = 0;
    // True from a clip's retry (retryMs) or a clip given up until a clip arrives or the queue
    // stops: the pill says "Speech is slow", not "Getting audio" (app.js computeState).
    this.slow = false;
    // (item) => playback rate for that clip, set with its src (clips made at different speeds
    // each start at their own rate, not the previous clip's until onPlay). null: this.rate.
    this.rateFor = rateFor;
    this.createAudio = createAudio; // the iPhone app passes native-engine.js makeAudio (native playback)
    this.shouldPlay = shouldPlay; // (item): checked at the moment of playback; false drops the item unheard
    // (item) => Promise<boolean>: the speech owner (speechowner.js), asked right before each clip
    // sounds; it may wait while another voice speaks. false drops the item unheard.
    this.gate = gate;
    this.onStall = onStall; // (item, ms): play() has not started the clip after a while
    this.onPlay = onPlay; // called as each clip actually starts playing
    // onDone(item, heard): once per item; heard is true only if it played to the end
    // (false when flushed, barged in on, or it failed to fetch or play).
    this.onDone = onDone;
    this.history = []; // items that started playing, newest last (for "previous sentence")
    this.paused = false;
    this.fetchAudio = fetchAudio;
    this.prefetch = prefetch; // how many items ahead of the playing one to fetch
    this.prefetchChars = prefetchChars; // past the first two, only while the words fetched ahead stay under this
    this.onChange = onChange;
    this.onError = onError;
    this.items = []; // {text, opts, meta, promise, controller, blob}
    this.playing = null; // current item (from its fetch on: it may not be sounding yet)
    this.started = null; // the item whose play() went through (cleared when it finishes)
    this.audio = null; // HTMLAudioElement, created lazily
    this.generation = 0;
    this._pumping = false;
  }

  get isActive() {
    return this.playing !== null || this.items.length > 0;
  }

  /** True only while a clip is really sounding: play() went through for the clip the queue is
   * on, the element is not paused or ended, and (HybridAudio) its backend can sound. Busy is
   * not sounding: a clip being fetched, retried, waiting on play(), paused by the lock screen,
   * paused by the system under us, or on a native engine that is down (2026-11-10: the pill
   * said "speaking" for all of these). */
  get audible() {
    const a = this.audio;
    if (!a || !this.playing || this.started !== this.playing || this.paused) return false;
    if (a.paused || a.ended) return false;
    return a.audible !== false;
  }

  _audioEl() {
    if (!this.audio) {
      this.audio = this.createAudio();
      this.audio.preload = "auto";
    }
    return this.audio;
  }

  /** Call from a user gesture once so mobile browsers allow later playback. */
  unlock() {
    // Never while a clip plays or waits to start: the silent clip replaces its src and the
    // reply is cut and marked unheard (2026-11-09: back from another app, the mic resume
    // ran startHandsFree -> unlockAudio while the pending reply was starting). An element
    // that is playing is unlocked already.
    if (this.playing) return;
    const a = this._audioEl();
    // A tiny silent WAV.
    const url = URL.createObjectURL(wavBlob(new Float32Array(160), 16000));
    a.src = url;
    // Never speech: the iPhone app's player (native-engine.js) does not play it natively, so it
    // never asks the speech floor or counts as playback.
    a.unlockClip = true;
    a.play().catch(() => {}).finally(() => setTimeout(() => URL.revokeObjectURL(url), 1000));
  }

  enqueue(text, opts = {}, meta = {}) {
    if (!text || !text.trim()) return;
    const item = { text, opts, meta, promise: null, controller: null, queuedAt: Date.now() }; // queuedAt: the Lightning round's entering sound holds only words queued after it (roundsound.js roundSoundGapMs)
    this.items.push(item);
    this.enqueued++;
    this._ev("queued", item);
    this._fillPrefetch();
    this.onChange();
    this._pump();
  }

  /** New settings for the clips not fetched yet (a speed change): nothing is asked again or
   * thrown away; the ones fetched already keep theirs. */
  restyleUnfetched(opts, match = () => true) {
    for (const item of this.items) {
      if (item === this.playing || item.promise || !match(item)) continue;
      item.opts = { ...item.opts, ...opts };
    }
  }

  /** Re-synthesize the clips still waiting with new voice settings (the one playing keeps going). */
  refreshUpcoming(opts, match = () => true) {
    for (const item of this.items) {
      if (item === this.playing || !match(item)) continue;
      item.controller?.abort();
      item.opts = { ...item.opts, ...opts };
      item.promise = null;
      item.controller = null;
    }
    this._fillPrefetch();
  }

  _fillPrefetch() {
    // Until a clip of this run sounds (a fresh start, a scrub, a replay), only the first is
    // synthesized: the voice service works one request at a time and finishes even the ones
    // given up on, so a second clip asked for now only delays the next restart. The rest are
    // fetched while it plays. A reply that starts after the queue went quiet is a fresh start
    // too (_pump clears _warm when the queue runs dry): the phone voice makes clips side by side,
    // so its next sentences asked at once took two to three times longer to make the first one
    // (client.log 2026-11-26 to 28: median first audio 1.1 s alone, 3.4 s shared, on a slow day).
    const want = this._warm ? this.prefetch : 1;
    let chars = 0;
    for (let i = 0, k = 0; i < this.items.length && k < want; i++) {
      const item = this.items[i];
      if (this._doomed(item)) continue; // refused when its turn comes: never made, not counted
      k++;
      // Past the first two, ahead only within a small budget of words (prefetchChars): a reply's
      // next sentences are already on the phone when the link drops (2026-11-13), without
      // making the Mac's one-at-a-time voice service work far ahead of a scrub.
      chars += String(item.text || "").length;
      if (k > 2 && chars > this.prefetchChars) break;
      if (!item.promise) {
        item.controller = new AbortController();
        item.askedAt = performance.now(); // phonetts.js clipSounded: asked to audible
        // The first clip of a run: nothing was sounding before it. (Not the next sentence asked
        // while the first starts: its wait includes the first one playing.)
        item.cold = !this.playing && k === 1;
        item.promise = this.fetchAudio(item.text, item.opts, item.controller.signal, undefined, item);
        item.promise.catch(() => {}); // handled when played
      }
    }
  }

  /** Will shouldPlay refuse this item (skipEarly)? Never for one it already allowed. */
  _doomed(item) {
    if (!this.skipEarly || !item || item.notDoomed) return false;
    try {
      return this.skipEarly(item) === true;
    } catch {
      return false;
    }
  }

  async _pump() {
    if (this._pumping) return;
    this._pumping = true;
    const gen = this.generation;
    try {
      while (this.items.length && gen === this.generation) {
        const item = this.items[0];
        if (this._doomed(item)) {
          // Refused before its clip is made: shouldPlay is asked now (it logs why), not after a
          // synthesis nobody will hear. Should it allow it after all, it goes on as usual.
          let ok = true;
          try {
            ok = this.shouldPlay(item) !== false;
          } catch {}
          if (!ok) {
            item.controller?.abort();
            this.items.shift();
            this.skippedEarly++;
            item.endWhy ||= "refused-early";
            this._done(item, false);
            continue;
          }
          item.notDoomed = true;
        }
        this._fillPrefetch();
        this.playing = item;
        this.onChange();
        let blob;
        try {
          blob = await this._awaitClip(item, gen);
        } catch (err) {
          if (gen !== this.generation) break;
          // Its audio never came (a failed or stalled fetch): onDone can tell it from a sentence
          // he stopped or skipped (app.js keeps these to resume when the link comes back).
          item.failed = true;
          item.endWhy ||= err?.code === "ESLOW" ? "slow" : err?.name === "AbortError" ? "aborted" : "no-audio";
          if (err?.name !== "AbortError") this.onError(err, item);
          this.items.shift();
          this._done(item, false);
          if (err?.code === "ESLOW" && ++this._slowSkips >= SLOW_SKIPS_DROP_REST) this._dropRest(item);
          continue;
        }
        this._slowSkips = 0;
        this._setSlow(false);
        if (gen !== this.generation) break;
        let ok = true;
        try {
          ok = this.shouldPlay(item) !== false;
        } catch {}
        if (!ok) {
          this.items.shift();
          item.endWhy ||= "refused-at-play";
          this._done(item, false);
          continue;
        }
        if (this.gate) {
          // One voice on the device: the floor first (it may wait for another voice to end).
          let allowed = false;
          try {
            allowed = (await this.gate(item)) !== false;
          } catch {}
          if (gen !== this.generation) break;
          if (!allowed) {
            this.items.shift();
            item.endWhy ||= "no-floor";
            this._done(item, false);
            continue;
          }
        }
        this.items.shift();
        this._fillPrefetch(); // start the next fetch while this one plays
        const heard = await this._playBlob(blob, gen, item);
        this._done(item, heard && gen === this.generation);
      }
    } finally {
      // After a flush, a newer pump may already own the queue; leave its state alone.
      if (gen === this.generation) {
        this.playing = null;
        this._pumping = false;
        this.slow = false;
        this._warm = false; // ran dry: the next reply is a fresh start (_fillPrefetch)
      }
      this.onChange();
    }
  }

  /** The head clip's audio, within this.budget (CLIP_BUDGET): at retryMs a second ask runs
   * alongside the first (whichever lands first plays), at skipMs both are aborted and this
   * rejects with code ESLOW. Paused time does not count. Never waits forever. */
  _awaitClip(item, gen) {
    const b = this.budget;
    if (!b || !item.promise) return item.promise;
    return new Promise((resolve, reject) => {
      let settled = false;
      let waited = 0;
      let last = Date.now();
      let stage = 0;
      const asks = [{ promise: item.promise, controller: item.controller }];
      const end = (fn, v) => {
        if (settled) return;
        settled = true;
        clearInterval(tick);
        fn(v);
      };
      const watch = (ask) =>
        ask.promise.then(
          (blob) => {
            if (settled) return;
            // The other ask is not needed: stop waiting on it (its audio is kept by the cache).
            for (const o of asks) if (o !== ask) o.controller?.abort();
            item.promise = ask.promise;
            item.controller = ask.controller;
            end(resolve, blob);
          },
          (err) => {
            if (settled) return;
            ask.failed = err;
            // A failure of one ask waits for the other; both failed (or no second yet): fail.
            if (asks.every((o) => o.failed)) end(reject, err);
          },
        );
      watch(asks[0]);
      const tick = setInterval(() => {
        if (settled) return;
        if (gen !== this.generation) {
          const e = new Error("flushed");
          e.name = "AbortError";
          return end(reject, e);
        }
        const now = Date.now();
        if (!this.paused) waited += now - last;
        last = now;
        if (stage === 0 && waited >= b.slowMs) {
          stage = 1;
          this.onSlow(item, "slow", waited);
        }
        if (stage === 1 && waited >= b.retryMs) {
          stage = 2;
          this.onSlow(item, "retry", waited);
          this._setSlow(true);
          const controller = new AbortController();
          const ask = { controller, promise: this.fetchAudio(item.text, item.opts, controller.signal, { again: true }, item) };
          ask.promise.catch(() => {});
          asks.push(ask);
          watch(ask);
        }
        if (stage === 2 && waited >= b.skipMs) {
          stage = 3;
          this.onSlow(item, "skip", waited);
          for (const o of asks) o.controller?.abort(stalledReason());
          const e = new Error("speech is slow on the Mac");
          e.code = "ESLOW";
          e.name = "TimeoutError";
          end(reject, e);
        }
      }, this.tickMs);
    });
  }

  _setSlow(on) {
    if (this.slow === on) return;
    this.slow = on;
    this.onChange();
  }

  /** Clips in a row given up as slow: the rest queued now is dropped unheard (aborted). */
  _dropRest(after) {
    this._slowSkips = 0;
    const rest = this.items.splice(0);
    if (!rest.length) return;
    this.onSlow(after, "drop", rest.length);
    for (const it of rest) {
      it.controller?.abort(stalledReason());
      it.failed = true; // given up with the slow one, never tried: its audio did not come either
      it.endWhy ||= "slow-rest";
      this._done(it, false);
    }
    this.onChange();
  }

  _done(item, heard) {
    if (item._doneReported) return;
    item._doneReported = true;
    // finished: heard to its end; cut: it sounded and stopped early; dropped: it never sounded.
    this._ev(heard ? "finished" : item.sounded ? "cut" : "dropped", item, heard ? null : { why: item.endWhy || null, path: item.endPath || null });
    try {
      this.onDone(item, heard);
    } catch {}
  }

  /** One spoken-log event; never breaks playback. */
  _ev(stage, item, extra = null) {
    if (!this.onEvent || !item) return;
    try {
      this.onEvent(stage, item, extra || {});
    } catch {}
  }

  /** The items ending now were ended by this caller (a flush or a skip): why, and the code path
   * (asked once, only when there is something to mark). */
  _mark(items, why, explicit) {
    const todo = items.filter((it) => it && !it._doneReported && !it.endWhy);
    if (!todo.length) return;
    let path = null;
    if (this.pathNow) {
      try {
        path = this.pathNow();
      } catch {}
    }
    for (const it of todo) {
      it.endWhy = explicit ? `${why}:${explicit}` : why;
      if (path) it.endPath = path;
    }
  }

  _playBlob(blob, gen, item = null) {
    return new Promise((resolve) => {
      const a = this._audioEl();
      const url = URL.createObjectURL(blob);
      let done = false;
      const token = {};
      a._fvOwner = token;
      this._finishCurrent = (natural) => finish(natural);
      const finish = (natural = false) => {
        if (done) return;
        done = true;
        if (item) {
          // How far it got (the spoken log's seconds played), and its length when known.
          try {
            item.playedSec = Math.round((Number(a.currentTime) || 0) * 10) / 10;
            if (Number.isFinite(a.duration)) item.durSec = Math.round(a.duration * 10) / 10;
          } catch {}
        }
        if (a._fvOwner === token) a.onended = a.onerror = null;
        if (this.started === item) this.started = null;
        clearInterval(guard);
        if (this._pendingStart === begin) this._pendingStart = null; // skipped or flushed before it began
        URL.revokeObjectURL(url);
        resolve(natural);
      };
      // Resolve early if flushed.
      const guard = setInterval(() => {
        if (gen !== this.generation) finish();
      }, 50);
      a.onended = () => finish(true);
      a.onerror = () => {
        if (gen === this.generation) this.onError(new Error("audio playback failed"), null);
        if (item) item.endWhy ||= "play-error";
        finish();
      };
      a.src = url;
      if (item && this.rateFor) {
        const r = Number(this.rateFor(item));
        if (Number.isFinite(r) && r > 0) this.rate = r;
      }
      if (this.rate && (this.rate !== 1 || a.defaultPlaybackRate !== 1)) {
        a.preservesPitch = a.webkitPreservesPitch = true;
        a.defaultPlaybackRate = a.playbackRate = this.rate; // a new src resets the rate
      }
      if (item) {
        this.history.push(item);
        if (this.history.length > 30) this.history.shift();
      }
      let started = false;
      let stall = null;
      const begin = () => {
        this._pendingStart = null;
        const t0 = Date.now();
        stall = setInterval(() => {
          if (started || done || gen !== this.generation) return clearInterval(stall);
          this.onStall(item, Date.now() - t0); // every 5 s while play() hangs
        }, 5000);
        a.play().then(() => {
          started = true;
          if (gen === this.generation) {
            if (!done) this.started = item;
            if (item && !done) {
              item.sounded = true;
              this._ev("started", item);
            }
            if (!this._warm) {
              this._warm = true;
              this._fillPrefetch();
            }
            this.onPlay(item);
          }
        }).catch((err) => {
          started = true;
          // AbortError just means a flush or new src interrupted this clip.
          if (err?.name !== "AbortError" && gen === this.generation) this.onError(err, null);
          if (item) item.endWhy ||= err?.name === "AbortError" ? "play-aborted" : "play-failed";
          finish();
        });
      };
      // Paused (the transport's Pause, the lock screen) between two clips: the next one is
      // loaded and waits at its start until resume(), so a pause holds across sentences.
      if (this.paused && gen === this.generation) this._pendingStart = begin;
      else begin();
    });
  }

  /** Playback speed for the clip playing and the ones after it (pitch kept). */
  setRate(r) {
    this.rate = r;
    const a = this.audio;
    if (!a) return;
    a.preservesPitch = a.webkitPreservesPitch = true;
    a.defaultPlaybackRate = r;
    a.playbackRate = r;
  }

  /** Pause where it is (the transport, the lock screen, a scrub): the clip playing holds its
   * position, and a clip that comes up meanwhile waits at its start until resume(). */
  pause() {
    if (!this.playing) return;
    this.paused = true;
    if (this.audio && !this._pendingStart) this.audio.pause();
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    const start = this._pendingStart;
    if (start) return void start();
    if (this.audio && this.playing) this.audio.play().catch(() => {});
  }

  /** Skip the clip that is playing (it counts as not heard); the next one starts. why: for the
   * spoken log (the caller's code path is noted too). */
  skip(why = null) {
    if (this.playing && this._finishCurrent) {
      this._mark([this.playing], "skip", why);
      try {
        this.audio.pause();
      } catch {}
      this._finishCurrent(false);
    }
  }

  /** Play the previous sentence again, then the current one, then the rest. */
  replayPrevious() {
    const cur = this.playing;
    const i = cur ? this.history.lastIndexOf(cur) : this.history.length;
    const prev = this.history[i - 1];
    if (!prev) return false;
    // His press (pressed): never held back as playback going backwards (forwardgate.js).
    const copy = (it) => ({ text: it.text, opts: it.opts, meta: { ...it.meta, pressed: true }, promise: null, controller: null });
    const again = [copy(prev), ...(cur ? [copy(cur)] : [])];
    this.items.unshift(...again);
    for (const it of again) this._ev("queued", it, { why: "previous" });
    if (cur) this.skip("previous");
    else this._pump();
    this._fillPrefetch();
    return true;
  }

  /** Copies of the clip playing and everything queued after it, to play again later. */
  snapshot() {
    const copy = (it) => ({ text: it.text, opts: it.opts, meta: { ...it.meta } });
    const rest = this.items.filter((it) => it !== this.playing);
    return [...(this.playing ? [this.playing] : []), ...rest].map(copy);
  }

  /** Drop what waits behind the clip playing, except what keep(item) keeps: copies of the dropped
   * ones come back, to play again later (namefirst.js: an arrival name plays on under a talk press,
   * the reply after it waits for the talk's outcome). The clip playing is never touched. */
  dropQueued(keep = () => false, why = null) {
    const out = this.items.filter((it) => it !== this.playing && !keep(it));
    if (!out.length) return [];
    this._mark(out, "flush", why);
    this.items = this.items.filter((it) => !out.includes(it));
    for (const it of out) {
      it.controller?.abort();
      this._done(it, false);
    }
    this.onChange();
    return out.map((it) => ({ text: it.text, opts: it.opts, meta: { ...it.meta } }));
  }

  /** Stop playback immediately and drop everything queued. why: for the spoken log (the
   * caller's code path is noted too). */
  flush(why = null) {
    this._mark([this.playing, ...this.items], "flush", why);
    if (this.playing?.sounded && this.audio) {
      // How far it got, before the element is reset below (the spoken log's seconds played).
      try {
        this.playing.playedSec = Math.round((Number(this.audio.currentTime) || 0) * 10) / 10;
        if (Number.isFinite(this.audio.duration)) this.playing.durSec = Math.round(this.audio.duration * 10) / 10;
      } catch {}
    }
    this.generation++;
    this._warm = false;
    this._slowSkips = 0;
    this.slow = false;
    this.paused = false; // a new playback starts playing
    this._pendingStart = null;
    if (this.playing) this._done(this.playing, false);
    for (const item of this.items) {
      item.controller?.abort();
      this._done(item, false);
    }
    this.items = [];
    this.playing = null;
    this.started = null;
    if (this.audio) {
      try {
        this.audio.onended = this.audio.onerror = null;
        this.audio._fvOwner = null;
        this.audio.pause();
        this.audio.removeAttribute("src");
        this.audio.load();
      } catch {}
    }
    this._pumping = false;
    this.onChange();
  }
}
