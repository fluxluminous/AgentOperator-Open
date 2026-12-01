// mediasession.js: the lock-screen / Control Center "Now Playing" card (Media Session API).
// Title is the session ("Agent Operator 🎨 studiomac"), the subtitle is the sentence
// being spoken, the artwork is a generated per-bot image, and the transport buttons map
// to the speech queue (pause/resume, next/previous sentence, stop).

const ART_SIZE = 512;
const artCache = new Map(); // key -> Promise<objectURL>

function hue(s) {
  let h = 0;
  for (const ch of String(s)) h = (h * 31 + ch.codePointAt(0)) % 360;
  return h;
}

/** 512 px PNG: dark gradient tinted per bot, its initial in big, the machine emoji small. */
export function botArtwork(name, emoji) {
  const key = `${name}|${emoji}`;
  if (artCache.has(key)) return artCache.get(key);
  const p = new Promise((resolve) => {
    try {
      const c = document.createElement("canvas");
      c.width = c.height = ART_SIZE;
      const g = c.getContext("2d");
      const h = hue(name);
      const grad = g.createLinearGradient(0, 0, ART_SIZE, ART_SIZE);
      grad.addColorStop(0, `hsl(${h}, 45%, 30%)`);
      grad.addColorStop(1, `hsl(${(h + 40) % 360}, 40%, 10%)`);
      g.fillStyle = grad;
      g.fillRect(0, 0, ART_SIZE, ART_SIZE);
      const initial = (String(name).trim().match(/[\p{L}\p{N}]/u) || ["?"])[0].toUpperCase();
      g.fillStyle = "rgba(255,255,255,0.92)";
      g.textAlign = "center";
      g.textBaseline = "middle";
      g.font = "bold 300px -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif";
      g.fillText(initial, ART_SIZE / 2, ART_SIZE / 2 + 10);
      if (emoji) {
        g.font = "120px 'Apple Color Emoji', 'Segoe UI Emoji', 'Noto Color Emoji', sans-serif";
        g.fillText(emoji, ART_SIZE - 92, ART_SIZE - 86);
      }
      c.toBlob((b) => resolve(b ? URL.createObjectURL(b) : c.toDataURL("image/png")), "image/png");
    } catch {
      resolve(null);
    }
  });
  artCache.set(key, p);
  return p;
}

export class NowPlaying {
  constructor() {
    this.ms = typeof navigator !== "undefined" ? navigator.mediaSession : null;
    this.title = "Agent Operator";
    this.art = null;
    this.sentence = "";
  }

  get supported() {
    return Boolean(this.ms && typeof MediaMetadata !== "undefined");
  }

  async setSession({ title, name, emoji }) {
    this.title = title || "Agent Operator";
    this.art = null;
    this._apply();
    const url = await botArtwork(name || title || "F", emoji || "");
    if (this.title === (title || "Agent Operator")) {
      this.art = url;
      this._apply();
    }
  }

  setSentence(text) {
    const t = String(text || "").replace(/\s+/g, " ").trim();
    this.sentence = t.length > 90 ? t.slice(0, 88).trimEnd() + "..." : t;
    this._apply();
  }

  _apply() {
    if (!this.supported) return;
    try {
      this.ms.metadata = new MediaMetadata({
        title: this.title,
        artist: "Agent Operator",
        album: this.sentence,
        artwork: this.art ? [{ src: this.art, sizes: `${ART_SIZE}x${ART_SIZE}`, type: "image/png" }] : [],
      });
    } catch {}
  }

  setState(state) {
    if (this.ms) this.ms.playbackState = state; // "playing" | "paused" | "none"
  }

  /** actions: {play, pause, next, previous, stop} */
  bind(actions) {
    if (!this.ms) return;
    const set = (name, fn) => {
      try {
        this.ms.setActionHandler(name, fn);
      } catch {}
    };
    set("play", actions.play);
    set("pause", actions.pause);
    set("nexttrack", actions.next);
    set("previoustrack", actions.previous);
    set("seekforward", actions.next);
    set("seekbackward", actions.previous);
    set("stop", actions.stop);
  }

  position(duration, position) {
    if (!this.ms?.setPositionState) return;
    try {
      if (duration > 0 && position >= 0 && position <= duration) this.ms.setPositionState({ duration, position, playbackRate: 1 });
    } catch {}
  }
}
