// talkpause.js: a talk press pauses the reply; a press that says nothing gives it back
// (a hold and release over a speaking reply with nothing said lets the reply continue).
//
// Before: once the user took the mic by holding, the reply it cut stayed stopped
// whichever way the hold ended, and a Bluetooth button's hold also ran Stop on top of it
// (a client.log: every b1 hold over a reply logged barge-pause, then "stop" about
// 350 ms later, and never barge-resume). Now a talk that comes to nothing (empty, too short,
// near silence, noise, cancelled, the mic not ready) resumes the reply from the sentence that
// was cut, a hold-play run included. What stays stopped: a message that is sent, words moved
// to the text field, a reply the user had paused before the press, an
// explicit stop or mute meanwhile (they clear the pause).
//
// A talk the app starts itself (the Action button, Siri, the Lock Screen control, Push to
// Talk, a Bluetooth button with the app in the background) takes the floor from the page in
// the shell (VoiceBarge, speech "revoked" by "ptt-..." or "action-..."). The page keeps the
// cut reply while the shell's Push to Talk events say how the recording ended: dropped (too
// short, no voice, cancelled, taken back, transcribed empty) resumes it, anything sent stops
// it, and no word from the shell stops it for good, as before.
//
// Pure: no DOM, no clock of its own; node tested (tests/talkpause.test.mjs).

/** No talk event this soon after the shell took the floor: it was not a talk, stopped for good. */
export const NATIVE_TALK_WAIT_MS = 4000;
/** A talk the app started that never says how it ended within this: stopped for good. */
export const NATIVE_TALK_MAX_MS = 180000;

/** Did the shell take the floor for a talk start (VoiceBarge's why)? "action-stop" is the
 * Action button's Stop slot: an explicit stop, never resumed. "ownmic": a Bluetooth button's
 * press on the always-on mic (OwnMic.swift, build 18), which opens at every down, a single
 * tap's too. "ownmic-send" (build 19) is not a start: that press's words went out over a reply
 * it had left paused, which stops now. */
export function talkRevoke(by) {
  const s = String(by || "");
  return s === "ownmic" || (/^(ptt|action)-/.test(s) && s !== "action-stop");
}

// A reply paused at (or before) the press that started the talk: the Bluetooth button's single
// tap pauses it at its down, and with the app away that same down opens the always-on mic.
// With the phone locked, a second single press must resume where the pause left off (it once
// jumped back to a previous message). client.log: the press paused the reply (remote-command
// pause), the mic's barge took the floor ("ownmic", not known here then), the reply was
// stopped for good (barge-stop), and the second press found nothing paused, so its Play went to
// the newest unheard reply from its start. Now such a reply stays paused where it is (the clip
// keeps its place), and the next Play goes on from there. Only a message that goes out stops it.

/** The shell took the floor for a talk while this reply was paused: keep it paused. */
export function talkKeepsPause({ by, active, paused }) {
  return Boolean(active && paused && talkRevoke(by));
}

/** What a talk's verdict (nativeTalkVerdict) does to a reply kept paused: null (nothing yet),
 * "keep" (it stays paused, resumable from where it was) or "stop" (the user's words went out). */
export function heldTalkOutcome(v) {
  if (!v || v.act === "wait") return null;
  return v.act === "stop" && v.why !== "too old" ? "stop" : "keep";
}

/**
 * A Push to Talk event from the shell while a reply waits on a talk the app started.
 * pend: { uid (the recording, once known), kept (it was kept to be sent), at (ms) }.
 * Returns null (not about this talk) or { act: "wait" | "resume" | "stop", uid?, kept?, why }.
 */
export function nativeTalkVerdict(ev, pend, now) {
  const t = ev?.type;
  if (!pend || !t) return null;
  if (now - (pend.at || 0) > NATIVE_TALK_MAX_MS) return { act: "stop", why: "too old" };
  const uid = ev.uid ? String(ev.uid) : "";
  if (t === "begin") {
    if (pend.uid && uid && uid !== pend.uid) return null; // a second talk: the first one decides
    return { act: "wait", uid: uid || pend.uid || null, why: "begin" };
  }
  if (pend.uid && uid && uid !== pend.uid) return null; // about another recording
  if (t === "end") return ev.kept === false ? { act: "resume", why: "dropped" } : null;
  if (t === "discarded") return { act: "resume", why: "discarded" };
  if (t === "recording" || t === "offer") return { act: "wait", kept: true, why: t };
  if (t === "sent") return { act: "stop", why: "sent" };
  if (t === "failed") {
    if (ev.op === "stt" && ev.reason === "empty") return { act: "resume", why: "empty" };
    if (!uid && !pend.kept && (ev.op === "begin" || ev.op === "capture")) return { act: "resume", why: "not recorded" };
    return uid ? { act: "stop", why: "failed" } : null; // a send that failed: something was said
  }
  return null;
}
