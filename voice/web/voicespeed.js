// A reply's speed, pure (tests/voicespeed.test.mjs). The owner, 2026-11-12: [the owner's words, omitted]
// 
//
// The saved speed (per session, the defaults) is what he hears: 0.5x to 4x. It is reached in
// two parts:
//  - synth: the speed Kokoro makes the clip at, at most SYNTH_PREF. Kokoro's speed shortens
//    every phoneme to at least one frame, so higher it gains little and blurs words. Measured
//    2026-11-12 (Kokoro af_heart, four texts, Whisper small.en word errors, time stretch on
//    top): at 2x, made at 1 or 1.25 then stretched: no errors; made at 2: 3 to 14%, and only
//    1.8x fast. At 3x, made at 1.25: 4% on average; made at 2: 10%. Asked for 3 it ran 2.1x.
//  - rate: the player's playbackRate on top, pitch kept (preservesPitch). Measured the same
//    day on this Mac, muted: AVPlayer (what WebKit's <audio> uses) reports canPlayFastForward
//    for an mp3 and plays 3.2x and 4x; WKWebView keeps playbackRate 3.2 and 4 on a blob: mp3
//    with preservesPitch and currentTime advances at 2.97x and 3.85x. Chrome allows up to 16.
// A player with a lower ceiling passes its own rateMax: AVAudioPlayer (the locked phone's
// reply speakers) stops at 2, so there 4x is made at 2 and played at 2
// (NativeSpeakerPure.speedSplit, the same rule).

export const SPEED_MIN = 0.5;
export const SPEED_MAX = 4;
export const SYNTH_MAX = 2; // the bridge's synthesis cap (voices.py SYNTH_MAX)
export const SYNTH_PREF = 1.25; // made at the speed itself up to here, faster only by rate
export const RATE_MAX = SPEED_MAX / SYNTH_PREF; // 3.2: the page's player (Safari, WKWebView, Chrome)

const r3 = (v) => Math.round(v * 1000) / 1000;

/** The saved speed: 0.5 to 4, three decimals; anything else is 1. */
export function clampSpeed(v) {
  const n = Number(v);
  return Number.isFinite(n) ? r3(Math.min(SPEED_MAX, Math.max(SPEED_MIN, n))) : 1;
}

/** {synth, rate}: make the clip at synth, play it at rate (at most rateMax when it can); synth * rate is the speed. */
export function splitSpeed(speed, rateMax = RATE_MAX) {
  const s = clampSpeed(speed);
  const synth = r3(Math.min(SYNTH_MAX, s, Math.max(SYNTH_PREF, s / Math.max(1, rateMax))));
  return { synth, rate: r3(s / synth) };
}

/** The speed the page's clip for a saved speed is synthesized at. */
export const synthSpeed = (speed) => splitSpeed(speed).synth;
