// workclock.js: how long the open agent has been working, and a sign when it looks stalled or
// Anthropic seems to be having trouble (A17, 2026-12-06). The owner, Dec 5, 5:18 PM: [the owner's words, omitted]
// The bridge puts "clock" on each working roster row (bridge app/turnstate.py clock):
//   {since: epoch s of the turn's start, quiet_s: seconds with no transcript write at the
//    roster read, trouble: "stalled" | "anthropic" (absent: fine), shared: how many stalled}
// The status pill shows it only while it says "Thinking" and only with the global setting
// showWorkTimer on (default off: the wording below is new and waits for his yes). Pure: no DOM.

export const SETTING = "showWorkTimer";
export const TICK_MS = 1000;

/** "45s", "3m 12s", "1h 04m" for a number of seconds. */
export function elapsedText(s) {
  const n = Math.max(0, Math.floor(Number(s) || 0));
  if (n < 60) return `${n}s`;
  if (n < 3600) return `${Math.floor(n / 60)}m ${String(n % 60).padStart(2, "0")}s`;
  return `${Math.floor(n / 3600)}h ${String(Math.floor((n % 3600) / 60)).padStart(2, "0")}m`;
}

/** "2m", "1h 05m": a quiet time, minutes only. */
function quietText(s) {
  const m = Math.max(1, Math.floor((Number(s) || 0) / 60));
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/**
 * The pill's text for a working session, or "" to leave the pill as it is.
 * clock: the roster row's clock; rosterAt: when that roster was read (ms); now: ms.
 */
export function pillText(clock, rosterAt, now, on) {
  if (!on || !clock || typeof clock !== "object") return "";
  const since = Number(clock.since) || 0;
  const work = since ? elapsedText(now / 1000 - since) : "";
  const quiet = Number(clock.quiet_s || 0) + Math.max(0, (now - (Number(rosterAt) || now)) / 1000);
  const head = work ? `Thinking ${work}` : "Thinking";
  if (clock.trouble === "anthropic") return `${head} · Anthropic may be having trouble`;
  if (clock.trouble === "stalled") return `${head} · no output for ${quietText(quiet)}`;
  return work ? head : "";
}
