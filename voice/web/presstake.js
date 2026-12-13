// presstake.js: what a talk press takes from the detector's clip already open when it went down. Pure.
//
// Why (2026-11-28): with the mic Waiting for Hey, the detector keeps a clip of whatever is being
// said around the phone, only to check it for "Hey <agent>". A press in the middle of that clip
// used to take the whole clip as the start of the message, so words said before the press were
// sent: 20 s of him explaining the app to his parents (Nov 26, 9:39 PM), 5 s before "can you put
// FitBot on the line?" (Nov 28, 9:24 AM). Nothing said before a press may ever be sent.
//
//   "continue"  hands-free (or a "Hey" message already open): the clip is already his message to
//               this session, the hold goes on with it (as before)
//   "drop"      Waiting for Hey: the clip is not his message; the hold starts at the press, with no
//               pre-roll (the same as a press in silence)
//   "none"      no clip open, or a row's press (it records its own message)

/** standby: Waiting for Hey with no "Hey" message open (app.js standbyIdle). */
export function pressTakesSeg({ hasSeg = false, micOn = false, row = false, standby = false } = {}) {
  if (!hasSeg || !micOn || row) return "none";
  return standby ? "drop" : "continue";
}

/** Milliseconds of audio in a list of frames (16 kHz). */
export function framesMs(frames, rate = 16000) {
  let n = 0;
  for (const f of frames || []) n += f?.length || 0;
  return Math.round((n / rate) * 1000);
}
