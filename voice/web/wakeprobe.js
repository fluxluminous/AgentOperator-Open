// wakeprobe.js: the early wake check in Off (standby), the pure part (node-testable).
// A standby clip used to be wake-checked only after it ended (1 s of silence), so "Hey
// operator, <a whole sentence>" got its listening sound after the whole breath (2026-11-10
// 14:21: 7 s late, the owner could not tell it was listening). Now, while the clip is still
// open, its first seconds are sent for a wake check every few hundred ms; the first match
// plays the listening sound and opens the message at once. The whole clip is still
// transcribed when it ends, so every word after the name is the message.

import { PRE_ROLL_MS } from "./vad.js";

export const EARLY_WAKE = {
  firstMs: PRE_ROLL_MS + 450, // audio so far (the pre-roll included) before the first check
  stepMs: 300, // new audio needed after the previous check came back
  maxMs: PRE_ROLL_MS + 3000, // the name comes first: past this the clip waits for its end (normal check)
  minVoicedMs: 400, // detector speech time, as the standby gate (wakeGate minSpeechMs)
  maxProbes: 8,
};

/** Should the open standby clip get an early wake check now?
 * p: {audioMs, voicedMs, lastAudioMs (audio at the previous check, 0 none), inflight,
 *     probes, done (matched or given up), marginDb (null unknown), minMarginDb} */
export function earlyProbeDue(p = {}, cfg = EARLY_WAKE) {
  if (p.done || p.inflight) return false;
  if ((p.probes || 0) >= cfg.maxProbes) return false;
  const audio = p.audioMs || 0;
  if (audio < cfg.firstMs || audio > cfg.maxMs) return false;
  if ((p.voicedMs || 0) < cfg.minVoicedMs) return false;
  if (p.marginDb != null && p.minMarginDb != null && p.marginDb < p.minMarginDb) return false;
  if (p.lastAudioMs && audio - p.lastAudioMs < cfg.stepMs) return false;
  return true;
}

/** An early check's match is acted on unless it is only a bare name at the end of the prefix
 * so far ("FitBot." cut from "FitBot is down"): that one waits for the whole clip. Nor is
 * "Go to / Show <name>" (switch only): it counts only as the whole utterance ("Show FitBot"
 * cut from "Show FitBot the logs"), so the whole clip decides. */
export function earlyMatchUsable(wake) {
  return Boolean(wake && wake.id && wake.via !== "bare" && wake.via !== "goto");
}

/** How a clip that was woken early resolves once the whole clip is transcribed.
 * sid: the session it was woken for; woke: the whole clip's wake match ({id, rest}) or null.
 * -> {action: "keep", rest} the same name: rest (words after it) is the message so far
 *    {action: "switch"}     another name: that wake wins (the early one is dropped quietly)
 *    {action: "unconfirmed"} no name at the start after all: nothing is sent from Off */
export function resolveEarly(sid, woke) {
  if (woke && woke.id === sid) return { action: "keep", rest: String(woke.rest || "") };
  if (woke) return { action: "switch" };
  return { action: "unconfirmed" };
}
