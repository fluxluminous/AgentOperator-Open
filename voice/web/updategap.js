// When the page takes a new build (Dec 5, 2026). Until then it waited for 2 quiet minutes (plus
// "speech in the last minute" for up to 20), which he never gives: tonight's fixes reached his
// phone 10 to 40 minutes after they were live, while he kept hitting bugs already fixed. Now it
// reloads at the next natural pause of GAP_MS (not talking, not recording, nothing playing, his
// words not on their way, no text being typed, no files in the tray or uploading), and at once
// when the app comes back to the front with nothing blocking. Never while hidden (a reload in the
// background boots a page that cannot start the mic there, 2026-11-11). Session, typed words, mic
// mode and Lightning round on or off survive the reload (saveVoiceStateForReload, prefs).
//
// Dec 6 (the 1:57 AM reload landed 9 s after a Lightning round move, while he was still taking in
// where he was): it never lands mid-arrival (a move or a tapped notice still saying why he is
// there), within MOVE_QUIET_MS of a move, or while a reply's sentences are still coming in
// (REPLY_QUIET_MS after the last one). Logged update-deferred {why, reason}.

//
// Dec 6, 7:55 PM (his phone stayed on dd57add352 from 6:52 PM through four deploys): driving, in
// the Lightning round, Waiting for Hey. In Waiting for Hey every sound opens a clip that is only
// checked for "Hey <name>" (road noise made clips of 12 s, 40 s, 223 s, back to back), and such a
// clip counted as "recording", so the page logged update-deferred recording / playing / recording
// from 7:27 to 7:55 PM and never reloaded. There was no cap. Now (bounded delivery):
//  - A Waiting for Hey clip is a recording only while it can still be his wake ("Hey" comes
//    first: its first WAKE_WINDOW_MS, an early wake check in flight or matched, or a whole-clip
//    wake check still running). After that it is the radio or the road (recordingNow).
//  - Waiting for Hey, the Lightning round, driving mode and hands-free are not reasons to wait.
//  - Cap: pending CAP_MS with no gap, the soft waits (a reply or line playing, a move, an arrival,
//    a reply coming in, words in the field) are passed over, and it reloads at the next sentence
//    boundary. Never while hidden, never mid-recording, mid-send or with files in the tray or a key
//    just pressed (updateBlock with capped).
//  - While pending: update-pending {reason, waitedMs} every PENDING_LOG_MS, then update-applied
//    {waitedMs, capped} (UpdatePending).

export const GAP_MS = 3000;
export const MOVE_QUIET_MS = 15000; // after a Lightning round move or a tapped notice
export const REPLY_QUIET_MS = 3000; // after a sentence of a reply arrived in the session on screen
export const REPLAY_MAX_AGE_MS = 5 * 60 * 1000; // a cut reply older than this is not said again after a reload
export const CAP_MS = 3 * 60 * 1000; // pending this long: the next sentence boundary, soft waits passed over
export const PENDING_LOG_MS = 30 * 1000; // update-pending is logged this often while it waits
export const WAKE_WINDOW_MS = 4000; // a Waiting for Hey clip can still be "Hey <name>" this long (wakeprobe.js EARLY_WAKE.maxMs is 3.8 s of audio)
export const SHOW_AFTER_MS = 5000; // the "Update now" pill shows once it has waited this long (a normal gap takes about 3 s)
// A conversation he is having (the owner, Dec 12, 2026, 2:32 AM, driving, mid-talk with The Surveyor: an
// update came 35 s after a reply he heard, as he was about to answer): no reload within CONVO_HEARD_MS
// after a reply he heard ended while he sent a message in the last CONVO_SENT_MS. A soft wait: the
// cap passes over it, and a Lightning round keeps its own 3 s gap (Dec 7).
export const CONVO_HEARD_MS = 45 * 1000;
export const CONVO_SENT_MS = 3 * 60 * 1000;
/** Is he in a back-and-forth now? f: heardAgoMs (since a reply he heard ended), sentAgoMs (since his
 *  last message), round (Lightning round on). */
export function inConversation(f = {}) {
  if (f.round || f.heardAgoMs == null || f.sentAgoMs == null) return false;
  return f.heardAgoMs < CONVO_HEARD_MS && f.sentAgoMs < CONVO_SENT_MS;
}
/** Is an update known to be under way (the bridge said it is restarting, or this page is reloading
 *  into a new build)? Then a failed load says nothing of its own: the update line says it (Dec 12:
 *  "Couldn't load the sessions. Retrying. The Mac had a problem." in red during a normal update). */
export const RESTART_KNOWN_MS = 3 * 60 * 1000;
export function updateKnown({ restartingAt = 0, updateGoing = false, deployReleased = false } = {}, now = Date.now()) {
  return Boolean(updateGoing || deployReleased || (restartingAt && now - restartingAt < RESTART_KNOWN_MS));
}

/** Is a talk of his open, one a reload would cut? m: the mic's state this moment:
 *  hold (a press), talk (the shell's own talk: lock screen, a button), dict (a message being
 *  dictated, also after a wake), pipeline (utterances being transcribed or sent), wakeChecks
 *  (finished Waiting for Hey clips still being checked for a wake), seg (the detector's open clip,
 *  or null): {standby (opened in Waiting for Hey), ageMs, early: {inflight, matched}}.
 *  A Waiting for Hey clip with no wake heard, past its first WAKE_WINDOW_MS, is not his talk: it
 *  is only listened to for a wake, and "Hey" comes first. */
export function recordingNow(m = {}) {
  if (m.hold || m.talk || m.dict || (m.pipeline || 0) > 0 || (m.wakeChecks || 0) > 0) return true;
  const s = m.seg;
  if (!s) return false;
  if (!s.standby) return true; // hands-free: every clip is a message
  if (s.early?.matched || s.early?.inflight) return true;
  return (s.ageMs ?? 0) < WAKE_WINDOW_MS;
}

/** Why the page may not reload into a new build at this moment, or null. f: the page's facts:
 * hidden (the app is in the background), recording (recordingNow), sending (words being
 * transcribed, or a resend waiting), playing (a reply or a line playing or queued), typing (the
 * text field has focus with words in it), keyRecent (a key in the field in the last GAP_MS), files
 * (files in the tray: they would be lost), uploading, speechAgoMs (hands-free only, null in Waiting
 * for Hey: since speech was last heard; under GAP_MS he is talking), arriving (a move or a notice
 * tap still saying why he is there), movedAgoMs (since the last move), replyAgoMs (since a sentence
 * of a reply arrived in the session on screen), midSentence (a clip is sounding now).
 * capped: pending CAP_MS: only hidden, recording, sending, uploading, files, a key just pressed and
 * the sentence sounding hold it (the typed words are kept by the reload). */
export function updateBlock(f = {}, { capped = false } = {}) {
  if (f.hidden) return "hidden";
  if (f.recording) return "recording";
  if (f.sending) return "sending";
  if (capped) {
    if (f.uploading) return "uploading";
    if (f.files) return "files";
    if (f.keyRecent) return "typing";
    if (f.midSentence) return "mid-sentence";
    return null;
  }
  if (f.arriving) return "arriving";
  if (f.playing) return "playing";
  if (f.movedAgoMs != null && f.movedAgoMs < MOVE_QUIET_MS) return "moved";
  if (f.replyAgoMs != null && f.replyAgoMs < REPLY_QUIET_MS) return "reply-arriving";
  if (f.uploading) return "uploading";
  if (f.files) return "files";
  if (f.typing || f.keyRecent) return "typing";
  if (f.speechAgoMs != null && f.speechAgoMs < GAP_MS) return "speech";
  if (inConversation(f)) return "conversation";
  return null;
}

/** One check of the waiting reload. quietSince: when the current pause began (0: none yet);
 * lastActivityAt: his last voice activity (talking, sending, a reply playing); foreground: the
 * app just came back to the front (or was reopened): go at once if nothing blocks; capped: past
 * the cap (or his own Update now): go at the first moment nothing hard blocks (no pause needed).
 * Returns {go, quietSince, block}. */
export function updateTick(f, quietSince, now, { lastActivityAt = 0, foreground = false, gapMs = GAP_MS, capped = false } = {}) {
  const block = updateBlock(f, { capped });
  if (block) return { go: false, quietSince: 0, block };
  if (foreground || capped) return { go: true, quietSince: quietSince || now, block: null };
  const since = quietSince || now;
  return { go: now - Math.max(since, lastActivityAt || 0) >= gapMs, quietSince: since, block: null };
}

/** Does the bridge serve another build than this page runs? (unknown either side: no) */
export function versionDiffers(pageVersion, bridgeVersion) {
  return Boolean(pageVersion && bridgeVersion && pageVersion !== bridgeVersion);
}

/** The reload into a new build, from the moment the page learns of it until it goes: one per page.
 *  seen(bridgeVersion, why, now): a health poll, the stream back after a bridge restart
 *  ("reconnect"), the app back in front, or the bridge's reload_now saw the bridge's build; a
 *  different one starts the wait (true when it started now). hurry(now): his Update now, the cap
 *  at once. tick(facts, now, opts): one check (updateTick, capped after capMs); returns
 *  {go, block, capped, waitedMs, log: {ev, data} | null}: update-pending every logMs while it
 *  waits, update-applied when it goes. show(now): the pill is due. */
export class UpdatePending {
  constructor({ pageVersion = null, capMs = CAP_MS, gapMs = GAP_MS, logMs = PENDING_LOG_MS } = {}) {
    Object.assign(this, { pageVersion, capMs, gapMs, logMs });
    this.since = 0;
    this.why = null;
    this.target = null;
    this.quietSince = 0;
    this.loggedAt = 0;
    this.forced = false;
    this.done = false;
  }

  get pending() {
    return this.since > 0 && !this.done;
  }

  seen(bridgeVersion, why = "health", now = Date.now()) {
    if (!versionDiffers(this.pageVersion, bridgeVersion)) return false;
    this.target = bridgeVersion;
    if (this.since) return false;
    Object.assign(this, { since: now, why, quietSince: 0, loggedAt: 0, done: false });
    return true;
  }

  hurry(now = Date.now(), why = "button") {
    if (!this.since || this.done) Object.assign(this, { since: now, why, quietSince: 0, loggedAt: 0, done: false });
    this.forced = true;
  }

  capped(now = Date.now()) {
    return this.forced || (this.since > 0 && now - this.since >= this.capMs);
  }

  show(now = Date.now()) {
    return this.pending && now - this.since >= SHOW_AFTER_MS;
  }

  tick(f, now = Date.now(), { lastActivityAt = 0, foreground = false } = {}) {
    if (!this.pending) return { go: false, block: null, capped: false, waitedMs: 0, log: null };
    const capped = this.capped(now);
    const t = updateTick(f, this.quietSince, now, { lastActivityAt, foreground, gapMs: this.gapMs, capped });
    this.quietSince = t.quietSince;
    const waitedMs = now - this.since;
    const base = { why: this.why, from: this.pageVersion, to: this.target, capped, ...(this.forced ? { forced: true } : {}) };
    let log = null;
    if (t.go) {
      this.done = true;
      log = { ev: "update-applied", data: { ...base, waitedMs, foreground: foreground || undefined } };
    } else if (!this.loggedAt || now - this.loggedAt >= this.logMs) {
      this.loggedAt = now;
      log = { ev: "update-pending", data: { ...base, reason: t.block || "gap", waitedMs } };
    }
    return { go: t.go, block: t.block, capped, waitedMs, log };
  }
}

export const RESUME_MAX_AGE_MS = 5 * 60 * 1000; // an older resume record is not this reload's

/** What an update reload keeps beyond the prefs (Lightning round on or off and its agent, its done
 *  list, driving mode, mute, the session's saved speed are prefs already). s: {micOn, standby,
 *  handsFreeSentAt, activeId, typed, partial, lastPlay, tempSpeed, rapid: {on, firstAction, visit,
 *  trail, visited, skipped, cycle}}. Plain data, for sessionStorage. */
export function resumeRecord(s = {}, now = Date.now()) {
  const r = s.rapid || null;
  return {
    t: now, update: true,
    micOn: Boolean(s.micOn), handsFree: Boolean(s.micOn && !s.standby), handsFreeSentAt: s.handsFreeSentAt || 0,
    activeId: s.activeId ?? null, typed: s.typed || "", partial: s.partial || "",
    lastPlay: s.lastPlay || null,
    tempSpeed: s.tempSpeed ?? null,
    rapid: r?.on ? {
      firstActionDone: !r.firstAction, // he had acted since the app opened: the round goes on moving him
      visit: r.visit ? { ...r.visit } : null, // the current stop (what was said there, his answer)
      trail: [...(r.trail || [])], visited: [...(r.visited || [])], skipped: [...(r.skipped || [])], cycle: [...(r.cycle || [])],
    } : null,
  };
}

/** After an update reload, what comes back. saved: resumeRecord's record (or null); now; activeId:
 *  the session the page reopened on; rapidOn: the round is on (prefs). Returns null when there is no
 *  record for this load, else {handsFree, handsFreeSentAt, tempSpeed, rapid: null | {firstActionDone,
 *  visit (only if it is the stop he is on), trail, visited, skipped, cycle}}. */
export function restorePlan(saved, { now = Date.now(), activeId = null, rapidOn = false } = {}) {
  if (!saved || !saved.update || now - (saved.t || 0) > RESUME_MAX_AGE_MS) return null;
  const r = saved.rapid;
  return {
    handsFree: Boolean(saved.micOn && saved.handsFree),
    handsFreeSentAt: saved.handsFreeSentAt || 0,
    tempSpeed: saved.tempSpeed ?? null,
    rapid: rapidOn && r ? {
      firstActionDone: Boolean(r.firstActionDone),
      visit: r.visit && r.visit.sid === activeId ? r.visit : null,
      trail: r.trail || [], visited: r.visited || [], skipped: r.skipped || [], cycle: r.cycle || [],
    } : null,
  };
}

/** How many sentences the reply playing here has, for reloadReplay's "heard to the end": the
 *  sentences the page holds for it (its own sentence events) or, when it has none, the count the
 *  arrival plan said it with (lastPlay.of). A reply the plan took from the bridge's unheard set or
 *  the round's receipts has no sentence events here: on Dec 6, 11:49 PM, ext-3b4a90fb90, heard to
 *  its end (9 of 9) 36 s before an update reload, was counted 0 sentences, judged "cut" and said
 *  again from its first sentence ("a finished reply never repeats", e8bbf5fb). */
export function replayCount(pageTexts, of = 0) {
  const page = (pageTexts || []).filter((t) => t != null && String(t).trim()).length;
  return Math.max(page, Number(of) || 0);
}

/** After an update reload: is the reply that was playing in the session on screen said again?
 *  last: what the page saved before it reloaded ({sid, turn, startedAt, at (last sentence heard
 *  or started), n (its sentences), done (indexes heard), stopped (his own stop or pause)}).
 *  Heard to the end: no (never replayed from the top). Answered since it started (a message of his
 *  in that session): no (never a question he already answered). His own stop or pause: no (the
 *  reply waits for his press). Another session on screen now, or too old: no. Otherwise (cut
 *  before its end): no as well, "cut-silent": it stays silent until his press (the owner, Dec 10, 2026:
 *  "It should not pick up after a crash", [the owner's words, omitted]; reloadsilent.js). Until then
 *  (Dec 6) it was said again from its first sentence. Returns {play, why}. */
export function reloadReplay(last, { activeId = null, answeredAt = 0, now = Date.now() } = {}) {
  if (!last || last.turn == null) return { play: false, why: "none" };
  if (last.sid !== activeId) return { play: false, why: "other-session" };
  if (now - (last.at || last.startedAt || 0) > REPLAY_MAX_AGE_MS) return { play: false, why: "old" };
  const n = Number(last.n) || 0;
  const done = new Set(last.done || []);
  if (n > 0 && done.size >= n) return { play: false, why: "heard" };
  if (answeredAt && answeredAt >= (last.startedAt || 0)) return { play: false, why: "answered" };
  if (last.stopped) return { play: false, why: "his-stop" };
  return { play: false, why: "cut-silent" };
}
