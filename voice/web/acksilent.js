// acksilent.js: acknowledgements are shown, never spoken (Dec 6, 2026).
//
// Asked at about 1:20 AM: "In lightning round, an agent's plain 'got it' is never spoken. Outside
// lightning round it currently still is. Should acknowledgements also go unspoken everywhere,
// shown but silent?" The owner: "Yes, to both." So a reply of kind "ack" (replykind.js) is shown in
// the transcript and not spoken, in or out of Lightning round, on the phone and on the Mac.
//
// The rule (ackSilence):
//   - a declared [ack] is always silent (from its first sentence);
//   - a guessed ack (the unlabeled fallback: short, no question) is silent only when it is not the
//     direct reply to a message he sent in that session: a turn his own message started (origin
//     "him", or none: the app's own turns), the answer the fleet carried back to his question
//     ("answer"), or a voice follow-up he asked for, is spoken as before, so a short real answer
//     ("Yes, it is deployed.") is never lost; so is a reply the agent or the bridge marked for him
//     ([attention], or lifted because it needs him: "FitBot needs you to pick a vendor.");
//   - Lightning round keeps its earlier rule for a reply held in a session he was moved away from
//     (an ack there is held as heard, whatever started it).
// AckGate: the sentences of a turn that may become a silent guessed ack wait while the reply so far
// is still short with no question; they go out in order as soon as it is longer or asks him, and
// at its end only when it is not an acknowledgement.
//
// Pure. Node tested (tests/acksilent.test.mjs).

import { isShort, asksHim, replyKind } from "./replykind.js";
import { ackVerdict } from "./owedanswers.js";

// Since Dec 16 (his word, Dec 15 about 6 PM, H-024): a bare acknowledgement stays silent only when he
// is about to be moved to another agent: a Lightning round (not the round for one agent), or Flow with
// another agent ready inside his circle. On one agent with nobody waiting to take him (always so in One)
// it is spoken. And the Flow bell never rings for one (bareAck, the test of owedanswers.js).

/** Is he about to be moved to another agent? round: a Lightning round runs; agentRound: the round for
 *  one agent; flow: Flow is on; face: flow or one; othersReady: another agent inside his circle is ready. */
export function ackMovePending({ round = false, agentRound = false, flow = false, face = "flow", othersReady = false } = {}) {
  if (agentRound) return false;
  if (round) return true;
  return Boolean(flow && face !== "one" && othersReady);
}

/** A bare acknowledgement (owedanswers.js ackVerdict: declared [ack], one sentence, at most 5 words,
 *  no question to him). */
export const bareAck = ({ texts = [], declared = null, name = "" } = {}) => ackVerdict({ texts: (texts || []).filter(Boolean), declared, name })?.verdict === "silent";

/** Did his own message start this turn (so its reply answers him directly)? origin: the bridge's
 *  turn origin (none for the app's own turns); followup: a voice follow-up. */
export function toHisMessage(origin, followup = false) {
  if (followup) return true;
  const o = String(origin ?? "");
  return o === "" || o === "him" || o === "answer";
}

/** Whether a reply of this kind is kept silent, and why. kind: replyKind's kind; declared: the
 *  agent's marker kind; toHim: toHisMessage; away and rapid: a reply held in a session he was moved
 *  away from in Lightning round. Returns {silent, how: "declared" | "guessed" | null, why}. */
export function ackSilence({ kind, declared = null, toHim = true, away = false, rapid = false } = {}) {
  if (String(declared || "").toLowerCase() === "ack") return { silent: true, how: "declared", why: "declared" };
  if (kind !== "ack") return { silent: false, how: null, why: "not-ack" };
  if (rapid && away) return { silent: true, how: "guessed", why: "lightning-round-away" };
  if (toHim) return { silent: false, how: "guessed", why: "reply-to-his-message" };
  return { silent: true, how: "guessed", why: "not-his-message" };
}

/** Holds the sentences of turns that may turn out a silent guessed ack (see the header). */
export class AckGate {
  constructor(max = 50) {
    this.turns = new Map();
    this.max = max;
  }
  /** Is this turn gated (held so far)? */
  has(turn) {
    return this.turns.has(turn);
  }
  /** Gate a turn from its start. */
  open(turn) {
    if (turn == null || this.turns.has(turn)) return;
    this.turns.set(turn, { items: [], texts: [], real: false });
    while (this.turns.size > this.max) this.turns.delete(this.turns.keys().next().value);
  }
  /** One sentence: what to say now (in order). declared: the turn's kind so far ("news" or
   *  "needs" lets it go at once). */
  push(turn, item, text, name = "", declared = null) {
    const st = this.turns.get(turn);
    if (!st || st.real) return [item];
    st.items.push(item);
    st.texts.push(String(text || ""));
    const d = String(declared || "").toLowerCase();
    if (d !== "news" && d !== "needs" && isShort(st.texts) && !asksHim(st.texts, name)) return [];
    st.real = true;
    const out = st.items;
    st.items = [];
    return out;
  }
  /** The turn ended: {say, silent, kind}. say: the held sentences to say now (none when the whole
   *  reply is an acknowledgement); silent: the held ones kept silent. */
  end(turn, text, declared = null, name = "") {
    const st = this.turns.get(turn);
    this.turns.delete(turn);
    if (!st) return { say: [], silent: [], kind: null };
    const texts = text ? [text] : st.texts;
    const kind = replyKind({ texts, declared, name }).kind;
    if (kind === "ack") return { say: [], silent: st.items, kind };
    return { say: st.items, silent: [], kind };
  }
}
