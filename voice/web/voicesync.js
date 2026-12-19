// Session voices changed outside this page (an agent's set_session_voice, another device's
// picker) reach the voice this page speaks in. app.js keeps state.voiceBy[sid] from the moment
// it opened a session, and voiceFor() prefers it over the roster row, so without this a change
// made elsewhere was never heard until the session was reopened (2026-11-28, Sketch2CNC kept
// speaking am_liam after it set af_sarah and then my:sketch-maker).
//
// Two ways in, one rule: the bridge's value wins unless this page has a change of its own that
// the bridge may not have seen yet. editedAt[sid] is Infinity while this page's own save is in
// flight and the time it settled after; a roster asked before that time can be stale.

/** Mark a local edit of sid's voice: pending until settle() is called. */
export function makeEditClock() {
  const at = {};
  return {
    at,
    begin(sid) { at[sid] = Infinity; },
    settle(sid, now = Date.now()) { at[sid] = now; },
  };
}

const same = (a, b) => a && b && a.voice === b.voice && a.speed === b.speed;

/** Take the bridge's voice for each session this page holds one for. rows: roster rows
 * ({session_id, voice, speed}); askedAt: when that roster (or event) was asked for.
 * Returns the ids whose voice changed. Only ids already in voiceBy are touched: the rest
 * read the roster row through voiceFor() already. */
export function syncVoices(voiceBy, rows, { askedAt, editedAt = {}, clamp = (s) => s } = {}) {
  const changed = [];
  for (const r of rows || []) {
    const sid = r?.session_id;
    if (!sid || !r.voice || !(sid in voiceBy)) continue;
    if ((editedAt[sid] ?? -Infinity) >= askedAt) continue; // our own change may not be in it
    const next = { voice: String(r.voice), speed: clamp(Number(r.speed ?? 1)) };
    if (same(voiceBy[sid], next)) continue;
    voiceBy[sid] = next;
    changed.push(sid);
  }
  return changed;
}

/** The bridge's voice_changed event ({session_id, voice, speed}): same rule, asked now. */
export function applyVoiceEvent(voiceBy, ev, opts = {}) {
  if (!ev?.session_id || !ev.voice) return [];
  const row = { session_id: ev.session_id, voice: ev.voice, speed: ev.speed };
  // An event is news even for a session this page has not opened yet: hold it, so voiceFor()
  // does not wait for the next roster poll.
  if (!(ev.session_id in voiceBy)) voiceBy[ev.session_id] = null;
  const out = syncVoices(voiceBy, [row], { askedAt: opts.now ?? Date.now(), ...opts });
  if (voiceBy[ev.session_id] === null) delete voiceBy[ev.session_id];
  return out;
}

/** The one speed every agent speaks at (the owner, 2026-12-17)
 *  as the bridge's rows carry it: the first finite row speed, or null
 *  while this page has a voice save of its own the rows may not have seen (any edit at or after
 *  askedAt, or in flight). */
export function bridgeSpeed(rows, { askedAt, editedAt = {}, clamp = (s) => s } = {}) {
  if (Object.values(editedAt).some((t) => t >= askedAt)) return null;
  for (const r of rows || []) {
    const n = Number(r?.speed);
    if (r?.speed != null && Number.isFinite(n)) return clamp(n);
  }
  return null;
}
