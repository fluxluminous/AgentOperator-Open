// nowplaying-native.js: the shell's system media controls for agent speech (2026-11-11,
// NowPlaying.swift). The owner: [the owner's words, omitted]
//
// 
//
// The page tells the shell what its reply is doing (playing, paused, none) and the agent's
// name; the shell shows that on the lock screen and in Control Center (never the words) and
// sends Pause, Play, Stop, Next and Previous back here ("remote"), where the transport bar's
// own functions run them, so there is one state. While the page is away the shell's
// background voice answers them itself and says so on return (bgvoice.js afterReturn).
// Switch: localStorage "fleetvoice.nowPlaying" = "off" (or ?nowplaying=0): no card, no
// commands (sent to the shell, remembered there). Older shells have no NowPlaying plugin:
// nothing here runs.

/** The switch (pure; get reads localStorage). Default on. */
export function nowPlayingOn(get = (k) => localStorage.getItem(k), search = "") {
  try {
    if (/[?&]nowplaying=0\b/.test(search)) return false;
    return get("fleetvoice.nowPlaying") !== "off";
  } catch {
    return true;
  }
}

/** The reply's state for the card (pure). Status sounds are not in the speech queue. */
export function replyState({ active, paused, armed, linger = false }) {
  if (armed) return "none"; // away: the shell's background voice reports its own
  if (!active) return linger ? "paused" : "none";
  return paused ? "paused" : "playing";
}

/** After a reply ends the card stays (paused) this long, so Play and Pause in Control Center,
 * on the lock screen and on AirPods still come here and never start another app's music
 * (2026-11-12 13:30: the card went 2 s after the reply and Play opened Apple Music). Play then
 * does what the bar's Play does (the unheard reply, else the last one). */
export const NP_LINGER_MS = 30000;

/** The card lingers (pure): within NP_LINGER_MS of the last reply's end, and only while the page
 * runs (visible, or its native audio kept through the background): a frozen page could not
 * answer Play, nor take the card down. */
export function lingerOn({ until, now, awake }) {
  return Boolean(awake && until && now < until);
}

/** What a command does here (pure): the shell decided it from the state it showed. A side key
 *  with the app away (ButtonRunner, NowPlaying.swift sideAct): a sentence back or on, or a speed
 *  step, on the reply the page is saying. */
export function remoteAction(act) {
  return ["pause", "resume", "stop", "next", "previous", "sentencePrev", "sentenceNext", "messagePrev", "messageNext", "faster", "slower"].includes(act) ? act : null;
}

/** A resume from the pause for navigation directions (by "nav", NavPause.swift) is held while he
 *  records: his own talking always wins (pure). Every other command acts as before. */
export function navResumeHeld({ by, act, recording }) {
  return by === "nav" && act === "resume" && Boolean(recording);
}

/** A nav resume starts the interrupted sentence again (the owner, 2026-12-01: [the owner's words, omitted]
 ): each queue item is one sentence, so the paused
 * clip goes back to its start. Every other resume goes on from the spot. */
export function navRewinds({ by, act }) {
  return by === "nav" && act === "resume";
}

export class NativeNowPlaying {
  constructor(plugin, log = () => {}) {
    this.plugin = plugin;
    this.log = log;
    this.last = "";
  }

  static available() {
    return Boolean(typeof window !== "undefined" && window.Capacitor?.Plugins?.NowPlaying?.update);
  }

  configure(on) {
    return this.plugin.configure({ on: Boolean(on) }).then(
      (r) => (this.log("nowplaying-config", { on: Boolean(on), enabled: r?.enabled }), r),
      () => null,
    );
  }

  /** Sent only when something changed (called often). next / previous: the bar's Next and
   * Previous can act now; the shell greys the lock screen's buttons out otherwise (2026-11-12,
   * The owner: Next with nothing next did nothing). */
  update({ state, title, player, backend, next = true, previous = true }) {
    const sig = JSON.stringify([state, title, player, backend, Boolean(next), Boolean(previous)]);
    if (sig === this.last) return;
    this.last = sig;
    this.plugin.update({ state, title: title || "", player: player || "", backend: backend || "native", next: Boolean(next), previous: Boolean(previous) }).catch(() => {});
  }

  onRemote(fn) {
    this.plugin.addListener?.("remote", fn);
  }
}
