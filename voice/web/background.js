// background.js: replies to turns he did not start stay quiet and tucked away (2026-11-25).
// The owner, to the operator: [the owner's words, omitted]
// 
//
// The bridge decides (bridge app/quietmode.py) and marks every event of a quiet turn `quiet: true`;
// its sentences go out as "quiet_sentence", never "sentence", so no speech path (this page, the
// shell's BgVoice, the locked phone's Push to Talk reply) can say them. The page only draws:
//   - a quiet reply is never spoken by itself, never unheard or unread, never "reply for you";
//   - consecutive quiet replies (and the fleet prompts that started them) fold into one compact
//     line, "Background: 3 updates · 10:35 AM", that opens in place (two or more prompts in a row
//     whose replies had no text fold the same way, counted as prompts, Dec 7); each reply in it has the
//     normal play button. Collapsed, Previous / Next (buttons, swipes) skip them (hidden bubbles
//     are not speakable); opened, they are reachable like any reply.
// Markers an agent puts alone on the FIRST line of a reply (case does not matter; stripped from
// what is shown and spoken). The bridge reads this very table between the marks lines (strict
// JSON), so the two never drift. "{name}" is the userName setting.
// Reply kinds (2026-12-05, replykind.js): "needs" ([needs you]), "news" ([news]) and "ack" ([ack])
// declare what the reply is to him. needs and news are for him like [attention] (shown and spoken
// in a turn he did not start); ack changes nothing here (the turn's origin decides, as unmarked).
// marks:begin
export const MARKS = {"quiet": ["[quiet]"], "attention": ["[attention]", "[for {name}]"], "needs": ["[needs you]", "[needs]"], "news": ["[news]"], "ack": ["[ack]"]};
// marks:end
/** The marks that say the reply is for him (shown and spoken in a turn he did not start). */
export const FOR_HIM = ["attention", "needs", "news"];
// The per-session setting (settings.py backgroundReplies): "quiet" or "normal"; unset means quiet,
// for every session (2026-11-26; until then only the operator). The bridge still speaks the first
// answer to his own exchange (quietmode.py, origin "answer").
export const SETTING = "backgroundReplies";

/** The markers for one user name, lower case: {quiet: [...], attention: [...]}. No name: the
 *  markers that need one ("[for {name}]") are left out. */
export function marksFor(name = "") {
  const n = String(name || "").trim().toLowerCase().replace(/\s+/g, " ");
  const out = {};
  for (const [k, list] of Object.entries(MARKS)) out[k] = list.filter((m) => n || !m.includes("{name}")).map((m) => m.replace("{name}", n).toLowerCase());
  return out;
}

/** {mark: "quiet" | "attention" | "needs" | "news" | "ack" | null, text}: the marker on the first line of `text` (alone on
 * it), and the text without that line. Anything else (a marker later on, in a code block, with
 * other words on its line) is left alone. Pure; the bridge's quietmode.parse_marker is the same. */
export function parseMarker(text, name = "") {
  const s = String(text ?? "");
  const body = s.replace(/^\s*\n/, "").replace(/^[ \t]+/, "");
  const nl = body.indexOf("\n");
  const first = (nl < 0 ? body : body.slice(0, nl)).trim().toLowerCase().replace(/\s+/g, " ");
  const marks = marksFor(name);
  for (const [mark, list] of Object.entries(marks)) {
    if (list.includes(first)) return { mark, text: nl < 0 ? "" : body.slice(nl + 1).replace(/^\s*\n/, "") };
  }
  return { mark: null, text: s };
}

/** The effective setting for a session: "quiet" or "normal". stored: the saved value (or null).
 * operator is kept for callers; the default no longer depends on it. */
export function backgroundMode(stored, operator) {
  if (stored === "quiet" || stored === "normal") return stored;
  return "quiet";
}

/** A prompt the fleet typed (fleet.py _prompt_origin: "[fleet", "[operator"), except his own
 * surfaces (the voice sidecar and the dashboard type his words as "[fleet · from voice]" and
 * "[fleet · from dashboard]"). Never drawn as his ("You") message: a small system line, folded
 * into a background line with the quiet replies it started. */
const HUMAN_TAGS = ["[fleet · from voice]", "[fleet · from dashboard]"];
export function isFleetPrompt(text) {
  const t = String(text || "").trimStart();
  if (HUMAN_TAGS.some((h) => t.startsWith(h))) return false;
  return t.startsWith("[fleet") || t.startsWith("[operator");
}

/** Runs to fold: [start, end] index pairs (inclusive) of consecutive items that are quiet replies
 * with text (`bg`), fleet prompts (`prompt`) or quiet replies with no text (`empty`: passed over,
 * never counted, never at a run's ends), holding at least one quiet reply, or two or more prompts.
 * A run of one quiet reply is a run; a single prompt alone is not (it stays a small line).
 * Dec 7, 8:55 PM, OPERATOR (the owner: [the owner's words, omitted]
 ): seven prompts in a row whose quiet replies had no text
 * stood loose, since a run needed a quiet reply with text. Anything else (a real reply, his own
 * message, a card) ends a run and is never folded. */
export function bgRuns(items) {
  const out = [];
  let start = -1, last = -1, replies = 0, prompts = 0;
  const close = () => {
    if (start >= 0 && (replies > 0 || prompts >= 2)) out.push([start, last]);
    start = -1;
    last = -1;
    replies = 0;
    prompts = 0;
  };
  (items || []).forEach((it, i) => {
    if (it?.bg || it?.prompt) {
      if (start < 0) start = i;
      last = i;
      if (it.bg) replies++;
      else prompts++;
      return;
    }
    if (it?.empty) return; // passed over: joins a run only between two of its items
    close();
  });
  close();
  return out;
}

/** The number a folded run shows (bgLabel): its quiet replies with text when it holds any (as
 * before), else its prompts, so a run of prompts alone reads "Background: 7 updates". items: the
 * run's items ({bg, prompt, empty}). Pure. */
export function bgCount(items) {
  const list = items || [];
  const replies = list.filter((it) => it?.bg).length;
  return replies || list.filter((it) => it?.prompt && !it?.bg).length;
}

/** The folded line: "Background: 3 updates · 10:35 AM" (the latest one's time; omitted if unknown),
 * then the preview when there is one (bgPreview): "· The fix is live on the bridge." */
export function bgLabel(n, when = "", preview = "") {
  return [`Background: ${n} update${n === 1 ? "" : "s"}`, when, preview].filter(Boolean).join(" · ");
}

/** What the folded line hints at (2026-11-30, the owner: [the owner's words, omitted]
 ): the first sentence of the newest reply in the run
 * he has not read that is more than a no-op ("silent", "no change"), at most PREVIEW_CHARS; "" when
 * every reply is read or noise, so the line stays a plain count. replies: [{text, read}], oldest
 * first. Pure. */
export const PREVIEW_CHARS = 90;
export function bgPreview(replies) {
  for (const r of [...(replies || [])].reverse()) {
    if (r?.read) continue;
    const text = String(r?.text || "").replace(/```[\s\S]*?```/g, " ").replace(/[*_`#>]+/g, "").replace(/\s+/g, " ").trim();
    if (text.replace(/[^\p{L}\p{N}]+/gu, " ").trim().length <= 20) continue; // a no-op (routine.js isNoop)
    const first = (text.match(/^.*?[.!?](?=\s|$)/) || [text])[0];
    return first.length > PREVIEW_CHARS ? `${first.slice(0, PREVIEW_CHARS - 1).trimEnd()}…` : first;
  }
  return "";
}

/** Hold a reply back instead of speaking it now? While he dictates, or while he has unsent words
 * in the text box for this session that he touched lately (a draft left alone does not silence
 * the session for good). Pure. */
export const COMPOSE_MS = 30000;
export function composing({ text = "", focused = false, lastInputAt = 0, now = Date.now() }) {
  if (!String(text).trim()) return false;
  return Boolean(focused) || now - (lastInputAt || 0) < COMPOSE_MS;
}
