// shellsilence.js: one "silence everything" path for the app's own voices (2026-12-07).
//
// The owner, 2026-12-07 8:32 PM: [the owner's words, omitted]
//
// 
//
// The cause (his phone's log, 8:31:24 to 8:32:23 PM): a single press of his Bluetooth button with
// the app in the background made the shell read that agent's latest reply (ButtonLink sayReply ->
// BgVoice.playReply). The shell armed its background voice itself; the page never armed it, so
// state.bgArmed stayed false. Back in front, the page only ever disarms what it armed (bgReturn),
// and its talk, Stop and switch act on its own queue only: the shell's voice went on through two
// session switches, a 25 s dictation, a talk press and Stop, until iOS interrupted the audio.
//
// This is the page's lever on every native voice it can reach: BgVoice.disarm stops the shell's
// background voice whoever armed it (a no-op when nothing is armed). After it, the shell is asked
// again (BgVoice.status, SpeechOwner.status) and a voice still sounding is logged as
// "speech-still-audible" and stopped once more. A native reply speaker the page cannot reach
// (ActionTalk's or Push to Talk's own) is logged only: that needs the shell (see the handoff).

/** What the shell says is still sounding (pure). bg: BgVoice.status(); owner: SpeechOwner.status();
 * pageIdle: the page's own queue is idle, so a "page" sound is a player left going. */
export function shellAudible({ bg = null, owner = null, pageIdle = true } = {}) {
  const who = new Set();
  if (bg && bg.armed === true && bg.paused !== true) who.add("bgvoice");
  for (const w of Array.isArray(owner?.sounding) ? owner.sounding : []) {
    if (w === "page" && !pageIdle) continue; // the page's own clip that is meant to play
    if (w === "cue") continue; // a short name cue, over in a moment
    who.add(String(w));
  }
  return { audible: who.size > 0, who: [...who].sort() };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class ShellSilencer {
  /**
   * bg: Capacitor.Plugins.BgVoice; owner: Capacitor.Plugins.SpeechOwner (both optional: a browser
   * has neither, and then this does nothing). pageArmed(): the page handed its turn to the shell
   * itself (bgReturn / bgFollow own that hand-over). pageIdle(): the page's queue is idle.
   * onSpoken(r): the disarm's result ({spoken: ["turn:index"]}), so the page marks them heard.
   */
  constructor({ bg = null, owner = null, log = () => {}, pageArmed = () => false, pageIdle = () => true, onSpoken = () => {}, verifyMs = 700, wait = sleep } = {}) {
    this.bg = bg && typeof bg.disarm === "function" ? bg : null;
    this.owner = owner && typeof owner.status === "function" ? owner : null;
    this.log = log;
    this.pageArmed = pageArmed;
    this.pageIdle = pageIdle;
    this.onSpoken = onSpoken;
    this.verifyMs = verifyMs;
    this.wait = wait;
  }

  get available() {
    return Boolean(this.bg);
  }

  async _status() {
    const [bg, owner] = await Promise.all([
      this.bg?.status ? this.bg.status().catch(() => null) : null,
      this.owner ? this.owner.status().catch(() => null) : null,
    ]);
    return { bg, owner };
  }

  async _disarm(why) {
    try {
      return (await this.bg.disarm({ why })) || {};
    } catch (err) {
      this.log("shell-silence-failed", { why, err: String(err?.message || err).slice(0, 80) });
      return null;
    }
  }

  /** Silence the shell's voices now (why: "talk", "stop", "switch", "pause", "dictate"). Resolves
   * { silenced, still } once checked: still lists the voices heard after the second try. */
  async silence(why) {
    if (!this.bg) return { silenced: false, still: [], skipped: "no shell" };
    if (this.pageArmed()) return { silenced: false, still: [], skipped: "page armed" };
    const before = await this._status();
    const was = shellAudible({ ...before, pageIdle: true });
    const armed = before.bg?.armed === true;
    if (!armed && !was.audible) return { silenced: false, still: [] }; // nothing of the shell's: no call, no log
    const r = armed || was.who.includes("bgvoice") ? await this._disarm(`page-${why}`) : null;
    if (r && Array.isArray(r.spoken)) {
      try {
        this.onSpoken(r);
      } catch {}
    }
    this.log("shell-silenced", { why, armed, who: was.who, spoken: Array.isArray(r?.spoken) ? r.spoken.length : 0, finished: r?.finished || "" });
    const still = await this.verify(why);
    return { silenced: Boolean(r), still };
  }

  /** Is anything of the shell still sounding? Logged, stopped once more, checked again. */
  async verify(why, attempt = 1) {
    await this.wait(this.verifyMs);
    const st = await this._status();
    const a = shellAudible({ ...st, pageIdle: this.pageIdle() });
    if (!a.audible) return [];
    this.log("speech-still-audible", { why, who: a.who, attempt, holder: st.owner?.holder || "", armed: st.bg?.armed === true });
    if (attempt >= 2) return a.who;
    if (a.who.includes("bgvoice")) await this._disarm(`page-${why}-again`);
    return this.verify(why, attempt + 1);
  }
}
