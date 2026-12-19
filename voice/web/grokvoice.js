// grokvoice.js: the Grokbot stop's live line to Grok's own voice on the Mac (F-182, experiment).
//
//
// When the settings grokEnabled and grokVoicePipe are both on, the stop named Grokbot is a call:
// - his talk button opens the mic only while held: frames from the app's own native mic
//   (native-engine.js nativeMic, 16 kHz mono) go as 16 bit PCM over one websocket to the bridge
//   (api/grok/voice, bridge grokpipe.py), which plays them into the device Grok listens to;
// - Grok's voice comes back on the same websocket and plays here (Web Audio, scheduled gapless);
// - pressing talk while Grok speaks stops its audio here at once (Grok hears him and stops too);
// - stop drops Grok's audio; pause holds it here and resume plays what was held (Grok itself is
//   not paused: it keeps talking into the hold); next agent ends the call: mic closed, audio
//   stopped, websocket closed.
// Pure parts (CallState, PCM conversion, isGrokStop) are node tested (tests/grokvoice.test.mjs).

export const GROK_NAME = /^grok\s*bot$/i;
export const RATE = 16000;
const HOLD_MAX = RATE * 2 * 120; // at most two minutes of Grok held while paused (bytes)

// How the app moves him off a stop on its own (namefirst.js AUTO_BY, plus another device's step and
// a spoken name heard by the standby listening): none of these ends a live Grok call. Only his own
// next agent press, a swipe, a tap on another agent, or leaving the stop does (Dec 18, 9:19 AM).
const GROK_AUTO_BY = new Set(["rapid", "auto", "flow", "one", "mirror", "wake", "intent", "voice"]);
/** Whether a live Grok call on the stop he is at holds him there against this move. */
export function grokHolds(call, activeId, to, by) {
  if (!call || call.live !== true || call.sid !== activeId || !to || to === call.sid) return false;
  return GROK_AUTO_BY.has(String(by || ""));
}

/** Whether this session is the Grok voice stop now. get(key, default) reads the app's settings. */
export function isGrokStop(s, get) {
  if (!s || get("grokEnabled", false) !== true || get("grokVoicePipe", false) !== true) return false;
  return GROK_NAME.test(String(s.name || s.title || "").trim());
}

/** Float32 samples (-1..1) to 16 bit little endian PCM bytes. */
export function floatToPcm16(f) {
  const out = new ArrayBuffer(f.length * 2);
  const v = new DataView(out);
  for (let i = 0; i < f.length; i++) {
    const x = Math.max(-1, Math.min(1, f[i]));
    v.setInt16(i * 2, x < 0 ? x * 0x8000 : x * 0x7fff, true);
  }
  return out;
}

/** 16 bit little endian PCM bytes to Float32 samples. */
export function pcm16ToFloat(buf) {
  const v = new DataView(buf);
  const n = Math.floor(buf.byteLength / 2);
  const f = new Float32Array(n);
  for (let i = 0; i < n; i++) f[i] = v.getInt16(i * 2, true) / 0x8000;
  return f;
}

/** A fresh count of Grok's audio for the log: chunks in, played, held, dropped while he talked,
 * dropped by the speaker gate, silent chunks, context resumes asked. */
export function newTally() {
  return { chunks: 0, bytes: 0, play: 0, hold: 0, drop: 0, silent: 0, gated: 0, resumes: 0 };
}
export function countIn(t, how, bytes, silent) {
  t.chunks += 1;
  t.bytes += bytes;
  t[how] = (t[how] || 0) + 1;
  if (silent) t.silent += 1;
}
/** Whether a PCM chunk is digital silence (the Mac's capture between Grok's words). */
export function isSilent(buf) {
  if (!buf || !buf.byteLength) return true;
  const v = new DataView(buf);
  for (let i = 0; i + 1 < buf.byteLength; i += 2) if (Math.abs(v.getInt16(i, true)) > 64) return false;
  return true;
}

/** The call's rules, without audio or network: what each press does. */
export class CallState {
  constructor() {
    this.talking = false;
    this.paused = false;
    this.held = [];
    this.heldBytes = 0;
    this.ended = false;
  }
  /** Talk pressed: open the mic, cut Grok's audio here (barge in), tell the Mac. */
  talkDown() {
    if (this.ended || this.talking) return { ok: false };
    this.talking = true;
    this.paused = false;
    this.held = [];
    this.heldBytes = 0;
    return { ok: true, openMic: true, stopAudio: true, send: { t: "talk", on: true } };
  }
  /** Talk released: mic closed, the Mac stops feeding Grok (silence from here). */
  talkUp() {
    if (!this.talking) return { ok: false };
    this.talking = false;
    return { ok: true, closeMic: true, send: { t: "talk", on: false } };
  }
  /** Grok's audio arrived: "play", "hold" (paused) or "drop" (he is talking, or the call ended). */
  incoming(chunk) {
    if (this.ended || this.talking) return "drop";
    if (this.paused) {
      this.held.push(chunk);
      this.heldBytes += chunk.byteLength || 0;
      while (this.heldBytes > HOLD_MAX && this.held.length) this.heldBytes -= this.held.shift().byteLength || 0;
      return "hold";
    }
    return "play";
  }
  pause() {
    if (this.ended || this.paused) return { ok: false };
    this.paused = true;
    return { ok: true, stopAudio: true };
  }
  /** Resume: the held audio, in order, to play now. */
  resume() {
    if (!this.paused) return { ok: false, play: [] };
    this.paused = false;
    const play = this.held;
    this.held = [];
    this.heldBytes = 0;
    return { ok: true, play };
  }
  /** Stop speaking: drop Grok's audio, and anything held. */
  stop() {
    this.held = [];
    this.heldBytes = 0;
    return { ok: true, stopAudio: true };
  }
  /** Next agent (or the stop left any way): mic closed, audio stopped, line closed. */
  leave() {
    const was = !this.ended;
    this.ended = true;
    this.talking = false;
    this.paused = false;
    this.held = [];
    return { ok: was, closeMic: true, stopAudio: true, send: { t: "leave" }, close: true };
  }
}

/** The line a bridge message puts on his screen, or null. "hint": the one step only he can do on
 * the Mac (start the voice chat in Grok Bot); the call stays open and works once he has. */
export function grokLine(m) {
  if (!m || typeof m !== "object") return null;
  if (m.t === "off" || m.t === "error") return { text: m.why || "Grok's voice is not available.", kind: "error" };
  if (m.t === "hint" && m.why) return { text: String(m.why), kind: "" };
  return null;
}

/** Absolute ws(s):// URL of the bridge's Grok voice line, relative to the page. */
export function grokVoiceUrl(href) {
  const u = new URL("api/grok/voice", href);
  u.protocol = u.protocol === "https:" ? "wss:" : "ws:";
  u.search = "";
  u.hash = "";
  return u.href;
}

/** One call to Grok for the Grokbot stop. mic: native-engine.js nativeMic. */
export class GrokCall {
  constructor({ sid, href, mic, log = () => {}, onOff = () => {}, gate = () => true }) {
    this.gate = gate; // app.js passes the speaker gate (routeWatch.allows)
    this.sid = sid;
    this.mic = mic;
    this.log = log;
    this.onOff = onOff;
    this.st = new CallState();
    this.ws = null;
    this.ctx = null;
    this.nextAt = 0;
    this.sources = new Set();
    this.unFrames = null;
    this.url = grokVoiceUrl(href);
    this.tally = newTally(); // what came back from the Mac and what became of it (logged at each press)
  }
  get live() {
    return !this.st.ended;
  }
  get talking() {
    return this.st.talking;
  }
  get paused() {
    return this.st.paused;
  }
  _open() {
    if (this.ws && this.ws.readyState <= 1) return;
    const ws = new WebSocket(this.url);
    ws.binaryType = "arraybuffer";
    ws.onmessage = (e) => {
      if (typeof e.data !== "string") return void this._incoming(e.data);
      let m = {};
      try {
        m = JSON.parse(e.data);
      } catch {}
      this.log("grok-voice-msg", { type: m.t, why: m.why }); // not "t": the client log's own time key
      const line = grokLine(m);
      if (line) this.onOff(line.text, line.kind);
    };
    ws.onclose = () => this.log("grok-voice-closed", {});
    this.ws = ws;
  }
  _send(obj) {
    if (obj && this.ws?.readyState === 1) this.ws.send(JSON.stringify(obj));
  }
  _apply(r) {
    if (r.stopAudio) this._stopAudio();
    if (r.closeMic) this._closeMic();
    if (r.send) this._send(r.send);
    if (r.close) {
      try {
        this.ws?.close();
      } catch {}
      this.ws = null;
      try {
        this.ctx?.close?.().catch?.(() => {});
      } catch {}
      this.ctx = null;
    }
  }
  async talkDown() {
    this._open();
    const r = this.st.talkDown();
    if (!r.ok) return false;
    this._logTally("talk");
    this._apply({ ...r, send: null }); // "talk on" goes once, below, when the line is open (Dec 18: it went twice)
    if (this.ws?.readyState === 0) await new Promise((res) => this.ws.addEventListener("open", res, { once: true }));
    if (!this.st.talking) return false; // let go before the line opened: talkUp said "talk off" already
    this._send(r.send);
    this.unFrames = this.mic.onFrames((f) => {
      if (this.st.talking && this.ws?.readyState === 1) this.ws.send(floatToPcm16(f));
    });
    try {
      await this.mic.acquire("grok");
    } catch (err) {
      this.log("grok-voice-mic-failed", { err: String(err) });
    }
    return true;
  }
  talkUp() {
    const r = this.st.talkUp();
    if (r.ok) this._apply(r);
    return r.ok;
  }
  pause() {
    const r = this.st.pause();
    if (r.ok) this._apply(r);
    return r.ok;
  }
  resume() {
    const r = this.st.resume();
    for (const c of r.play) this._play(c);
    return r.ok;
  }
  stop() {
    this._apply(this.st.stop());
    return true;
  }
  leave() {
    this._logTally("leave");
    const r = this.st.leave();
    this._apply(r);
    return r.ok;
  }
  _closeMic() {
    if (this.unFrames) this.unFrames();
    this.unFrames = null;
    try {
      this.mic.release("grok");
    } catch {}
  }
  _incoming(buf) {
    const how = this.st.incoming(buf);
    countIn(this.tally, how, buf.byteLength || 0, isSilent(buf));
    if (how === "play") this._play(buf);
  }
  _logTally(why) {
    const t = this.tally;
    if (!t.chunks) return;
    this.log("grok-voice-audio", { why, ...t, ctx: this.ctx?.state || "none" });
    this.tally = newTally();
  }
  _play(buf) {
    const f = pcm16ToFloat(buf);
    if (!f.length) return;
    if (!this.gate()) return void (this.tally.gated += 1); // the speaker gate says no: dropped, as for any reply
    const AC = globalThis.AudioContext || globalThis.webkitAudioContext;
    if (!AC) return;
    if (!this.ctx) {
      this.ctx = new AC();
      this.ctx.onstatechange = () => this.log("grok-voice-ctx", { state: this.ctx?.state });
    }
    // iOS leaves a Web Audio context "interrupted" or "suspended" after an audio session change (the
    // shell's pause of other audio at a button press, a route change) and never resumes it by itself:
    // everything scheduled after is silent (Dec 18, 9:19 AM: one answer heard, then nothing).
    if (this.ctx.state !== "running") {
      this.tally.resumes += 1;
      this.ctx.resume?.().catch?.(() => {});
    }
    const b = this.ctx.createBuffer(1, f.length, RATE);
    b.copyToChannel(f, 0);
    const src = this.ctx.createBufferSource();
    src.buffer = b;
    src.connect(this.ctx.destination);
    const at = Math.max(this.ctx.currentTime + 0.03, this.nextAt);
    src.start(at);
    this.nextAt = at + b.duration;
    this.sources.add(src);
    src.onended = () => this.sources.delete(src);
  }
  _stopAudio() {
    for (const s of this.sources) {
      try {
        s.stop();
      } catch {}
    }
    this.sources.clear();
    this.nextAt = 0;
  }
}
