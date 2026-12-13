// onepress.js: one press closes a prompt (the owner, Dec 6, 2026, 1:10 AM: [the owner's words, omitted]
//
//
//
// ).
//
// What went wrong: his Allow on the self clear card reached the Mac in 30 ms (http 200), and the
// card then stayed as "Done · Allowed from this device." with a Close button for 6 s; he tapped
// it a second later. The terminal's Needs you card did the same ("Done: ..." for 2.5 s), the
// typed-text note ("Sent."), the pairing card after Cancel, and the restart sheet ("Done").
//
// The rule, for every prompt card (approvals.js, needsyou.js): the tap that answers takes the
// card away at once, before the Mac confirms; a second tap of the same answer sends nothing; the
// same request is never shown again while its answer stands. Only when the answer did not land
// (the Mac unreachable, the device unpaired, the terminal did not take it) does the card come
// back, with the existing one-line reason on it: never back silently. Pure: no DOM here.

export const KEEP_MS = 30 * 60 * 1000; // an answered request stays put away this long (the longest approval wait)

/** The answers given on this page, by request id. */
export class OnePress {
  constructor({ now = () => Date.now(), keepMs = KEEP_MS, max = 200 } = {}) {
    this.now = now;
    this.keepMs = keepMs;
    this.max = max;
    this.ids = new Map(); // id -> {at, answer}
  }

  /** He tapped an answer: true the first time (send it), false for any later tap of this
   *  request while that answer stands (a double tap, a second button). */
  answer(id, answer = "") {
    if (!id) return false;
    if (this.answered(id)) return false;
    this.ids.set(String(id), { at: this.now(), answer });
    while (this.ids.size > this.max) this.ids.delete(this.ids.keys().next().value);
    return true;
  }

  /** The request was answered here and must not be shown again. */
  answered(id) {
    const x = id ? this.ids.get(String(id)) : null;
    if (!x) return false;
    if (this.now() - x.at > this.keepMs) {
      this.ids.delete(String(id));
      return false;
    }
    return true;
  }

  /** The answer did not land: the request may be shown (and answered) again. */
  failed(id) {
    if (id) this.ids.delete(String(id));
  }
}

/** What happens to a card after its answer came back. status: the http status (0 = no answer
 *  from the Mac); taken: false when the Mac said it did not take it. Returns
 *  "cleared"  it landed: nothing to show (the card is already gone),
 *  "settled"  someone else answered first or it expired: gone, one line says so,
 *  "restore"  it did not land: the card comes back with the reason line, so he can answer again,
 *  "unpaired" this device lost its pairing: the card comes back with the pair button. */
export function afterAnswer(status, { taken = true } = {}) {
  if (status === 200 && taken !== false) return "cleared";
  if (status === 409) return "settled";
  if (status === 401) return "unpaired";
  return "restore";
}

/** A log field for a request id without anything he could read in it (ids only, no words). */
export const logId = (id) => (id == null ? null : String(id).slice(0, 12));
