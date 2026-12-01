// The holders of the mic button's hold (a second finger placed on the button keeps the same
// hold when the first finger lets go). Pure: no DOM. The hold belongs to the set of holders that pressed it; it ends only
// when the last of them lets go. One of them, the owner, steers the swipe gestures, and only
// while it is the only finger down: the other fingers' touches (a thumb scrolling the
// transcript, a second finger joining on the button) never read as a swipe.
//
// Not every holder is a finger (holding the remote button, pressing the on-screen button, then
// releasing the remote acts like a two finger transfer on the screen). A Bluetooth button or the Space key holds
// the same way, with no position (x and y null): it is never counted as a finger, so it never
// blocks a finger's swipe, and a finger landing on a hold that no finger holds takes the
// gestures at once ("take"), measured from where it landed.
//
// Swipes are measured in one continuous "effective" position that starts where the hold was
// pressed. While the owner is not alone its movement is left out; when it is alone again
// (or another finger takes over after the owner lifts) the effective position goes on from
// where it was, so a handoff or a moment of two fingers never moves the gesture by itself.

export function newHoldPointers() {
  return { pts: new Map(), owner: null, off: { x: 0, y: 0 }, eff: { x: 0, y: 0 }, stale: false };
}

const isFinger = (p) => p.x != null && p.y != null;

/** The fingers among the holders (a remote button or a key is not one). */
export function fingerCount(s) {
  let n = 0;
  for (const p of s.pts.values()) if (isFinger(p)) n++;
  return n;
}

/** A holder that is not a finger (a remote button, the Space key) holds the hold. */
export function otherHolders(s) {
  return s.pts.size - fingerCount(s);
}

/** A holder down. A finger gives x and y; a remote button or a key gives null. "press": the
 *  first (the hold starts); "join": another holder joins a hold in progress; "take": a finger
 *  joins a hold no finger holds, and steers its gestures from where it landed; "same":
 *  already counted. */
export function holdDown(s, id, x = null, y = null) {
  if (s.pts.has(id)) return "same";
  const fingersBefore = fingerCount(s);
  s.pts.set(id, { x, y });
  if (s.pts.size === 1) {
    s.owner = id;
    s.off = { x: 0, y: 0 };
    s.eff = { x, y };
    s.stale = false;
    return "press";
  }
  if (x == null || y == null || fingersBefore > 0) return "join";
  s.owner = id;
  s.off = { x: 0, y: 0 };
  s.eff = { x, y };
  s.stale = false;
  return "take";
}

/** A pointer moved. Returns the effective position to measure the swipe on, or null when
 *  this move is not a swipe (not the owner, or another finger is down: on the button, or
 *  `others` elsewhere on the screen). */
export function holdMove(s, id, x, y, others = 0) {
  const p = s.pts.get(id);
  if (!p || !isFinger(p)) return null;
  const prev = { x: p.x, y: p.y };
  p.x = x;
  p.y = y;
  if (id !== s.owner) return null;
  if (fingerCount(s) > 1 || others > 0) {
    s.stale = true; // the owner's movement now is the hand shifting, not a swipe
    return null;
  }
  if (s.stale) {
    s.off = { x: prev.x - s.eff.x, y: prev.y - s.eff.y }; // go on from where the gesture was
    s.stale = false;
  }
  s.eff = { x: x - s.off.x, y: y - s.off.y };
  return { ...s.eff };
}

/** A holder let go (a finger lifted or was cancelled, the remote button or the key went up).
 *  "release": it was the last one (the hold ends); "handoff": the one finger left now owns
 *  the hold; "unfingered": the last finger lifted and a remote button or a key still holds
 *  (the caller decides: a gesture armed by that finger acts now, else the hold goes on);
 *  "lift": another holder left, the hold goes on; "none": not one of ours. */
export function holdUp(s, id) {
  const gone = s.pts.get(id);
  if (!gone) return "none";
  s.pts.delete(id);
  if (!s.pts.size) {
    s.owner = null;
    return "release";
  }
  if (s.owner === id) s.owner = null;
  const fingers = [...s.pts].filter(([, p]) => isFinger(p));
  if (s.owner == null && fingers.length === 1) {
    const [[nid, p]] = fingers;
    s.owner = nid;
    s.off = { x: p.x - s.eff.x, y: p.y - s.eff.y }; // measured from where it is now
    s.stale = false;
    return "handoff";
  }
  if (isFinger(gone) && !fingers.length) {
    s.owner = s.pts.keys().next().value; // a holder that is not a finger: no gestures of its own
    return "unfingered";
  }
  return "lift";
}

/** A holder lets go: does the talk end now? armed: the gesture the fingers armed (a slide:
 *  "cancel" | "text" | "quiet"), or null. -> { r: holdUp's answer, ends }, ends:
 *  "release": it was the last holder, the talk ends under its rules (a finger: at once, as
 *    armed; the remote button: its hold-back moment; the key: at once);
 *  "act": the last finger lifted with a slide armed while the remote button (or the key)
 *    still holds: the slide acts now, and that holder's later release ends nothing;
 *  null: the talk goes on under the holders left. */
export function letGo(s, id, armed = null) {
  const r = holdUp(s, id);
  if (r === "release") return { r, ends: "release" };
  if (r === "unfingered" && armed) return { r, ends: "act" };
  return { r, ends: null };
}
