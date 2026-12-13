// loopvolume.js: the volume of the two loops (the thinking sound and the listening sound) and
// their rise in noisy places. Pure (the clock is injected), node tested
// (tests/loopvolume.test.mjs).
//
// The owner, 2026-12-08, about 12:16 AM: [the owner's words, omitted]
//
//
//
// Labels approved the same night
// (about 12:17 AM, "Yes, sounds great."); they live in index.html only.
//
// The slider (setting thinkListenDb, per device like the other sound settings): dB on top of the
// loops' own level (cues.js). 0 is today's loudness exactly; the lowest step is silent; up to
// +12 dB, with the peak still capped by cues.js (no clipping). The short cues are not touched:
// "Volume of every sound" (cuesDb) stays as it is and still moves everything.
//
// The switch (setting thinkListenNoise, per device, off by default): the loops get louder with
// the background level measured while the mic was ALREADY open for his own talk. Nothing here
// opens the mic, holds it, or touches the audio session: it only reads clips that were recorded
// anyway (a hold's clip, a hands-free utterance with its noise floor). So:
//   - a measurement comes at the end of each talk of his; the thinking sound that follows uses
//     it at once, the listening sound from his next talk on (a loop never changes mid-play);
//   - with no talk for a while the rise fades back towards the slider's level (we no longer
//     know the room), half every RELEASE_HALF_MS;
//   - the iPhone's voice processing (call mode) suppresses steady noise and often sends exact
//     zeros between words, so the reading is a lower bound: a quiet room reads as silence, a
//     loud one (road, a crowd) still shows. The numbers below are tuned to that.
// The rise is never below the slider's level (0 dB or more), never above MAX_BOOST_DB, and the
// loop's peak stays under cueplan.js LOUD_PEAK_MAX_DB with the driving and speaker rise counted.

export const LOOP_VOLUME = { minDb: -30, maxDb: 12, step: 1, defaultDb: 0 }; // minDb: silent

/** The slider's value as used: a number from minDb to maxDb (whole dB), else the default. */
export function clampLoopDb(v) {
  if (v === null || v === undefined || v === "") return LOOP_VOLUME.defaultDb;
  const n = Number(v);
  if (!Number.isFinite(n)) return LOOP_VOLUME.defaultDb;
  return Math.round(Math.min(LOOP_VOLUME.maxDb, Math.max(LOOP_VOLUME.minDb, n)));
}

/** The plain factor on both loops' samples for the slider's dB: 1 at 0 (today's level), 0 at
 *  the lowest step (silent). */
export function loopVolumeFactor(db) {
  const d = clampLoopDb(db);
  return d <= LOOP_VOLUME.minDb ? 0 : Math.pow(10, d / 20);
}

/** The slider's value shown beside it ("0 dB", "+3 dB", "-6 dB"; the lowest step "Off"). */
export function loopDbText(db) {
  const d = clampLoopDb(db);
  if (d <= LOOP_VOLUME.minDb) return "Off";
  return `${d > 0 ? "+" : ""}${d} dB`;
}

export const AMBIENT = {
  quietDb: -70, // background at or under this (dBFS, after the phone's voice processing): no rise
  slope: 0.75, // dB of rise per dB of background above quietDb
  maxBoostDb: 15, // the most it ever adds
  attack: 0.5, // a louder reading moves the estimate this share of the way (two talks to settle)
  release: 0.34, // a quieter reading moves it this share (slower down than up: no pumping)
  releaseHalfMs: 10 * 60 * 1000, // no new reading: the rise halves every 10 minutes
  minClipMs: 800, // a clip shorter than this says too little about the background
  percentile: 0.1, // the quietest tenth of a clip's 32 ms frames is the background between words
  frameMs: 32,
};

const dbOf = (power) => (power > 1e-12 ? 10 * Math.log10(power) : -120);
const round1 = (x) => Math.round(x * 10) / 10;

/** The background level (dBFS) of a recorded clip (16 kHz mono Float32Array): the quiet frames
 *  between his words. null when the clip is too short. */
export function clipAmbientDb(pcm, rate = 16000, cfg = AMBIENT) {
  if (!pcm || !pcm.length) return null;
  const n = Math.round((rate * cfg.frameMs) / 1000);
  if ((pcm.length / rate) * 1000 < cfg.minClipMs || n < 1) return null;
  const levels = [];
  for (let i = 0; i + n <= pcm.length; i += n) {
    let sum = 0;
    for (let j = i; j < i + n; j++) sum += pcm[j] * pcm[j];
    levels.push(dbOf(sum / n));
  }
  if (!levels.length) return null;
  levels.sort((a, b) => a - b);
  return round1(levels[Math.min(levels.length - 1, Math.floor(levels.length * cfg.percentile))]);
}

/** The rise in dB for a background estimate (no smoothing, no release): 0 to maxBoostDb. */
export function boostFor(levelDb, cfg = AMBIENT) {
  if (levelDb == null || !Number.isFinite(levelDb)) return 0;
  return Math.max(0, Math.min(cfg.maxBoostDb, (levelDb - cfg.quietDb) * cfg.slope));
}

/** The smoothed background estimate and the rise it gives the loops. */
export class AmbientBoost {
  constructor({ now = () => Date.now(), cfg = AMBIENT } = {}) {
    this.now = now;
    this.cfg = cfg;
    this.estimateDb = null; // the smoothed background, dBFS
    this.at = 0; // when the last reading came
    this.last = null; // the last decision, for the log
  }

  /** A reading taken while the mic was open anyway. source: where it came from ("hold",
   *  "handsfree-floor", ...). Returns the decision {levelDb, source, estimateDb, boostDb}, or
   *  null for no usable reading. */
  measure(levelDb, source = "clip") {
    if (levelDb == null || !Number.isFinite(Number(levelDb))) return null;
    const v = Math.max(-120, Math.min(0, Number(levelDb)));
    const t = this.now();
    if (this.estimateDb == null) this.estimateDb = Math.min(v, this.cfg.quietDb + this.cfg.maxBoostDb / this.cfg.slope / 2); // the first one: halfway at most
    else {
      // The estimate first relaxes towards quiet for the time without readings, then steps.
      this.estimateDb = this._relaxed(t);
      const k = v > this.estimateDb ? this.cfg.attack : this.cfg.release;
      this.estimateDb += k * (v - this.estimateDb);
    }
    this.at = t;
    this.last = { levelDb: round1(v), source, estimateDb: round1(this.estimateDb), boostDb: round1(this.boostDb()) };
    return this.last;
  }

  /** The estimate with the release for the time since the last reading (towards quietDb). */
  _relaxed(t = this.now()) {
    if (this.estimateDb == null) return null;
    const above = this.estimateDb - this.cfg.quietDb;
    if (above <= 0) return this.estimateDb;
    const age = Math.max(0, t - this.at);
    return this.cfg.quietDb + above * Math.pow(0.5, age / this.cfg.releaseHalfMs);
  }

  /** The rise in dB now (0 when nothing was measured yet). */
  boostDb(t = this.now()) {
    return boostFor(this._relaxed(t), this.cfg);
  }

  /** The rise as applied to a loop: whole dB (one baked copy per step), 0 to maxBoostDb. */
  appliedDb(t = this.now()) {
    return Math.round(this.boostDb(t));
  }
}
