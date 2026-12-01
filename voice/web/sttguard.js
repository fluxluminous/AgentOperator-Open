// sttguard.js: guards around a clip's transcription. Pure.
//
// Why: on-phone Parakeet turned "go ahead" into "Then we can all go ahead."
// The hold had stopped a reply that was playing in the owner's AirPods; the clip opened with 1.5 s
// before the owner spoke. Replayed on the Mac's Parakeet (same weights), a reply leaking into the
// head of a clip at 30 dB below the owner's voice still comes out as words in front of theirs
// ("Or we wait for the rye, go ahead."); silence, noise or a cue there does not. Of 945 kept
// clips, the head alone (before the owner's first loud speech) became words in 68.
//
//  - headTrim: a hold drops what comes before the owner's first voiced frame, keeping a margin
//    (PRE_ROLL_MS, 800 ms, the margin a soft first word needs, vad.js).
//  - plausible: more words than the voiced time can hold is a decode of something else.
//  - macCheck: a short clip, or an implausible phone result, is also transcribed on the Mac
//    and the Mac's words are preferred (when the Mac answers in time).

export const HEAD_MARGIN_MS = 800;
export const HEAD_MIN_TRIM_MS = 300;
export const SHORT_CLIP_SEC = 2;
// Words per voiced second (the detector's frames over its threshold). Real speech
// (44 hands-free clips): p50 3.1, p90 5.0, max 6.9 (estimated from characters).
export const MAX_WORDS_PER_VOICED_SEC = 7;
export const MAC_CHECK_TIMEOUT_MS = 5000;

/** Leading frames of a hold to drop: everything before the first voiced frame, less the
 * margin. frameLens: sample counts of the frames in order; firstVoiced: index of the first
 * frame the detector called speech (null: none heard, keep it all). Nothing under
 * minTrimMs is dropped. Returns {frames, ms}. */
export function headTrim(frameLens, firstVoiced, { marginMs = HEAD_MARGIN_MS, minTrimMs = HEAD_MIN_TRIM_MS, rate = 16000 } = {}) {
  const none = { frames: 0, ms: 0 };
  if (firstVoiced == null || firstVoiced <= 0 || !frameLens?.length) return none;
  let before = 0;
  for (let i = 0; i < firstVoiced && i < frameLens.length; i++) before += frameLens[i];
  const margin = Math.round((marginMs / 1000) * rate);
  let drop = 0;
  let samples = 0;
  // Whole frames only, and never into the margin.
  while (drop < firstVoiced && samples + frameLens[drop] <= before - margin) samples += frameLens[drop++];
  const ms = Math.round((samples / rate) * 1000);
  return ms >= minTrimMs ? { frames: drop, ms } : none;
}

export function wordCount(text) {
  return (String(text || "").match(/[A-Za-z0-9']+/g) || []).length;
}

/** Could this many words have come from this much speech? voicedSec: the detector's voiced
 * time (null or 0: unknown, then the clip's length at 5 words a second). Returns {ok, words, why}. */
export function plausible(text, { voicedSec = null, clipSec = null } = {}) {
  const words = wordCount(text);
  if (words < 4) return { ok: true, words };
  if (voicedSec != null && voicedSec > 0) {
    const limit = MAX_WORDS_PER_VOICED_SEC * Math.max(voicedSec, 0.3) + 1;
    return words > limit ? { ok: false, words, why: "words-per-voiced-second" } : { ok: true, words };
  }
  if (clipSec != null && words > 5 * clipSec + 2) return { ok: false, words, why: "words-per-second" };
  return { ok: true, words };
}

/** Should the Mac also transcribe this clip (and its words win)? null: no. Pure. */
export function macCheck({ text, clipSec, voicedSec = null } = {}) {
  if (!String(text || "").trim()) return null; // nothing heard: the Mac hears it anyway (phonestt.js)
  const p = plausible(text, { voicedSec, clipSec });
  if (!p.ok) return { why: "implausible", words: p.words };
  if (clipSec != null && clipSec < SHORT_CLIP_SEC) return { why: "short", words: p.words };
  return null;
}
