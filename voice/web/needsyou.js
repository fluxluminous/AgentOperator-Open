// needsyou.js: answer what an agent's terminal asks, clear or send text stuck in its box, and
// restart a session, all from the app. Bridge side: bridge/app/paneprompts.py and restarts.py.
//
// Rules: only an explicit tap acts. No option is the default, Enter and Space do nothing on
// the card, a tap in the first moment after a card (or a changed prompt) appears is ignored,
// and nothing is ever answered while the page is hidden. Text in the box is asked about only
// when it is not the user's message on its way (the bridge presses Enter on those itself), and then
// as a small note above the status line, in the page's flow: it never covers the transcript
// or blocks a send, and neither of its two plain buttons stands out. A device acts only once it is paired
// (the token from approvals.js, sent only in the Authorization header). A prompt that wants a
// password, a code or a sign-in is shown with "This needs you at the Mac" and has no buttons.

const TOKEN_KEY = "agentoperator.deviceToken"; // set by approvals.js when this device is paired
export const ARM_MS = 700; // taps sooner than this after the card (or a new prompt) appears are ignored
export const POLL_MS = 3000;
export const DONE_MS = 2500; // how long "Done: ..." stays on the card when nothing more is asked
export const SAY_FRESH_MS = 60000; // a prompt's plain words read longer ago than this are not spoken
/** Delivery wait codes that mean the terminal needs the owner (sendcues.js NEEDS_YOU). Their own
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
 * codes of the owner's messages on their way to it. */
export function shouldLook(row, codes = []) {
  if (codes.some((c) => WAIT_CODES.has(c))) return true;
  return Boolean(row && row.mode === "relay" && row.state === "needs_attention");
}

/** The pop-up's candidates: sessions other than the open one whose terminal may need the owner,
 * in roster order. rows: roster rows; codesOf(sid): wait codes of the owner's messages to it. */
export function othersWaiting(rows = [], activeId = null, codesOf = () => []) {
  return (rows || []).filter((r) => r?.session_id && r.session_id !== activeId && shouldLook(r, codesOf(r.session_id)))
    .map((r) => r.session_id);
}

/** The candidate to look at after `last` (round robin): a prompt the owner closed never keeps the
 * others from their turn. */
export function nextOf(list = [], last = null) {
  if (!list.length) return null;
  return list[(list.indexOf(last) + 1) % list.length];
}

/** What the card shows for a screen (GET /api/sessions/{id}/screen), or null for no card.
 * codes: wait codes of the owner's pending messages; asked: the owner opened the card themselves. */
export function cardModel(view, { codes = [], asked = false } = {}) {
  if (!view || !view.state || view.state === "unknown") return null;
  const who = view.name || "The agent";
  const base = { who, machine: view.machine || "", fingerprint: view.fingerprint || "", lines: view.lines || [] };
  if (view.state === "typed") {
    if (!asked && !codes.some((c) => TYPED_CODES.has(c))) return null; // someone is just typing there
    if (!asked && view.whose === "ours") return null; // the owner's own message: the bridge is sending it
    return { ...base, kind: "typed", whose: view.whose || "other",
      title: `Unsent text in ${who}'s terminal`,
      text: `Unsent text in ${who}'s terminal: «${firstWords(view.typed, 8)}»`,
      full: view.typed || "" };
  }
  if (view.state !== "none") return null;
  if (view.needs_mac) return { ...base, kind: "mac", title: `${who} needs you at the Mac`, text: "This needs you at the Mac." };
  if (view.kind === "choice" && Array.isArray(view.options) && view.options.length) {
    const about = view.about && view.about.what ? view.about : null;
    return { ...base, kind: "choice", title: about ? `${who} ${about.what}` : `${who} is asking`, question: view.question || "",
      context: view.context || [], plain: Boolean(about), hint: about?.hint || "", risk: about?.risk || "",
      command: about?.command || "", note: about?.kind === "command" ? about.target || "" : "", unclear: Boolean(view.unclear),
      cancel: Boolean(view.can_cancel), hidden: view.hidden || 0, scrolled: Boolean(view.scrolled),
      options: view.options.map((o) => ({ choice: view.numbered && o.n != null ? o.n : o.index + 1,
        label: o.label, detail: o.detail || "", caution: Boolean(o.caution), text: Boolean(o.free_text) })) };
  }
  if (!asked && !codes.includes("menu")) return null;
  return { ...base, kind: "text", title: `${who}'s terminal is showing something`, text: "The app cannot read this one as options." };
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
 * roster row, rows() -> every roster row, codes(sid) -> wait codes of the owner's pending messages,
 * popups() -> whether another session's prompt pops up here (the device's pop-up setting),
 * pair() opens pairing, toast(text), refresh() reloads the roster, mock }. Returns { onEvent,
 * check, open, close, openRestart, restartGroup, answerSpoken }.
 *
 * The card is also the pop-up for a prompt in a session not on screen: any
 * session blocked on its terminal's prompt shows here, one at a time, whichever session is open.
 * The open session's own prompt comes first. Close puts that prompt away on this device (it is
 * not answered); the session's need line in the Sessions list opens it again. No sound, no voice.
 */
export function mountNeedsYou(opts = {}) {
  const o = { activeId: () => null, row: () => null, rows: () => [], codes: () => [], popups: () => true,
    pair() {}, toast() {}, refresh() {}, mock: false, ...opts };
  const api = { armMs: ARM_MS };
  const dismissed = new Set(); // "sid:fingerprint" of prompts the owner closed; never answered by that
  let cur = null; // { sid, asked, popup, view, model, shownAt, sending }
  let timer = 0;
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
  const anchor = document.querySelector(".controls .status-row");
  if (anchor) anchor.before(note);
  else document.body.append(note);
  let host = card; // where the current prompt is drawn: the card, or the note
  // No keyboard answer: Enter and Space are inert on the card (Space still types in the answer field).
  for (const box of [card, note]) {
    for (const t of ["keydown", "keyup", "keypress"]) {
      box.addEventListener(t, (e) => {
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
    if (cur) dismissed.add(`${cur.sid}:${m.fingerprint}`);
    if (dismissed.size > 50) dismissed.delete(dismissed.values().next().value);
    hide();
  }

  function hide() {
    for (const box of [card, note]) {
      box.hidden = true;
      box.textContent = "";
    }
    cur = null;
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
      if (document.visibilityState === "hidden") return; // never while the owner cannot see it
      fn();
    });
    return b;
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

  function render(note = "") {
    const m = cur.model;
    if (m.kind === "typed") return renderNote(note);
    hideNote();
    host = card;
    card.textContent = "";
    card.dataset.kind = m.kind;
    card.dataset.sid = cur.sid;
    card.dataset.popup = cur.popup ? "1" : ""; // another session's prompt, shown over the open one
    const head = el("div", "ny-head");
    head.append(el("span", "ny-badge", "Needs you"), el("span", "ny-who", m.machine ? `${m.who} on ${m.machine}` : m.who));
    const x = el("button", "btn small ghost ny-close", "Close");
    x.type = "button";
    x.addEventListener("click", () => dismiss(m));
    head.append(x);
    card.append(head, el("h3", "ny-title", m.title));
    const actions = el("div", "ny-actions");
    if (m.kind === "choice") {
      const ctx = m.context.filter((c) => c && c !== m.question);
      if (m.plain) {
        // The plain first line is the title; under it Claude's own note on the command, the
        // hint (read-only looking, or what it may change), and the raw text collapsed.
        if (m.note) card.append(el("p", "ny-q", m.note));
        if (m.hint) card.append(el("p", `ny-hint${m.risk === "change" ? " ny-hint-change" : ""}`, m.hint));
        if (m.unclear) card.append(el("p", "ny-note ny-unclear", "The details could not be read. Check the terminal for the exact wording."));
        const raw = m.command || ctx.join("\n");
        if (raw) {
          const d = el("details", "ny-more");
          d.append(el("summary", "", m.command ? "Show the command" : "Show details"), el("pre", "ny-ctx", raw));
          card.append(d);
        }
      } else {
        if (m.question) card.append(el("p", "ny-q", m.question));
        if (m.unclear) card.append(el("p", "ny-note ny-unclear", "The details could not be read. Check the terminal for the exact wording."));
        if (ctx.length) card.append(el("pre", "ny-ctx", ctx.join("\n")));
      }
      for (const op of m.options) {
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
        const b = button(op.label, op.caution ? "ny-caution" : "", () => answer({ choice: op.choice }, op.label));
        b.dataset.choice = String(op.choice);
        if (op.detail && op.detail !== op.label) b.append(el("span", "ny-detail", op.detail));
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
    } else {
      if (m.text) card.append(el("p", "ny-q", m.text));
      if (m.lines.length) card.append(el("pre", "ny-ctx", m.lines.join("\n")));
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
    card.append(actions, el("p", "ny-status", note));
    card.hidden = false;
  }

  function show(sid, view, asked, popup = false) {
    let model = cardModel(view, { codes: o.codes(sid), asked });
    if (popup && model?.kind === "typed") model = null; // text in another session's box is not a prompt: no pop-up
    if (!model) {
      if (cur && cur.sid === sid) hide();
      return false;
    }
    const key = `${sid}:${model.fingerprint}`;
    if (!asked && dismissed.has(key)) return false; // the owner closed this very prompt
    if (cur && cur.sid === sid && cur.model.fingerprint === model.fingerprint && cur.model.kind === model.kind) {
      cur.view = view; // same prompt: leave the card (and its buttons) alone
      return true;
    }
    cur = { sid, asked: asked || Boolean(cur?.asked && cur.sid === sid), popup, view, model, shownAt: Date.now(), sending: false };
    render();
    return true;
  }

  async function look(sid, asked = false, popup = false) {
    if (!sid) return;
    if (!token()) {
      // Unpaired: the bridge shows nothing, so say only that it needs the owner and how to pair.
      if (!asked && !shouldLook(o.row(sid), o.codes(sid))) return void (cur?.sid === sid && hide());
      if (!asked && dismissed.has(`${sid}:unpaired`)) return;
      if (cur?.sid === sid && cur.model.kind === "unpaired") return; // already up
      const who = o.row(sid)?.name || "The agent";
      cur = { sid, asked, popup, view: null, shownAt: Date.now(), sending: false,
        model: { kind: "unpaired", who, machine: "", fingerprint: "unpaired", lines: [], title: `${who}'s terminal needs an answer`, text: "Pair this device to see it and answer here." } };
      return render();
    }
    const r = await call("GET", `api/sessions/${enc(sid)}/screen`);
    if (r.status === 401) {
      try {
        localStorage.removeItem(TOKEN_KEY);
      } catch {}
      return look(sid, asked);
    }
    if (r.status !== 200 || !r.body) {
      if (asked) o.toast(r.body?.detail ? `Could not read the terminal: ${r.body.detail}` : "Could not read the terminal.");
      return;
    }
    noteSay(sid, r.body);
    if (cur?.sending) return;
    if (!show(sid, r.body, asked, popup) && asked) o.toast(`${r.body.name || "The agent"}'s terminal is not asking anything.`);
  }

  async function after(r, label) {
    const me0 = cur;
    cur.sending = false;
    if (r.status === 200) {
      const v = r.body.screen;
      if (r.body.taken === false || r.body.cleared === false) {
        cur.shownAt = Date.now();
        render("The terminal did not take it. Try again, or answer at the Mac.");
        return;
      }
      const words = label === "clear" ? "Cleared." : doneWords(label, r.body.said);
      const sid = cur.sid;
      if (cur.model.kind === "typed") {
        // The note says it in place, then goes; never a card over the app.
        const me = cur;
        me.sending = true; // its buttons stay off
        host.querySelectorAll(".ny-btn").forEach((b) => (b.disabled = true));
        status(label === "clear" ? "Cleared." : "Sent.");
        o.refresh();
        setTimeout(() => cur === me && hide(), DONE_MS);
        return;
      }
      hide();
      o.refresh();
      if (v && show(sid, v, false, me0.popup)) return void status(words); // a next prompt, right away
      // Nothing more is asked: the card says what happened, then goes.
      const me = (cur = { sid, asked: false, view: v, shownAt: Date.now(), sending: false,
        model: { kind: "done", who: o.row(sid)?.name || "", machine: "", fingerprint: "done", lines: [],
          title: label === "clear" ? "Cleared" : `Done: ${shortLabel(label)}`, text: r.body.said ? `The terminal says: ${r.body.said}` : "" } });
      render(); // the card says it; no toast on top of it
      setTimeout(() => cur === me && hide(), DONE_MS);
      return;
    }
    if (r.status === 409 && r.body?.screen) {
      const sid = cur.sid, asked = cur.asked, popup = cur.popup;
      cur = null;
      if (show(sid, r.body.screen, asked, popup)) status("The terminal changed. Check it again.");
      else (hide(), o.toast("The terminal moved on. Nothing was sent."));
      return;
    }
    const why = r.status === 401 ? "This device is no longer paired." : r.status === 429 ? "Too many taps. Wait a minute."
      : r.status === 403 ? "This needs you at the Mac." : r.body?.detail || "Couldn't reach the Mac. Try again.";
    render(why);
  }

  // What each session's prompt wants in plain words, as last read (paneprompt.py describe "say"),
  // for the spoken blocked line (blockedvoice.js). Kept a short while only.
  const says = new Map();
  function noteSay(sid, view) {
    const say = view?.state === "none" && view.kind === "choice" ? view.about?.say || "" : "";
    if (say) says.set(sid, { say, at: Date.now() });
    else says.delete(sid);
    if (says.size > 50) says.delete(says.keys().next().value);
  }
  function sayOf(sid) {
    const s = says.get(sid);
    return s && Date.now() - s.at < SAY_FRESH_MS ? s.say : "";
  }

  function hideNote() {
    note.hidden = true;
    note.textContent = "";
  }

  async function answer(what, label) {
    cur.sending = true;
    host.querySelectorAll(".ny-btn, .ny-text").forEach((b) => (b.disabled = true));
    status(`Sending: ${shortLabel(label)}...`);
    const me = cur;
    const r = await call("POST", `api/sessions/${enc(cur.sid)}/answer`, { fingerprint: cur.model.fingerprint, ...what });
    if (cur === me) await after(r, label);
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
    cur.sending = true;
    host.querySelectorAll(".ny-btn").forEach((b) => (b.disabled = true));
    status("Clearing...");
    const me = cur;
    const r = await call("POST", `api/sessions/${enc(cur.sid)}/clear-input`, { fingerprint: cur.model.fingerprint });
    if (cur === me) await after(r, "clear");
  }

  /** Look at the open session when something says its terminal may need the owner; then, when it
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
  async function scan() {
    if (cur?.asked) return look(cur.sid, true);
    const sid = o.activeId();
    if (sid && (cur?.sid === sid || shouldLook(o.row(sid), o.codes(sid)))) {
      await look(sid);
      if (cur?.sid === sid) return; // the open session's own prompt comes first
    }
    const others = o.popups() ? othersWaiting(o.rows(), sid, o.codes) : [];
    if (cur && !cur.asked && cur.sid !== sid) {
      if (cur.sending || cur.model.kind === "done") return; // its answer is on its way, or "Done" is showing
      if (!others.includes(cur.sid)) return hide(); // no longer blocked (or pop-ups are off)
      await look(cur.sid, false, true);
      if (cur) return; // still asking: it stays
    }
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

  /** Voice: only for a choice card that is on screen (the caller checks the owner holds the mic). */
  function answerSpoken(text) {
    if (!cur || card.hidden || cur.model.kind !== "choice" || cur.sending || document.visibilityState === "hidden") return false;
    const c = matchSpoken(text, cur.model.options);
    if (c == null) return false;
    const op = cur.model.options.find((x) => x.choice === c);
    cur.shownAt = 0;
    answer({ choice: c }, op.label);
    return true;
  }

  // ---------- restart ----------
  let sheet = null; // { sid, node, plan }

  function closeRestart() {
    sheet?.scrim.remove();
    sheet?.node.remove();
    sheet = null;
  }

  function onRestart(ev) {
    const name = o.row(ev.session_id)?.name || "The session";
    if (ev.state === "restarted" || ev.state === "started") o.toast(`${name} restarted. Same conversation.`);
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

  async function doRestart(mode) {
    const s = sheet;
    const name = s.name;
    rsText(mode === "when_idle" ? `${name} will restart` : `Restarting ${name}...`,
      mode === "when_idle" ? "Asking..." : "This can take a minute. You can close this.");
    sheetButtons(rsBtn("Close", "", closeRestart));
    const r = await call("POST", `api/sessions/${enc(s.sid)}/restart`, { mode });
    if (sheet !== s) {
      if (r.status === 200 && r.body?.ok === false && r.body.why) o.toast(`${name}: ${r.body.why}`);
      return;
    }
    const b = r.body || {};
    if (r.status === 200 && b.state === "waiting") {
      rsText(`${name} will restart`, `Waiting for ${name} to finish its turn. Then it restarts.`);
      return sheetButtons(rsBtn("Stop waiting", "", () => stopWaiting()), rsBtn("Close", "", closeRestart));
    }
    if (r.status === 200 && b.ok) {
      rsText(`${name} restarted`, b.warning ? `Restarted, but check it: ${b.warning}.` : "Same conversation, fresh process.");
      o.refresh();
      return sheetButtons(rsBtn("Done", "", closeRestart));
    }
    if (r.status === 200 && b.state === "busy") {
      rsText(`${name} is in the middle of a turn`, "Restart it when the turn is over, or stop the turn and restart now.");
      return sheetButtons(rsBtn("Cancel", "", closeRestart),
        rsBtn("Restart when it finishes its turn", "", () => doRestart("when_idle")),
        rsBtn("Interrupt and restart", "danger", () => doRestart("interrupt")));
    }
    const why = r.status === 401 ? "This device is not paired." : r.status === 429 ? "Too many requests. Wait a minute."
      : b.why || b.detail || "Couldn't reach the Mac. Try again.";
    rsText(`${name} was not restarted`, why.replace(/^./, (c) => c.toUpperCase()));
    sheetButtons(rsBtn("Close", "", closeRestart));
  }

  async function stopWaiting() {
    const s = sheet;
    await call("DELETE", `api/sessions/${enc(s.sid)}/restart`);
    if (sheet === s) closeRestart();
    o.toast("Stopped waiting. Nothing was restarted.");
  }

  /** The confirm sheet: what a restart does, in plain words, then the explicit choice. */
  async function openRestart(sid) {
    closeRestart();
    const row = o.row(sid);
    const name = row?.name || "This session";
    const scrim = el("div", "ctl-scrim");
    scrim.id = "rsScrim";
    scrim.addEventListener("click", closeRestart);
    const node = el("div", "ctl-sheet rs-sheet");
    node.id = "rsSheet";
    const head = el("div", "sheet-head");
    head.append(el("h2", "ctl-title", `Restart ${name}?`));
    node.append(head, el("p", "rs-body", "Checking..."), el("div", "ctl-row rs-actions"));
    document.body.append(scrim, node);
    sheet = { sid, node, scrim, name };
    sheetButtons(rsBtn("Cancel", "", closeRestart));
    if (!token()) {
      rsText(`Restart ${name}`, "Pair this device first. Only a paired device can restart a session.");
      return sheetButtons(rsBtn("Cancel", "", closeRestart), rsBtn("Pair this device", "", () => (closeRestart(), o.pair())));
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
    if (r.body.waiting) return sheetButtons(rsBtn("Stop waiting", "", () => stopWaiting()), rsBtn("Close", "", closeRestart));
    if (!w.action) return sheetButtons(rsBtn("Close", "", closeRestart));
    const go = rsBtn(w.action, "", () => doRestart("now"));
    go.dataset.act = "restart";
    sheetButtons(rsBtn("Cancel", "", closeRestart), go);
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
  Object.assign(api, { onEvent, check, checkNow, dismissed, open: (sid) => look(sid, true), close: hide, openRestart, closeRestart, restartGroup,
    answerSpoken, show, sayOf, card, note, get current() { return cur; }, get sheet() { return sheet; }, stop: () => clearInterval(timer) });
  window.__needsYou = api;
  return api;
}
