// sentchip.js: the words of the "Sent to <agent>" chip, drawn in the view he is in when his words
// went to another agent (a late transcript after the round moved him on, a quiet aside, a lock-screen
// send, a recording sent after a reconnect). app.js sentElsewhereChip draws it.
//
// Dec 9, 2026, 3:12 PM: he said [the owner's words, omitted] at OperatorLab's L-195 stop; the round moved him to TideOS
// at his release, and the chip "“No, yeah.” Sent to The Surveyor" landed under TideOS's L-37 question,
// where it read as his answer to L-37. The routing was right; the chip did not say which question the
// words answered. Now it names it: for a loop answer, "for its question: “<the question as read>”";
// otherwise ", not to <the agent on screen>".

export const QUOTE_MAX = 120; // his words, as before
export const QUESTION_MAX = 90; // the question, enough to recognise it

const clip = (s, n) => {
  const t = String(s ?? "").replace(/\s+/g, " ").trim();
  if (t.length <= n) return t;
  const cut = t.slice(0, n - 1);
  const sp = cut.lastIndexOf(" "); // at a word's end when one is near
  return `${(sp > n * 0.6 ? cut.slice(0, sp) : cut).trimEnd()}…`;
};

/** The chip's three parts: quote (his words, then a space), button ("Sent to <to>", opens that agent)
 *  and tail (after the button). to: the agent's name; open: the name of the agent on screen, "" when
 *  none; loop: the loop his words answered ({id, line}: the question as read), or null. */
export function sentChipParts({ text = "", to = "", open = "", loop = null } = {}) {
  const quote = `“${clip(text, QUOTE_MAX)}” `;
  const button = `Sent to ${to}`;
  const line = clip(loop?.line, QUESTION_MAX);
  const tail = line ? ` for its question: “${line}”` : loop?.id ? ` for its ${loop.id}` : open && open !== to ? `, not to ${open}` : "";
  return { quote, button, tail };
}
