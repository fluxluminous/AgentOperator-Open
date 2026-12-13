// clipbind.js: what is spoken is what is shown, and it is lit as it is said (the owner, Dec 6, 2026,
// about 4:00 PM, OperatorLab: "It sounds like you are speaking from the raw messages, but a summary
// was being displayed and no text was being highlighted. It should always be the case that
// whatever you speak, you highlight. So it should be impossible for you to be in summary mode and
// then playing the raw messages underneath. Speak what is being displayed only and highlight it
// always.").
//
// What happened (client.log, Dec 6): 4:02:31.5 PM he tapped OperatorLab's notice. Its newest reply
// f1da1e388b66 started at 4:02:32.157; 0.8 s later the arrival's pile look came back "making"
// (pile-fallback, newest f1da1e388b66) and the pile bubble (its headlines) was drawn with the three
// replies folded under it, f1da1e388b66 among them, so the reply played on (and again after his
// cancelled talk, 4:02:49) inside a hidden bubble: nothing lit. The same at 3:58:40 PM (Lightning
// round, ext-e7326ca6ec folded under the bubble drawn at 3:58:27).
//
// The rule, checked at ONE place, as each clip is about to play (app.js shouldPlay): a reply
// sentence folded under a collapsed pile bubble is never said from underneath it, and the bubble
// never opens for it (only his hand opens it). A clip of a message with no element to light is a
// bug: logged speak-without-highlight, still said only when it is owed or needed (never his answers
// dropped silently).
//
// Pure here (tests/clipbind.test.mjs); app.js gives it the facts.

/** What kind of clip this is, for the binding and the log. */
export function clipKind(meta = {}) {
  const m = meta || {};
  if (m.agentName || m.greeting) return "name";
  if (m.pile) return "summary";
  if (m.ackEl || m.fastAck) return "quick";
  if (m.rapidText || m.loop || m.lineEl || m.loopQ != null) return "line"; // the round's own words for an item (a loop question, its bubble lineEl: loopbubble.js)
  if (m.turn_id != null) return "reply";
  if (m.replay?.el) return "replay";
  return "system"; // a status line, a cue line, a preview: not a message, nothing to light
}

/** The element a pile summary clip lights (Dec 7, 8:55 PM, OPERATOR: the bubble it was planned on
 *  was rebuilt before it sounded, el "gone"): its own bubble while on the page, else the bubble drawn
 *  now when it shows the same pile, else null (a bug: speak-without-highlight). current: the drawn
 *  pile bubble (pileview.js bubble()) or null. */
export function summaryTarget(meta = {}, current = null) {
  const own = meta?.replay?.el;
  if (own?.isConnected) return own;
  if (current?.isConnected && meta?.pile && current.dataset?.hash === meta.pile) return current;
  return null;
}

/** Lines that are not a message's words (a name, a status line): nothing to light. */
export const unbound = (kind) => kind === "name" || kind === "system";

/** His own press (a play button, Previous, the transport): what he chose plays. */
export const pressed = (meta = {}) => Boolean(meta?.force || meta?.replay || meta?.pressed);

/** An item that must not be dropped: owed to him, needed by him, what an arrival came for, or a
 *  reply arriving live (his answer among them). */
export function isNeeded(meta = {}) {
  const m = meta || {};
  // sysLine: a blocked, attention or list round line (loopbubble.js systemLineMeta), always said before it had a bubble.
  return Boolean(pressed(m) || m.heldNeverHeard || m.owed || m.needs || m.rapidText || m.loop || m.fromStart || m.pile || m.live || m.sysLine);
}

/** The decision for a clip about to play. facts: {covered: its reply is folded under a collapsed
 *  pile bubble, visible: an element to light was found}. Returns {act, why}: act is "play",
 *  "covered" (under the folded bubble: not said, and the bubble does not open for it), "expand" (his
 *  own press on a covered reply: his hand opens it, then it plays lit), "play-unbound" (no element:
 *  logged, said because it is needed) or "drop-unbound" (no element: logged, not said).
 *  Since the summary overhaul (Dec 6, about 6:25 PM: [the owner's words, omitted]
 ) the bubble never opens by itself: "expand because no summary yet" is gone; arrival.js
 *  never plans a covered reply, so "covered" is an assertion that logs arrival-plan-vetoed.
 *  found (Dec 10, 2026, 2:21 PM, OKRbot: "the text that OKRbot was speaking was very similar to but
 *  different than the text that was being displayed and it was not highlighting"): the bubble is
 *  shown but the sentence is not in its text (nothing could be lit). The same rule as no element:
 *  logged loudly (why "sentence-not-shown"), said only when needed, never said blind otherwise. */
export function bindDecision(meta = {}, { covered = false, visible = true, found = true } = {}) {
  const kind = clipKind(meta);
  if (unbound(kind)) return { act: "play", why: "not-a-message", kind };
  if (kind === "reply" && covered) {
    if (pressed(meta)) return { act: "expand", why: "his-press", kind };
    return { act: "covered", why: "under-the-bubble", kind };
  }
  if (visible && found) return { act: "play", why: "lit", kind };
  const gone = visible ? "sentence-not-shown" : null;
  return isNeeded(meta) ? { act: "play-unbound", why: gone || "needed", kind } : { act: "drop-unbound", why: gone || "not-needed", kind };
}
