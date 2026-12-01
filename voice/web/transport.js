// transport.js: the playback transport bar beside the status pill (Previous, Play/Pause, Stop,
// Next, Speed), pure. app.js gathers the facts, this decides what each button shows and does.
//
// Previous, Play/Pause, Stop, Next (only when there is a next) and the speeds: intuitive
// navigation controls.
//
// Facts (all booleans unless noted):
//   active      something is loaded: a clip playing, fetched or waiting (queue.isActive)
//   paused      held where it is: our Pause, the lock screen, the system paused the element
//   routeHeld   held because the headphones switched away (routewatch.js)
//   holding     the owner is holding the mic: listening wins, the bar dims and takes no touches
//   hasCurrent  a reply is (or was last) being spoken and its bubble is on the page
//   elapsedMs   how far into that reply's bubble the audio is
//   hasPrev     a spoken message before the current one
//   hasNext     a message after the current one that can be spoken (or a later reply queued)
//   hasUnheard  a reply in this session not heard yet
//   hasReplies  any reply in this session that can be spoken

export const RESTART_AFTER_MS = 3000; // Previous restarts the reply once past this, else goes back one
export const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5, 4]; // up to 4x

/** Play/Pause: what a tap does. */
export function playAction(f) {
  if (f.active) {
    if (f.routeHeld) return "play-on-phone";
    return f.paused ? "resume" : "pause";
  }
  if (f.hasUnheard) return "play-unheard";
  if (f.hasReplies) return "play-last";
  return null;
}

/** Previous: back to the start of this reply once past ~3 s, otherwise the message before. */
export function prevAction(f) {
  if (f.hasCurrent && f.active && f.elapsedMs > RESTART_AFTER_MS) return "restart";
  if (f.hasPrev) return "previous";
  if (f.hasCurrent && f.active) return "restart";
  return null;
}

export const nextAction = (f) => (f.hasNext ? "next" : null);
export const stopAction = (f) => (f.active ? "stop" : null);

/** What the bar shows. The Play/Pause face follows the real audio: Pause while it plays or is
 * on its way, Play while held (by the owner, the system or a lost headset) or with nothing loaded. */
export function transportView(f) {
  const playing = Boolean(f.active && !f.paused && !f.routeHeld);
  const play = playAction(f);
  return {
    visible: Boolean(f.active || f.hasReplies),
    dim: Boolean(f.holding),
    playing,
    play: {
      icon: playing ? "pause" : "play",
      label: playing ? "Pause" : f.active ? "Resume" : f.hasUnheard ? "Play the newest unheard reply" : "Play the last reply",
      enabled: play != null,
    },
    prev: { enabled: prevAction(f) != null, label: prevAction(f) === "restart" ? "Back to the start of this reply" : "Previous message" },
    stop: { enabled: stopAction(f) != null, label: "Stop" },
    next: { enabled: nextAction(f) != null, label: "Next message" },
  };
}

/** The speed choices, with the stored one added when it is not a standard step (1.1x). */
export function speedOptions(current) {
  const cur = Math.round(Number(current) * 100) / 100;
  const list = [...SPEEDS];
  if (Number.isFinite(cur) && !list.includes(cur)) list.push(cur);
  return list.sort((a, b) => a - b);
}

export const fmtSpeedShort = (v) => `${Math.round(v * 100) / 100}x`;
