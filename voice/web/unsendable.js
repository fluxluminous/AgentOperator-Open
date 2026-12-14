// Sessions the bridge said it does not know (404 "unknown session"): Lightning round never stops
// on one, never speaks its failure as if it were the agent's question and never holds him there
// (ZESTFX, Dec 13, 9:30 AM: the round stopped on ZESTFX, read "Not sent: the Mac doesn't know this
// ZESTFX session any more" to him as its question and held him at it, waiting for an answer that
// could not be sent). He is told once, plainly; the mark lapses after UNSENDABLE_MS or when the
// session is reached again (an attach or a delivery that goes through), so a session the bridge
// finds again comes back into the round by itself.

export const UNSENDABLE_MS = 10 * 60 * 1000;

/** The bridge refused because it does not know the session (status 404, "unknown session"). */
export function unknownSession(status, text) {
  return Number(status) === 404 && /unknown session/i.test(String(text || ""));
}

/** A failed delivery the bridge refused for an unknown session (deliveries' code and reason). */
export function refusedUnknown(it) {
  return Boolean(it && it.code === "refused" && /unknown session/i.test(String(it.reason || "")));
}

/** The plain line for him: no ids, no Terminal, nothing to do (the app finds it again by itself). */
export function unsendableLine(name, { lost = false, round = true } = {}) {
  const who = String(name || "This agent");
  if (lost) return `Not sent: ${who} can't be reached right now. Your words are kept in its chat.`;
  return round ? `${who} can't be reached right now. Skipping it.` : `${who} can't be reached right now.`;
}

export function makeUnsendable({ now = () => Date.now(), ttl = UNSENDABLE_MS } = {}) {
  const marks = new Map(); // sid -> {at, told}
  const live = (sid) => {
    const e = marks.get(sid);
    if (!e) return null;
    if (now() - e.at > ttl) {
      marks.delete(sid);
      return null;
    }
    return e;
  };
  return {
    /** Marked (again): true when it was not marked before. */
    mark(sid) {
      if (!sid) return false;
      const e = live(sid);
      marks.set(sid, { at: now(), told: Boolean(e?.told) });
      return !e;
    },
    has: (sid) => Boolean(sid && live(sid)),
    clear: (sid) => marks.delete(sid),
    /** True once per mark: the one time he is told. */
    tell(sid) {
      const e = live(sid);
      if (!e || e.told) return false;
      e.told = true;
      return true;
    },
  };
}
