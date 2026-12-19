// quota.js: plan usage pill and sheet (data from the bridge's /api/quota proxy).

const isAll = (r) => /all/i.test(r?.scope || "");

/** A window's current percent, or null: none reported, or its reset time has passed, so
 *  the number belongs to a window that is over (2026-11-22: "7d 37% Fable" from Wednesday
 *  shown after Fable's Saturday reset). The fleet drops such windows; this also covers an
 *  older fleet that still sends them. */
export function livePct(w, now = Date.now()) {
  if (w?.pct == null || w.expired) return null;
  const reset = Date.parse(w.resets_at ?? "");
  return Number.isFinite(reset) && reset <= now ? null : w.pct;
}

/** True when a scope's numbers are stale and the All models row has newer ones: the
 *  fresher number leads the pill ("7d 17%" live, not "7d 37% Fable (3d ago)"). A fresh
 *  model number still leads when it is the highest. */
function superseded(row, q, now) {
  if (isAll(row) || !isStale(row, q, now)) return false;
  const all = (q?.rows || []).find(isAll);
  if (!all || (livePct(all.seven_day, now) == null && livePct(all.five_hour, now) == null)) return false;
  const a = asOfMs(all, q), t = asOfMs(row, q);
  return a != null && t != null && a > t;
}

/** The scope closest to its limit for one window ("seven_day" or "five_hour"): the highest
 *  current percent over every row the source reports (no scope names hardcoded), so a model
 *  limit (Fable at 95%) shows even when All models is lower. Ties go to the all-models row.
 *  A stale scope gives way to a newer All models number (superseded). */
export function topWindow(q, key, now = Date.now()) {
  const rows = q?.rows || [];
  let best = null;
  for (const r of [...rows.filter(isAll), ...rows.filter((r) => !isAll(r))]) {
    const pct = livePct(r[key], now);
    if (pct == null || superseded(r, q, now)) continue;
    if (!best || pct > best.pct) best = { pct, scope: r.scope, all: isAll(r), row: r };
  }
  return best;
}

// ---------- how old the numbers are ----------
// The fleet reports when each row's numbers are from (row.as_of, ISO). Older than
// STALE_MIN, every display says so instead of showing them as current.
export const STALE_MIN = 20;

/** When a row's numbers are from, in ms, or null: its own as_of, else the body's fetched_at. */
function asOfMs(row, q) {
  const t = Date.parse(row?.as_of || q?.fetched_at || "");
  return Number.isFinite(t) ? t : null;
}

/** True when the row's numbers are STALE_MIN or more old. A body with no time at all
 *  (the fleet always sends one) makes no claim. */
export function isStale(row, q, now = Date.now()) {
  const t = asOfMs(row, q);
  return t != null && now - t >= STALE_MIN * 60000;
}

/** "6:32 PM" in the viewer's local time. */
function clock(d) {
  return d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit", hour12: true });
}

/** "as of 6:32 PM yesterday": "as of 1:05 PM" today, "as of 6:32 PM yesterday",
 *  "as of 9:00 AM Monday" this week, "as of Nov 12, 6:32 PM" before. "" with no time. */
export function asOfText(ms, now = Date.now()) {
  if (ms == null || !Number.isFinite(ms)) return "";
  const d = new Date(ms), n = new Date(now);
  const day = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((day(n) - day(d)) / 86400000);
  if (days <= 0) return `as of ${clock(d)}`;
  if (days === 1) return `as of ${clock(d)} yesterday`;
  if (days < 7) return `as of ${clock(d)} ${d.toLocaleDateString("en-US", { weekday: "long" })}`;
  return `as of ${d.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, ${clock(d)}`;
}

/** Short age for the pill: "25m ago", "19h ago", "2d ago". */
export function ageShort(ms, now = Date.now()) {
  if (ms == null || !Number.isFinite(ms)) return "age ?";
  const m = Math.max(0, Math.round((now - ms) / 60000));
  return m < 60 ? `${m}m ago` : m < 2880 ? `${Math.floor(m / 60)}h ago` : `${Math.floor(m / 1440)}d ago`;
}

/** The row's age in plain words when stale ("as of 6:32 PM yesterday"), else "". */
export function rowAsOf(row, q, now = Date.now()) {
  return isStale(row, q, now) ? asOfText(asOfMs(row, q), now) : "";
}

// The pill shows no age (the owner, 2026-12-15: there is no room for beside the
// number). The tooltip and the usage sheet still say how old a stale number is (rowAsOf).

/** "7d 95% Fable": the number, plus the scope when it is not All models. */
function winText(label, t) {
  return `${label} ${Math.round(t.pct)}%${t.all ? "" : ` ${t.scope}`}`;
}

/** Wide screens: the highest 5h and 7d, then each other scope's own number, no age. */
export function pillText(q, now = Date.now()) {
  const five = topWindow(q, "five_hour", now), week = topWindow(q, "seven_day", now);
  const parts = [];
  if (five) parts.push(winText("5h", five));
  if (week) parts.push(winText("7d", week));
  const shown = (week || five)?.row;
  for (const r of q?.rows || []) {
    if (r === shown) continue;
    const p = livePct(r.seven_day, now) ?? livePct(r.five_hour, now);
    if (p != null) parts.push(`${r.scope} ${Math.round(p)}%`);
  }
  return parts.join(" · ") || "usage ?";
}

/** Phone width: just the highest 7-day share ("7d 70%", or "7d 95% Fable" when a model's
 *  own limit is higher), no age. */
export function pillTextCompact(q, now = Date.now()) {
  const week = topWindow(q, "seven_day", now);
  if (week) return winText("7d", week);
  const five = topWindow(q, "five_hour", now);
  return five ? winText("5h", five) : "usage ?";
}

/** The pill's tooltip: which limit the 7 day number is, and how old it is when stale. */
export function pillTitle(q, now = Date.now()) {
  const t = topWindow(q, "seven_day", now);
  if (!t) return "Plan usage";
  const old = rowAsOf(t.row, q, now);
  return `Plan usage. 7 day: ${t.scope} ${Math.round(t.pct)}%, the highest limit${old ? `, ${old}` : ""}`;
}

/** "412k" / "1M" / "950" for token counts. */
export function tokens(n) {
  if (n == null || !Number.isFinite(n)) return "?";
  if (n >= 1e6) return `${+(n / 1e6).toFixed(n % 1e6 ? 1 : 0)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
}

/** "ctx 412k / 1M (41%)" for a session's {context_tokens, context_window}, or "". */
export function contextText(c, { short = false, tiny = false } = {}) {
  if (!c || c.context_tokens == null) return "";
  const w = c.context_window;
  const pct = w ? Math.round((100 * c.context_tokens) / w) : null;
  if (tiny) return pct != null ? `ctx ${pct}%` : `ctx ${tokens(c.context_tokens)}`;
  if (short) return `ctx ${tokens(c.context_tokens)}${pct != null ? ` (${pct}%)` : ""}`;
  return `ctx ${tokens(c.context_tokens)}${w ? ` / ${tokens(w)}` : ""}${pct != null ? ` (${pct}%)` : ""}`;
}

/** A session's context use in percent of its own window (the bridge reports the window per model), or null when unknown. */
export function contextPct(c) {
  if (!c || c.context_tokens == null || !c.context_window) return null;
  return Math.round((100 * c.context_tokens) / c.context_window);
}

/** Colour level for one bar's percent: the same thresholds as the plan usage. */
export function pctLevel(pct) {
  return pct >= 90 ? "red" : pct >= 80 ? "amber" : "ok";
}

/** The usage sheet's bar: a .q-bar track with an <i> fill. pct null draws an empty track. */
export function usageBar(doc, pct) {
  const bar = doc.createElement("div");
  bar.className = "q-bar";
  const fill = doc.createElement("i");
  if (pct == null) {
    fill.style.width = "0%";
    bar.dataset.unknown = "1";
  } else {
    fill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
    fill.dataset.level = pctLevel(pct);
  }
  bar.appendChild(fill);
  return bar;
}

/** The context row's left text, read like the usage rows: "41% used · 412k of 1M"; "412k used" when the window is unknown. */
export function contextUsedText(c) {
  const pct = contextPct(c);
  return pct != null ? `${pct}% used · ${tokens(c.context_tokens)} of ${tokens(c.context_window)}` : `${tokens(c?.context_tokens)} used`;
}

export function maxPct(q, now = Date.now()) {
  let m = 0;
  for (const r of q?.rows || []) for (const w of [r.five_hour, r.seven_day]) {
    const p = livePct(w, now);
    if (p != null) m = Math.max(m, p);
  }
  return m;
}

export function level(q) {
  return pctLevel(maxPct(q));
}

/** What the voice command says: one short sentence per scope ("Fable: 31 percent of the week,
 *  12 of five hours."), with the age when stale (", as of 6:32 PM yesterday."). The sheet has
 *  the reset times. */
export function spokenUsage(q, now = Date.now()) {
  if (hasAccounts(q)) return spokenAccounts(q);
  const lines = [];
  for (const r of q?.rows || []) {
    const wk = livePct(r.seven_day, now), fh = livePct(r.five_hour, now);
    const parts = [];
    if (wk != null) parts.push(`${Math.round(wk)} percent of the week`);
    if (fh != null) parts.push(`${Math.round(fh)}${parts.length ? "" : " percent"} of five hours`);
    const old = rowAsOf(r, q, now);
    if (parts.length && old) parts.push(old);
    if (parts.length) lines.push(`${r.scope}: ${parts.join(", ")}.`);
  }
  return lines.length ? lines.join(" ") : "Usage numbers are not available right now.";
}

// ---------- pace (from /api/quota/pace) ----------

/** Pace status to the pill's data-level: safe -> ok, tight -> amber, over -> red. */
export function statusLevel(status) {
  return status === "over" ? "red" : status === "tight" ? "amber" : status === "safe" ? "ok" : null;
}

/** Pill level: the worse of the raw-percent level and the pace status. */
export function pillLevel(q, pace) {
  const order = { ok: 0, amber: 1, red: 2 };
  const a = q ? level(q) : "ok";
  const b = statusLevel(pace?.status) || "ok";
  return order[b] > order[a] ? b : a;
}

/** "+0.8/h" style burn rate, or "?" when there is no history yet. */
export function rateText(v) {
  return v == null || !Number.isFinite(v) ? "?" : `${v >= 10 ? v.toFixed(0) : v.toFixed(1)}%/h`;
}

/** Small text under a pace row: "burn 3h 0.9%/h, 12h 0.8%/h, week 0.7%/h". */
export function burnText(p) {
  return `burn 3h ${rateText(p?.rate_3h)} · 12h ${rateText(p?.rate_12h)} · week ${rateText(p?.rate_week)}`;
}

/** Compact pace block for one scope: used vs week-elapsed bars, the sentence, burn rates. */
export function paceBlock(doc, p) {
  const box = doc.createElement("div");
  box.className = "q-pace";
  box.dataset.level = statusLevel(p.status) || "ok";
  for (const [label, pct, cls] of [["used", p.used_pct, "used"], ["of the week gone", p.week_elapsed_pct, "time"]]) {
    const line = doc.createElement("div");
    line.className = "q-pbar";
    const l = doc.createElement("span");
    l.textContent = `${Math.round(pct)}% ${label}`;
    const bar = doc.createElement("div");
    bar.className = "q-bar";
    const fill = doc.createElement("i");
    fill.className = cls;
    fill.style.width = `${Math.min(100, Math.max(0, pct))}%`;
    bar.appendChild(fill);
    line.append(l, bar);
    box.appendChild(line);
  }
  const s = doc.createElement("div");
  s.className = "q-sentence";
  s.textContent = p.sentence || "";
  // The burn rates are detail: folded behind a tap.
  const b = doc.createElement("details");
  b.className = "q-burn";
  const sum = doc.createElement("summary");
  sum.textContent = "Burn rate";
  b.append(sum, burnText(p));
  box.append(s, b);
  return box;
}

// ---------- every account together (a local usage source, fleet.py _usage_accounts) ----------
// When the fleet has a local usage source, /api/quota carries `accounts`: {accounts: [{name, pct,
// in_total, resets_at, reset_text, rolled_over_text}], total: {pct, count} | null, stale, as_of,
// as_of_text, error}. The one number is then the total of every account (the used share of their
// weekly allowances together), and the sheet lists each account. No fresh reading: "7d ?", never
// an old number.

/** True when the body comes from a local usage source (every account together). */
export function hasAccounts(q) {
  return Boolean(q?.accounts && Array.isArray(q.accounts.accounts));
}

/** The all-accounts percent, or null when there is no fresh total. */
export function accountsPct(q) {
  const t = q?.accounts?.total;
  return !q?.accounts?.stale && t?.pct != null && Number.isFinite(t.pct) ? t.pct : null;
}

/** The pill: "7d 20%" for every account together, "7d ?" when no fresh reading. */
export function accountsPillText(q) {
  const p = accountsPct(q);
  return p == null ? "7d ?" : `7d ${Math.round(p)}%`;
}

/** The pill's tooltip. */
export function accountsTitle(q) {
  const p = accountsPct(q), n = q?.accounts?.total?.count;
  return p == null ? "Plan usage: no fresh reading" : `Plan usage. 7 day: ${Math.round(p)}% of ${n} accounts together`;
}

/** The pill's colour level from the total (ok when unknown). */
export function accountsLevel(q) {
  const p = accountsPct(q);
  return p == null ? "ok" : pctLevel(p);
}

/** The sheet's line under the total when there is no fresh number, else "". */
export function accountsStaleText(q) {
  const a = q?.accounts;
  if (!a || accountsPct(q) != null) return "";
  if (a.error || !a.as_of_text) return "No reading right now.";
  return `No fresh reading. Last one ${a.as_of_text}.`;
}

/** One account's right-hand text: "rolls over Fri 10:00 AM" / "rolled over Tue 2:00 AM". */
export function accountResetText(a) {
  if (a?.rolled_over_text) return a.rolled_over_text;
  return a?.reset_text ? `rolls over ${a.reset_text}` : "";
}

/** What the voice command says in accounts mode. */
export function spokenAccounts(q) {
  const p = accountsPct(q);
  if (p == null) return "There is no fresh usage reading right now.";
  const parts = [`All accounts together: ${Math.round(p)} percent of the week.`];
  for (const a of q.accounts.accounts.filter((x) => x.in_total)) {
    const r = accountResetText(a);
    parts.push(`${a.name}: ${Math.round(a.pct)} percent${r ? `, ${r}` : ""}.`);
  }
  return parts.join(" ");
}
