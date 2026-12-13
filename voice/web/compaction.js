// compaction.js: Claude Code's context compaction, as one small collapsed row.
// The bridge sends it as a transcript item {role: "compaction", text, ts, pre_tokens,
// post_tokens} and as a live {type: "compaction", ...} event. It is not the owner's message:
// never a "You" bubble, never spoken, never unread. Pure helpers, so node tests run them.

/** "169k" from 168671; "950" below a thousand; "" when unknown. */
export function shortTokens(n) {
  if (typeof n !== "number" || !Number.isFinite(n) || n < 0) return "";
  if (n < 1000) return String(Math.round(n));
  if (n < 1e6) return `${Math.round(n / 1000)}k`;
  return `${(n / 1e6).toFixed(n < 1e7 ? 1 : 0).replace(/\.0$/, "")}M`;
}

/** "12:28 PM" in the viewer's time zone, or "" (tz is for tests). */
export function clockTime(ts, tz) {
  const ms = typeof ts === "number" ? (ts < 1e12 ? ts * 1000 : ts) : Date.parse(ts || "");
  if (!Number.isFinite(ms)) return "";
  const opts = { hour: "numeric", minute: "2-digit" };
  if (tz) opts.timeZone = tz;
  return new Date(ms).toLocaleTimeString("en-US", opts);
}

/** "Context compacted · 169k to 20k tokens · 12:28 PM" (parts left out when unknown). */
export function compactionLabel(item, tz) {
  const pre = shortTokens(item && item.pre_tokens);
  const post = shortTokens(item && item.post_tokens);
  const parts = ["Context compacted"];
  if (pre && post) parts.push(`${pre} to ${post} tokens`);
  const when = clockTime(item && item.ts, tz);
  if (when) parts.push(when);
  return parts.join(" · ");
}
