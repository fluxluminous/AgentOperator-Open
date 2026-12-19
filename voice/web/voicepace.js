// One speed, the same pace in every voice (pure; tests/voicepace.test.mjs). The owner, 2026-12-17:
//
// Kokoro's voices speak at different natural paces at the same speed: measured 2026-12-17 on
// the Mac's voice service (voice/voice-service/pace/measure_pace.py, the same passage in every
// voice, silence trimmed), af_nicole is 0.67 of the median pace and zf_xiaoyi 1.22. PACE holds
// each voice's pace over the median. The clip of a voice is played at
//   his speed x (median pace / this voice's pace) = his speed / factor,
// so 2x sounds like the same words a second in every voice. A saved blend's factor is the
// weighted mean of its parts. Setting voicePaceEven (global, on by default) off: factor 1, the
// old behaviour. Applied as a playback rate on top (the clip is still made at synthSpeed), so
// clip caches and the phone's engine are unchanged.
import { PACE } from "./voicepace-data.js";

export const EVEN_MIN = 0.67; // the correction's range: never more than about a third either way
export const EVEN_MAX = 1.5;

const r3 = (v) => Math.round(v * 1000) / 1000;

/** parts as [[voice, weight]] or [{voice, weight}], or null. */
function normParts(parts) {
  if (!Array.isArray(parts)) return null;
  const out = parts
    .map((p) => (Array.isArray(p) ? [p[0], Number(p[1])] : [p?.voice, Number(p?.weight)]))
    .filter(([v, w]) => typeof v === "string" && Number.isFinite(w) && w > 0);
  return out.length ? out : null;
}

/** This voice's pace over the median (1 when unknown). A blend ("my:slug"): the weighted mean of
 *  its parts' factors; recipe(voice) gives its parts. */
export function paceFactor(voice, recipe = () => null, table = PACE) {
  const v = String(voice || "");
  if (Object.prototype.hasOwnProperty.call(table, v)) return Number(table[v]) || 1;
  const parts = normParts(recipe(v));
  if (!parts) return 1;
  let sum = 0;
  let wsum = 0;
  for (const [p, w] of parts) {
    sum += w * (Number(table[p]) || 1);
    wsum += w;
  }
  return wsum > 0 ? r3(sum / wsum) : 1;
}

/** The rate a voice's clip is multiplied by so it sounds at the median pace: 1 / factor, clamped
 *  to EVEN_MIN..EVEN_MAX. 1 when the setting is off. */
export function evenRate(voice, { on = true, recipe, table } = {}) {
  if (!on) return 1;
  const f = paceFactor(voice, recipe, table);
  return r3(Math.min(EVEN_MAX, Math.max(EVEN_MIN, 1 / (f > 0 ? f : 1))));
}
