// switchstop.js: the shell's "a switch clears the paused reply" stop, and what it may still stop.
//
// The iPhone app stops a paused reply when the session changes (ButtonLink.noteSwitch, the owner
// 2026-12-01: [the owner's words, omitted]) and
// sends it to the page as a remote "stop" with by "switch". It lands a few hundred ms after the
// page's own switch, which has already ended the old session's reply (selectSession). By then the
// queue holds what the new session says first: in Lightning round its name, then its reply. The
// stop cut that name (the owner, Dec 6, 2:06 AM: [the owner's words, omitted]
// ; 7 arrivals cut tonight, 38 of 142 moves got the late stop). So a switch stop stops only
// speech that is still of another session; speech of the session on screen goes on.
//
// Pure: the caller passes the queue's items (the playing one first) and the session on screen.

/** True when a remote stop sent because of a switch must be ignored: there is speech queued or
 *  playing, and all of it belongs to the session on screen (an item without a session is the
 *  page's own line for it). False for any other stop, or when something of another session is
 *  still there (that one the stop ends, as before). */
export function switchStopSpares({ act, by, items = [], activeId = null } = {}) {
  if (act !== "stop" || by !== "switch") return false;
  const list = items.filter(Boolean);
  if (!list.length) return false;
  return list.every((x) => (x.meta?.sid ?? activeId) === activeId);
}
