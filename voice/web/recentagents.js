// recentagents.js: the agents the owner has been talking to, newest first, for "Swap to the previous
// agent" (a button's double press by default; the owner, 2026-11-19: [the owner's words, omitted]
// ).
//
// "Talking to" means he sent that agent a message (voice or text) or deliberately selected it
// (a tap on its row, a swipe, a spoken switch, a button pick). Receiving a reply, the app
// reopening onto its last session, or a provisional button pick does not count. The list is kept
// in this page's storage (fleetvoice.recentAgents), so it survives a reload, a bridge restart and
// an app relaunch; the app gets a copy for a locked press (buttonmap.js syncPins). Sessions on
// any Mac count: the list holds session ids, the roster says where they are.
//
// Pure; node tested (tests/recentagents.test.mjs).

import { nameLine } from "./blindname.js";

export const RECENT_KEY = "recentAgents";
export const RECENT_MAX = 8;
const SID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;

/** A stored list, cleaned: [{sid, name}] newest first, no repeats, at most RECENT_MAX. */
export function cleanRecent(v, max = RECENT_MAX) {
  const out = [];
  for (const e of Array.isArray(v) ? v : []) {
    const sid = typeof e === "string" ? e : e?.sid;
    if (typeof sid !== "string" || !SID_RE.test(sid) || out.some((x) => x.sid === sid)) continue;
    out.push({ sid, name: String((typeof e === "object" && e?.name) || "").slice(0, 60) });
    if (out.length >= max) break;
  }
  return out;
}

/** He talked to this agent now: it goes first. Returns a new list (the same one when nothing
 *  changed, so a caller can skip saving). */
export function touchRecent(list, sid, name = "", max = RECENT_MAX) {
  const cur = cleanRecent(list, max);
  if (typeof sid !== "string" || !SID_RE.test(sid)) return cur;
  const nm = String(name || "").slice(0, 60);
  if (cur[0]?.sid === sid && (!nm || cur[0].name === nm)) return cur;
  const old = cur.find((x) => x.sid === sid);
  return [{ sid, name: nm || old?.name || "" }, ...cur.filter((x) => x.sid !== sid)].slice(0, max);
}

/** Has touchRecent changed anything? */
export const sameRecent = (a, b) => JSON.stringify(cleanRecent(a)) === JSON.stringify(cleanRecent(b));

/** Where "Swap to the previous agent" goes from `current` (the agent a talk goes to now): the
 *  newest one he talked to that is not the current one. null: there is none. gone: it is not in
 *  the roster now (ended, or its Mac is away); the caller says so and does nothing.
 *  isHere(sid): the session is listed and can be talked to. */
export function swapTarget(list, current, isHere = () => true) {
  const t = cleanRecent(list).find((x) => x.sid !== current);
  if (!t) return null;
  return { sid: t.sid, name: t.name, gone: !isHere(t.sid) };
}

/** The few spoken words when a swap cannot go (nothing changes). */
export function swapRefusal(t) {
  if (!t) return "No previous agent.";
  return t.name ? `${t.name} is not here now.` : "The previous agent is not here now.";
}

/** How a button's agent switch is confirmed. Muted (talkback.js): nothing is spoken, a haptic
 *  instead. Otherwise the agent's name in its own voice (blindname.js nameLine). */
export function switchCue({ muted = false, name = "" } = {}) {
  if (muted) return { speak: null, haptic: true };
  return { speak: nameLine(name), haptic: false };
}

/** How long after a button switch a wake for the agent it switched to is taken as the switch's
 *  own name line heard back by the mic (said by the page or by the app), not as "Hey X". */
export const SWITCH_ECHO_MS = 6000;

/** A button switch selects the agent and says its name, nothing else (the owner, 2026-11-19: [the owner's words, omitted]
 ). At
 *  12:11 PM that day the app said "OperatorLab" on the speaker, the Waiting for Hey mic heard
 *  it, and it opened a message to OperatorLab with the wake tone. last: {sid, at} of the last
 *  button switch; wakeId: the agent a wake matched. True: drop that wake. */
export function switchEchoWake(last, wakeId, now, ms = SWITCH_ECHO_MS) {
  if (!last?.sid || !wakeId || last.sid !== wakeId) return false;
  const age = now - last.at;
  return age >= 0 && age < ms;
}
