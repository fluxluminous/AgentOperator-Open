// transport.js: the playback transport bar beside the status pill (Previous, Play/Pause, Stop,
// Next, Speed), pure. app.js gathers the facts, this decides what each button shows and does.
//
// The owner, 2026-11-11: [the owner's words, omitted]
// 
//
// Facts (all booleans unless noted):
//   active      something is loaded: a clip playing, fetched or waiting (queue.isActive)
//   paused      held where it is: our Pause, the lock screen, the system paused the element
//   routeHeld   held because the headphones switched away (routewatch.js)
//   holding     he is holding the mic: listening wins, the bar dims and takes no touches
//   hasCurrent  a reply is (or was last) being spoken and its bubble is on the page
//   elapsedMs   how far into that reply's bubble the audio is
//   hasPrev     a spoken message before the current one
//   hasNext     a message after the current one that can be spoken (or a later reply queued)
//   hasUnheard  a reply in this session not heard yet, newer than his last message
//   hasReplies  any reply in this session that can be spoken (the bar shows)
//   hasLatest   a reply newer than his last message (readstate.js mayPlayGeneral; absent: as
//               hasReplies). The owner, 2026-12-03: once he has sent a message, Play never plays
//               or resumes a reply from before it; only that reply's own play button does.
//   roundOn     Lightning round is on: its next-agent button shows, also with nobody waiting (the owner,
//               Dec 6, 6:25 PM: [the owner's words, omitted]); a press with
//               nobody left gives the nothing feedback.

export const RESTART_AFTER_MS = 3000; // Previous restarts the reply once past this, else goes back one
export const SPEEDS = [0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5, 4]; // up to 4x (the owner, 2026-11-12)

/** Play/Pause: what a tap does. */
export function playAction(f) {
  if (f.active) {
    if (f.routeHeld) return "play-on-phone";
    return f.paused ? "resume" : "pause";
  }
  if (f.hasUnheard) return "play-unheard";
  if (f.hasLatest ?? f.hasReplies) return "play-last";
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
 * on its way, Play while held (by him, the system or a lost headset) or with nothing loaded. */
export function transportView(f) {
  const playing = Boolean(f.active && !f.paused && !f.routeHeld);
  const play = playAction(f);
  return {
    visible: Boolean(f.active || f.hasReplies || f.roundOn), // the next-agent button shows also in a session with nothing to play
    dim: Boolean(f.holding),
    playing,
    play: {
      icon: playing ? "pause" : "play",
      label: playing ? "Pause" : f.active ? "Resume" : f.hasUnheard ? "Play the newest unheard reply" : play ? "Play the last reply" : "Nothing new to play",
      enabled: play != null,
    },
    prev: { enabled: prevAction(f) != null, label: prevAction(f) === "restart" ? "Back to the start of this reply" : "Previous message" },
    stop: { enabled: stopAction(f) != null, label: "Stop" },
    // Next is always the next message here, its normal look (the owner, Dec 5, 11:55 PM: [the owner's words, omitted]
    // ; from 9:03 PM until then it turned amber and went to
    // the next agent when this one had no further reply).
    next: { enabled: nextAction(f) != null, label: "Next message" },
    // Lightning round: a separate next-agent button in the bolt's amber, shown only while the mode is
    // on (the owner, Dec 5, 11:55 PM: [the owner's words, omitted]
    // ); from Dec 6, 6:25 PM to Dec 8 whether or not anyone
    // waited. Since Dec 8, 2:40 AM ([the owner's words, omitted]
    // , H-046): with nobody to go to (roundNext false) it is vacant, its
    // place kept (shown stays true, so nothing beside it moves) but empty and not pressable.
    // roundNext undefined (an older caller): as before, there.
    agent: { shown: Boolean(f.roundOn), enabled: Boolean(f.roundOn && f.roundNext !== false), vacant: Boolean(f.roundOn && f.roundNext === false), label: "Next agent" },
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
