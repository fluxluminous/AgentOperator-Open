// nexturgent.js: the button action "Next most urgent agent" (catalogue id nextUrgent; the owner, Dec 6
//
// The order is the Lightning round's own (app.js rapidQueue: rapidfire.js openItems, rotate, the
// loop items and failed sends), on or off; this file never ranks anything itself. It only walks
// that list: the session on screen is left out, and so is one this action already took him to in
// the last WALK_MS unless something new arrived there (a key it did not have then). A visit through
// it marks nothing done: the round's own rules for his own visit decide that.
//
// Pure, node tested (tests/nexturgent.test.mjs).

export const NEXT_URGENT = "nextUrgent";
/** How long a session this action took him to is passed over (nothing new there). */
export const WALK_MS = 5 * 60 * 1000;
const WALK_MAX = 30;

const keysOf = (c) => (c?.keys?.length ? c.keys : c?.key ? [c.key] : []);

/** Where the next press goes. queue: the Lightning round's ordered list, best first; walked:
 *  [{sid, keys, at}] (walkedAdd); activeId: the session on screen. Returns {to, left, passed}: to,
 *  the entry to go to (null: nobody); left, how many remain after it; passed, how many were left
 *  out as walked already. */
export function nextUrgent(queue = [], walked = [], { activeId = "", now = Date.now(), windowMs = WALK_MS } = {}) {
  const recent = new Map((walked || []).filter((w) => w?.sid && now - (w.at || 0) < windowMs).map((w) => [w.sid, w]));
  const seen = new Set();
  const open = [];
  const again = []; // walked with nothing new: they come round again after the unvisited (Dec 17)
  let passed = 0;
  for (const c of queue || []) {
    if (!c?.sid || c.sid === activeId || seen.has(c.sid)) continue;
    seen.add(c.sid);
    const w = recent.get(c.sid);
    if (w && keysOf(c).every((k) => (w.keys || []).includes(k))) {
      passed++;
      again.push({ c, at: w.at || 0 });
      continue;
    }
    open.push(c);
  }
  // Every agent in the queue still needs him: a visit without an answer never removes it (his words,
  // With nobody unvisited, the one walked longest ago comes round again (cycled); nobody only when the
  // queue (the agents needing him, the one on screen aside) is empty.
  if (!open.length && again.length) {
    again.sort((a, b) => a.at - b.at);
    return { to: again[0].c, left: again.length - 1, passed, cycled: true };
  }
  return { to: open[0] || null, left: Math.max(0, open.length - 1) + again.length, passed };
}

/** The walk after this action took him to entry c (its keys now), newest last, old ones dropped. */
export function walkedAdd(walked = [], c, now = Date.now(), windowMs = WALK_MS) {
  if (!c?.sid) return [...(walked || [])];
  const keep = (walked || []).filter((w) => w?.sid && w.sid !== c.sid && now - (w.at || 0) < windowMs);
  return [...keep, { sid: c.sid, keys: [...keysOf(c)], at: now }].slice(-WALK_MAX);
}

/** May the press act now? Never over his words: a talk held or open, the mic starting, a dictation
 *  or a release window still deciding (the round's own "pressing" facts), nor out of a prompt card
 *  that holds a message of his. Returns null (go) or why not. */
export function blockedNow({ talking = false, promptHeld = false } = {}) {
  if (talking) return "talking";
  if (promptHeld) return "prompt-holds-message";
  return null;
}
