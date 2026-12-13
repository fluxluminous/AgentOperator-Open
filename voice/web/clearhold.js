// clearhold.js: an approved self clear that is still waiting, in plain words on its agent's row
// (the owner, Dec 9, 2026, about 6:17 AM: [the owner's words, omitted]
//
// ).
//
// The bridge puts the fleet's hold on the row as s.clearing (bridge/app/clearhold.py):
// {items: [{what, done}], since, gives_up, updated} in epoch ms. This words it: a short head line
// (clearing soon, how long it has waited, when it gives up) and one line per thing it waits for,
// each ticked off as it ends. Pure; node tested (tests/clearhold.test.mjs).

export const TAG = "Clearing soon";

/** "7:07 AM" for epoch ms, in the phone's own time zone. */
export function clock(ms) {
  const d = new Date(ms);
  const h = d.getHours();
  return `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

function mins(ms) {
  const m = Math.max(0, Math.round(ms / 60000));
  return m < 1 ? "under a minute" : m === 1 ? "1 minute" : `${m} minutes`;
}

/** {head, items: [{text, done}]} for a row's clearing, or null when there is none. */
export function clearingView(c, now = Date.now()) {
  if (!c || typeof c !== "object") return null;
  const parts = [TAG];
  if (Number.isFinite(c.since)) parts.push(`waiting ${mins(now - c.since)}`);
  if (Number.isFinite(c.gives_up)) parts.push(`gives up at ${clock(c.gives_up)}`);
  const items = (Array.isArray(c.items) ? c.items : [])
    .filter((x) => x && typeof x.what === "string" && x.what)
    .map((x) => ({ text: `${x.done ? "✓" : "•"} ${x.what}`, done: Boolean(x.done) }));
  if (!items.length) items.push({ text: "• waiting for it to be idle", done: false });
  return { head: parts.join(" · "), items };
}
