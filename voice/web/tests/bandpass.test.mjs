// node web/tests/bandpass.test.mjs: the native-mic bandpass passes speech, cuts hum and hiss.
import { Bandpass } from "../noise.js";
import { decodePcm16 } from "../native-engine.js";

let fail = 0;
const check = (ok, msg) => {
  console.log((ok ? "ok   " : "FAIL ") + msg);
  if (!ok) fail++;
};
const tone = (hz, n = 16000) => Float32Array.from({ length: n }, (_, i) => 0.5 * Math.sin((2 * Math.PI * hz * i) / 16000));
const rms = (x) => Math.sqrt(x.slice(4000).reduce((a, v) => a + v * v, 0) / (x.length - 4000));
const gainDb = (hz) => {
  const bp = new Bandpass(16000);
  // in 512-sample frames, as the native mic delivers them (state carries across frames)
  const x = tone(hz);
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i += 512) out.set(bp.process(x.subarray(i, i + 512)), i);
  return 20 * Math.log10(rms(out) / rms(x));
};
check(Math.abs(gainDb(1000)) < 0.5, `1 kHz passes (${gainDb(1000).toFixed(2)} dB)`);
check(Math.abs(gainDb(300)) < 1, `300 Hz passes (${gainDb(300).toFixed(2)} dB)`);
check(gainDb(50) < -10, `50 Hz hum cut (${gainDb(50).toFixed(1)} dB)`);
check(gainDb(7000) < -10, `7 kHz hiss cut (${gainDb(7000).toFixed(1)} dB)`);
check(Math.abs(gainDb(100) + 3) < 0.5 && Math.abs(gainDb(4000) + 3) < 0.5, "corners at -3 dB (100 Hz, 4 kHz)");

// Int16 little-endian base64 -> Float32, as the native frames arrive
globalThis.atob ||= (s) => Buffer.from(s, "base64").toString("binary");
const i16 = new Int16Array([0, 16384, -16384, 32767, -32768]);
const b64 = Buffer.from(i16.buffer).toString("base64");
const f = decodePcm16(b64);
check(f.length === 5 && f[1] === 0.5 && f[2] === -0.5 && f[4] === -1 && Math.abs(f[3] - 1) < 1e-4, "decodePcm16");
console.log(fail ? `${fail} failed` : "all passed");
process.exit(fail ? 1 : 0);
