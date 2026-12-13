// reloadsilent.js: after a reload, a crash relaunch or an update reload, a reply that had already
// started playing on this device is never spoken again by itself. It stays silent, shown in the chat
// as usual, and plays only when he presses play on it, from where it stopped.
// The owner, Dec 10, 2026, asked [the owner's words, omitted]
// : 9:00 AM "It should
// not pick up after a crash", about 11:00 AM [the owner's words, omitted]
// 
//
// What happened (his phone's client.log): Dec 9, 8:56:44 PM, operator d046ac89775f, heard 6 of 9,
// the "Update now" reload said it again from its first sentence twice over (arrival-plan route
// reload, then reload-replay "cut"); Dec 10, 7:51:19 AM and 7:54:07 AM, 5125cef1 ext-b0a8fb2771,
// after two web view relaunches (crash-report-prev), the reload arrival said it again from sentence 0
// each time (autoplay-start plan-reload). The Dec 6 rule said a cut reply is [the owner's words, omitted]
// after a reload; his ruling replaces it.
//
// What survives a reload: the page's spoken record (localStorage fleetvoice.spoken: every reply
// sentence begun on this device, or said by the app's own voice away, by turn and index). It is the
// "started before" test. Nothing kept where a reply stopped across a crash (the update reload's
// lastPlay is sessionStorage and only on an update), so the page now keeps one small record per
// reply, its place (localStorage fleetvoice.playPlace: the last sentence begun, its words, and
// whether it was heard to its end), for his press.
//
// The rule (pure here; app.js wires it; tests/reloadsilent.test.mjs):
//  - At load, the turns with any sentence in the spoken record are "started before" (startedTurns).
//  - Such a reply is never queued by the app by itself (speak, the arrival plan, the owed-answer
//    offer): only what the app starts by itself is judged; his press (force), a replay and the app's
//    own lines (system) are never stopped. Its later sentences arriving live are held too: the reply
//    is one thing, and it began before.
//  - A reply never begun before the load is untouched: unheard replies are still owed once ("From
//    earlier" stays).
//  - His own switch to a session after the load (any route but the reload's own restore) hands that
//    session back to the reopen rule (Dec 5, 10:45 PM: [the owner's words, omitted]
//    ): a part-heard reply there plays from its first sentence
//    as before. Only the reload itself is silent.
//  - His press plays it from the sentence where it stopped, that sentence whole (the per-sentence
//    resume rule of Dec 10); from the next one when that sentence was heard to its end; from its
//    start when the place is unknown or it was heard to its very end.

import { locateSentence, planFrom } from "./replay.js";

/** The turn of a spoken key ("<turn>:<index>"); turn ids may hold a colon, the index never. */
export function turnOfKey(key) {
  const s = String(key ?? "");
  const cut = s.lastIndexOf(":");
  return cut > 0 ? s.slice(0, cut) : null;
}

/** The turns with any sentence begun on this device (the spoken record's keys). The app's own
 *  "latest-" numbering is not a reply's. */
export function startedTurns(keys = []) {
  const out = new Set();
  for (const k of keys || []) {
    const t = turnOfKey(k);
    if (t && !t.startsWith("latest-")) out.add(t);
  }
  return out;
}

/** Is this speak one the app starts by itself (the only kind held)? */
export const automaticReply = (meta = {}) => Boolean(meta && meta.turn_id != null && !meta.force && !meta.replay && !meta.system && !meta.sysVoice);

/** The page's hold on the replies begun before it loaded. keys: the spoken record at load. */
export class ReloadSilence {
  constructor(keys = []) {
    this.turns = startedTurns(keys);
    this.back = new Set(); // sessions he switched to since the load: the reopen rule governs them
    this.pressed = new Set(); // turns his press already took up from their place (once)
    this.logged = new Set();
  }

  /** He came to sid (selectSession) by `by`; the reload's own restore is not his switch. */
  arrived(sid, by = "tap") {
    if (sid && by !== "restore") this.back.add(String(sid));
  }

  /** Is this reply of sid held silent (begun before the load, and he has not switched to sid since)? */
  holds(sid, turn) {
    if (turn == null || !this.turns.has(String(turn))) return false;
    return !(sid != null && this.back.has(String(sid)));
  }

  /** Why this speak must not sound ("begun-before-reload"), or null. */
  block(meta = {}, sid = meta?.sid) {
    if (!automaticReply(meta)) return null;
    return this.holds(sid, meta.turn_id) ? "begun-before-reload" : null;
  }

  /** True the first time a turn is blocked in this load (one log line per reply, not per sentence). */
  firstBlock(turn) {
    const t = String(turn);
    if (this.logged.has(t)) return false;
    this.logged.add(t);
    return true;
  }

  /** May his press on this reply start from its place (the first press after the load only)? */
  takePress(turn) {
    const t = String(turn);
    if (!this.turns.has(t) || this.pressed.has(t)) return false;
    this.pressed.add(t);
    return true;
  }
}

export const PLACE_MAX = 40;
export const PLACE_TEXT_MAX = 400;

/** The places after a reply sentence began (heard false) or ended heard (heard true): one record per
 *  turn {sid, i (sentence index), t (its words), h (heard to its end), at}, newest PLACE_MAX kept.
 *  A sentence heard to its end only marks the place it is (an older sentence ending late never moves
 *  it back). Returns the new object, or the same one when nothing changed. */
export function notePlace(places = {}, meta = {}, text = "", { heard = false, now = Date.now() } = {}) {
  if (!meta || meta.turn_id == null || meta.index == null || meta.system || meta.sysVoice) return places;
  const turn = String(meta.turn_id);
  if (turn.startsWith("latest-")) return places;
  const i = Number(meta.index);
  const cur = places[turn];
  if (heard) {
    if (!cur || cur.i !== i || cur.h) return places;
    return { ...places, [turn]: { ...cur, h: true, at: now } };
  }
  const next = { ...places, [turn]: { sid: meta.sid ?? cur?.sid ?? null, i, t: String(text || "").slice(0, PLACE_TEXT_MAX), h: false, at: now } };
  const keys = Object.keys(next);
  if (keys.length <= PLACE_MAX) return next;
  keys.sort((a, b) => (next[a].at || 0) - (next[b].at || 0));
  for (const k of keys.slice(0, keys.length - PLACE_MAX)) delete next[k];
  return next;
}

/** The place for a bubble he pressed: its turn's (turn known), else the newest place of sid whose
 *  sentence is in the bubble's words and whose turn is held (bubbles drawn from history carry no
 *  turn id). Returns {turn, place} or null. */
export function placeFor(places = {}, { sid = null, turn = null, shown = "", held = () => true } = {}) {
  if (turn != null && places[String(turn)]) return { turn: String(turn), place: places[String(turn)] };
  if (turn != null) return null;
  const list = Object.entries(places)
    .filter(([t, p]) => p && p.t && (sid == null || p.sid == null || String(p.sid) === String(sid)) && held(t))
    .sort((a, b) => (b[1].at || 0) - (a[1].at || 0));
  for (const [t, p] of list) if (locateSentence(String(shown || ""), p.t)) return { turn: t, place: p };
  return null;
}

/** Where his press starts in the bubble's shown words: the start of the sentence where it stopped
 *  ("stop"), the end of it when it was heard to its end ("next"), or 0 ("start": the place unknown,
 *  not found in the bubble, or nothing after it). Returns {offset, from}. */
export function pressOffset(shown = "", place = null) {
  const text = String(shown || "");
  if (!place || !place.t) return { offset: 0, from: "start" };
  const at = locateSentence(text, place.t);
  if (!at) return { offset: 0, from: "start" };
  const offset = place.h ? at[1] : at[0];
  if (!offset) return { offset: 0, from: "start" };
  if (!planFrom([text], 0, offset).length) return { offset: 0, from: "start" }; // heard to its very end: from the top
  return { offset, from: place.h ? "next" : "stop" };
}
