// cuestats.mjs: measuring cue sounds without listening (dev tool; palette.test.mjs and
// render_cues.mjs use it). Spectrograms on log-spaced bands, envelopes, the dominant
// frequency contour, a pairwise similarity, and a small PNG writer for the pictures.
import { deflateSync } from "node:zlib";

const N = 512; // FFT size (23 ms at 22050 Hz)

function fft(re, im) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const a = (-2 * Math.PI) / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < len / 2; k++) {
        const wr = Math.cos(a * k), wi = Math.sin(a * k);
        const xr = re[i + k + len / 2] * wr - im[i + k + len / 2] * wi;
        const xi = re[i + k + len / 2] * wi + im[i + k + len / 2] * wr;
        re[i + k + len / 2] = re[i + k] - xr;
        im[i + k + len / 2] = im[i + k] - xi;
        re[i + k] += xr;
        im[i + k] += xi;
      }
    }
  }
}

/** Magnitude frames: [{t, mag: Float64Array(N/2)}], 5 ms hop, Hann window. */
export function stft(samples, rate, hopS = 0.005) {
  const hop = Math.round(hopS * rate);
  const frames = [];
  const win = Float64Array.from({ length: N }, (_, i) => 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / N));
  for (let s = -N / 2; s < samples.length - N / 4; s += hop) {
    const re = new Float64Array(N), im = new Float64Array(N);
    for (let i = 0; i < N; i++) {
      const j = s + i;
      re[i] = j >= 0 && j < samples.length ? samples[j] * win[i] : 0;
    }
    fft(re, im);
    const mag = new Float64Array(N / 2);
    for (let k = 0; k < N / 2; k++) mag[k] = Math.hypot(re[k], im[k]);
    frames.push({ t: (s + N / 2) / rate, mag });
  }
  return frames;
}

/** Log-spaced band energies in dB (80 Hz to 10 kHz, `bands` bands) per frame. */
export function bandGram(samples, rate, bands = 36) {
  const fr = stft(samples, rate);
  const lo = Math.log(80), hi = Math.log(Math.min(10000, rate / 2));
  const edges = Array.from({ length: bands + 1 }, (_, i) => Math.exp(lo + ((hi - lo) * i) / bands));
  return fr.map(({ mag }) => {
    const out = new Float64Array(bands);
    for (let b = 0; b < bands; b++) {
      const k0 = Math.max(1, Math.floor((edges[b] * N) / rate));
      const k1 = Math.max(k0 + 1, Math.ceil((edges[b + 1] * N) / rate));
      let e = 0;
      for (let k = k0; k < k1 && k < N / 2; k++) e += mag[k] * mag[k];
      out[b] = 10 * Math.log10(e + 1e-12);
    }
    return out;
  });
}

/** The loudest bin's frequency per frame where the frame is within 30 dB of the loudest. */
export function contour(samples, rate) {
  const fr = stft(samples, rate);
  const e = fr.map(({ mag }) => mag.reduce((a, x) => a + x * x, 0));
  const top = Math.max(...e);
  return fr.map(({ t, mag }, i) => {
    if (e[i] < top * 1e-3) return { t, hz: null };
    let k = 1;
    for (let j = 2; j < N / 2; j++) if (mag[j] > mag[k]) k = j;
    return { t, hz: Math.round((k * rate) / N) };
  });
}

/** A short text summary of the contour: start, peak, end Hz and its shape word. */
export function contourText(samples, rate) {
  const c = contour(samples, rate).filter((x) => x.hz != null).map((x) => x.hz);
  if (!c.length) return "";
  const a = c.slice(0, Math.max(1, Math.round(c.length / 4)));
  const z = c.slice(-Math.max(1, Math.round(c.length / 4)));
  const med = (v) => [...v].sort((x, y) => x - y)[Math.floor(v.length / 2)];
  const s = med(a), e = med(z);
  const shape = e > s * 1.15 ? "rising" : e < s / 1.15 ? "falling" : "level";
  return `${s} -> ${e} Hz, ${shape}`;
}

/** RMS envelope, 5 ms frames. */
export function envelope(samples, rate, hopS = 0.005) {
  const h = Math.round(hopS * rate);
  const out = [];
  for (let s = 0; s < samples.length; s += h) {
    let e = 0;
    const end = Math.min(samples.length, s + h);
    for (let i = s; i < end; i++) e += samples[i] * samples[i];
    out.push(Math.sqrt(e / (end - s)));
  }
  return out;
}

export function rmsDb(samples) {
  let e = 0;
  for (const x of samples) e += x * x;
  return 10 * Math.log10(e / samples.length + 1e-12);
}

/** Similarity of two cues, 0 (unlike) to 1 (the same): the best cosine, over time shifts of up
 *  to 50 ms, of their band spectrograms (dB over a 40 dB floor below each cue's loudest band)
 *  together with their level envelopes. Pitch, timbre and rhythm all move it. */
export function similarity(a, b, rate) {
  // band energies as loudness (power ^ 0.3, a loudness power law), under 40 dB below the top left out
  const prep = (s) => {
    const g = bandGram(s, rate);
    const top = Math.max(...g.map((f) => Math.max(...f)));
    return g.map((f) => Array.from(f, (x) => (x < top - 40 ? 0 : Math.pow(10, (0.3 * (x - top)) / 10))));
  };
  const A = prep(a), B = prep(b);
  const ea = envelope(a, rate), eb = envelope(b, rate);
  const len = Math.max(A.length, B.length) + 10;
  let best = 0;
  for (let sh = -10; sh <= 10; sh++) {
    let dot = 0, na = 0, nb = 0, ed = 0, ena = 0, enb = 0;
    for (let i = 0; i < len; i++) {
      const fa = A[i], fb = B[i - sh];
      if (fa) for (const x of fa) na += x * x;
      if (fb) for (const x of fb) nb += x * x;
      if (fa && fb) for (let k = 0; k < fa.length; k++) dot += fa[k] * fb[k];
      const xa = ea[i] || 0, xb = eb[i - sh] || 0;
      ena += xa * xa;
      enb += xb * xb;
      ed += xa * xb;
    }
    const spec = dot / Math.sqrt(na * nb || 1);
    const env = ed / Math.sqrt(ena * enb || 1);
    best = Math.max(best, 0.7 * spec + 0.3 * env);
  }
  return best;
}

/** What the ear goes by, measured: active length (ms), hits (separate strikes: rhythm),
 *  contour (octaves from the first quarter's pitch to the last quarter's; its direction),
 *  pitch (median dominant Hz), centroid (Hz), noisiness (spectral flatness, 0 tone to 1
 *  noise), attack (ms from the start to the loudest moment). */
export function features(samples, rate) {
  const raw = envelope(samples, rate);
  const env = raw.map((_, i) => (raw[i - 1] ?? raw[i]) * 0.25 + raw[i] * 0.5 + (raw[i + 1] ?? raw[i]) * 0.25); // ~15 ms: chord beats are not hits
  const top = Math.max(...env);
  const on = env.findIndex((x) => x > top * 0.05);
  let off = env.length - 1;
  while (off > 0 && env[off] <= top * 0.05) off--;
  // hits: a new strike is a rise to at least 30% of the top after a dip under 60% of the last one
  let hits = 0, armed = true, lastPk = 0;
  for (let i = 1; i < env.length - 1; i++) {
    const x = env[i];
    if (armed && x > top * 0.3 && x >= env[i - 1] && x >= env[i + 1]) {
      hits++;
      armed = false;
      lastPk = x;
    } else if (!armed) {
      lastPk = Math.max(lastPk, x);
      if (x < lastPk * 0.6) armed = true;
    }
  }
  const c = contour(samples, rate).filter((x) => x.hz != null).map((x) => x.hz);
  const q = Math.max(1, Math.round(c.length / 4));
  const med = (v) => [...v].sort((x, y) => x - y)[Math.floor(v.length / 2)] || 1;
  const oct = Math.log2(med(c.slice(-q)) / med(c.slice(0, q)));
  const fr = stft(samples, rate);
  let cw = 0, ce = 0, fl = 0, fe = 0;
  const k0 = Math.ceil((100 * N) / rate), k1 = Math.floor((8000 * N) / rate);
  for (const { mag } of fr) {
    let e = 0, ew = 0, lg = 0;
    for (let k = k0; k <= k1; k++) {
      const p = mag[k] * mag[k] + 1e-12;
      e += p;
      ew += p * ((k * rate) / N);
      lg += Math.log(p);
    }
    cw += ew;
    ce += e;
    fl += e * (Math.exp(lg / (k1 - k0 + 1)) / (e / (k1 - k0 + 1)));
    fe += e;
  }
  return {
    ms: Math.round((off - on + 1) * 5),
    hits,
    octaves: Math.round(oct * 100) / 100,
    direction: oct > 0.2 ? "rising" : oct < -0.2 ? "falling" : "level",
    pitch: med(c),
    centroid: Math.round(cw / (ce || 1)),
    noisiness: Math.round((fl / (fe || 1)) * 100) / 100,
    attackMs: Math.round((env.indexOf(top) - on) * 5),
  };
}

/** The ways two cues differ by ear: contour (direction), rhythm (number of hits, or one over
 *  1.5 times longer), timbre (tone vs noise, or a centroid over half an octave apart, or a
 *  plucked against a swelled attack), pitch (median over a major third apart). */
export function differences(fa, fb) {
  const out = [];
  if (fa.direction !== fb.direction) out.push("contour");
  if (fa.hits !== fb.hits || Math.max(fa.ms, fb.ms) / Math.max(1, Math.min(fa.ms, fb.ms)) > 1.5) out.push("rhythm");
  const noisy = (f) => f.noisiness > 0.2;
  const atk = (f) => (f.attackMs >= 40 ? "swell" : "strike");
  if (noisy(fa) !== noisy(fb) || Math.abs(Math.log2(fa.centroid / fb.centroid)) > 0.5 || atk(fa) !== atk(fb)) out.push("timbre");
  if (Math.abs(Math.log2(fa.pitch / fb.pitch)) > 0.32) out.push("pitch");
  return out;
}

// ---------- PNG ----------

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf) {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}
/** RGB pixels (Uint8Array w*h*3) -> PNG bytes. */
export function png(w, h, rgb) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0;
    Buffer.from(rgb.buffer, rgb.byteOffset + y * w * 3, w * 3).copy(raw, y * (w * 3 + 1) + 1);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}

/** A picture of one cue: the waveform on top (amplitude), the spectrogram below (0 to 8 kHz,
 *  linear, 60 dB range), 1 px per 1 ms, light background. */
export function cuePicture(samples, rate) {
  const ms = Math.ceil((samples.length / rate) * 1000);
  const w = Math.max(200, ms * 2), wh = 70, sh = 160, h = wh + sh + 4;
  const rgb = new Uint8Array(w * h * 3).fill(250);
  const put = (x, y, r, g, b) => {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const i = (y * w + x) * 3;
    rgb[i] = r;
    rgb[i + 1] = g;
    rgb[i + 2] = b;
  };
  let peak = 0;
  for (const x of samples) peak = Math.max(peak, Math.abs(x));
  for (let x = 0; x < w; x++) {
    const s0 = Math.floor((x / w) * (w / 2 / 1000) * rate), s1 = Math.floor(((x + 1) / w) * (w / 2 / 1000) * rate);
    let mx = 0;
    for (let i = s0; i < s1 && i < samples.length; i++) mx = Math.max(mx, Math.abs(samples[i]));
    const hh = Math.round((mx / (peak || 1)) * (wh / 2 - 2));
    for (let y = wh / 2 - hh; y <= wh / 2 + hh; y++) put(x, y, 40, 90, 160);
    put(x, wh / 2, 180, 180, 180);
  }
  for (let x = 0; x < w; x++) put(x, wh + 1, 200, 200, 200);
  const fr = stft(samples, rate, 0.001);
  let top = 1e-12;
  for (const f of fr) for (const m of f.mag) top = Math.max(top, m);
  const kMax = Math.floor((8000 * N) / rate);
  for (let x = 0; x < w; x++) {
    const f = fr[Math.min(fr.length - 1, Math.floor(x / 2))];
    if (!f) continue;
    for (let y = 0; y < sh; y++) {
      const k = Math.max(1, Math.round(((sh - 1 - y) / (sh - 1)) * kMax));
      const db = 20 * Math.log10(f.mag[k] / top + 1e-12);
      const v = Math.max(0, Math.min(1, (db + 60) / 60));
      put(x, wh + 4 + y, Math.round(250 - 230 * v), Math.round(250 - 200 * v * v), Math.round(250 - 120 * v));
    }
  }
  return png(w, h, rgb);
}
