// background.js: replies to turns the user did not start stay quiet and tucked away.
// Agents may be proactive, but never so much that they flood the user and leave no chance to reply.
//
// The bridge decides (bridge app/quietmode.py) and marks every event of a quiet turn `quiet: true`;
// its sentences go out as "quiet_sentence", never "sentence", so no speech path (this page, the
// shell's BgVoice, the locked phone's Push to Talk reply) can say them. The page only draws:
//   - a quiet reply is never spoken by itself, never unheard or unread, never "reply for you";
//   - consecutive quiet replies (and the fleet prompts that started them) fold into one compact
//     line, "Background: 3 updates · 10:35 AM", that opens in place; each reply in it has the
//     normal play button. Collapsed, Previous / Next (buttons, swipes) skip them (hidden bubbles
//     are not speakable); opened, they are reachable like any reply.
// Markers an agent puts alone on the FIRST line of a reply (case does not matter; stripped from
// what is shown and spoken). The bridge reads this very table between the marks lines (strict
// JSON), so the two never drift. "{name}" is the userName setting (default "The owner").
// marks:begin
export const MARKS = {"quiet": ["[quiet]"], "attention": ["[attention]", "[for {name}]"]};
// marks:end
// The per-session setting (settings.py backgroundReplies): "quiet" or "normal"; unset means quiet,
// for every session. The bridge still speaks the first
// answer to the user's own exchange (quietmode.py, origin "answer").
export const SETTING = "backgroundReplies";

/** The markers for one user name, lower case: {quiet: [...], attention: [...]}. */
export function marksFor(name = "The owner") {
  const n = String(name || "The owner").trim().toLowerCase().replace(/\s+/g, " ");
  const out = {};
  for (const [k, list] of Object.entries(MARKS)) out[k] = list.map((m) => m.replace("{name}", n).toLowerCase());
  return out;
}

/** {mark: "quiet" | "attention" | null, text}: the marker on the first line of `text` (alone on
 * it), and the text without that line. Anything else (a marker later on, in a code block, with
 * other words on its line) is left alone. Pure; the bridge's quietmode.parse_marker is the same. */
export function parseMarker(text, name = "The owner") {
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

/** A prompt the fleet typed (fleet.py _prompt_origin: "[fleet", "[operator"), except the user's own
 * surfaces (the voice sidecar and the dashboard type the user's words as "[fleet · from voice]" and
 * "[fleet · from dashboard]"). Never drawn as the user's ("You") message: a small system line, folded
 * into a background line with the quiet replies it started. */
const HUMAN_TAGS = ["[fleet · from voice]", "[fleet · from dashboard]"];
export function isFleetPrompt(text) {
  const t = String(text || "").trimStart();
  if (HUMAN_TAGS.some((h) => t.startsWith(h))) return false;
  return t.startsWith("[fleet") || t.startsWith("[operator");
}

/** Runs to fold: [start, end] index pairs (inclusive) of consecutive items that are quiet replies
 * (`bg`) or fleet prompts (`prompt`), holding at least one quiet reply. A run of one is a run. */
export function bgRuns(items) {
  const out = [];
  let start = -1, has = false;
  const close = (end) => {
    if (start >= 0 && has) out.push([start, end]);
    start = -1;
    has = false;
  };
  (items || []).forEach((it, i) => {
    if (it?.bg || it?.prompt) {
      if (start < 0) start = i;
      if (it.bg) has = true;
      return;
    }
    close(i - 1);
  });
  close((items || []).length - 1);
  return out;
}

/** The folded line: "Background: 3 updates · 10:35 AM" (the latest one's time; omitted if unknown). */
export function bgLabel(n, when = "") {
  return [`Background: ${n} update${n === 1 ? "" : "s"}`, when].filter(Boolean).join(" · ");
}

/** Hold a reply back instead of speaking it now? While the owner dictates, or while the owner has unsent words
 * in the text box for this session that the owner touched lately (a draft left alone does not silence
 * the session for good). Pure. */
export const COMPOSE_MS = 30000;
export function composing({ text = "", focused = false, lastInputAt = 0, now = Date.now() }) {
  if (!String(text).trim()) return false;
  return Boolean(focused) || now - (lastInputAt || 0) < COMPOSE_MS;
}
