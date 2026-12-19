// attention.js: spoken attention requests, the page's part (2026-12-04, L-125).
//
// The bridge (bridge/app/attention.py) knows what waits on him (the fleet's ask ledger), which
// tier each is, the words, and what was already said; the page alone knows whether he is in the
// middle of something. So the page only decides WHEN, and claims the line from the bridge
// (POST api/attention/say) at that moment, which marks it said for every device:
//   - urgent: in the first gap after the reply that is playing (urgentGap): nothing playing or
//     queued, no talk open, nothing held for after one, not handed to the shell, not muted,
//     no other app holding the audio (a phone call), 2.5 s after the last reply sentence.
//   - routine: a real pause (routineGap): all of that, plus no reply of his on its way (thinking
//     or awaiting), no live handoff, and nothing at all happening for ROUTINE_QUIET_MS.
// It is said through the page's own speak path in the operator's voice (app.js), so every rule
// that holds for a line holds for it. The ones said stay as notices above the transcript: a tap
// opens that session, the X dismisses it; both are kept on the bridge (never said again).
// Since Dec 17 (L-299) every request is a pill at once, and only one that may interrupt him
// (interrupt.js: Important high, or an agent he started with in the last hour) is said, after its
// pill is on screen; the line is no longer written into the chat on screen.
// Setting "attentionVoice" (global): "on" (default), "urgent" (urgent only) or "off".
// Pure apart from what it is given; node tested (tests/attention.test.mjs).

export const SETTING = "attentionVoice";
export const MODES = ["on", "urgent", "off"];
export const SETTLE_MS = 2500; // quiet this long after speech or a reply sentence (as blockedvoice.js)
export const ROUTINE_QUIET_MS = 30000; // a routine line waits for this long a pause
export const POLL_MS = 10000;

/** The setting's value, any garbage read as the default "on". */
export function modeOf(v) {
  return MODES.includes(v) ? v : "on";
}

/** A gap an urgent line may start in. f: {speaking, talking, waiting, away, quiet, muted,
 *  interrupted, elsewhere (another device speaks), replyAt, playEnd, now}. */
export function urgentGap(f = {}) {
  if (f.speaking || f.talking || f.waiting || f.away || f.quiet || f.muted || f.interrupted || f.elsewhere) return false;
  const now = f.now ?? Date.now();
  return now - (f.replyAt || 0) >= SETTLE_MS && now - (f.playEnd || 0) >= SETTLE_MS;
}

/** Is he in the middle of something right now (for the routine pause)? */
export function busy(f = {}) {
  return Boolean(f.speaking || f.talking || f.waiting || f.thinking || f.awaiting || f.handoff);
}

/** A real pause a routine line may start in: an urgent gap, nothing of his on its way, no live
 *  handoff, and nothing at all for ROUTINE_QUIET_MS (busyAt: the last moment busy() was true). */
export function routineGap(f = {}, quietMs = ROUTINE_QUIET_MS) {
  if (!urgentGap(f) || busy(f)) return false;
  const now = f.now ?? Date.now();
  const last = Math.max(f.busyAt || 0, f.replyAt || 0, f.playEnd || 0);
  return now - last >= quietMs;
}

/** Should the page ask the bridge for a line now? listing: GET api/attention's answer. */
export function wantSay(listing, f = {}, mode = "on") {
  const m = modeOf(mode);
  if (m === "off" || !listing?.due) return null;
  const routineOk = m === "on" && Boolean(listing.due.routine) && routineGap(f);
  const urgentOk = Boolean(listing.due.urgent) && urgentGap(f);
  if (!urgentOk && !routineOk) return null;
  return { routine: routineOk };
}

/** The notices to show: every request he has neither opened nor dismissed, said or not (Dec 17,
 *  L-299: the pill comes first, the line after it, and a request that may not interrupt him waits
 *  only as its pill). One folded away unsaid (its agent was announced recently) still waits. */
export function notices(listing) {
  return (listing?.items || []).filter((it) => it && (!it.done || it.done === "folded"));
}

/** "FitBot would like to talk" and its headline, for a notice. */
export function noticeWords(it, nameOf = () => "") {
  const who = (it?.sid && nameOf(it.sid)) || it?.agent || "An agent";
  const urgent = it?.tier === "urgent";
  return {
    title: `${urgent ? "Urgent: " : ""}${who} ${it?.hard_block ? "is blocked and needs you" : "would like to talk"}`,
    text: [it?.headline, urgent && it?.why ? it.why[0].toUpperCase() + it.why.slice(1) : ""].filter(Boolean).join(". "),
  };
}

/** Keeps the last moment he was busy (busy()), from the page's 1 s tick. */
export class BusyClock {
  constructor(now = Date.now()) {
    this.busyAt = now; // a page just loaded counts as busy: no routine line in its first moments
  }
  note(f = {}) {
    if (busy(f)) this.busyAt = f.now ?? Date.now();
    return this.busyAt;
  }
}
