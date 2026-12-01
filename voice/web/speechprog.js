// speechprog.js: how far through a reply the voice is, as one number 0..1 (pure, tested in
// tests/speechprog.test.mjs). The unread ring uses it as a cursor: it grows at the pace of the
// audio and its two arcs meet at the bottom exactly as the last sentence ends.
//
// A playback is one run through a reply's sentences (chars[] = characters per sentence, in
// order). Within the sentence playing the fraction is currentTime / duration when the audio
// element knows them, else an estimate that integrates wall time at the current playback speed
// against chars / CHARS_PER_SEC (so a speed change mid-reply bends the estimate, never jumps).
// The value never decreases within a playback; skip-next jumps forward; stop holds; a new
// playback (begin) starts again at 0. While the reply is still streaming (ended false) the
// value is held under OPEN_CAP, because more sentences may still arrive.

export const CHARS_PER_SEC = 15; // speech at 1x, for the estimate only
export const OPEN_CAP = 0.97;
export const EST_CAP = 0.98; // an estimated sentence reads as finished only when it really ends

const num = (x) => (Number.isFinite(x) ? x : null);

export class SpeechProgress {
  constructor() {
    this.begin([], true);
  }

  /** Start a new playback of a reply: value back to 0. */
  begin(chars = [], ended = true) {
    this.chars = chars.map((c) => Math.max(1, c | 0));
    this.ended = ended;
    this.ord = 0; // sentence playing now (position in chars)
    this.within = 0; // 0..1 inside it
    this.acc = 0; // estimated natural seconds played of it
    this.last = null; // time of the previous update
    this.clip = false; // a sentence is playing (false between sentences, after stop)
    this.held = false; // stopped: the value holds
    this.complete = false;
    this.value = 0;
    return this;
  }

  /** The reply's sentence list grew or finished streaming. */
  setChars(chars, ended = this.ended) {
    if (chars.length >= this.chars.length) this.chars = chars.map((c) => Math.max(1, c | 0));
    this.ended = ended;
    this._calc();
    return this.value;
  }

  /** Sentence `ord` starts playing (a later one than before is a skip-next jump forward). */
  clipStart(ord, now) {
    if (ord < this.ord) return this.value; // never back within a playback
    this.ord = ord;
    this.within = 0;
    this.acc = 0;
    this.last = now;
    this.clip = true;
    this.held = false;
    this._calc();
    return this.value;
  }

  /** Sentence `ord` ended on its own (played to the end). */
  clipEnd(ord, now) {
    if (ord > this.ord) this.ord = ord;
    this.within = 1;
    this.clip = false;
    this.last = now;
    this._calc();
    return this.value;
  }

  /** Stop, barge-in or flush: hold the value where it is until the next clipStart or begin. */
  stop() {
    this.held = true;
    this.clip = false;
    return this.value;
  }

  /** Called at about 10 fps. info: {currentTime, duration, paused} of the audio element, or null. */
  update(now, info = null, rate = 1) {
    const dt = this.last == null ? 0 : Math.max(0, Math.min(now - this.last, 1000)) / 1000;
    this.last = now;
    if (this.held || !this.clip) return this.value;
    const dur = num(info?.duration), cur = num(info?.currentTime);
    if (dur && dur > 0 && cur != null) {
      this.within = Math.min(1, Math.max(0, cur / dur));
    } else {
      if (!info?.paused) this.acc += dt * Math.max(0.1, rate);
      const est = this.chars[this.ord] / CHARS_PER_SEC;
      this.within = Math.min(EST_CAP, this.acc / est);
    }
    this._calc();
    return this.value;
  }

  _calc() {
    const total = this.chars.reduce((a, b) => a + b, 0);
    if (total <= 0) return;
    const ord = Math.min(this.ord, this.chars.length - 1);
    let before = 0;
    for (let i = 0; i < ord; i++) before += this.chars[i];
    let raw = (before + Math.min(1, this.within) * this.chars[ord]) / total;
    if (this.ended && ord === this.chars.length - 1 && this.within >= 1) {
      raw = 1;
      this.complete = true;
    } else if (!this.ended) raw = Math.min(raw, OPEN_CAP);
    else raw = Math.min(raw, 0.9999);
    if (raw > this.value) this.value = raw;
  }
}

/** The ring shows the larger of the dwell (reading) and speech (listening) progress. */
export const ringProgress = (dwell, speech) => Math.max(0, Math.min(1, Math.max(dwell || 0, speech || 0)));
