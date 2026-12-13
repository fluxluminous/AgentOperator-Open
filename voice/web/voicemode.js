// voicemode.js: how an addressed message ("Hey FitBot, ...") ends, the pure parts
// (node-testable). The owner, 2026-11-10: after [the owner's words, omitted] everything he says is one message
// to that agent until a real pause; no closing phrase needed. A closing phrase ("send it",
// "that's all") still sends early and is never part of the text (wake.js stripEndPhrase).
//
// The seam for future voice modes is the policy object: app.js asks messagePolicy() for
// one, and the dictation loop only ever calls policy.decide(snapshot). Today there are two:
//   pauseToSend  a wake or relay message: SEND_PAUSE_MS of silence sends it
//   manualSend   a tap to talk: only an end phrase, a tap or the "send or cancel?" answer
//   buttonSend   a button pairing (the watch): a "start" message opens, a "stop" sends
// A later [the owner's words, omitted] mode is manualSend for wakes too; a headphone
// button or ring is buttonSend with its own start and stop source.

export const SEND_PAUSE_MS = 2500; // silence that ends and sends an addressed message
export const FOLLOW_UP_MS = 5000; // after the send chime, speech within this goes to the same agent
export const SEND_PAUSE_MIN_SEC = 1.5;
export const SEND_PAUSE_MAX_SEC = 6;

/** The Settings value (seconds) to milliseconds, clamped; anything odd is the default. */
export function sendPauseMs(sec) {
  const n = Number(sec);
  if (sec == null || sec === "" || !Number.isFinite(n)) return SEND_PAUSE_MS;
  return Math.round(Math.min(SEND_PAUSE_MAX_SEC, Math.max(SEND_PAUSE_MIN_SEC, n)) * 1000);
}

/**
 * Pause to send. decide(snapshot) -> "send" | "wait" | "drop":
 *   now, lastVoiceAt  ms clock; lastVoiceAt is the last frame the detector called speech
 *   speaking          a detector segment (or a hold) is still open: never send mid-segment
 *   pending           parts still being transcribed or wake-checked: never send without them
 *   hasWords          at least one transcribed part
 *   followUp          a follow-up window message: an empty one is dropped after the pause
 * A pause shorter than pauseMs never ends the message, so it is sent once, whole.
 */
export function pauseToSend({ pauseMs = SEND_PAUSE_MS, followUpMs = FOLLOW_UP_MS } = {}) {
  return {
    name: "pause",
    pauseMs,
    followUpMs,
    decide({ now, lastVoiceAt = 0, speaking = false, pending = 0, hasWords = false, followUp = false } = {}) {
      if (speaking || pending > 0) return "wait";
      if (now - lastVoiceAt < pauseMs) return "wait";
      if (hasWords) return "send";
      return followUp ? "drop" : "wait"; // a bare wake keeps waiting (greeting, then the silence timeout)
    },
  };
}

/** The old way: pauses never send; an end phrase, a tap or "send" after the question does. */
export function manualSend() {
  return { name: "manual", pauseMs: 0, followUpMs: 0, decide: () => "wait" };
}

// A button pairing (the Apple Watch, 2026-11-10; later a ring or a headphone button): a
// "start" message opens the message to the session on screen, a "stop" message sends it.
// Pauses never send. maxMs is the safety net for a stop that never comes (the watch went
// out of range): the message is sent once nothing is being said or transcribed.
export const BUTTON_MAX_MS = 120000;

/** Button start, button end. decide() waits; past maxMs it sends what was said (or drops
 * an empty message). The long-silence "send or cancel?" question is off for this policy. */
export function buttonSend({ maxMs = BUTTON_MAX_MS, startedAt = 0 } = {}) {
  return {
    name: "button",
    pauseMs: 0,
    followUpMs: 0,
    maxMs,
    decide({ now, speaking = false, pending = 0, hasWords = false } = {}) {
      if (!(maxMs > 0) || now - startedAt < maxMs || speaking || pending > 0) return "wait";
      return hasWords ? "send" : "drop"; // a start with nothing said: dropped quietly
    },
  };
}

/**
 * What a button message does to the page (pure; app.js acts on it). op "start" | "stop".
 *   dict      the open message: {kind} or null
 *   hasSession a session is on screen
 * Returns "open" (start a message), "already" (a start while its message is open), "replace"
 * (another kind of message is open: it is dropped and this one opens), "send", "idle"
 * (a stop with no button message open), "no-session", or "unknown".
 */
export function buttonAction(op, { dict = null, hasSession = true, kind = "watch" } = {}) {
  if (op === "start") {
    if (dict?.kind === kind) return "already";
    if (!hasSession) return "no-session";
    return dict ? "replace" : "open";
  }
  if (op === "stop") return dict?.kind === kind ? "send" : "idle";
  return "unknown";
}

/**
 * The open follow-up window's target, or null. fu = {sid, until} (set when an addressed
 * message is sent). He moved to another session on screen: the window no longer applies.
 * fu.aside: the message went to an agent he is not on ("Quietly / Briefly X": no switch), aside
 * is the session on screen then; the window holds while that one stays on screen.
 */
export function followUpTarget(fu, { now, activeId = null } = {}) {
  if (!fu || !fu.sid || now > fu.until) return null;
  const onScreen = fu.aside || fu.sid;
  if (activeId && activeId !== onScreen) return null;
  return fu.sid;
}

/**
 * Where new speech goes when no message is open:
 *   {kind: "followup", sid}  inside the window: a follow-up to the agent just addressed
 *   {kind: "wake", sid: null} Off: only a wake phrase does anything
 *   {kind: "active", sid}    hands-free: the session on screen, as before
 */
export function speechRoute({ followUp = null, now, activeId = null, standby = false } = {}) {
  const sid = followUpTarget(followUp, { now, activeId });
  if (sid) return { kind: "followup", sid };
  return standby ? { kind: "wake", sid: null } : { kind: "active", sid: activeId };
}

/** The window after a send: {sid, name, prior, until, aside}. aside: the session on screen when
 * the message went to another agent without a switch (followUpTarget), else null. */
export function armFollowUp({ sid, name = "", prior = "standby", aside = null }, now, ms = FOLLOW_UP_MS) {
  if (!sid || !(ms > 0)) return null;
  return { sid, name, prior, until: now + ms, ...(aside && aside !== sid ? { aside } : {}) };
}
