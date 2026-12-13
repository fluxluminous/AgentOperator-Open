// nativehold.js: a Bluetooth button's talk that the app records itself, shown on screen.
//
// A hold that starts while the page is away (locked, another app) is recorded by the app
// (OwnMic.swift, or Push to Talk), not the page. When he then opens the app with the button
// still down, the page draws that talk as its own button hold (the same "Holding" look and
// grabbable card), so a finger takes the same gestures as on any button hold: slide up cancels,
// down puts the words in the text field, sideways sends silently (the owner, 2026-11-28: [the owner's words, omitted]
// ). The page decides what the app does with the recording
// through ButtonLink.dictation, and decides the clip itself when it arrives (locktalk.js claim).
// Pure; tests/nativehold.test.mjs.

/** A recording older than this is a leftover, never a talk still held: the app's own cap on a
 *  held talk (30 minutes since 2026-12-10, PTTPress and OwnMicPress maxOpenMs; was 5) plus a
 *  minute. */
export const NATIVE_HOLD_MAX_MS = 31 * 60 * 1000;

/** The app's open Bluetooth button recording in its pending list (PushToTalk.pending items):
 *  its uid, or null. */
export function openButtonTalk(items, now = Date.now()) {
  for (const it of Array.isArray(items) ? items : []) {
    if (!it || !it.uid || it.state !== "recording" || it.source !== "ble") continue;
    if (typeof it.created === "number" && now - it.created > NATIVE_HOLD_MAX_MS) continue;
    return it.uid;
  }
  return null;
}

/** What a gesture on screen asks of the app's recording. gesture: "cancel" | "text" | "quiet" | null.
 *  act: the ButtonLink.dictation kind to send now (null: nothing, the button's release decides).
 *  fate: what the page does with the clip if it arrives here. The app has no text field, so a
 *  slide to text ends the recording as a send and the page puts the clip's words in the field. */
export function gestureAct(gesture) {
  if (gesture === "cancel") return { act: "cancel", fate: "cancel" };
  if (gesture === "quiet") return { act: "quiet", fate: "quiet" };
  if (gesture === "text") return { act: "send", fate: "text" };
  return { act: null, fate: null };
}

/** A clip the page took from the app (locktalk.js take), by the fate its talk got on screen.
 *  "drop": nothing sent; "text": the words into the text field; "quiet": sent, its reply not
 *  spoken; "send": sent as usual; "release": not this screen's session, the app sends it. */
export function clipPlan(fate, { quiet = false, here = true } = {}) {
  if (fate === "cancel") return "drop";
  if (fate === "text") return "text";
  if (!here) return "release";
  return fate === "quiet" || quiet ? "quiet" : "send";
}

// ---- a talk the app records is open: no new speech starts (the owner, 2026-11-28) ----
// [the owner's words, omitted]
// The page hears of the app's own
// talks through PushToTalk "ptt" events even while it is hidden (locked, another app), and holds
// every reply that arrives until the talk is over and his message has gone.

/** A talk with no word from the app for this long is taken as over (a lost end): past the app's
 *  30 minute cap on a held talk (2026-12-10; was 10 minutes), so no reply plays over a long hold. */
export const NATIVE_TALK_OPEN_MAX_MS = 31 * 60 * 1000;
/** Released and being sent: speech waits at most this long for the send. */
export const NATIVE_TALK_SEND_MAX_MS = 30 * 1000;
/** A talk missing from the app's list this soon after its begin may not be stored yet. */
const NATIVE_TALK_LIST_GRACE_MS = 5000;

/** The app's talks open on this device, from their begin until his message is sent (or nothing
 *  was kept). Fed by the "ptt" events and the pending lists. Each feed returns true when the
 *  last open talk just closed. Pure; tests/nativehold.test.mjs. */
export class NativeTalks {
  constructor() {
    this.m = new Map(); // uid -> { at: begin ms, sending: ms since release (0 while recording) }
  }
  event(ev, now = Date.now()) {
    const was = this.m.size > 0;
    const t = ev?.type;
    const uid = ev?.uid ? String(ev.uid) : "";
    if (t === "begin" && uid) {
      // The app records one talk at a time: one still recording missed its end (released now).
      for (const x of this.m.values()) x.sending ||= now;
      this.m.set(uid, { at: now, sending: 0 });
    } else if (uid && this.m.has(uid)) {
      const x = this.m.get(uid);
      if (t === "recording" || t === "offer" || (t === "end" && ev.kept === true)) x.sending ||= now;
      else if (t === "end" || t === "discarded" || t === "stale" || t === "sent" || t === "failed") this.m.delete(uid);
    }
    return was && this.m.size === 0;
  }
  /** The page took the clip (it sends it itself, or drops it). */
  taken(uid) {
    const was = this.m.size > 0;
    this.m.delete(String(uid || ""));
    return was && this.m.size === 0;
  }
  /** The app's pending list: a talk gone from it, or already sent, is over. */
  items(items, now = Date.now()) {
    const was = this.m.size > 0;
    const list = Array.isArray(items) ? items : [];
    for (const [uid, x] of this.m) {
      const it = list.find((i) => i && String(i.uid) === uid);
      if (!it) {
        if (now - x.at > NATIVE_TALK_LIST_GRACE_MS) this.m.delete(uid);
      } else if (it.state === "sent" || it.sentAt) this.m.delete(uid);
      else if (it.state !== "recording") x.sending ||= now;
    }
    return was && this.m.size === 0;
  }
  open(now = Date.now()) {
    for (const [uid, x] of this.m) {
      if (x.sending ? now - x.sending > NATIVE_TALK_SEND_MAX_MS : now - x.at > NATIVE_TALK_OPEN_MAX_MS) this.m.delete(uid);
    }
    return this.m.size > 0;
  }
}

/** The page takes this clip even when it would leave it to the app (another session's): a
 *  cancel or a slide to text must never be sent by the app, and a talk a finger still holds
 *  waits for the finger. */
export function mustClaim(fate) {
  return fate === "cancel" || fate === "text" || fate === "pending";
}
