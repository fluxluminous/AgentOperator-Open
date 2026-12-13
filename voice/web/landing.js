// landing.js: where a tapped notice, a Lightning round arrival or a Sessions list "reply for you"
// lands in the transcript (the owner, Dec 6, 12:31 AM: [the owner's words, omitted]
// ).
//
// What went wrong: OPERATOR's notice was the fleet's turn-end verdict ("press Enter in TideOS's
// terminal..."), which carries no reply of its own. The arrival then played the receipts' newest
// non-quiet reply, an 11:24 PM "Putting you through to PromoBot.", and the view followed it,
// while the 12:08 AM reply the verdict was about sat folded in "Background: 3 updates" (a quiet
// reply is not in the receipts' latestForHim, and the receipts keep only the last five turns).
//
// The rule now: the transcript is the authority on what he sees. A notice about a reply lands on
// that reply (its turn id, else its first sentence, else its start time); a verdict lands on the
// agent's newest reply at the verdict's turn end (status_at). The folded group it sits in opens,
// the view goes to it, and playback starts there, from its first sentence. Not found: say so in
// the log (never a silent unrelated position).
//
// Pure: app.js builds the items from the bubbles and acts on the answer.

/** A verdict's turn end (status_at) and the transcript's times can differ by a few seconds (the
 *  CLI's flag, the transcript's own stamp, another Mac's clock). */
export const LAND_SLACK_MS = 20000;

const norm = (t) => String(t || "").toLowerCase().replace(/\s+/g, " ").trim();
/** Default text search (app.js passes replay.js findSpokenText): the newest text that holds it. */
export function findText(texts, sentence) {
  const nd = norm(sentence);
  if (!nd) return -1;
  for (let i = texts.length - 1; i >= 0; i--) if (norm(texts[i]).includes(nd)) return i;
  return -1;
}

/** The first message of the reply that ends with items[i]: back over the agent's messages next to
 *  it, up to his message or a fleet prompt (role "other"). */
export function replyStart(items, i) {
  let k = i;
  while (k > 0 && items[k - 1]?.role === "assistant") k -= 1;
  return k;
}

/** Where to land.
 *   items: the transcript's messages in order, [{role: "assistant" | "user" | "other", at (ms or
 *     null), turn (id or ""), text}].
 *   want: {turn, text (a sentence of the reply), at (ms, when the reply began), verdictAt (ms, the
 *     verdict's turn end)}: the first that finds it wins, in that order.
 *   find(texts, sentence): index of the newest text that holds the sentence, or -1.
 * Returns {index, start, how: "turn" | "text" | "time" | "verdict"} (start: where the reply
 * begins, the message playback starts from) or {index: -1, why: "nothing loaded" | "nothing to
 * find" | "older than loaded" | "answered" | "not found"}. */
export function landingTarget(items = [], want = {}, { find = findText, slackMs = LAND_SLACK_MS, cut = 0, born = () => false } = {}) {
  const r = landingFind(items, want, { find, slackMs });
  // The wanted reply found by its turn or its words is that reply: born by its own turn id too (a bubble
  // drawn from history carries no turn id, Dec 10, 2:20 PM, OKRbot ext-e75cfad587 landed "text").
  const wanted = (t) => born(t) || ((r.how === "turn" || r.how === "text") && want?.turn != null && born(want.turn));
  return r.index >= 0 ? landingBoundary(items, r, { cut, born: wanted }) : r;
}

/** Nothing from before his latest message is landed on by itself (the owner, Dec 6, 2026, 6:12 PM, and Dec
 *  10, 12:17 PM, a Lightning round verdict stop: [the owner's words, omitted]
 ; the
 *  12:03 PM reply "Printing it now." was landed on and played though he had written at 12:13 and
 *  12:15 PM). cut: his latest message there (ms, app.js sendCutOf; 0 unknown); born(turn): the reply
 *  came while he was recording ("From earlier", the one exception). A target whose time is before the cut
 *  is refused ("before-send"); with no time known, one with a message of his after it in the transcript
 *  is refused too. */
export function landingBoundary(items = [], r = {}, { cut = 0, born = () => false } = {}) {
  const list = items || [];
  const x = list[r.index];
  if (!x || born(x.turn)) return r;
  const at = Number(x.at);
  if (Number(cut) > 0 && Number.isFinite(at) && at > 0) return at < Number(cut) ? { index: -1, why: "before-send" } : r;
  if (list.some((y, k) => k > r.index && y?.role === "user")) return { index: -1, why: "before-send" };
  return r;
}

function landingFind(items = [], want = {}, { find = findText, slackMs = LAND_SLACK_MS } = {}) {
  const list = items || [];
  if (!list.length) return { index: -1, why: "nothing loaded" };
  const asst = list.map((x, i) => (x?.role === "assistant" ? i : -1)).filter((i) => i >= 0);
  const done = (index, how) => ({ index, start: how === "verdict" ? replyStart(list, index) : index, how });
  const { turn, text, at, verdictAt } = want || {};
  if (turn != null && turn !== "") {
    const i = asst.find((k) => String(list[k].turn || "") === String(turn));
    if (i != null) return done(i, "turn");
  }
  if (text) {
    const k = find(asst.map((i) => list[i].text || ""), text);
    if (k >= 0) return done(asst[k], "text");
  }
  const times = list.map((x) => Number(x?.at)).filter((t) => Number.isFinite(t) && t > 0);
  const oldest = times.length ? Math.min(...times) : null;
  if (Number.isFinite(Number(at)) && Number(at) > 0) {
    // Began before everything drawn: what is drawn is later than it, never it.
    if (oldest != null && oldest > Number(at)) return { index: -1, why: "older than loaded" };
    const i = asst.find((k) => Number(list[k].at) >= Number(at) - slackMs);
    if (i != null && Number(list[i].at) <= Number(at) + 10 * 60 * 1000) return done(i, "time");
  }
  if (Number.isFinite(Number(verdictAt)) && Number(verdictAt) > 0) {
    const end = Number(verdictAt) + slackMs;
    let i = -1;
    for (const k of asst) if (Number(list[k].at) <= end) i = k;
    if (i < 0) return { index: -1, why: oldest != null && oldest > Number(verdictAt) - slackMs ? "older than loaded" : "not found" };
    // His message after that reply: before the verdict, the turn he started wrote nothing; after it, he
    // has written since and the verdict is stale (Dec 10, 12:17 PM). Either way, never it.
    const answered = list.some((x, k) => k > i && x?.role === "user");
    if (answered) return { index: -1, why: "answered" };
    return done(i, "verdict");
  }
  if (!turn && !text && !at) return { index: -1, why: "nothing to find" };
  // A reply that began before everything loaded is in the older history.
  if (Number(at) > 0 && oldest != null && oldest > Number(at)) return { index: -1, why: "older than loaded" };
  return { index: -1, why: "not found" };
}

/** What a verdict's arrival plays once its reply is found on screen: the receipts' reply when it
 *  is that very reply (its first sentence is in the bubbles found: its receipts stay current),
 *  else the bubbles themselves (a quiet background reply has no words in the receipts), else (not
 *  on screen) the verdict's own words. found: the reply's text on screen ("" when not found);
 *  texts: the receipts' reply sentences. round: a Lightning round stop, where the verdict's own words
 *  are never said (Dec 9, 2026, rapidfire.js FLEET_LINE_KINDS): not on screen is "none". */
export function verdictPlay(found, texts = [], { find = findText, round = false } = {}) {
  const first = (texts || []).find((t) => String(t || "").trim());
  if (!found) return round ? "none" : "text";
  if (first && find([found], first) === 0) return "receipt";
  return "bubble";
}

/** A notice's id for the log, without its words: a reply's turn as it is; a verdict's or an ask's
 *  key ("verdict:<sid>:<what it needs>") as its kind and a short hash of the rest. */
export function logRef(ref) {
  if (ref == null) return null;
  const s = String(ref);
  const m = /^(verdict|prompt):[^:]*:(.*)$/s.exec(s);
  if (!m) return s.length > 80 ? `${s.slice(0, 8)}#${hash(s)}` : s;
  return `${m[1]}#${hash(m[2])}`;
}
function hash(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return h.toString(16).padStart(8, "0");
}
