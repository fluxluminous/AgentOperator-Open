// A send of his held by a question on an agent's screen is never silent (Dec 12, 2026 report).
//
// What went wrong: FitBot's card was closed twice while his sends waited behind its screen,
// and nothing brought it back as more sends piled up behind it (a message queued behind a held one
// has code "behind", which never brought the card). HouseKit's send was held two seconds after
// Lightning round moved him on, as a background send, and a held background send brought no card
// and kept no stop: the round had already marked that prompt presented. All three sends failed a
// day later.
//
// The rules (pure; app.js wires them to the card, the bubble and the round):
// - heldByQuestion: a pending send held by a question (wait code "menu"), or queued behind one of
//   his that is. Its card comes back even if he closed it (closing is not answering), small when
//   it is another agent's card (needsyou.js front), silently when the send was left behind or is
//   old (the announcement rules stay as they were).
// - heldRoundDone: in Lightning round, the prompt stop of that agent is no longer "done", so the
//   round reaches it again (its card is what he lands on) instead of leaving it behind.
// - heldToFront: when the page comes to the front, the oldest held send's session, whose card is
//   brought back if he had closed it.

const PENDING = new Set(["posting", "queued", "typing"]);

/** Is `it` (a delivery item) waiting on a question on its agent's screen? `others`: the pending
 *  items of the same session (its own included or not). */
export function heldByQuestion(it, others = []) {
  if (!it || !PENDING.has(it.state)) return false;
  if (it.code === "menu") return true;
  return it.code === "behind" && others.some((x) => x && x !== it && x.id !== it.id && x.sid === it.sid && PENDING.has(x.state) && x.code === "menu");
}

/** Lightning round's done keys without that agent's prompt stop (rapidfire.js openItems keys it
 *  `prompt:<sid>:<need_at>`). Returns {done, removed}. */
export function heldRoundDone(done = [], sid = "") {
  if (!sid) return { done: done || [], removed: 0 };
  const pre = `prompt:${sid}:`;
  const kept = (done || []).filter((k) => !String(k).startsWith(pre));
  return { done: kept, removed: (done || []).length - kept.length };
}

/** The session whose held send is oldest (the card brought back at the front), or "". */
export function heldToFront(items = []) {
  const held = (items || []).filter((x) => x?.sid && x.state && PENDING.has(x.state) && x.code === "menu");
  held.sort((a, b) => (a.created || 0) - (b.created || 0));
  return held[0]?.sid || "";
}
