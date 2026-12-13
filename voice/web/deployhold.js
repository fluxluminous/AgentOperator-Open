// deployhold.js: whether this page holds a voice deploy right now (the "recording" it reports to
// the bridge, which never restarts while any page reports it). Pure, so node tests run it.
//
// Only real activity holds a deploy: talking or holding, transcribing, sending, a reply audibly
// playing right now, and waiting for a reply for a bounded time after the send. A reply that is
// paused, parked (switched away from) or muted holds nothing, however long it waits
// (2026-11-19: a paused reply's queue kept one page "recording" for half an hour, so no deploy
// could land). A wake-phrase check in standby is not talking either.

/** Waiting for a reply holds a deploy this long after the send, then no longer. */
export const AWAIT_REPLY_HOLD_MS = 2 * 60 * 1000;
/** A reply that sounded this recently still holds (the gap between two of its clips). */
export const AUDIBLE_GRACE_MS = 5000;

/**
 * A tracker: call it with a snapshot of the page each time; it keeps the moments it needs.
 * snapshot: { talking, transcribing, sending, audible, muted, awaitingReply }
 * Returns true while the page holds a deploy.
 */
export function deployHold() {
  let awaitingSince = 0;
  let lastAudibleAt = 0;
  return (s, now = Date.now()) => {
    if (s.awaitingReply) awaitingSince ||= now;
    else awaitingSince = 0;
    if (s.audible && !s.muted) lastAudibleAt = now;
    else if (s.muted) lastAudibleAt = 0; // muted: its place is held, nothing sounds
    if (s.talking || s.transcribing || s.sending) return true;
    if (lastAudibleAt && now - lastAudibleAt < AUDIBLE_GRACE_MS) return true;
    return Boolean(awaitingSince && now - awaitingSince < AWAIT_REPLY_HOLD_MS);
  };
}

/**
 * The narrower hold a Lightning round's deploy waits for (the owner, Dec 7, 2026: a fix reaches him at
 * the next 3 s gap): speaking, recording or sending only. Waiting for a reply is not part of it
 * (the bridge's own turn in flight stands for that). Reported beside the full hold as `voice`;
 * outside a round the bridge reads only the full hold. Same snapshot, same return as deployHold.
 */
export function voiceHold() {
  const hold = deployHold();
  return (s, now = Date.now()) => hold({ ...s, awaitingReply: false }, now);
}
