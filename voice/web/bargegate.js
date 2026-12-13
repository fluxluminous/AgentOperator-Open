// Barge-in gate: decides whether speech heard WHILE A REPLY PLAYS is a voice worth
// pausing the reply for. Pure, no DOM, so node can test it (web/tests/bargegate.test.mjs).
//
// Evidence (2026-11-09 shop noise, phone client.log 13:30 to 15:09, 9 false pauses that
// ended in barge-resume or an empty clip, against 20+ real barge-ins):
//   false triggers: speech-frame level -57.5 to -64.5 dBFS (clip rms -60 to -68, peak -44
//                   to -48), Silero meanProb 0.63 to 0.86, speechMs 576 to 1824, pitch
//                   autocorrelation 0.56 to 0.81 (machine hum IS periodic), centroid 420 to 830 Hz.
//   real speech:    speech-frame level -26 to -36 dBFS, peak -5 to -15, meanProb 0.74 to 0.98.
// So level separates them by about 25 dB; probability, duration and pitch do not. The
// noise-floor margin is kept as a second check but only when the floor is trustworthy
// (the echo-cancelled mic often reports -120).

/** Defaults. Each can be overridden in localStorage as fleetvoice.vad.<name> (JSON). */
export const BARGE_DEFAULTS = {
  // Positive speech probability while a reply plays (was max(0.8, normal 0.6)).
  playbackThreshold: 0.85,
  // Continuous voiced time before a reply is paused (normal minSpeechMs is 400).
  playbackMinSpeechMs: 450,
  // Mean power of the speech frames, dBFS. Real speech sits near -30, the shop noise near -60.
  minLevelDb: -48,
  // Loudest speech-frame sample, dBFS. Real speech peaks above -16, the noise below -43.
  minPeakDb: -36,
  // Speech must beat a trustworthy noise floor by this many dB (ignored if the floor is unknown or <= floorValidDb).
  marginDb: 12,
  floorValidDb: -100,
  // Zero-crossing rate band of a voice (0.01 to 0.3 per sample); hiss and DC rumble fall outside.
  zcrMin: 0.008,
  zcrMax: 0.3,
  // Pitch presence is logged (pitch, voicedFrac) but not gated: hum is periodic too.
  gate: true,
};

/** Merge overrides read through get(name, default) (eg prefs.get("vad." + name, d)). */
export function loadBargeConfig(get) {
  const cfg = { ...BARGE_DEFAULTS };
  for (const k of Object.keys(BARGE_DEFAULTS)) {
    let v;
    try {
      v = get("vad." + k, BARGE_DEFAULTS[k]);
    } catch {
      v = BARGE_DEFAULTS[k];
    }
    const want = typeof BARGE_DEFAULTS[k];
    if (typeof v === want && (want !== "number" || Number.isFinite(v))) cfg[k] = v;
  }
  return cfg;
}

/** Positive speech threshold to use: the stricter one while a reply plays. */
export function selectThreshold(base, playing, cfg = BARGE_DEFAULTS) {
  return playing ? Math.max(cfg.playbackThreshold, base) : base;
}

/** Minimum continuous voiced ms before pausing a reply (normal speech keeps its own minimum). */
export function selectMinSpeechMs(baseMs, playing, cfg = BARGE_DEFAULTS) {
  return playing ? Math.max(cfg.playbackMinSpeechMs, baseMs) : baseMs;
}

const db = (p) => (p > 1e-12 ? 10 * Math.log10(p) : -120);

/** Cheap per-frame numbers (16 kHz Float32 frame): mean power, peak, zero crossings, and
 * the best normalized autocorrelation in 70 to 400 Hz (pitch presence). */
export function frameFeatures(frame, sr = 16000, withPitch = true) {
  const n = frame.length;
  if (!n) return { power: 0, peak: 0, zc: 0, pitch: 0 };
  let sum = 0, peak = 0, zc = 0, prev = frame[0];
  for (let i = 0; i < n; i++) {
    const v = frame[i];
    sum += v * v;
    const a = v < 0 ? -v : v;
    if (a > peak) peak = a;
    if (i && (v < 0) !== (prev < 0)) zc++;
    prev = v;
  }
  let pitch = 0;
  if (withPitch && sum > 1e-9) {
    const lo = Math.floor(sr / 400), hi = Math.min(Math.floor(sr / 70), n - 1);
    for (let lag = lo; lag <= hi; lag += 2) {
      let c = 0;
      for (let i = 0; i + lag < n; i++) c += frame[i] * frame[i + lag];
      const r = c / sum;
      if (r > pitch) pitch = r;
    }
  }
  return { power: sum / n, peak, zc: zc / n, pitch };
}

/** Running accumulator over the speech frames of one segment. */
export function newAcc() {
  return { n: 0, sum: 0, peak: 0, zc: 0, pitch: 0, voiced: 0 };
}

export function addFrame(acc, f, frameMs = 32) {
  acc.n++;
  acc.sum += f.power;
  if (f.peak > acc.peak) acc.peak = f.peak;
  acc.zc += f.zc;
  acc.pitch += f.pitch;
  if (f.pitch > 0.4) acc.voiced++;
  acc.ms = acc.n * frameMs;
  return acc;
}

/** Features of a segment so far (what barge-in-rejected logs). */
export function accFeatures(acc, floorDb = null) {
  if (!acc || !acc.n) return { ms: 0, levelDb: null, peakDb: null, zcr: null, pitch: null, voicedFrac: null, floorDb, marginDb: null };
  const levelDb = Math.round(db(acc.sum / acc.n) * 10) / 10;
  const peakDb = Math.round(20 * Math.log10(acc.peak || 1e-6) * 10) / 10;
  return {
    ms: acc.ms || 0,
    levelDb,
    peakDb,
    zcr: Math.round((acc.zc / acc.n) * 1000) / 1000,
    pitch: Math.round((acc.pitch / acc.n) * 100) / 100,
    voicedFrac: Math.round((acc.voiced / acc.n) * 100) / 100,
    floorDb,
    marginDb: floorDb != null && floorDb > -100 ? Math.round((levelDb - floorDb) * 10) / 10 : null,
  };
}

/** {ok, reason, f}: is this speech, heard over playback, a voice worth pausing for?
 * reason is "wait" until playbackMinSpeechMs of voiced audio has been seen. */
export function bargeDecision(acc, floorDb, cfg = BARGE_DEFAULTS) {
  const f = accFeatures(acc, floorDb);
  if (!cfg.gate) return { ok: true, reason: "gate-off", f };
  if (f.ms < cfg.playbackMinSpeechMs) return { ok: false, reason: "wait", f };
  if (f.levelDb < cfg.minLevelDb) return { ok: false, reason: "quiet", f };
  if (f.peakDb < cfg.minPeakDb) return { ok: false, reason: "low-peak", f };
  if (f.marginDb != null && f.marginDb < cfg.marginDb) return { ok: false, reason: "no-margin", f };
  if (f.zcr < cfg.zcrMin || f.zcr > cfg.zcrMax) return { ok: false, reason: "not-voice-band", f };
  return { ok: true, reason: "voice", f };
}
