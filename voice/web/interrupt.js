// interrupt.js: who may interrupt him with sound or voice (the owner, Dec 17, 9:35 and 9:40 AM, L-299;
// docs/features/voice-app.md V-172, [his quote: V-172.3]). Nothing is announced without a button on
// screen he can press, and agents he is not working with should not break in to say they are blocked.
//
// A spoken heads-up (the attention line, the blocked line) or a bell (Flow, One) is allowed only for:
//   (a) an ask marked Important high (the ask ledger's `important`), or
//   (b) an agent he himself started with in the last hour: he switched to it by his own way (wake word,
//       a tap on its row, the next or a swipe, a new session) and then sent it a message, when that
//       agent had nothing open for him at his arrival (no question, prompt, block or verdict). A relayed
//       note or a hold on its row ("tell X ...") to an agent with nothing open counts too. A message
//       to an agent he arrived at by its own call (a notice, a round stop, a banner, Flow carrying him)
//       or to one that was waiting on him is an answer, never a start.
// Everything else waits silently as its pill at the top (red when blocked).
// Pure apart from the store given (prefs: get/set); node tested (tests/interrupt_1217.test.mjs).

export const STARTED_MS = 60 * 60 * 1000; // "the last hour"
export const KEY = "startedByHim"; // prefs: {sid: ms of his last start there}
const MAX_KEEP = 60;
/** Ways of arriving that are the agent's call, not his: a message after one of these is an answer. */
export const AGENT_LED = new Set(["chip", "notice", "banner", "rapid", "agent", "mirror", "restore", "load", "auto", "receipts", "health", "blocked", "alert", "flow", "handoff", "agent-round"]);

/** Is this arrival his own start? by: the switch's way; open: that agent had something open for him. */
export function ownStart(by, open = false) {
  return !open && !AGENT_LED.has(String(by || "")) && !String(by || "").startsWith("flow");
}

/** May this item interrupt him? important: the ask's Important value; startedAt: his last start there. */
export function mayInterrupt({ important = "", startedAt = 0 } = {}, now = Date.now(), ms = STARTED_MS) {
  if (String(important || "").toLowerCase() === "high") return { ok: true, why: "important" };
  if (startedAt && now - startedAt <= ms && now >= startedAt - 60000) return { ok: true, why: "started" };
  return { ok: false, why: startedAt ? "started-long-ago" : "not-started" };
}

/** The pills with the red (blocked) ones first, each group in its own order (Dec 17: a red pill always
 *  sits on top, ahead of the newest-first order). top(c): is this one on top. */
export function redFirst(items = [], top = () => false) {
  const up = [], rest = [];
  for (const c of items) (top(c) ? up : rest).push(c);
  return [...up, ...rest];
}

/** His starts, kept in prefs (a reload keeps them). arrive() at each switch, sent() at each message of his. */
export class StartedBy {
  constructor(prefs = null) {
    this.prefs = prefs;
    this.arrival = null; // {sid, own}
  }
  read() {
    const v = this.prefs?.get?.(KEY, {});
    return v && typeof v === "object" ? v : {};
  }
  arrive(sid, by, open = false) {
    if (!sid) return null;
    this.arrival = { sid, own: ownStart(by, open), by: String(by || "") };
    return this.arrival;
  }
  /** He sent sid a message now: a start when he arrived there his own way. True when recorded. */
  sent(sid, now = Date.now()) {
    if (!sid || this.arrival?.sid !== sid || !this.arrival.own) return false;
    const m = { ...this.read(), [sid]: now };
    const keep = Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, MAX_KEEP);
    this.prefs?.set?.(KEY, Object.fromEntries(keep));
    return true;
  }
  /** He gave sid work without going there (a relayed note, a hold on its row): a start unless sid
   *  had something open for him (then it is an answer). True when recorded. */
  gave(sid, open = false, now = Date.now()) {
    if (!sid || open) return false;
    const m = { ...this.read(), [sid]: now };
    this.prefs?.set?.(KEY, Object.fromEntries(Object.entries(m).sort((a, b) => b[1] - a[1]).slice(0, MAX_KEEP)));
    return true;
  }
  at(sid) {
    return Number(this.read()[sid]) || 0;
  }
}
