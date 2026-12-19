// Run: node web/tests/quota.test.mjs
import assert from "node:assert/strict";
import { pillText, pillTextCompact, pillTitle, topWindow, level, spokenUsage, contextText, tokens, statusLevel, pillLevel, burnText, contextPct, contextUsedText, pctLevel, asOfText, ageShort, isStale, rowAsOf, livePct, hasAccounts, accountsPct, accountsPillText, accountsTitle, accountsLevel, accountsStaleText, accountResetText } from "../quota.js";
import { parseVoiceCommand } from "../commands.js";

const Q = { rows: [
  { scope: "All models", five_hour: null, seven_day: { pct: 22.0, resets_in: "5d6h" } },
  { scope: "Fable", five_hour: null, seven_day: { pct: 31.4, resets_in: "5d6h" } },
] };
let passed = 0;
const test = (n, f) => { f(); passed++; console.log(`ok - ${n}`); };
test("pill text: the highest 7d leads, with its scope when not All models", () => {
  assert.equal(pillText(Q), "7d 31% Fable · All models 22%");
  assert.equal(pillText({ rows: [{ scope: "All models", seven_day: { pct: 40 } }, { scope: "Fable", seven_day: { pct: 31 } }] }), "7d 40% · Fable 31%");
});
const HIGH = { rows: [
  { scope: "All models", five_hour: { pct: 12 }, seven_day: { pct: 70, resets_at: "2099-11-14T08:00:00Z" } },
  { scope: "Fable", five_hour: null, seven_day: { pct: 95, resets_at: "2099-11-14T08:00:00Z" } },
] };
test("phone pill shows the higher of every scope", () => {
  assert.equal(pillTextCompact(HIGH), "7d 95% Fable");
  assert.equal(pillTextCompact({ rows: [{ scope: "All models", seven_day: { pct: 70 } }, { scope: "Fable", seven_day: { pct: 60 } }] }), "7d 70%");
  assert.equal(pillTextCompact({ rows: [{ scope: "All models", seven_day: { pct: 70 } }, { scope: "Fable", seven_day: { pct: 70 } }] }), "7d 70%", "tie goes to All models");
  assert.equal(pillTextCompact({ rows: [{ scope: "All models", seven_day: { pct: 50 } }, { scope: "Some New Model", seven_day: { pct: 88 } }] }), "7d 88% Some New Model");
  assert.equal(pillTextCompact({ rows: [{ scope: "All models", five_hour: { pct: 20 } }, { scope: "Fable", five_hour: { pct: 41 } }] }), "5h 41% Fable");
  assert.equal(pillTextCompact({ rows: [] }), "usage ?");
  assert.equal(pillText(HIGH), "5h 12% · 7d 95% Fable · All models 70%");
  assert.equal(topWindow(HIGH, "seven_day").scope, "Fable");
  assert.equal(topWindow(HIGH, "five_hour").scope, "All models");
  assert.equal(pillTitle(HIGH), "Plan usage. 7 day: Fable 95%, the highest limit");
  assert.equal(pillLevel(HIGH, { status: "safe" }), "red", "colour follows the shown number");
});
test("colour levels", () => {
  assert.equal(level(Q), "ok");
  assert.equal(level({ rows: [{ scope: "x", seven_day: { pct: 80 } }] }), "amber");
  assert.equal(level({ rows: [{ scope: "x", five_hour: { pct: 93 } }] }), "red");
});
test("spoken numbers", () => assert.equal(spokenUsage(Q),
  "All models: 22 percent of the week. Fable: 31 percent of the week."));
test("spoken numbers, both windows, short", () => assert.equal(spokenUsage({ rows: [{ scope: "Fable", seven_day: { pct: 31.4 }, five_hour: { pct: 12 } }] }),
  "Fable: 31 percent of the week, 12 of five hours."));
test("usage voice commands", () => {
  for (const t of ["usage", "Usage.", "how much usage is left", "How much usage is left?", "plan usage", "what is my usage"])
    assert.deepEqual(parseVoiceCommand(t), { kind: "usage" }, t);
  assert.equal(parseVoiceCommand("usage of the API in the vendor contract"), null);
});
test("context size text", () => {
  assert.equal(contextText({ context_tokens: 412345, context_window: 1000000 }), "ctx 412k / 1M (41%)");
  assert.equal(contextText({ context_tokens: 150000, context_window: 200000 }, { short: true }), "ctx 150k (75%)");
  assert.equal(contextText({ context_tokens: 900 }), "ctx 900");
  assert.equal(contextText(null), "");
  assert.equal(contextText({ context_tokens: 412345, context_window: 1000000 }, { tiny: true }), "ctx 41%");
  assert.equal(tokens(1500000), "1.5M");
});
test("pace status to pill colour", () => {
  assert.equal(statusLevel("safe"), "ok");
  assert.equal(statusLevel("tight"), "amber");
  assert.equal(statusLevel("over"), "red");
  assert.equal(statusLevel(undefined), null);
  assert.equal(pillLevel(Q, { status: "over" }), "red");
  assert.equal(pillLevel(Q, { status: "tight" }), "amber");
  assert.equal(pillLevel(Q, { status: "safe" }), "ok");
  assert.equal(pillLevel(Q, null), "ok");
  assert.equal(pillLevel({ rows: [{ scope: "x", seven_day: { pct: 95 } }] }, { status: "safe" }), "red");
});
test("burn text", () => {
  assert.equal(burnText({ rate_3h: 0.94, rate_12h: null, rate_week: 0.83 }), "burn 3h 0.9%/h · 12h ? · week 0.8%/h");
});
test("context percent uses the session's own window", () => {
  assert.equal(contextPct({ context_tokens: 150000, context_window: 200000 }), 75);
  assert.equal(contextPct({ context_tokens: 150000, context_window: 1000000 }), 15);
  assert.equal(contextPct({ context_tokens: 150000 }), null);
  assert.equal(contextPct(null), null);
  assert.equal(contextUsedText({ context_tokens: 412345, context_window: 1000000 }), "41% used · 412k of 1M");
  assert.equal(contextUsedText({ context_tokens: 412345 }), "412k used");
  assert.equal(pctLevel(79), "ok");
  assert.equal(pctLevel(80), "amber");
  assert.equal(pctLevel(90), "red");
});
// ---------- how old the numbers are (2026-11-19: frozen 19 hours, shown as current) ----------
const at = (daysAgo, h, m, base) => { const d = new Date(base); d.setDate(d.getDate() - daysAgo); d.setHours(h, m, 0, 0); return d.getTime(); };
const NOW = at(0, 14, 15, Date.now());
test("age label in plain words, 12-hour", () => {
  assert.equal(asOfText(at(0, 13, 5, NOW), NOW), "as of 1:05 PM");
  assert.equal(asOfText(at(1, 18, 32, NOW), NOW), "as of 6:32 PM yesterday");
  assert.equal(asOfText(at(1, 0, 7, NOW), NOW), "as of 12:07 AM yesterday");
  const wd = new Date(at(3, 9, 0, NOW)).toLocaleDateString("en-US", { weekday: "long" });
  assert.equal(asOfText(at(3, 9, 0, NOW), NOW), `as of 9:00 AM ${wd}`);
  const old = new Date(at(10, 12, 30, NOW));
  assert.equal(asOfText(old.getTime(), NOW), `as of ${old.toLocaleDateString("en-US", { month: "short", day: "numeric" })}, 12:30 PM`);
  assert.equal(asOfText(null, NOW), "");
  assert.equal(ageShort(NOW - 25 * 60000, NOW), "25m ago");
  assert.equal(ageShort(NOW - 1168 * 60000, NOW), "19h ago");
  assert.equal(ageShort(NOW - 3 * 86400000, NOW), "3d ago");
});
const iso = (ms) => new Date(ms).toISOString();
const MIXED = { fetched_at: iso(at(1, 18, 32, NOW)), rows: [
  { scope: "All models", as_of: iso(NOW - 3 * 60000), five_hour: null, seven_day: { pct: 51 } },
  { scope: "Fable", as_of: iso(at(1, 18, 32, NOW)), five_hour: null, seven_day: { pct: 37 } },
] };
test("stale after 20 minutes, per row", () => {
  assert.equal(isStale(MIXED.rows[0], MIXED, NOW), false);
  assert.equal(isStale(MIXED.rows[1], MIXED, NOW), true);
  assert.equal(isStale({ as_of: iso(NOW - 19 * 60000) }, {}, NOW), false);
  assert.equal(isStale({ as_of: iso(NOW - 20 * 60000) }, {}, NOW), true);
  assert.equal(isStale({}, { fetched_at: iso(NOW - 60 * 60000) }, NOW), true, "an older fleet's body: fetched_at");
  assert.equal(rowAsOf(MIXED.rows[1], MIXED, NOW), "as of 6:32 PM yesterday");
  assert.equal(rowAsOf(MIXED.rows[0], MIXED, NOW), "");
});
test("pill, title and speech say how old a stale number is", () => {
  assert.equal(pillText(MIXED, NOW), "7d 51% · Fable 37%"); // no age beside the number (2026-12-15)
  assert.equal(pillTextCompact(MIXED, NOW), "7d 51%");
  const old = { ...MIXED, rows: [{ ...MIXED.rows[0], as_of: MIXED.rows[1].as_of }, MIXED.rows[1]] };
  assert.equal(pillTextCompact(old, NOW), "7d 51%");
  assert.equal(pillTitle(old, NOW), "Plan usage. 7 day: All models 51%, the highest limit, as of 6:32 PM yesterday");
  assert.equal(pillTitle(MIXED, NOW), "Plan usage. 7 day: All models 51%, the highest limit");
  assert.equal(spokenUsage(MIXED, NOW), "All models: 51 percent of the week. Fable: 37 percent of the week, as of 6:32 PM yesterday.");
});
// 2026-11-22: the pill read "7d 37% Fable (3d ago)" though Fable's week had reset on
// Saturday; All models was live at 17%. An expired number never shows; a stale scope gives
// way to a newer All models number; a fresh Fable number keeps leading.
const LIVE_ALL = { scope: "All models", as_of: iso(NOW - 60000), source: "Claude Code statusline", five_hour: null,
  seven_day: { pct: 17, resets_at: iso(NOW + 5 * 86400000) } };
const OLD_FABLE = { scope: "Fable", as_of: iso(NOW - 3 * 86400000), five_hour: null,
  seven_day: { pct: 37, resets_at: iso(NOW - 86400000) } };
test("an expired window is not current, whatever the fleet sends", () => {
  assert.equal(livePct(OLD_FABLE.seven_day, NOW), null, "resets_at passed (an older fleet)");
  assert.equal(livePct({ expired: true, last_pct: 37 }, NOW), null);
  assert.equal(livePct(LIVE_ALL.seven_day, NOW), 17);
  assert.equal(livePct({ pct: 9 }, NOW), 9, "no reset time: no claim");
  const q = { rows: [LIVE_ALL, OLD_FABLE] };
  assert.equal(pillTextCompact(q, NOW), "7d 17%");
  assert.equal(pillText(q, NOW), "7d 17%");
  assert.equal(spokenUsage(q, NOW), "All models: 17 percent of the week.");
  assert.equal(level({ rows: [{ scope: "Fable", seven_day: { pct: 95, resets_at: iso(Date.now() - 1000) } }] }), "ok");  // level() reads the real clock, not NOW
  // the fleet's own shape for it: the window dropped, listed under "expired"
  const fleet = { rows: [LIVE_ALL, { ...OLD_FABLE, seven_day: null, expired: { seven_day: { last_pct: 37, resets_at: OLD_FABLE.seven_day.resets_at } } }] };
  assert.equal(pillTextCompact(fleet, NOW), "7d 17%");
  assert.equal(pillTitle(fleet, NOW), "Plan usage. 7 day: All models 17%, the highest limit");
});
test("a stale scope gives way to a newer All models number", () => {
  const stale = { ...OLD_FABLE, seven_day: { pct: 37, resets_at: iso(NOW + 86400000) } };
  assert.equal(pillTextCompact({ rows: [LIVE_ALL, stale] }, NOW), "7d 17%");
  assert.equal(pillText({ rows: [LIVE_ALL, stale] }, NOW), "7d 17% · Fable 37%");
  const oldAll = { ...LIVE_ALL, as_of: iso(NOW - 2 * 3600000) };
  assert.equal(pillTextCompact({ rows: [oldAll, stale] }, NOW), "7d 17%", "no age when it is old too");
  const fresh = { ...stale, as_of: iso(NOW - 5 * 60000) };
  assert.equal(pillTextCompact({ rows: [LIVE_ALL, fresh] }, NOW), "7d 37% Fable", "a fresh Fable number keeps today's display");
  assert.equal(pillTextCompact({ rows: [{ ...LIVE_ALL, as_of: iso(NOW - 4 * 86400000) }, stale] }, NOW), "7d 37% Fable",
    "Fable newer than All models: still the freshest");
});

// Every account together (a local usage source, 2026-12-16)
const ACC = { rows: [{ scope: "All models", seven_day: { pct: 46 } }], accounts: { stale: false, as_of_text: "as of 6:04 AM",
  total: { pct: 20, count: 2 },
  accounts: [
    { name: "owner@example.com", pct: 1, in_total: true, reset_text: "Wed 2:00 AM" },
    { name: "Fleet", pct: 39, in_total: true, reset_text: "Fri 10:00 AM" },
    { name: "g (Antigravity)", pct: 50, in_total: false, rolled_over: true, rolled_over_text: "rolled over Mon 5:07 PM" },
  ] } };
test("accounts: the one number is every account together, not Claude's own reading", () => {
  assert.equal(hasAccounts(ACC), true);
  assert.equal(hasAccounts(Q), false);
  assert.equal(accountsPillText(ACC), "7d 20%");
  assert.equal(accountsTitle(ACC), "Plan usage. 7 day: 20% of 2 accounts together");
  assert.equal(accountsLevel(ACC), "ok");
  assert.equal(accountsLevel({ accounts: { ...ACC.accounts, total: { pct: 92, count: 2 } } }), "red");
});
test("accounts: no fresh reading shows no number, and says so plainly", () => {
  const stale = { accounts: { ...ACC.accounts, stale: true, total: null } };
  assert.equal(accountsPct(stale), null);
  assert.equal(accountsPillText(stale), "7d ?");
  assert.equal(accountsStaleText(stale), "No fresh reading. Last one as of 6:04 AM.");
  assert.equal(accountsStaleText({ accounts: { accounts: [], total: null, stale: true, error: "x" } }), "No reading right now.");
  assert.equal(accountsStaleText(ACC), "");
  assert.equal(spokenUsage(stale), "There is no fresh usage reading right now.");
});
test("accounts: each account says when it rolls over; the voice reads the total and the counted accounts", () => {
  assert.equal(accountResetText(ACC.accounts.accounts[1]), "rolls over Fri 10:00 AM");
  assert.equal(accountResetText(ACC.accounts.accounts[2]), "rolled over Mon 5:07 PM");
  assert.equal(spokenUsage(ACC), "All accounts together: 20 percent of the week. owner@example.com: 1 percent, rolls over Wed 2:00 AM. Fleet: 39 percent, rolls over Fri 10:00 AM.");
});
console.log(`${passed} passed`);
