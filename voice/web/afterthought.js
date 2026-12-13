// afterthought.js: in a Lightning round, words he starts right after his send moved him belong to the
// agent he just answered, not the one he was moved to (pure; app.js wires it, node tested).
//
// The owner, Dec 10, 2026, about 3:30 PM: [the owner's words, omitted]
// The case (client.log, phone, 2:20 PM by
// the Mac's clock): he answered The Surveyor's L-254 and let go at 14:20:25.010; the round moved him
// to CoinBot at 25.531 and its name started at about 25.66; he pressed again at 26.132 (0.6 s after
// the move, 0.5 s into the name) and said [the owner's words, omitted], which went to
// CoinBot as his answer to its L-87, and the round moved him on again.
//
// His ruling, the same day: [the owner's words, omitted]
// 
//
// The rule (decide): after a move that his send caused (moved), a message he STARTS (press, or the
// start of hands-free speech) while he is still where the round put him goes to the agent he answered
// when it started before the end of the window:
//   - the new agent has started speaking (its name or opening, the first audible start, spokeAt):
//     until bufferMs after that start (setting afterthoughtMs, default 1000);
//   - nothing has sounded there by the time he lets go (muted talk-back, a wait stop, a slow voice):
//     until fallbackMs after the move (4000).
// Started later: the new agent's, as before. Setting afterthought (default on) turns the window off.
//
// Always, whatever the setting (correctness, not a ruling): a message he started BEFORE the move (a
// press while his last send was still committing, a move during a hold) belongs to the agent he was
// with when he started it, so a hold that spans the move never lands on the new agent.

export const SETTING = "afterthought";
export const BUFFER_SETTING = "afterthoughtMs";
export const BUFFER_MS = 1000; // his "one second into a new agent speaking"
export const FALLBACK_MS = 4000; // nothing spoken at that stop: this long after the move
export const BUFFER_MAX_MS = 10000;

/** The buffer setting as a number of milliseconds in range (a bad value: the default). */
export function bufferOf(v) {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.min(BUFFER_MAX_MS, Math.round(n)) : BUFFER_MS;
}

/** The state: the last move his send caused, and when the agent he was moved to first sounded. */
export function createAfterthought() {
  let moved = null; // {from, to, at, sentAt, spokeAt}
  return {
    /** The round moved him from `from` (the agent his send answered) to `to` at `at`. */
    moved({ from, to, at = Date.now(), sentAt = null } = {}) {
      moved = from && to && from !== to ? { from, to, at, sentAt, spokeAt: null } : null;
      return moved;
    },
    /** Something of `sid` started to sound at `at` (the first counts). */
    spoke(sid, at = Date.now()) {
      if (moved && sid === moved.to && moved.spokeAt == null && at >= moved.at) moved.spokeAt = at;
    },
    /** Any other change of where he is (his own switch): the window is gone. */
    clear() {
      moved = null;
    },
    get last() {
      return moved;
    },
  };
}

/** Where a message he started at startAt (while startSid was on screen) goes, when not the agent on
 *  screen now (activeId): {to, why, ms} or null. why: "before-move" (started before the move, always)
 *  or "window" (the afterthought window, when on). ms: from the move to his start. */
export function decide(moved, { startAt, startSid = null, activeId = null, on = true, bufferMs = BUFFER_MS, fallbackMs = FALLBACK_MS } = {}) {
  if (!moved || !moved.from || !moved.to || !Number.isFinite(startAt)) return null;
  if (activeId !== moved.to) return null; // he is no longer where the round put him
  const ms = Math.round(startAt - moved.at);
  if (startAt < moved.at) return startSid === moved.from ? { to: moved.from, why: "before-move", ms } : null;
  if (!on) return null;
  if (startSid && startSid !== moved.to) return null;
  const end = moved.spokeAt != null ? moved.spokeAt + bufferOf(bufferMs) : moved.at + fallbackMs;
  return startAt <= end ? { to: moved.from, why: "window", ms, spoke: moved.spokeAt != null ? Math.round(startAt - moved.spokeAt) : null } : null;
}
