// meter.js: a live level meter in the mic button, fed by the same audio frames the
// detector (or the hold recorder) consumes. 24 bars scroll left at up to 30 fps; when no
// frames arrive (a stalled mic) the bars fall flat, so a stall is visible.

const BARS = 24;
const STALL_MS = 300;

export class LevelMeter {
  constructor(canvas) {
    this.c = canvas;
    this.g = canvas.getContext("2d");
    this.levels = new Float32Array(BARS);
    // The loudest frame since the last drawn bar. A running peak, not a list: while the page
    // is hidden rAF stops but frames keep coming (native capture in the background), and on
    // 2026-11-16 a 92-minute background left ~170k levels queued, so Math.max(...list) blew
    // the stack on every tick after return ("Something went wrong" banner, 3:12 PM).
    this.peak = -1;
    this.lastFrame = 0;
    this.lastDraw = 0;
    this.mode = "off"; // off | live | subtle
    this.raf = null;
    this.color = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#5b9dff";
  }

  /** Feed one frame of samples (any length). */
  feed(samples) {
    let sum = 0;
    for (let i = 0; i < samples.length; i += 4) sum += samples[i] * samples[i];
    const rms = Math.sqrt(sum / Math.ceil(samples.length / 4));
    const db = 20 * Math.log10(rms + 1e-9);
    this.peak = Math.max(this.peak, Math.max(0, Math.min(1, (db + 60) / 50))); // -60..-10 dBFS -> 0..1
    this.lastFrame = performance.now();
  }

  setMode(mode) {
    if (mode === this.mode) return;
    this.mode = mode;
    this.c.dataset.mode = mode;
    if (mode === "off") {
      cancelAnimationFrame(this.raf);
      this.raf = null;
      this.levels.fill(0);
      this._draw();
    } else if (!this.raf) {
      this.raf = requestAnimationFrame((t) => this._tick(t));
    }
  }

  _tick(t) {
    this.raf = this.mode === "off" ? null : requestAnimationFrame((x) => this._tick(x));
    if (t - this.lastDraw < 33) return; // 30 fps is plenty, and kind to the phone
    this.lastDraw = t;
    const stalled = performance.now() - this.lastFrame > STALL_MS;
    if (stalled) this.levels.fill(0); // no frames: a flat line at once, so a stall shows
    const next = stalled ? -1 : this.peak;
    this.peak = -1;
    if (next >= 0) {
      this.levels.copyWithin(0, 1);
      this.levels[BARS - 1] = next;
    }
    this._draw();
  }

  _draw() {
    const c = this.c;
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(c.clientWidth * dpr));
    const h = Math.max(1, Math.round(c.clientHeight * dpr));
    if (c.width !== w || c.height !== h) Object.assign(c, { width: w, height: h });
    const g = this.g;
    g.clearRect(0, 0, w, h);
    g.fillStyle = this.color;
    const gap = Math.max(1, Math.round(2 * dpr));
    const bw = (w - gap * (BARS - 1)) / BARS;
    const minH = Math.max(1, Math.round(1.5 * dpr)); // flat line when silent or stalled
    for (let i = 0; i < BARS; i++) {
      const bh = Math.max(minH, this.levels[i] * h);
      g.fillRect(i * (bw + gap), (h - bh) / 2, bw, bh);
    }
  }
}
