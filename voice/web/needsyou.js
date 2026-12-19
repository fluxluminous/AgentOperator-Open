// needsyou.js: answer what an agent's terminal asks, clear or send text stuck in its box, and
// restart a session, all from the app. Bridge side: bridge/app/paneprompts.py and restarts.py.
//
// Rules: only an explicit tap acts. No option is the default, Enter and Space do nothing on
// the card, a tap in the first moment after a card (or a changed prompt) appears is ignored,
// and nothing is ever answered while the page is hidden. Text in the box is asked about only
// when it is not his message on its way (the bridge presses Enter on those itself), and then
// as a small note above the status line, in the page's flow: it never covers the transcript
// or blocks a send, and neither of its two plain buttons stands out (the owner, 2026-11-19). A device acts only once it is paired
// (the token from approvals.js, sent only in the Authorization header). Since 2026-12-09 every
// prompt the bridge reads is his to answer here: a sign-in menu by its buttons, a menu not read
// for sure by his keys (Up, Down, Enter, Esc, typed keys). The card is compact (who, what it
// needs, the answers; the rest under Details), and Close keeps that prompt closed by its key.

import { cardAsk, terminalContext, canAsk } from "./cardask.js";

const TOKEN_KEY = "agentoperator.deviceToken"; // set by approvals.js when this device is paired
export const ARM_MS = 700; // taps sooner than this after the card (or a new prompt) appears are ignored
export const POLL_MS = 3000;
export const PIN_MS = 60000; // a prompt brought up in place is looked at first for this long at most
export const DONE_MS = 2500; // how long "Done: ..." stays on the card when nothing more is asked
export const SAY_FRESH_MS = 60000; // a prompt's plain words read longer ago than this are not spoken
/** Delivery wait codes that mean the terminal needs him (sendcues.js NEEDS_YOU). His own
 * words typed but not taken yet ("not_submitted") are still the app sending them. */
export const WAIT_CODES = new Set(["menu", "unsent_text"]);
const TYPED_CODES = new Set(["unsent_text"]);

function token() {
  try {
    return localStorage.getItem(TOKEN_KEY) || "";
  } catch {
    return "";
  }
}

/** An option's name without the description the terminal draws beside it in columns
 * ("Opus 5.5               For complex work" -> "Opus 5.5"). */
export function shortLabel(label) {
  return String(label || "").trim().split(/\s{2,}/)[0].replace(/\s*[✔✓]$/, "");
}

/** The note on a prompt that could not be read cleanly: open the session; and when some of
 * its answers are left out (never guessed at), that they are there. */
export function unclearWords(m) {
  // Dec 9: was "The details could not be read. Open the session to see it." (the owner: "wording that
  // just is not going to fly with non-technical users").
  const base = "Part of this agent's screen could not be read. Open it to see the whole screen.";
  if (!m.options?.length) return `${base} Answer it there.`;
  if (m.atMac) return `${base} Its other ${m.atMac === 1 ? "choice is" : "choices are"} only there.`;
  return base;
}

/** The helper's plain-words explanation of a permission prompt (bridge explain.py), as the card
 * shows it under the title: "Explaining..." while it is written, then its sentences; "" when
 * there is none (off, failed, too many at once). Advice only: the card's own risk line, the
 * command and the buttons are there either way and never wait for it. */
export function explainText(x) {
  if (!x) return "";
  if (x.state === "pending") return "Explaining...";
  if (x.state !== "ready") return "";
  return [x.what, x.why, x.risk].map((s) => String(s || "").trim()).filter(Boolean).join(" ");
}

/** The description as the voice says it (bridge explain.py "speak", the owner, Dec 10: in a Lightning
 * round the stop's spoken part is the description, not "it is asking for permission"): "" until the
 * helper's words are ready, and for an old bridge that sends none. One line, no markup. */
export function describedSpeech(x) {
  if (!x || x.state !== "ready") return "";
  return String(x.speak || "").replace(/\s+/g, " ").trim();
}
/** How long a prompt read ahead of his arrival (prefetch) is not read ahead again. */
export const WARM_MS = 90000;

/** True when a permission card has a description to show first (the owner, Dec 9, about 11:00 AM: the
 * description in view, the actual text under Details): the helper's explanation is ready or still
 * being written. Failed, skipped or off: false, and the card shows the actual text in view instead. */
export function described(m) {
  return Boolean(m && m.plain && explainText(m.explain));
}

/** The summary's lines that are the actual text (the agent's own description, Claude Code's
 * warning), for Details on a described card: its "No description available." and the fleet's
 * hint line are machine words, and the hint is already in view. */
export function rawSummaryLines(s) {
  return summaryLines(s).filter((l) => /\bny-(said|warn|guard)\b/.test(l.cls) && !/\bny-said-none\b/.test(l.cls));
}

/** Our own words on the summary (approval pending, .agent/handoff/permission-summary-wording-2026-12-07.md):
 * labels only; what follows them is the agent's or Claude Code's own text, verbatim. */
export const SUMMARY_WORDS = { said: "It says", warning: "Warning", none: "No description available." };
/** The fleet's plain-words line for a command whose header the pane cut off ("Heads up: ...",
 * "Looks read-only.") in the summary: the existing hint texts unchanged. Off at the F-092 merge,
 * */
export const SUMMARY_HINT = true;

/** The summary at the top of a permission card (bridge permsummary.py, setting permissionSummary,
 * The owner 2026-12-07): the agent's own description of what it wants to do, in quotes, or a plain
 * note that there is none; Claude Code's reason for asking; and, when the terminal could not
 * show what kind of request it is, the fleet's plain-words line for the command. [{cls, text}],
 * [] when there is none (setting off, still reading, not a permission prompt). An ask by the
 * outside-text guard (F-148) leads with its one plain line saying why it asks (s.guard, made by
 * fleet/permsummary.py guard_line), on described cards too. */
export function summaryLines(s) {
  if (!s || s.state !== "ready") return [];
  const out = [];
  if (s.guard) out.push({ cls: "ny-guard", text: s.guard });
  if (s.said) out.push({ cls: "ny-said", text: `${SUMMARY_WORDS.said}: "${s.said}"` });
  else if (s.none) out.push({ cls: "ny-said ny-said-none", text: SUMMARY_WORDS.none });
  if (s.warning) out.push({ cls: "ny-warn", text: `${SUMMARY_WORDS.warning}: ${s.warning}` });
  if (SUMMARY_HINT && s.hint) out.push({ cls: `ny-hint${s.risk === "change" ? " ny-hint-change" : ""}`, text: s.hint });
  return out;
}

/** The countdown line (2026-12-04): Claude Code blocks an unattended session's permission prompt
 * by itself when no one answers in time, and counts down in the dialog. The card says it once, in
 * plain words, under the buttons: "Blocks itself in 1:22". cd: the screen's countdown
 * ({seconds, exact, text}, paneprompt.py); left: milliseconds left, for an exact one. */
export function countdownWords(cd, left) {
  if (!cd) return "";
  if (!cd.exact) return `Blocks itself in ${cd.text}`;
  const s = Math.max(0, Math.ceil(left / 1000));
  if (s <= 0) return "Blocks itself now";
  return `Blocks itself in ${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

/** What the card says once the terminal took an answer: "Done: Opus 5.5", and what the
 * terminal printed, when it printed something ("Set model to Opus 5.5 ..."). */
export function doneWords(label, said) {
  const done = `Done: ${shortLabel(label) || "answered"}`;
  return said ? `${done}. The terminal says: ${said}` : `${done}.`;
}

/** The first words of a text, for "«first words...»". */
export function firstWords(text, n = 12) {
  const w = String(text || "").trim().split(/\s+/).filter(Boolean);
  if (w.length <= n) return w.join(" ");
  return `${w.slice(0, n).join(" ")}...`;
}

/** Should the page look at this session's terminal? row: its roster row; codes: the wait
 * codes of his messages on their way to it. */
export function shouldLook(row, codes = []) {
  if (codes.some((c) => WAIT_CODES.has(c))) return true;
  return Boolean(row && row.mode === "relay" && row.state === "needs_attention");
}

/** The pop-up's candidates: sessions other than the open one whose terminal may need him,
 * in roster order. rows: roster rows; codesOf(sid): wait codes of his messages to it. */
export function othersWaiting(rows = [], activeId = null, codesOf = () => []) {
  return (rows || []).filter((r) => r?.session_id && r.session_id !== activeId && shouldLook(r, codesOf(r.session_id)))
    .map((r) => r.session_id);
}

/** Sessions other than the open one where a message of his waits on the terminal (a menu, text
 * in the box): their card comes first, whatever the pop-up setting (Dec 6). */
export function heldOthers(rows = [], activeId = null, codesOf = () => []) {
  return (rows || []).filter((r) => r?.session_id && r.session_id !== activeId && codesOf(r.session_id).some((c) => WAIT_CODES.has(c)))
    .map((r) => r.session_id);
}

/** The candidate to look at after `last` (round robin): a prompt he closed never keeps the
 * others from their turn. */
export function nextOf(list = [], last = null) {
  if (!list.length) return null;
  return list[(list.indexOf(last) + 1) % list.length];
}

/** An agent's proper name for the card, or "" (the owner, 2026-12-09: a card titled
 * never a session title that is its
 * first prompt (a bracketed tag, or a sentence). */
export function properName(name) {
  const s = String(name || "").trim();
  if (!s || s.startsWith("[") || s.length > 60) return "";
  return s;
}

/** The mark on the option that is usually right on a known screen (the owner, 2026-12-09). */
export const USUAL_WORDS = "Usually this one";

/** A screen the app could not read as options (Dec 9): what he can do, in plain words. */
export const UNREAD_TITLE = (who) => `${who} is asking something`;
export const UNREAD_WORDS = "This agent's screen is asking something the app could not read. Open it to see the screen and answer with the keys below.";

/** The line under his message held by a question on the agent's screen (delivery code "menu"; Dec 9,
 * was "Waiting: sketch2cnc's terminal is showing a menu or a question."). who: the proper name. */
export function heldMenuWords(who) {
  const w = properName(who) || "The agent";
  return `Not delivered yet: ${w} is waiting for an answer to a question on its screen. Answer it above and this sends itself.`;
}

/** The failed bubble's line when the 24-hour cap ended a send held by a question on the agent's
 * screen (delivery code "expired", waited "menu"; Dec 12: three such sends said the agent
 * which was not true). Sibling of failText's "gone" line, same ending. */
export function expiredMenuWords(who) {
  const w = properName(who) || "the agent";
  return `Not sent: it waited a day behind a question on ${w}'s screen.`;
}

/** The small card's one line (the owner, 2026-12-09: a card must never block the app). */
export function chipWords(who) {
  return `${properName(who) || "An agent"} needs an answer`;
}

/** Does a card open small? His own choice for that prompt wins (asking for it again clears it); else
 * a card he asked for (or asked to see here) opens; else another agent's card (not the session he is
 * looking at) opens small. */
export function startsSmall({ chosen, asked = false, popup = false, pinned = false } = {}) {
  if (typeof chosen === "boolean") return chosen;
  if (asked) return false;
  return Boolean(popup && !pinned);
}

/** The keys his keys card offers (bridge /keys): [key, label]. */
export const PAD = [["up", "Up"], ["down", "Down"], ["enter", "Enter"], ["escape", "Esc"]];

/** A command on a permission card is shown in full up to this many lines (or characters), wrapped;
 * longer, it is cut there with "Show the whole command" under it (review fix, 2026-12-09: he never
 * approves a command he cannot see). */
export const CMD_LINES = 4;
export const CMD_CHARS = 320;
export function longCommand(text) {
  const s = String(text || "");
  return s.split("\n").length > CMD_LINES || s.length > CMD_CHARS;
}

/** What the card shows for a screen (GET /api/sessions/{id}/screen), or null for no card.
 * codes: wait codes of his pending messages; asked: he opened the card himself. */
export function cardModel(view, { codes = [], asked = false, plainMenus = false } = {}) {
  if (!view || !view.state || view.state === "unknown") return null;
  const who = properName(view.name) || "An agent";
  // key: the same prompt while the screen around it moves on (bridge prompt_key): a card he
  // closed stays closed, and a prompt is announced once, by it (2026-12-09).
  const base = { who, machine: view.machine || "", fingerprint: view.fingerprint || "", key: view.prompt_key || view.fingerprint || "",
    lines: view.lines || [] };
  if (view.state === "typed") {
    if (!asked && !codes.some((c) => TYPED_CODES.has(c))) return null; // someone is just typing there
    if (!asked && view.whose === "ours") return null; // his own message: the bridge is sending it
    return { ...base, kind: "typed", whose: view.whose || "other",
      title: `Unsent text in ${who}'s terminal`,
      text: `Unsent text in ${who}'s terminal: «${firstWords(view.typed, 8)}»`,
      full: view.typed || "" };
  }
  if (view.state !== "none") return null;
  // A menu the app could not read for sure (2026-12-09; it said before): the
  // screen's own lines and his keys, so he can always act on it from here.
  if (view.phone === "keys" && view.kind === "choice") {
    // Where Esc quits the agent ("Esc to exit" on the account menu), Esc is not on the pad: the
    // menu's own Exit row is the way to quit (review fix, 2026-12-09; the bridge refuses it too).
    const escExits = view.esc_exits === true || /\besc(?:ape)?\s+to\s+exit\b/i.test(String(view.footer || ""));
    return { ...base, kind: "keys", title: `${who} needs you`, text: view.mac_say || "Use the keys below to answer it.",
      escExits, keys: escExits ? PAD.filter(([k]) => k !== "escape") : PAD };
  }
  // ask: the terminal's own line that asks for a secret ("Password:"), so the card says what is
  // asked, not only that something is (the owner, Dec 9).
  // A password or code (2026-12-09, step two): a masked field, sent straight to the terminal
  // (bridge /secret); a sign-in link the terminal shows, to open here.
  if (view.phone === "secret") {
    return { ...base, kind: "secret", title: `${who} needs you`,
      text: view.mac_say || "This asks for a password or code.", ask: typeof view.ask === "string" ? view.ask.trim() : "",
      links: Array.isArray(view.links) ? view.links.filter((u) => /^https:\/\//.test(String(u))).slice(0, 2) : [] };
  }
  // Old bridges (no "phone"): what they kept at the Mac stays there.
  if (view.needs_mac && !view.phone) return { ...base, kind: "mac", title: `${who} needs you`,
    text: (view.help && view.help.text) || view.mac_say || "This needs you at the Mac.",
    ask: typeof view.ask === "string" ? view.ask.trim() : "" };
  // A permission prompt that could not be read cleanly may come with no options at all (only
  // answers whose keys are certain are offered, paneprompt.py _safe_gate): he answers in the session.
  if (view.kind === "choice" && Array.isArray(view.options) && (view.options.length || (view.unclear && view.gate))) {
    const about = view.about && view.about.what ? view.about : null;
    // A terminal menu in its own words (2026-12-07): the screen's title and paragraphs as text
    // instead of the terminal block. Behind menuCardPlain (off until the owner approves the look).
    const menu = !about && (plainMenus === true || view.plain_menu === true) && view.title ? true : false;
    // Approved plain words for a known screen (fleet/menuscreens.py HELP, the owner 2026-12-07).
    const help = view.help && (view.help.text || (view.help.options || []).some(Boolean)) ? view.help : null;
    // A known screen's own plain title (Dec 9: "OTTERS: this agent was started under a different
    // Claude account", where it said "OTTERS (Blue Mac) is asking for permission").
    const plainTitle = view.screen_id && view.help && view.help.title ? `${who}: ${view.help.title}` : "";
    return { ...base, kind: "choice", title: about ? `${who} ${about.what}` : plainTitle || (menu ? view.title : view.screen_id && view.title ? `${who}: ${view.title}` : `${who} is asking`), question: view.question || "",
      menu, body: menu ? (view.body || []) : [], helpText: help ? help.text : "", screen: view.screen_id || "",
      context: view.context || [], plain: Boolean(about), gate: Boolean(view.gate), hint: about?.hint || "", risk: about?.risk || "",
      command: about?.command || "", note: about?.kind === "command" ? about.target || "" : "", unclear: Boolean(view.unclear),
      atMac: view.more_at_mac || 0, explain: about ? view.explain || null : null, countdown: view.countdown || null,
      cancel: Boolean(view.can_cancel), hidden: view.hidden || 0, scrolled: Boolean(view.scrolled),
      options: view.options.map((o, i) => ({ choice: view.numbered && o.n != null ? o.n : o.index + 1,
        // On a known screen only the usual option stands out (Dec 9: Exit and Continue were both drawn
        // in the warning colour, so the cursor's row and a quitting option looked like the pick).
        label: o.label, detail: o.detail || "", caution: Boolean(o.caution) && !help, text: Boolean(o.free_text),
        // A switch set with Space ("Also scan shell history  on"): shown with its value, never a button.
        toggle: o.toggle && o.toggle.name ? { name: String(o.toggle.name), value: String(o.toggle.value || "") } : null,
        // An option that signs in: his tap picks it since 2026-12-09 (an old bridge without "phone"
        // still refuses it, so it stays a shown-only line there).
        macOnly: Boolean(o.at_mac) && !view.phone, help: (help && help.options && help.options[i]) || (o.at_mac && o.mac_say) || "",
        // The option that is usually right on a known screen (menuscreens.py "usual", 2026-12-09).
        usual: Boolean(help && Array.isArray(help.usual) && help.usual[i]) })) };
  }
  if (!asked && !codes.includes("menu")) return null;
  return { ...base, kind: "text", title: UNREAD_TITLE(who), text: UNREAD_WORDS };
}

const NUMBER_WORDS = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5 };
const normWords = (s) => String(s || "").toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, " ").split(/\s+/).filter(Boolean);

/** A spoken answer for a choice card: the option's number ("two", "option 2") or its first
 * words ("yes and always"). Returns the choice, or null when it is not clearly one option. */
export function matchSpoken(text, options = []) {
  const w = normWords(text).filter((x) => !["option", "number", "choose", "pick", "answer", "the"].includes(x));
  if (!w.length || !options.length) return null;
  if (w.length === 1) {
    const n = /^\d+$/.test(w[0]) ? Number(w[0]) : NUMBER_WORDS[w[0]];
    if (n && options.some((o) => o.choice === n)) return n;
  }
  const said = w.join(" ");
  const hits = options.filter((o) => {
    const lab = normWords(o.label).join(" ");
    return lab === said || (lab.startsWith(said + " ") && w.length >= Math.min(2, normWords(o.label).length));
  });
  const exact = hits.filter((o) => normWords(o.label).join(" ") === said);
  if (exact.length === 1) return exact[0].choice;
  return hits.length === 1 ? hits[0].choice : null;
}

/** The words of the restart sheet for a plan (GET /api/sessions/{id}/restart). */
export function restartWords(plan, name) {
  const who = name || plan?.name || "This session";
  if (!plan) return { title: `Restart ${who}?`, body: "Checking..." };
  if (!plan.can) return { title: `${who} cannot be restarted here`, body: plan.why || "This session was not started by Agent Operator. Restart it where it was started." };
  if (plan.waiting) return { title: `${who} will restart`, body: `Waiting for ${who} to finish its turn. Then it restarts.` };
  if (plan.running === false) {
    return { title: `Start ${who} again?`, body: `${who} is stopped. This opens it again where it was. The conversation is kept.`, action: "Start again" };
  }
  return { title: `Restart ${who}?`, body: `This closes ${who}'s Claude Code and opens it again in the same place. The conversation is kept. A restart is how it picks up new models and settings.`, action: "Restart" };
}

/** A link's host, shown on its button so he sees where it goes. */
export function hostOf(u) {
  try {
    return new URL(u).host;
  } catch {
    return "link";
  }
}

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
}

async function call(method, path, json) {
  const init = { method, headers: { Authorization: `Device ${token()}` }, cache: "no-store" };
  if (json !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(json);
  }
  let res;
  try {
    res = await fetch(path, init);
  } catch {
    return { status: 0, body: null };
  }
  let body = null;
  try {
    body = await res.json();
  } catch {}
  return { status: res.status, body };
}
const enc = encodeURIComponent;

/**
 * Mount the needs-you card and the restart sheet. opts: { activeId() -> session id, row(sid) ->
 * roster row, rows() -> every roster row, codes(sid) -> wait codes of his pending messages,
 * popups() -> whether another session's prompt pops up here (the device's pop-up setting),
 * pair() opens pairing, toast(text), refresh() reloads the roster, mock }. Returns { onEvent,
 * check, open, close, openRestart, restartGroup, answerSpoken }.
 *
 * The card is also the pop-up for a prompt in a session he is not looking at (2026-11-26): any
 * session blocked on its terminal's prompt shows here, one at a time, whichever session is open.
 * The open session's own prompt comes first, then a session holding a message of his (whatever the
 * pop-up setting), then the others. Close puts that prompt away on this device (it is not
 * answered); the session's need line in the Sessions list opens it again. The card makes no sound
 * itself: onPrompt(what, {sid, kind, fingerprint, popup, asked}) tells the page, which announces
 * the open session's prompt and one that holds his message (promptannounce.js, Dec 6).
 * The card never covers the controls (the talk button, the text field): it ends above them.
 */
export function mountNeedsYou(opts = {}) {
  const o = { activeId: () => null, row: () => null, rows: () => [], codes: () => [], popups: () => true,
    pair() {}, toast() {}, refresh() {}, log() {}, onPrompt() {}, plainMenus: () => false, mock: false, ...opts };
  const api = { armMs: ARM_MS };
  // "sid:fingerprint" of prompts he closed; never answered by that. A prompt keeps its fingerprint
  // while the same prompt waits (paneprompt.py leaves the self-blocking countdown out of it), so a
  // closed card stays closed; once the prompt is gone the entry goes, and the same prompt asked
  // again later is shown again.
  const dismissed = new Set();
  // "sid:fingerprint" of prompts answered here: put away at the tap, as a closed one, until the
  // answer is known not to have landed (then the card comes back with the reason on it).
  const answered = new Set();
  // Every prompt shown, answered, put away and cleared: ids and reasons, never the words.
  const plog = (what, c, extra = {}) => {
    try {
      o.log(`prompt-${what}`, { prompt: "terminal", kind: c?.model?.kind || "", sid: String(c?.sid || "").slice(0, 8),
        fp: String(c?.model?.fingerprint || "").slice(0, 12), popup: Boolean(c?.popup) || undefined,
        screen: c?.model?.screen || undefined, mac: c?.model?.machine || undefined, ...extra });
    } catch {}
    try {
      if (c) o.onPrompt(what, { sid: c.sid, kind: c.model?.kind || "", fingerprint: c.model?.key || c.model?.fingerprint || "", popup: Boolean(c.popup), asked: Boolean(c.asked) });
    } catch {}
  };
  // Sessions whose prompt he asked to see where he is (inPlace: a prompt notice, alert or round stop,
  // Dec 8): looked at before the others while their prompt stands, also before their row reaches
  // the roster and with pop-ups off. sid -> when; gone when the screen asks nothing or after PIN_MS.
  const pinned = new Map();
  const pinnedNow = (activeId) => {
    for (const [sid, at] of [...pinned]) if (Date.now() - at > PIN_MS) pinned.delete(sid);
    return [...pinned.keys()].filter((sid) => sid !== activeId);
  };
  const notWaiting = new Map(); // sid -> checks in a row that its row said it no longer waits
  let closes = 0; // bumped by Close: a screen read that was on its way when he closed is dropped
  let cur = null; // { sid, asked, popup, view, model, shownAt, sending, deadline }
  let timer = 0;
  let ticker = 0; // the countdown line's one-second tick, only while one is shown
  let lastOther = null; // the other session looked at last (round robin)
  let checking = false;

  const card = el("section", "ny-card");
  card.id = "needsYou";
  card.hidden = true;
  card.setAttribute("role", "group");
  card.setAttribute("aria-label", "The agent's terminal needs you");
  document.body.append(card);
  // Text left in the terminal's box: a note in the page's flow, just above the status line,
  // never over the transcript (nothing may cover or block the app).
  const note = el("section", "ny-inline");
  note.id = "needsYouNote";
  note.hidden = true;
  note.setAttribute("role", "group");
  note.setAttribute("aria-label", "Unsent text in the agent's terminal");
  // The card made small (the owner, 2026-12-09)
  // one line in the page's flow, above the status line, like
  // the note. It covers nothing (not the header, the Sessions list, the field or Send); one press on
  // it opens the card again, Close puts that prompt away for good.
  const chip = el("section", "ny-chip");
  chip.id = "needsYouChip";
  chip.hidden = true;
  chip.setAttribute("role", "group");
  chip.setAttribute("aria-label", "An agent needs an answer");
  const anchor = document.querySelector(".controls .status-row");
  if (anchor) (anchor.before(note), anchor.before(chip));
  else document.body.append(note, chip);
  // Prompts he made small or opened himself: key -> true (small) / false (open). A prompt with no
  // choice of his opens small when it is another agent's (not the one he is looking at), unless he
  // asked to see it here.
  const mins = new Map();
  let host = card; // where the current prompt is drawn: the card, or the note
  // No keyboard answer: Enter and Space are inert on the card (Space still types in the answer field).
  for (const box of [card, note]) {
    for (const t of ["keydown", "keyup", "keypress"]) {
      box.addEventListener(t, (e) => {
        // The "Ask about this" field (cardask.js) is his chat with the operator, not an answer: Enter asks.
        if (e.target?.classList?.contains("ask-text")) return;
        const typing = e.target?.classList?.contains("ny-text");
        if (e.key === "Enter" || (!typing && (e.key === " " || e.code === "Space"))) {
          e.preventDefault();
          e.stopPropagation();
        }
      }, true);
    }
  }

  /** Close: this prompt goes away on this device and stays away; nothing is answered. */
  function dismiss(m) {
    closes++;
    if (cur) plog("dismissed", cur, { why: "closed" });
    if (cur) dismissed.add(`${cur.sid}:${m.key || m.fingerprint}`);
    if (cur) mins.delete(`${cur.sid}:${m.key || m.fingerprint}`);
    if (cur) pinned.delete(cur.sid);
    if (dismissed.size > 50) dismissed.delete(dismissed.values().next().value);
    hide("closed");
  }

  /** The prompts he closed in a session, but `keep`, are gone: forget them. */
  function forget(sid, keep = "") {
    for (const k of [...dismissed]) if (k.startsWith(`${sid}:`) && k !== keep) dismissed.delete(k);
    for (const k of [...answered]) if (k.startsWith(`${sid}:`) && k !== keep) answered.delete(k);
  }

  /** The card ends above the controls (the talk button and the text field stay free to use, also
   *  with the keyboard up); its own content scrolls when it is longer (the owner, Dec 6). */
  function fit() {
    if (card.hidden) return;
    const controls = document.querySelector(".controls");
    if (!controls) return;
    const top = card.getBoundingClientRect().top;
    const limit = controls.getBoundingClientRect().top - 8;
    // Closed, it takes at most about half the screen, so the conversation stays in view (2026-12-09).
    const cap = card.classList.contains("ny-open") ? Infinity : Math.floor((window.innerHeight || 800) * 0.45);
    card.style.maxHeight = `${Math.max(0, Math.min(cap, Math.floor(limit - top)))}px`;
  }
  window.addEventListener?.("resize", fit);
  window.visualViewport?.addEventListener?.("resize", fit);

  /** The card goes. why ("answered", "closed", "gone"): its "Ask about this" thread ends with it
   *  (L-211: the thread lives with the card). */
  function hide(why = "gone") {
    endChat(cur, why);
    for (const box of [card, note, chip]) {
      box.hidden = true;
      box.textContent = "";
    }
    cur = null;
    stopTicker();
  }

  /** The chat of the card c (cardask.js): its context is always the card as it stands now. */
  function makeChat(c) {
    const ch = cardAsk({ el, log: (ev, d) => o.log(ev, d), onResize: fit,
      context: () => (cur && cur.chat === ch ? terminalContext(cur.model, cur.sid) : terminalContext(c.model, c.sid)) });
    return ch;
  }
  function endChat(c, why) {
    if (c?.chat && !c.chat.state.ended) c.chat.end(why);
  }

  // ---------- the countdown line: its words change in place, the card is never redrawn ----------
  function stopTicker() {
    if (ticker) clearInterval(ticker);
    ticker = 0;
  }

  /** Take the countdown of a fresh read. The time only moves down (or jumps up by more than a
   * moment: a new window), so the line never flickers back and forth between reads. */
  function syncCountdown(cd) {
    if (!cur) return;
    cur.model.countdown = cd || null;
    if (!cd?.exact) cur.deadline = 0;
    else {
      const at = Date.now() + cd.seconds * 1000;
      if (!cur.deadline || at < cur.deadline || at > cur.deadline + 2000) cur.deadline = at;
    }
  }

  function drawCountdown() {
    const line = host === card ? card.querySelector(".ny-countdown") : null;
    if (!cur || !line) return stopTicker();
    const words = countdownWords(cur.model.countdown, (cur.deadline || 0) - Date.now());
    if (words) {
      line.textContent = words;
      line.hidden = false;
      line.style.visibility = "";
    } else if (!line.hidden) line.style.visibility = "hidden"; // once shown it keeps its row: a scrolled card never shifts
    if (cur.model.countdown?.exact && !ticker) ticker = setInterval(drawCountdown, 1000);
    else if (!cur.model.countdown?.exact) stopTicker();
  }

  function status(text) {
    const s = host.querySelector(".ny-status");
    if (s) s.textContent = text || "";
  }

  function button(label, cls, fn) {
    const b = el("button", `btn ny-btn ${cls || ""}`.trim(), label);
    b.type = "button";
    b.addEventListener("click", () => {
      if (!cur || cur.sending) return;
      if (Date.now() - cur.shownAt < api.armMs) return; // meant for what was under the card
      if (document.visibilityState === "hidden") return; // never while he cannot see it
      fn();
    });
    return b;
  }

  /** A command on a permission card, wrapped and in view: whole up to CMD_LINES lines, else cut
   * there with "Show the whole command" (the card may then grow; fit() keeps it above the controls). */
  function commandNode(raw) {
    const box = el("div", "ny-cmdbox");
    const pre = el("pre", "ny-ctx ny-cmd", raw);
    box.append(pre);
    if (longCommand(raw)) {
      pre.classList.add("ny-clamp");
      const more = el("button", "btn small ghost ny-cmd-more", "Show the whole command");
      more.type = "button";
      more.addEventListener("click", () => {
        pre.classList.toggle("ny-clamp", false);
        more.remove();
        fit();
      });
      box.append(more);
    }
    return box;
  }

  /** The typed-text note: one line of plain words, Show all, and two plain buttons. */
  function renderNote(said) {
    const m = cur.model;
    card.hidden = true;
    card.textContent = "";
    host = note;
    note.textContent = "";
    note.dataset.sid = cur.sid;
    note.dataset.kind = m.kind;
    const line = el("p", "ny-q", m.text);
    const actions = el("div", "ny-actions");
    if (m.full && m.full !== firstWords(m.full, 8)) {
      const d = el("details", "ny-more");
      d.append(el("summary", "", "Show all"), el("pre", "ny-ctx", m.full));
      note.append(line, d);
    } else note.append(line);
    if (!token()) {
      actions.append(el("span", "ny-note", "Pair this device to act on it here."));
      const pb = el("button", "btn small ghost ny-pair", "Pair this device");
      pb.type = "button";
      pb.addEventListener("click", () => o.pair());
      actions.append(pb);
    } else {
      const send = button("Send it", "", () => answer({ key: "enter" }, "Send it"));
      send.dataset.act = "send";
      const clear = button("Clear it", "", () => clearText());
      clear.dataset.act = "clear";
      actions.append(send, clear);
    }
    const x = el("button", "btn small ghost ny-close", "Hide");
    x.type = "button";
    x.addEventListener("click", () => dismiss(m));
    actions.append(x);
    note.append(actions, el("p", "ny-status", said));
    note.hidden = false;
  }

  /** Make the card small (one line in the page's flow) or open it again; his choice holds for that
   *  prompt. Neither answers anything. */
  function setMin(on) {
    if (!cur || cur.model.kind === "typed") return;
    const key = `${cur.sid}:${cur.model.key || cur.model.fingerprint}`;
    mins.set(key, Boolean(on));
    if (mins.size > 50) mins.delete(mins.keys().next().value);
    plog(on ? "minimized" : "expanded", cur);
    cur.min = Boolean(on);
    cur.shownAt = Date.now(); // the card opening under a finger: its buttons wait a moment
    render();
  }

  /** He asked for a session's prompt (its need line, an alert): his earlier Minimize there no longer holds. */
  function unchoose(sid) {
    for (const k of [...mins.keys()]) if (k.startsWith(`${sid}:`)) mins.delete(k);
  }

  /** The small card: "OTTERS needs an answer" (one press opens it) and Close. */
  function renderChip(m) {
    hideNote();
    card.hidden = true;
    card.textContent = "";
    host = chip;
    chip.textContent = "";
    chip.dataset.sid = cur.sid;
    chip.dataset.kind = m.kind;
    const open = el("button", "btn ny-chip-open", chipWords(m.who));
    open.type = "button";
    open.dataset.act = "expand";
    open.addEventListener("click", () => setMin(false));
    const x = el("button", "btn small ghost ny-close", "Close");
    x.type = "button";
    x.addEventListener("click", () => dismiss(m));
    chip.append(open, x);
    chip.hidden = false;
    stopTicker();
  }

  function render(note = "") {
    const m = cur.model;
    if (m.kind === "typed") return renderNote(note);
    if (cur.min) return renderChip(m);
    hideNote();
    chip.hidden = true;
    chip.textContent = "";
    host = card;
    card.textContent = "";
    card.dataset.kind = m.kind;
    card.dataset.sid = cur.sid;
    card.dataset.popup = cur.popup ? "1" : ""; // another session's prompt, shown over the open one
    // The head stays in view at the card's top while its content scrolls (styles.css .ny-head
    // sticky): Minimize and Close are always there to press (the owner, 2026-12-09, Close was scrolled
    // off the top).
    const head = el("div", "ny-head");
    head.append(el("span", "ny-badge", "Needs you"), el("span", "ny-who", m.machine ? `${m.who} on ${m.machine}` : m.who));
    const mn = el("button", "btn small ghost ny-min", "Minimize");
    mn.type = "button";
    mn.dataset.act = "minimize";
    mn.addEventListener("click", () => setMin(true));
    const x = el("button", "btn small ghost ny-close", "Close");
    x.type = "button";
    x.addEventListener("click", () => dismiss(m));
    head.append(mn, x);
    card.append(head, el("h3", "ny-title", m.title));
    // Compact by default (the owner, 2026-12-09): who and what it
    // needs, then the answers. A permission's command and its warning line stay in view too (review
    // fix, same night). Everything else (the screen's paragraphs, the summary, the explanation, the
    // screen's lines) is under Details, open only when he opens it.
    const more = el("details", "ny-all");
    more.open = Boolean(cur.open);
    more.append(el("summary", "", "Details"));
    more.addEventListener("toggle", () => {
      if (cur) cur.open = more.open;
      card.classList.toggle("ny-open", more.open);
      fit();
    });
    const info = el("div", "ny-all-body");
    more.append(info);
    card.classList.toggle("ny-open", more.open);
    const actions = el("div", "ny-actions");
    if (m.kind === "choice") {
      const ctx = m.context.filter((c) => c && c !== m.question);
      // A known screen's plain line stays in view: it is what the menu means (2026-12-09).
      if (m.helpText) card.append(el("p", "ny-explain ny-help", m.helpText));
      if (m.menu) {
        // The screen's own paragraphs as text; its title is the card's title.
        for (const para of m.body) info.append(el("p", "ny-q ny-body", para));
        if (m.unclear) info.append(el("p", "ny-note ny-unclear", unclearWords(m)));
      } else if (m.plain && described(m)) {
        // The description first, the actual text under Details (the owner, Dec 9, about 11:00 AM)
        // In view: the helper's plain words
        // (or "Explaining..." while they are written) and the fleet's risk line. Under Details,
        // closed: the whole command and the agent's and Claude Code's own words, nothing
        // machine-written. This reverses the review fix of earlier the same day that kept the
        // command in view; the description now says what it does and whether it changes anything.
        card.append(explainNode(m));
        if (m.hint) card.append(el("p", `ny-hint${m.risk === "change" ? " ny-hint-change" : ""}`, m.hint));
        const raw = m.command || ctx.join("\n");
        if (raw) info.append(el("pre", "ny-ctx ny-cmd", raw)); // whole: Details is the actual text
        const sn = summaryNode(m);
        if (sn) info.append(sn);
        if (m.note && !sn?.querySelector(".ny-said")) info.append(el("p", "ny-q", m.note)); // the agent's own words
        if (m.unclear) info.append(el("p", "ny-note ny-unclear", unclearWords(m)));
      } else if (m.plain) {
        // No description (the helper failed, was skipped or is off): the actual text in view, so he
        // never answers blind. The summary (the agent's own words and Claude Code's warning) leads,
        // above the command (the owner, Dec 10, 8:31 AM)
        // it was under Details, closed, since Dec 9). The
        // command and the hint stay on the compact card (review fix, 2026-12-09).
        const sn = summaryNode(m);
        if (sn) card.append(sn);
        const raw = m.command || ctx.join("\n");
        if (raw) card.append(commandNode(raw));
        if (m.hint) card.append(el("p", `ny-hint${m.risk === "change" ? " ny-hint-change" : ""}`, m.hint));
        if (m.note && !sn) info.append(el("p", "ny-q", m.note)); // the summary already says it
        if (m.unclear) info.append(el("p", "ny-note ny-unclear", unclearWords(m)));
      } else if (m.gate && !m.screen) {
        // A permission prompt not described in plain words: its question and the command text in
        // view, the same way.
        if (m.question) card.append(el("p", "ny-q", m.question));
        if (ctx.length) card.append(commandNode(ctx.join("\n")));
        if (m.unclear) info.append(el("p", "ny-note ny-unclear", unclearWords(m)));
      } else {
        // A known screen's plain line is its description; the screen's own question goes under
        // Details. A menu with no description at all: its question in view, so he never answers
        // blind (Dec 9, about 11:00 AM); the screen's lines stay under Details.
        const q = m.question && !String(m.title || "").includes(m.question) ? m.question : "";
        if (q && !m.helpText) card.append(el("p", "ny-q", q));
        else if (m.question) info.append(el("p", "ny-q", m.question));
        if (m.unclear) info.append(el("p", "ny-note ny-unclear", unclearWords(m)));
        if (ctx.length) info.append(el("pre", "ny-ctx", ctx.join("\n")));
      }
      for (const op of m.options) {
        if (op.toggle) {
          // A setting on the screen, switched with Space at the terminal: its name and value, not a
          // button (Dec 9, "Teach auto mode": the switches were drawn as answers).
          const row = el("div", "ny-toggle");
          row.dataset.choice = String(op.choice);
          row.append(el("span", "ny-toggle-name", op.toggle.name), el("span", "ny-toggle-value", op.toggle.value));
          actions.append(row);
          continue;
        }
        if (op.text) {
          // The menu's own text field ("Type something."): typed here, sent with one tap.
          const row = el("div", "ny-textrow");
          const input = el("input", "ny-text");
          Object.assign(input, { type: "text", placeholder: "Type an answer", maxLength: 500, enterKeyHint: "send" });
          input.setAttribute("aria-label", "Your answer");
          input.dataset.choice = String(op.choice);
          input.value = cur.draft || ""; // kept across a re-render (a refusal, a changed prompt)
          input.addEventListener("input", () => cur && (cur.draft = input.value));
          const send = button("Send", "ny-send", () => {
            const text = input.value.trim();
            if (text) answer({ choice: op.choice, text }, text);
          });
          send.dataset.act = "send-text";
          row.append(input, send);
          actions.append(row);
          continue;
        }
        if (op.macOnly) {
          // Shown as the terminal has it, but not a button that sends: only at the Mac.
          const d = el("button", "btn ny-btn ny-maconly", op.label);
          d.type = "button";
          d.disabled = true;
          d.setAttribute("aria-disabled", "true");
          d.dataset.choice = String(op.choice);
          d.dataset.mac = "1";
          if (op.help) d.append(el("span", "ny-detail", op.help));
          actions.append(d);
          continue;
        }
        const b = button(op.label, op.caution ? "ny-caution" : "", () => answer({ choice: op.choice }, op.label));
        b.dataset.choice = String(op.choice);
        if (op.detail && op.detail !== op.label) b.append(el("span", "ny-detail", op.detail));
        else if (op.help) b.append(el("span", "ny-detail", op.help));
        // The usual one says so.
        if (op.usual) (b.classList.add("ny-usual-btn"), b.append(el("span", "ny-usual", USUAL_WORDS)));
        actions.append(b);
      }
      if (m.hidden || m.scrolled) {
        actions.append(el("p", "ny-note", m.hidden
          ? `${m.hidden} more ${m.hidden === 1 ? "option is" : "options are"} off screen in the terminal. Only these can be answered here.`
          : "Some options are off screen in the terminal. Only these can be answered here."));
      }
      if (m.cancel) {
        const c = button("Cancel", "ny-cancel", () => answer({ key: "escape" }, "Cancel"));
        c.dataset.act = "cancel";
        actions.append(c);
      }
      // Under the buttons, so its coming and going never moves them.
      const cd = el("p", "ny-note ny-countdown");
      cd.hidden = true;
      actions.append(cd);
    } else if (m.kind === "keys") {
      // A menu not read for sure: its own lines, always in view (he steers by them), and his keys.
      // Each key goes at once; the card stays while the prompt does and shows the new screen.
      if (m.text) card.append(el("p", "ny-q", m.text));
      card.append(el("pre", "ny-ctx ny-screen", m.lines.join("\n")));
      const pad = el("div", "ny-pad");
      for (const [k, label] of m.keys) {
        const b = button(label, "ny-key", () => pressKey({ key: k }, label));
        b.dataset.key = k;
        pad.append(b);
      }
      actions.append(pad);
      const row = el("div", "ny-textrow");
      const input = el("input", "ny-text ny-keytext");
      Object.assign(input, { type: "text", placeholder: "Type keys (a number, a word)", maxLength: 200, autocapitalize: "off",
        autocomplete: "off", spellcheck: false });
      input.setAttribute("aria-label", "Keys to type");
      const typeBtn = button("Type", "ny-send", () => {
        const text = input.value;
        if (text.trim()) pressKey({ text }, "typed");
      });
      typeBtn.dataset.act = "type-keys";
      row.append(input, typeBtn);
      actions.append(row);
    } else if (m.kind === "secret") {
      // A password or code (2026-12-09): typed here, masked unless he taps Show, sent with one tap
      // straight to the terminal. The value lives only in this field until Send: never in the card's
      // state, the log or a draft, and the field is emptied at the tap.
      if (m.text) card.append(el("p", "ny-q", m.text));
      if (m.ask) card.append(el("p", "ny-q ny-ask", `It asks: «${m.ask}»`));
      for (const u of m.links) {
        const a = el("a", "btn small ny-link", `Open the sign-in page (${hostOf(u)})`);
        Object.assign(a, { href: u, target: "_blank", rel: "noopener noreferrer" });
        actions.append(a);
      }
      const row = el("div", "ny-textrow");
      const input = el("input", "ny-text ny-secret");
      Object.assign(input, { type: "password", placeholder: "Password or code", maxLength: 1024, autocomplete: "off",
        autocapitalize: "off", spellcheck: false, enterKeyHint: "send" });
      input.setAttribute("autocorrect", "off");
      input.setAttribute("aria-label", "Password or code");
      const show = el("button", "btn small ghost ny-show", "Show");
      show.type = "button";
      show.addEventListener("click", () => {
        const hidden = input.type === "password";
        input.type = hidden ? "text" : "password";
        show.textContent = hidden ? "Hide" : "Show";
      });
      const send = button("Send", "ny-send", () => {
        const value = input.value;
        if (!value) return;
        input.value = "";
        sendOnce(`api/sessions/${enc(cur.sid)}/secret`, { fingerprint: cur.model.key || cur.model.fingerprint, secret: value },
          "the password or code", "secret");
      });
      send.dataset.act = "send-secret";
      row.append(input, show, send);
      actions.append(row);
      const c = button("Cancel", "ny-cancel", () => pressKey({ key: "escape" }, "Esc"));
      c.dataset.act = "cancel";
      actions.append(c);
      if (m.lines.length) info.append(el("pre", "ny-ctx", m.lines.join("\n")));
    } else {
      if (m.text) card.append(el("p", "ny-q", m.text));
      if (m.ask) card.append(el("p", "ny-q ny-ask", `It asks: «${m.ask}»`));
      if (m.lines.length) info.append(el("pre", "ny-ctx", m.lines.join("\n")));
      if (m.kind === "text") {
        const e1 = button("Press Enter", "", () => answer({ key: "enter" }, "Enter"));
        e1.dataset.act = "enter";
        const e2 = button("Press Escape", "", () => answer({ key: "escape" }, "Escape"));
        e2.dataset.act = "escape";
        actions.append(e1, e2);
      }
    }
    if (!token() && m.kind !== "mac") {
      actions.textContent = "";
      actions.append(el("p", "ny-note", "This device is not paired, so it cannot answer here."));
      const pb = el("button", "btn small ghost ny-pair", "Pair this device");
      pb.type = "button";
      pb.addEventListener("click", () => o.pair());
      actions.append(pb);
    }
    card.append(actions);
    // "Ask about this" (L-211): a text chat with the operator, under the answers so its growth never
    // moves a button under his finger. Its thread is kept on cur across re-renders and Minimize.
    if (canAsk() && m.kind !== "unpaired") {
      if (!cur.chat || cur.chat.state.ended) cur.chat = makeChat(cur);
      cur.chat.mount(card);
    }
    card.append(el("p", "ny-status", note));
    if (info.children?.length || info.firstChild) card.append(more);
    card.hidden = false;
    fit();
    if (m.kind === "choice") {
      syncCountdown(m.countdown);
      drawCountdown();
    } else stopTicker();
  }

  function show(sid, view, asked, popup = false, keepOpen = false) {
    let model = cardModel(view, { codes: o.codes(sid), asked, plainMenus: o.plainMenus() === true });
    if (popup && model?.kind === "typed") model = null; // text in another session's box is not a prompt: no pop-up
    // The summary (permsummary.py), unless the setting is off on this page too.
    if (model?.kind === "choice") model.summary = model.plain && o.summaryOn?.() !== false ? view.summary || null : null;
    // No menu up at all (the box is empty or holds text): a prompt he closed there is gone. A
    // failed or odd read forgets nothing, so a closed card never comes back from a misread frame.
    if (view && (view.state === "empty" || view.state === "typed")) forget(sid, `${sid}:${view.fingerprint || ""}`);
    if (!model) {
      if (view) pinned.delete(sid); // read, and it asks nothing (more): no longer kept in place
      if (cur && cur.sid === sid) hide();
      return false;
    }
    const key = `${sid}:${model.key || model.fingerprint}`;
    if (!asked && dismissed.has(key)) return false; // he closed this very prompt
    if (answered.has(key)) return false; // he answered this very prompt: never back while that answer stands
    // keepOpen: the screen right after his answer on an open card (the next question): open too.
    const small = !keepOpen && startsSmall({ chosen: mins.get(key), asked, popup, pinned: pinned.has(sid) });
    if (cur && cur.sid === sid && (cur.model.key || cur.model.fingerprint) === (model.key || model.fingerprint) && cur.model.kind === model.kind) {
      cur.view = view; // same prompt: leave the card (and its buttons, and what he typed) alone
      // He went to that agent's session (or away from it): with no choice of his, the card opens
      // there and is small elsewhere. Asked for: open.
      if (model.kind !== "typed" && (popup !== Boolean(cur.popup) || asked) && small !== Boolean(cur.min)) {
        cur.popup = popup;
        cur.min = small;
        render();
        return true;
      }
      cur.popup = popup;
      // The screen around it moved on (a text prompt's fingerprint is its last lines): the
      // fingerprint and lines follow in place, so his answer goes to what is shown now.
      cur.model.fingerprint = model.fingerprint;
      cur.model.lines = model.lines;
      const scr = host === card ? card.querySelector(".ny-screen") : null;
      if (scr) scr.textContent = model.lines.join("\n");
      // The description just came for the prompt on the card: the app may say it now (Dec 10: the
      // stop's spoken part is the description), once, after the card is drawn with it.
      const late = model.kind === "choice" && cur.model.explain?.state !== "ready" && model.explain?.state === "ready"
        ? describedSpeech(model.explain) : "";
      if (late) queueMicrotask(() => cur?.sid === sid && !cur.sending && o.onDescribed?.(sid, late));
      if (model.kind === "choice" && described(model) !== described(cur.model)) {
        // The description came, or could not be made: the layout changes (description in view and
        // the actual text under Details, or the actual text in view), so the card is drawn again
        // with Details as he left it; taps wait ARM_MS, as for any change under his finger.
        cur.model.summary = model.summary;
        cur.model.explain = model.explain;
        if (!cur.sending) cur.shownAt = Date.now();
        render();
        return true;
      }
      if (model.kind === "choice" && summaryKey(model.summary) !== summaryKey(cur.model.summary)) {
        cur.model.summary = model.summary; // the summary landed (a slow transcript read): in place
        updateSummary();
      }
      if (model.kind === "choice" && explainText(model.explain) !== explainText(cur.model.explain)) {
        cur.model.explain = model.explain; // only the explanation's line changes, in place
        updateExplain();
      }
      if (model.kind === "choice") {
        syncCountdown(model.countdown); // only the countdown's words change, in place
        drawCountdown();
      }
      return true;
    }
    if (cur && cur.sid !== sid) plog("cleared", cur, { why: "replaced" });
    endChat(cur, "replaced"); // another prompt takes the card: its thread ends with the old one
    cur = { sid, asked: asked || Boolean(cur?.asked && cur.sid === sid), popup, view, model, shownAt: Date.now(), sending: false,
      min: model.kind !== "typed" && small };
    render();
    plog("shown", cur, { asked: asked || undefined });
    return true;
  }

  async function look(sid, asked = false, popup = false) {
    if (!sid) return;
    if (!token()) {
      // Unpaired: the bridge shows nothing, so say only that it needs him and how to pair.
      if (!asked && !shouldLook(o.row(sid), o.codes(sid))) return void (cur?.sid === sid && hide());
      if (!asked && dismissed.has(`${sid}:unpaired`)) return;
      if (cur?.sid === sid && cur.model.kind === "unpaired") return; // already up
      const who = o.row(sid)?.name || "The agent";
      cur = { sid, asked, popup, view: null, shownAt: Date.now(), sending: false,
        model: { kind: "unpaired", who, machine: "", fingerprint: "unpaired", lines: [], title: `${who}'s terminal needs an answer`, text: "Pair this device to see it and answer here." } };
      return render();
    }
    const seq = closes;
    const r = await call("GET", `api/sessions/${enc(sid)}/screen`);
    if (seq !== closes) return; // he closed the card while this read was on its way
    if (r.status === 401) {
      try {
        localStorage.removeItem(TOKEN_KEY);
      } catch {}
      return look(sid, asked);
    }
    if (r.status !== 200 || !r.body) {
      lastMiss = { sid, why: "unread" };
      if (asked) o.toast(r.body?.detail ? `Could not read the terminal: ${r.body.detail}` : "Could not read the terminal.");
      return;
    }
    noteSay(sid, r.body);
    if (cur?.sending) return void (lastMiss = { sid, why: "busy" });
    const shown = show(sid, r.body, asked, popup);
    if (!shown) lastMiss = { sid, why: "none" };
    if (!shown && asked) o.toast(`${r.body.name || "The agent"}'s terminal is not asking anything.`);
  }
  /** Why the last read for sid brought no card: "none" (read, and it asks nothing, or only what he
   *  closed or answered), "unread" (the terminal could not be read), "busy" (another card is sending),
   *  "" (no miss recorded). The round drops a prompt stop with no card (Dec 15, 9:05 PM). */
  let lastMiss = null;
  function missOf(sid) {
    return lastMiss && lastMiss.sid === sid ? lastMiss.why : "";
  }

  /** The answer to `me` came back (the card is already gone: one press, onepress.js). */
  async function after(me, r, label) {
    const key = `${me.sid}:${me.model.key || me.model.fingerprint}`;
    const sid = me.sid;
    if (r.status === 200 && r.body?.taken !== false && r.body?.cleared !== false) {
      plog("cleared", me, { why: "answered", http: r.status });
      o.refresh();
      const v = r.body?.screen;
      // A next prompt right away (the one he answered keeps its fingerprint put away): shown with
      // what the terminal said under it. Nothing more asked: the terminal's own words, if it
      // printed any, as one line; no "Done" card to close.
      if (v && !cur && show(sid, v, false, me.popup, true)) return void status(label === "clear" ? "Cleared." : doneWords(label, r.body.said));
      if (r.body?.said && label !== "clear") o.toast(doneWords(label, r.body.said));
      return;
    }
    answered.delete(key); // it did not land: the prompt may be shown and answered again
    if (r.status === 200 && r.body?.sent === false && r.body?.screen) {
      // A password or code the terminal was no longer asking for (review fix, 2026-12-09): never
      // entered; the card follows the screen as it is now.
      plog("failed", me, { http: r.status, why: "not_sent" });
      const words = "Not sent. The terminal was no longer asking for it.";
      if (cur && cur.sid !== sid) return void o.toast(words);
      cur = null;
      if (show(sid, r.body.screen, me.asked, me.popup, true)) status(words);
      else (hide(), o.toast(words));
      return;
    }
    if (r.status === 409 && r.body?.screen) {
      plog("failed", me, { http: r.status, why: "changed" });
      if (cur && cur.sid !== sid) return void o.toast("The terminal changed. Check it again.");
      cur = null;
      if (show(sid, r.body.screen, me.asked, me.popup, true)) status("The terminal changed. Check it again.");
      else (hide(), o.toast("The terminal moved on. Nothing was sent."));
      return;
    }
    const why = r.status === 200 ? "The terminal did not take it. Try again, or answer at the Mac."
      : r.status === 401 ? "This device is no longer paired." : r.status === 429 ? "Too many taps. Wait a minute."
      : r.status === 403 ? "This needs you at the Mac." : r.body?.detail || "Couldn't reach the Mac. Try again.";
    plog("failed", me, { http: r.status });
    if (r.status === 401) {
      try {
        localStorage.removeItem(TOKEN_KEY);
      } catch {}
    }
    // The same card back with the reason on it (never back silently); another card already up
    // keeps its place and the reason is one line on its own.
    if (cur && cur !== me) return void o.toast(why);
    cur = { ...me, sending: false, confirmClear: false, shownAt: Date.now() };
    render(why);
  }

  // What each session's prompt wants in plain words, as last read (paneprompt.py describe "say"),
  // for the spoken blocked line (blockedvoice.js). Kept a short while only.
  // The helper's explanation (bridge explain.py) is not spoken: the line stays as it was.
  // Since Dec 10 also the helper's description as the voice says it (explain.py "speak"), once it is
  // ready: a stop of his round says that instead of "it is asking for permission" (descOf).
  const says = new Map();
  function noteSay(sid, view) {
    const up = view?.state === "none" && view.kind === "choice";
    const say = up ? view.about?.say || view.screen_say || "" : "";
    const speak = up ? describedSpeech(view.explain) : "";
    if (say || speak) says.set(sid, { say, speak, at: Date.now() });
    else says.delete(sid);
    if (says.size > 50) says.delete(says.keys().next().value);
  }
  function sayOf(sid) {
    const s = says.get(sid);
    return s && Date.now() - s.at < SAY_FRESH_MS ? s.say : "";
  }
  function descOf(sid) {
    const s = says.get(sid);
    return s && Date.now() - s.at < SAY_FRESH_MS ? s.speak || "" : "";
  }

  /** Read a prompt ahead of his arrival (his round's next stops, Dec 10), so the bridge starts its
   *  description now and it is ready when he lands: one read per session a while (WARM_MS), never
   *  shown, never for the open session (its own card reads it). The bridge explains each prompt
   *  once whoever reads it, and only for a paired device. */
  const warmed = new Map();
  async function prefetch(sid) {
    if (!sid || o.mock || !token() || sid === o.activeId() || cur?.sid === sid) return false;
    if (Date.now() - (warmed.get(sid) || 0) < WARM_MS) return false;
    warmed.set(sid, Date.now());
    if (warmed.size > 50) warmed.delete(warmed.keys().next().value);
    const r = await call("GET", `api/sessions/${enc(sid)}/screen`);
    if (r.status === 200 && r.body) noteSay(sid, r.body);
    o.log?.("prompt-warm", { sid: String(sid).slice(0, 8), ok: r.status === 200, explain: r.body?.explain?.state || "" });
    return r.status === 200;
  }

  function hideNote() {
    note.hidden = true;
    note.textContent = "";
  }

  /** The explanation's paragraph for a card model, or null when there is nothing to show. */
  function explainNode(m) {
    const text = explainText(m.explain);
    if (!text) return null;
    const p = el("p", `ny-explain${m.explain.state === "pending" ? " ny-explain-wait" : ""}`, text);
    // Not spoken by itself (the owner, Dec 13, 9:36 PM)
    // a tap on it reads it aloud, the card stays as it is.
    if (m.explain.state === "ready") {
      p.title = "Tap to hear it";
      p.addEventListener("click", () => {
        if (cur && !cur.sending) o.onReadDetails?.(cur.sid, text);
      });
    }
    return p;
  }

  /** The summary's block for a card model, or null when there is nothing to show. On a described
   *  card (Details is the actual text) only its actual-text lines. */
  function summaryNode(m) {
    const lines = described(m) ? rawSummaryLines(m.summary) : summaryLines(m.summary);
    if (!lines.length) return null;
    const box = el("div", "ny-sum");
    for (const l of lines) box.append(el("p", l.cls, l.text));
    return box;
  }
  function summaryKey(s) {
    return JSON.stringify(summaryLines(s));
  }
  /** The explanation's paragraph on the card (never the known screen's plain line, .ny-help). */
  function explainEl() {
    return [...card.querySelectorAll(".ny-explain")].find((e) => !e.classList.contains("ny-help")) || null;
  }

  /** The card's Details body (made, closed, at the bottom, when the card had none). */
  function infoBox() {
    let box = card.querySelector(".ny-all-body");
    if (box) return box;
    const more = el("details", "ny-all");
    more.append(el("summary", "", "Details"));
    more.addEventListener("toggle", () => {
      if (cur) cur.open = more.open;
      card.classList.toggle("ny-open", more.open);
      fit();
    });
    box = el("div", "ny-all-body");
    more.append(box);
    card.append(more);
    return box;
  }

  /** Put the current card's summary in (or take it out) in place; as with the explanation, taps
   * are ignored for ARM_MS after it changes, since it can push the buttons down. */
  function updateSummary() {
    if (!cur || host !== card || card.hidden || cur.sending) return;
    const old = card.querySelector(".ny-sum");
    const fresh = cur.model.plain ? summaryNode(cur.model) : null;
    const lead = cur.model.plain && !described(cur.model); // not described: the summary leads the card (Dec 10)
    if (old && fresh) old.replaceWith(fresh);
    else if (old) old.remove();
    else if (fresh && lead) {
      // In place under the title (and a known screen's line), above the command: the buttons are the
      // same elements, only pushed down, and taps wait ARM_MS (below).
      const after = card.querySelector(":scope > .ny-help") || card.querySelector(":scope > .ny-title");
      if (after) after.after(fresh);
      else infoBox().prepend(fresh);
    } else if (fresh) infoBox().prepend(fresh);
    else return;
    // The agent's note is the summary's first line now (or back, without one).
    const note = card.querySelector(".ny-all-body > p.ny-q");
    if (fresh && note && cur.model.note && note.textContent === cur.model.note) note.remove();
    if (!cur.sending) cur.shownAt = Date.now();
  }

  /** Put the current card's explanation in (or take it out) without touching anything else.
   * The new line can push the buttons down under a finger, so taps are ignored for ARM_MS
   * after it changes, as when the card first appears (a tap meant for Deny never lands on Allow). */
  function updateExplain() {
    if (!cur || host !== card || card.hidden) return;
    const old = explainEl();
    const fresh = explainNode(cur.model);
    if (old && fresh) old.replaceWith(fresh);
    else if (old) old.remove();
    else if (fresh && cur.model.plain) {
      const sum = card.querySelector(".ny-sum");
      if (sum) sum.after(fresh);
      else infoBox().prepend(fresh);
    } else return;
    if (!cur.sending) cur.shownAt = Date.now();
  }

  /** One press (the owner, Dec 6): the tap that answers takes the card (or note) away at once; the
   *  same prompt stays put away (answered) while its answer stands; a second tap sends nothing.
   *  Until then the card said "Sending: ..." and then "Done: ..." (2.5 s) with Close on it. */
  function sendOnce(path, body, label, answerName) {
    if (!cur || cur.sending) return false;
    const me = cur;
    me.sending = true;
    const key = `${me.sid}:${me.model.key || me.model.fingerprint}`;
    answered.add(key);
    if (answered.size > 50) answered.delete(answered.values().next().value);
    plog("answered", me, { answer: answerName });
    closes++; // a screen read on its way now would show the answered prompt again
    hide("answered"); // one press: the card and its chat go at once
    (async () => after(me, await call("POST", path, body), label))();
    return true;
  }

  function answer(what, label) {
    const name = what.key ? what.key : what.text != null ? "text" : `choice ${what.choice}`;
    return sendOnce(`api/sessions/${enc(cur.sid)}/answer`, { fingerprint: cur.model.fingerprint, ...what }, label, name);
  }

  /** His keys into a menu not read for sure (bridge /keys, 2026-12-09): one key per tap. The card
   *  stays while the prompt does and shows the screen the key left (he steers by it); once the
   *  prompt is gone, so is the card. Rapid taps are not held back by the arming delay. */
  async function pressKey(what, label) {
    if (!cur || cur.sending) return;
    const me = cur;
    me.sending = true;
    plog("key", me, { key: what.key || "text" });
    const r = await call("POST", `api/sessions/${enc(me.sid)}/keys`, { fingerprint: me.model.key || me.model.fingerprint, ...what });
    if (cur !== me) return; // closed or replaced meanwhile
    me.sending = false;
    const v = r.body?.screen;
    if ((r.status === 200 || r.status === 409) && v) {
      const model = cardModel(v, { codes: o.codes(me.sid), asked: me.asked, plainMenus: o.plainMenus() === true });
      if (!model) {
        plog("cleared", me, { why: "answered" });
        hide("answered");
        o.refresh();
        if (r.body?.said) o.toast(`The terminal says: ${r.body.said}`);
        return;
      }
      cur = { ...me, view: v, model, sending: false };
      render(r.status === 409 ? "The terminal changed. Check it again." : r.body?.said ? `The terminal says: ${r.body.said}` : "");
      return;
    }
    plog("failed", me, { http: r.status, key: what.key || "text" });
    status(r.status === 401 ? "This device is no longer paired." : r.status === 429 ? "Too many taps. Wait a minute."
      : r.body?.detail || `Couldn't send ${label}. Try again.`);
  }

  async function clearText() {
    // Two taps: the first shows exactly what will be lost.
    if (!cur.confirmClear) {
      cur.confirmClear = true;
      cur.shownAt = Date.now();
      const box = host.querySelector(".ny-actions");
      box.textContent = "";
      box.append(el("p", "ny-note", "This removes the text below from the terminal. It is not sent."), el("pre", "ny-ctx ny-lost", cur.model.full));
      const keep = button("Keep it", "", () => (cur.confirmClear = false, cur.shownAt = 0, render()));
      keep.dataset.act = "keep";
      const go = button("Clear it", "", () => clearText());
      go.dataset.act = "clear-confirm";
      box.append(keep, go);
      return;
    }
    sendOnce(`api/sessions/${enc(cur.sid)}/clear-input`, { fingerprint: cur.model.fingerprint }, "clear", "clear");
  }

  /** Look at the open session when something says its terminal may need him; then, when it
   * asks nothing, at the other sessions blocked on a prompt (the pop-up), one per check. */
  function check() {
    if (o.mock || document.visibilityState === "hidden") return;
    return checkNow();
  }
  async function checkNow() {
    if (checking) return;
    checking = true;
    try {
      await scan();
    } finally {
      checking = false;
    }
  }
  /** A message of his waits on this session's terminal: its card to the front now, over any other
   *  (not over a card whose answer is on its way), also while the page is hidden so it is there
   *  when he looks. Returns the card's {kind, fingerprint} when one is up for it, else null. */
  async function front(sid) {
    if (!sid || (cur && cur.sending)) return null;
    // A card he closed for this prompt comes back: his new message now waits on it.
    for (const k of [...dismissed]) if (k.startsWith(`${sid}:`)) dismissed.delete(k);
    if (cur?.sid !== sid) await look(sid, false, sid !== o.activeId());
    return cur?.sid === sid ? { kind: cur.model.kind, fingerprint: cur.model.key || cur.model.fingerprint } : null;
  }

  /** Another agent's prompt (a terminal question: folder trust, a permission) answered where he is
   *  (the owner, Dec 8)
   *  its card over the open conversation, the open session, the talk target and what plays
   *  untouched. Kept in place while its prompt stands (pinned), also before its row is in the roster.
   *  Returns true when the card is up for it; false (nothing asked there, unreadable) lets the
   *  caller do what it did before. */
  async function inPlace(sid) {
    if (!sid || sid === o.activeId()) return false;
    if (cur?.sid === sid && !card.hidden && host === card) return (pinned.set(sid, Date.now()), true);
    if (cur?.sid === sid && !cur.sending && host === chip) return (pinned.set(sid, Date.now()), setMin(false), true); // small: open it
    lastMiss = null;
    if (cur && cur.sending) return (lastMiss = { sid, why: "busy" }), false;
    pinned.set(sid, Date.now());
    unchoose(sid); // he asked to see it: open, whatever he chose before
    for (const k of [...dismissed]) if (k.startsWith(`${sid}:`)) dismissed.delete(k); // asked for again
    await look(sid, false, true);
    if (cur?.sid === sid) return true;
    pinned.delete(sid);
    return false;
  }

  /** A session he closed a prompt in whose row no longer says it waits (two checks in a row, so
   * a flicker of the roster is not enough): that prompt is gone, so forget it. */
  function pruneClosed() {
    const sids = new Set([...dismissed, ...answered].map((k) => k.slice(0, k.lastIndexOf(":"))));
    for (const sid of [...notWaiting.keys()]) if (!sids.has(sid)) notWaiting.delete(sid);
    for (const sid of sids) {
      if (shouldLook(o.row(sid), o.codes(sid))) notWaiting.delete(sid);
      else if ((notWaiting.get(sid) || 0) + 1 >= 2) (forget(sid), notWaiting.delete(sid));
      else notWaiting.set(sid, (notWaiting.get(sid) || 0) + 1);
    }
  }

  async function scan() {
    pruneClosed();
    if (cur?.asked) return look(cur.sid, true);
    const sid = o.activeId();
    if (sid && (cur?.sid === sid || shouldLook(o.row(sid), o.codes(sid)))) {
      await look(sid);
      if (cur?.sid === sid) return; // the open session's own prompt comes first
    }
    // A session holding a message of his comes before the others, also with pop-ups off (Dec 6),
    // and so does one whose prompt he asked to see here (inPlace).
    const held = [...new Set([...pinnedNow(sid), ...heldOthers(o.rows(), sid, o.codes)])];
    const others = [...new Set([...held, ...(o.popups() ? othersWaiting(o.rows(), sid, o.codes) : [])])];
    if (cur && !cur.asked && cur.sid !== sid) {
      if (cur.sending || cur.model.kind === "done") return; // its answer is on its way, or "Done" is showing
      if (!others.includes(cur.sid)) return hide(); // no longer blocked (or pop-ups are off)
      if (held.length && !held.includes(cur.sid)) return look(held[0], false, true); // his held message first
      await look(cur.sid, false, true);
      if (cur) return; // still asking: it stays
    }
    if (held.length) return look(held[0], false, true);
    const next = nextOf(others, lastOther);
    if (!next) return;
    lastOther = next;
    await look(next, false, true);
  }

  function onEvent(ev) {
    if (!ev) return;
    if (ev.type === "pane_prompt") setTimeout(check, 300);
    else if (ev.type === "delivery" || ev.type === "status") setTimeout(check, 200);
    else if (ev.type === "restart") onRestart(ev);
  }

  /** Voice: only for a choice card that is on screen (the caller checks he holds the mic). */
  function answerSpoken(text) {
    if (!cur || card.hidden || cur.model.kind !== "choice" || cur.sending || document.visibilityState === "hidden") return false;
    const c = matchSpoken(text, cur.model.options.filter((x) => !x.macOnly && !x.toggle));
    if (c == null) return false;
    const op = cur.model.options.find((x) => x.choice === c);
    cur.shownAt = 0;
    answer({ choice: c }, op.label);
    return true;
  }

  // ---------- restart ----------
  let sheet = null; // { sid, node, scrim, name, sending }
  const toasted = new Map(); // sid -> when the sheet's own answer already said "restarted"

  /** The sheet goes. why: "cancel" (his Cancel or a tap beside it) is logged as put away. */
  function closeRestart(why = "") {
    if (sheet && typeof why === "string" && why) o.log("prompt-dismissed", { prompt: "restart", sid: String(sheet.sid).slice(0, 8), why });
    sheet?.scrim.remove();
    sheet?.node.remove();
    sheet = null;
  }

  function onRestart(ev) {
    const name = o.row(ev.session_id)?.name || "The session";
    const said = Date.now() - (toasted.get(ev.session_id) || 0) < 15000; // the sheet's answer said it already
    if ((ev.state === "restarted" || ev.state === "started") && !said) o.toast(`${name} restarted. Same conversation.`);
    else if (ev.state === "failed" && ev.why) o.toast(ev.why);
    if (["restarted", "started", "failed", "cancelled"].includes(ev.state)) o.refresh();
  }

  function sheetButtons(...btns) {
    const box = sheet.node.querySelector(".rs-actions");
    box.textContent = "";
    box.append(...btns);
  }

  function rsBtn(label, cls, fn) {
    const b = el("button", `ctl-btn ${cls || ""}`.trim(), label);
    b.type = "button";
    b.addEventListener("click", fn);
    return b;
  }

  function rsText(title, body) {
    sheet.node.querySelector(".ctl-title").textContent = title;
    sheet.node.querySelector(".rs-body").textContent = body;
  }

  /** The confirm sheet's own answer (Restart, Start again, or a choice after "in the middle of a
   *  turn"): one press closes the sheet at once (the owner, Dec 6). The outcome is one line; until
   *  then the sheet said "Restarting..." and then "restarted" with a Done button to press. A turn
   *  in the middle is a new question (when, or interrupt), so only that opens the sheet again. */
  async function doRestart(mode) {
    const s = sheet;
    if (!s || s.sending) return;
    s.sending = true;
    const name = s.name;
    o.log("prompt-answered", { prompt: "restart", sid: String(s.sid).slice(0, 8), answer: mode });
    closeRestart();
    const r = await call("POST", `api/sessions/${enc(s.sid)}/restart`, { mode });
    const b = r.body || {};
    o.log("prompt-cleared", { prompt: "restart", sid: String(s.sid).slice(0, 8), why: r.status === 200 ? b.state || (b.ok ? "ok" : "refused") : "failed", http: r.status });
    if (r.status === 200 && b.state === "waiting") return void o.toast(`Waiting for ${name} to finish its turn. Then it restarts.`);
    if (r.status === 200 && b.ok) {
      o.refresh();
      toasted.set(s.sid, Date.now());
      return void o.toast(b.warning ? `Restarted, but check it: ${b.warning}.` : `${name} restarted. Same conversation.`);
    }
    if (r.status === 200 && b.state === "busy" && !sheet) {
      openSheet(s.sid, name);
      rsText(`${name} is in the middle of a turn`, "Restart it when the turn is over, or stop the turn and restart now.");
      return sheetButtons(rsBtn("Cancel", "", () => closeRestart("cancel")),
        rsBtn("Restart when it finishes its turn", "", () => doRestart("when_idle")),
        rsBtn("Interrupt and restart", "danger", () => doRestart("interrupt")));
    }
    const why = r.status === 401 ? "This device is not paired." : r.status === 429 ? "Too many requests. Wait a minute."
      : b.why || b.detail || "Couldn't reach the Mac. Try again.";
    o.toast(`${name} was not restarted. ${why.replace(/^./, (c) => c.toUpperCase())}`);
  }

  async function stopWaiting() {
    const s = sheet;
    if (!s || s.sending) return;
    s.sending = true;
    o.log("prompt-answered", { prompt: "restart", sid: String(s.sid).slice(0, 8), answer: "stop waiting" });
    closeRestart(); // one press: the sheet goes now
    const r = await call("DELETE", `api/sessions/${enc(s.sid)}/restart`);
    o.log("prompt-cleared", { prompt: "restart", sid: String(s.sid).slice(0, 8), why: "stopped waiting", http: r.status });
    o.toast(r.status === 0 ? "Couldn't reach the Mac. Try again." : "Stopped waiting. Nothing was restarted.");
  }

  /** The confirm sheet: what a restart does, in plain words, then the explicit choice. */
  function openSheet(sid, name) {
    closeRestart();
    const scrim = el("div", "ctl-scrim");
    scrim.id = "rsScrim";
    scrim.addEventListener("click", () => closeRestart("cancel"));
    const node = el("div", "ctl-sheet rs-sheet");
    node.id = "rsSheet";
    const head = el("div", "sheet-head");
    head.append(el("h2", "ctl-title", `Restart ${name}?`));
    node.append(head, el("p", "rs-body", "Checking..."), el("div", "ctl-row rs-actions"));
    document.body.append(scrim, node);
    sheet = { sid, node, scrim, name, sending: false };
    o.log("prompt-shown", { prompt: "restart", sid: String(sid).slice(0, 8) });
    return sheet;
  }

  async function openRestart(sid) {
    const row = o.row(sid);
    const name = row?.name || "This session";
    openSheet(sid, name);
    sheetButtons(rsBtn("Cancel", "", () => closeRestart("cancel")));
    if (!token()) {
      rsText(`Restart ${name}`, "Pair this device first. Only a paired device can restart a session.");
      return sheetButtons(rsBtn("Cancel", "", () => closeRestart("cancel")), rsBtn("Pair this device", "", () => (closeRestart("pair"), o.pair())));
    }
    const s = sheet;
    const r = await call("GET", `api/sessions/${enc(sid)}/restart`);
    if (sheet !== s) return;
    if (r.status !== 200 || !r.body) {
      rsText(`Restart ${name}`, r.status === 401 ? "This device is not paired." : "Couldn't reach the Mac. Try again.");
      return;
    }
    const w = restartWords(r.body, name);
    rsText(w.title, w.body);
    if (r.body.waiting) return sheetButtons(rsBtn("Stop waiting", "", () => stopWaiting()), rsBtn("Close", "", () => closeRestart("close")));
    if (!w.action) return sheetButtons(rsBtn("Close", "", () => closeRestart("close")));
    const go = rsBtn(w.action, "", () => doRestart("now"));
    go.dataset.act = "restart";
    sheetButtons(rsBtn("Cancel", "", () => closeRestart("cancel")), go);
  }

  /** The "Session" group for the controls sheet: Restart (or Start again). */
  function restartGroup(sid, row, before = () => {}) {
    const g = el("div", "ctl-group");
    g.id = "ctlRestart";
    const r = el("div", "ctl-row");
    const b = rsBtn(row?.stopped ? "Start again" : "Restart", "", () => (before(), openRestart(sid)));
    b.dataset.act = "open-restart";
    r.append(b);
    g.append(el("div", "ctl-label", row?.stopped ? "Stopped" : "Session"), r);
    return g;
  }

  timer = setInterval(check, POLL_MS);
  document.addEventListener("visibilitychange", () => document.visibilityState === "visible" && check());
  Object.assign(api, { onEvent, check, checkNow, dismissed, open: (sid) => (unchoose(sid), look(sid, true)), close: () => hide("closed"), openRestart, closeRestart, restartGroup,
    answerSpoken, show, sayOf, descOf, prefetch, missOf, card, note, chip, minimize: () => setMin(true), expand: () => setMin(false), tick: drawCountdown, front, inPlace, fit,
    stop: () => (clearInterval(timer), stopTicker()) });
  // Live getters (Object.assign copied their values once, at mount: `current` was always null).
  Object.defineProperties(api, { current: { get: () => cur, enumerable: true }, sheet: { get: () => sheet, enumerable: true } });
  window.__needsYou = api;
  return api;
}
