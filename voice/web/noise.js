// noise.js: is a hands-free utterance noise rather than the owner talking? (pure, node tested)

// What speech-to-text tends to produce from noise or silence, as whole utterances.
const HALLUCINATIONS = [
  "thank you", "thank you so much", "thanks for watching", "thank you for watching", "please subscribe",
  "subscribe", "you", "bye", "uh", "um", "hmm", "mm", "mhm", "huh", "oh", "ah", "music", "applause",
  "laughter", "noise", "silence", "the end", "so",
];

function clean(t) {
  return String(t || "").toLowerCase().replace(/[\[\]()*.,!?'"’]/g, " ").replace(/\s+/g, " ").trim();
}

// All the loudness-gate thresholds, in one place. Tune from the kept samples
// (voice/uploads/samples/*.json: stats.floorDb, stats.speechDb, stats.marginDb).
export const NOISE_CONFIG = {
  floorWindowMs: 10_000, // the floor follows the last 10 s of non-speech frames
  floorMinMs: 1500, // no gate until this much non-speech has been heard
  floorPercentile: 0.5, // median of the window: a slammed door does not move it much
  speechProbMax: 0.3, // a frame counts as background only below this speech probability
  shortMarginDb: 18, // a one-word utterance under shortMs of speech needs this much more margin
  shortMs: 500,
  minHoldRmsDb: -55, // a hold recorded below this (dBFS) is silence, not speech: not transcribed
  minMarginDb: 10, // speech must average this far above the floor (hands-free only)
  // Speech bandpass on the capture stream feeding the detector, the noise floor and (hands-free)
  // the audio sent for transcription: second-order high-pass and low-pass. Set enabled:false to bypass.
  bandpass: { enabled: true, highpassHz: 100, lowpassHz: 4000 },
  speechProbMin: 0.5, // frames at or above this count toward the speech level
};

const dbOf = (power) => (power > 1e-12 ? Math.round(10 * Math.log10(power) * 10) / 10 : -120);

/** Slow-moving estimate of the background level (dBFS), from non-speech frames. */
export class NoiseFloor {
  constructor(cfg = NOISE_CONFIG) {
    this.cfg = cfg;
    this.items = []; // [t ms, frame ms, power]
  }

  /** A non-speech frame: Float32Array samples (or a precomputed mean power) at time t (ms). */
  addFrame(frame, t, frameMs = 32) {
    let power = frame;
    if (typeof frame !== "number") {
      let sum = 0;
      for (let i = 0; i < frame.length; i++) sum += frame[i] * frame[i];
      power = sum / (frame.length || 1);
    }
    this.items.push([t, frameMs, power]);
    const cut = t - this.cfg.floorWindowMs;
    while (this.items.length && this.items[0][0] < cut) this.items.shift();
  }

  /** dBFS of the background, or null until enough non-speech has been heard. */
  floorDb() {
    const ms = this.items.reduce((a, x) => a + x[1], 0);
    if (ms < this.cfg.floorMinMs) return null;
    const p = this.items.map((x) => x[2]).sort((a, b) => a - b);
    return dbOf(p[Math.min(p.length - 1, Math.floor(p.length * this.cfg.floorPercentile))]);
  }
}

/** Mean-power level (dBFS) of an utterance's speech frames: {sum, n} -> dB or null. */
export function speechLevelDb(acc) {
  return acc && acc.n ? dbOf(acc.sum / acc.n) : null;
}

/**
 * {noise: bool, why} for a transcript and the detector's stats {speechMs, meanProb,
 * nearPlayback}. Short (3 words or fewer; the car that sent "Not a huge" made 3) and
 * not clearly speech, or a known hallucination: noise. Also noise: a segment that began
 * while a reply was playing (or just after), weak, with more words than its voiced time
 * allows (over 5 per second; people manage about 3). Sample, 2026-11-08 22:20: with the
 * phone locked and a reply playing, [the owner's words, omitted] from 832 ms
 * voiced at mean 0.77 (7 words a second); the owner had said nothing, and it barged in on
 * the reply.
 */
export function judgeUtterance(text, stats = {}, { minMean = 0.8, minSpeechMs = 450, maxWordsPerSec = 5, minMarginDb = NOISE_CONFIG.minMarginDb } = {}) {
  const nWords = clean(text).split(" ").filter(Boolean).length;
  if (nWords === 1 && (stats.speechMs ?? 1e9) < NOISE_CONFIG.shortMs && stats.marginDb != null && stats.marginDb < NOISE_CONFIG.shortMarginDb) {
    return { noise: true, why: `one brief word needs ${NOISE_CONFIG.shortMarginDb} dB above the floor (margin ${stats.marginDb} dB, ${stats.speechMs} ms)` };
  }
  const c = clean(text);
  if (!c) return { noise: true, why: "empty" };
  // Steady background (a white-noise machine, road noise): speech has to stand out from it.
  if (stats.marginDb != null && stats.marginDb < minMarginDb) {
    return { noise: true, why: `under ${minMarginDb} dB above the noise floor (margin ${stats.marginDb} dB, speech ${stats.speechDb}, floor ${stats.floorDb})` };
  }
  if (HALLUCINATIONS.includes(c)) return { noise: true, why: "hallucination" };
  const words = c.split(" ").length;
  const weak = (stats.meanProb ?? 1) < minMean || (stats.speechMs ?? 1e9) < minSpeechMs;
  if (words <= 3 && weak) return { noise: true, why: `short and weak (${words} words, mean ${stats.meanProb}, ${stats.speechMs} ms)` };
  // Near playback, every false trigger so far (6 samples, 2026-11-08) was under 0.8 mean
  // and 0.9 s voiced, or under 0.6 mean ([the owner's words, omitted],
  // 1.5 s at 0.50); every real remark there was 0.98 mean or seconds long at 0.8.
  if (stats.nearPlayback && (stats.meanProb ?? 1) < 0.6) {
    return { noise: true, why: `barely speech near playback (${words} words, mean ${stats.meanProb}, ${stats.speechMs} ms)` };
  }
  if (stats.nearPlayback && (stats.meanProb ?? 1) < minMean && (stats.speechMs ?? 1e9) < 1200) {
    return { noise: true, why: `weak and brief near playback (${words} words, mean ${stats.meanProb}, ${stats.speechMs} ms)` };
  }
  const rate = stats.speechMs ? words / (stats.speechMs / 1000) : 0;
  if (stats.nearPlayback && weak && rate > maxWordsPerSec) {
    return { noise: true, why: `too many words for the voiced time near playback (${words} words in ${stats.speechMs} ms, mean ${stats.meanProb})` };
  }
  return { noise: false };
}

/** Second-order filter (RBJ cookbook, Butterworth Q), state kept across calls. */
class Biquad {
  constructor(type, hz, rate) {
    const w = (2 * Math.PI * hz) / rate;
    const cos = Math.cos(w);
    const alpha = Math.sin(w) / (2 * Math.SQRT1_2);
    const a0 = 1 + alpha;
    const b = type === "highpass" ? [(1 + cos) / 2, -(1 + cos), (1 + cos) / 2] : [(1 - cos) / 2, 1 - cos, (1 - cos) / 2];
    this.b0 = b[0] / a0;
    this.b1 = b[1] / a0;
    this.b2 = b[2] / a0;
    this.a1 = (-2 * cos) / a0;
    this.a2 = (1 - alpha) / a0;
    this.x1 = this.x2 = this.y1 = this.y2 = 0;
  }

  process(x, out) {
    for (let i = 0; i < x.length; i++) {
      const y = this.b0 * x[i] + this.b1 * this.x1 + this.b2 * this.x2 - this.a1 * this.y1 - this.a2 * this.y2;
      this.x2 = this.x1;
      this.x1 = x[i];
      this.y2 = this.y1;
      this.y1 = y;
      out[i] = y;
    }
    return out;
  }
}

/**
 * The speech bandpass (NOISE_CONFIG.bandpass) on plain samples, for audio that does not go
 * through Web Audio (the iPhone app's native mic): high-pass then low-pass, like the
 * BiquadFilterNodes on the browser path. Returns a new Float32Array.
 */
export class Bandpass {
  constructor(rate = 16000, cfg = NOISE_CONFIG.bandpass) {
    this.enabled = Boolean(cfg?.enabled);
    if (this.enabled) {
      this.hp = new Biquad("highpass", cfg.highpassHz, rate);
      this.lp = new Biquad("lowpass", Math.min(cfg.lowpassHz, rate * 0.45), rate);
    }
  }

  process(x) {
    if (!this.enabled) return x;
    const out = new Float32Array(x.length);
    this.hp.process(x, out);
    return this.lp.process(out, out);
  }
}
