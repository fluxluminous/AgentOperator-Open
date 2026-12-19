// Muted sessions (F-178, the owner, Dec 17, 2026)
// One switch per session, on its fleet persona record (fleet/mute.py), served
// by the bridge on its row as `muted` (and `mute_leader`, the project it reports to), so every device
// he uses follows it.
//
// A muted session never reaches out: it is not in his line (next, the pills, the bolt's count, the
// needing-you count), shows no bubble at the top, is never spoken unprompted, never pulls him over.
// Its row stays, dimmed with a small mute mark, and still says quietly that it has something
// ("needs you (muted)"), so nothing is invisible. He can always open it; while he is in it, it is
// a session like any other. One escape: a hard block the fleet lets through (no project leader, or
// one that did not pick it up in time) comes as the red bubble, since a hard block is never hidden.
//
// How it relates to "left out" (nextline.js outOfLine): mute is the session's own lasting switch,
// on every device and in every mode (Flow, One, Lightning, no round), and it also silences the
// bubbles and the voice; his picked group and the operator's exclusion are round choices that only
// shape the line. A muted agent is out of the line first ("muted"); the interrupt rule (V-172) does
// not bring it back, only an open hard block does.

/** The row of a muted session. */
export const isMuted = (row) => Boolean(row && row.muted === true);

/** sid is muted and not the one he is in (in it, it speaks normally). */
export function mutedAway(sid, rows = [], activeId = "") {
  if (!sid || sid === activeId) return false;
  return isMuted((rows || []).find((r) => r?.session_id === sid));
}

/** A muted session's open hard block that reaches him anyway: an attention item of that session
 *  with hard_block (the bridge lists only those the fleet lets through: a block held for a project
 *  leader is not in its list until it escalates). attn: the attention items. */
export const hardBlockThrough = (sid, attn = []) => (attn || []).some((it) => it?.sid === sid && it.hard_block);

/** The session is kept quiet now: muted, not the one he is in, and no hard block through. */
export function quietNow(sid, { rows = [], activeId = "", attn = [] } = {}) {
  return mutedAway(sid, rows, activeId) && !hardBlockThrough(sid, attn);
}

/** The attention items he may see or hear: a muted session's only for a hard block let through. */
export function attnAudible(items = [], rows = [], activeId = "") {
  return (items || []).filter((it) => !mutedAway(it?.sid, rows, activeId) || it.hard_block);
}

/** A phone alert row he may be pulled over by: a muted session's only at priority 3 (a hard
 *  block). source: the session the alert names. */
export function alertAudible(row, rows = [], activeId = "") {
  const sid = row?.source || row?.sid || "";
  return !mutedAway(sid, rows, activeId) || Number(row?.priority) >= 3;
}

/** The session sheet's words. */
export const muteLabel = (row) => (isMuted(row) ? "Unmute" : "Mute");
export function muteNote(row) {
  if (!isMuted(row)) return "It can reach out to you: spoken, in your line and at the top.";
  const lead = String(row?.mute_leader || "").trim();
  return lead
    ? `Muted. It talks to you through ${lead}, its project leader. A hard block still reaches you.`
    : "Muted. What it needs stays quietly on its row. A hard block still reaches you.";
}
