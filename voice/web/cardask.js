// cardask.js: "Ask about this" on a prompt card (L-211, the owner, Dec 9, 2026). A small text chat with
// the operator inside the card: his questions and its answers as a short thread, without leaving the
// session he is in. Bridge side: bridge/app/cardask.py (a fleet message to the operator; its tagged
// [quiet] reply comes back to this card only, never spoken, never his turn).
//
// His words, 4:48 AM: "It doesn't need to be by voice. It should just be a text interface for the
// pop-up cards, so you don't need to change what session you are in, you're just having a chat".
//
// Rules: the card's own answer buttons never wait for the chat and the chat never touches them; one
// press on an answer still closes the card, which ends the chat (end()); the thread lives with the
// card and is gone with it. Every question and answer is logged by the bridge (cardask.jsonl) and
// here as ids only (log "prompt-ask"). A paired device only (the bridge refuses others).

const TOKEN_KEY = "agentoperator.deviceToken";
export const POLL_MS = 2000;
export const SLOW_POLL_MS = 8000; // after the bridge gave up waiting: a late answer may still come
export const LATE_MS = 15 * 60 * 1000; // the bridge keeps a question this long (cardask.py LATE_S)
export const SHOW_SECS_AFTER = 5; // "Waiting for the operator, 12 s" from this many seconds on
export const MAX_Q = 1000;

/** Every visible string of the chat, in one place (the owner judges the wording on the live thing). */
export const ASK_WORDS = {
  open: "Ask about this",
  placeholder: "Ask the operator about this",
  send: "Ask",
  you: "You",
  op: "Operator",
  sending: "Sending...",
  asking: "Asking the operator...",
  waiting: (secs) => `Waiting for the operator, ${fmtSecs(secs)}. It may be busy.`,
  retry: "Try again",
  failed: {
    unreachable: "Not sent: the operator could not be reached.",
    no_operator: "Not sent: the operator is not running.",
    no_answer: "No answer from the operator in 3 minutes. It may be busy.",
    unpaired: "Not sent: this device is not paired.",
    too_many: "Not sent: too many questions. Wait a minute.",
    lost: "The Mac no longer knows this question. Ask again.",
  },
};

/** "12 s", "1:05". */
export function fmtSecs(s) {
  const n = Math.max(0, Math.floor(s));
  return n < 60 ? `${n} s` : `${Math.floor(n / 60)}:${String(n % 60).padStart(2, "0")}`;
}

/** The line under a question while it has no answer: "" when there is nothing to say. */
export function stateLine(item, now = Date.now()) {
  if (!item || item.state === "answered") return "";
  if (item.state === "sending") return ASK_WORDS.sending;
  if (item.state === "failed") return ASK_WORDS.failed[item.why] || ASK_WORDS.failed.unreachable;
  const secs = (now - item.at) / 1000;
  return secs < SHOW_SECS_AFTER ? ASK_WORDS.asking : ASK_WORDS.waiting(secs);
}

const clip = (s, n) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** The card context for the operator from a needs-you card model (needsyou.js cardModel). */
export function terminalContext(m, sid = "") {
  if (!m) return null;
  const text = [];
  const ex = m.explain && m.explain.state === "ready" ? [m.explain.what, m.explain.why, m.explain.risk].filter(Boolean).join(" ") : "";
  for (const t of [m.helpText, ex, m.hint, m.text, m.question, m.ask ? `It asks: ${m.ask}` : ""]) if (t) text.push(clip(t, 600));
  const options = (m.options || []).filter((o) => !o.toggle).map((o) => ({ label: clip(o.label, 160), about: clip(o.help || o.detail || "", 300), ...(o.usual ? { usual: true } : {}) }));
  if (m.kind === "keys") for (const [, label] of m.keys || []) options.push({ label, about: "a key on the card's keypad" });
  if (m.kind === "secret") options.push({ label: "Send", about: "types the password or code he enters into the terminal" }, { label: "Cancel", about: "presses Esc" });
  if (m.kind === "text") options.push({ label: "Press Enter", about: "" }, { label: "Press Escape", about: "" });
  if (m.cancel) options.push({ label: "Cancel", about: "presses Esc" });
  const s = m.summary && m.summary.state === "ready" ? m.summary : null;
  const details = [m.command, s?.guard || "", s?.said ? `The agent's own description: ${s.said}` : "", s?.warning ? `Claude Code's warning: ${s.warning}` : "",
    m.note, ...(m.body || []), ...(m.context || []), ...(m.lines || [])].filter(Boolean).join("\n");
  return { family: "terminal", kind: m.kind || "", key: m.key || m.fingerprint || "", sid: String(sid || ""), who: m.who || "",
    machine: m.machine || "", title: m.title || "", text, options, details: details.slice(0, 2500) };
}

/** The card context for an approval request (approvals.js record). */
export function approvalContext(rec) {
  if (!rec) return null;
  return { family: "approval", kind: clip(rec.kind, 30), key: String(rec.id || ""), who: clip(rec.requested_by || "", 80),
    machine: clip(rec.machine, 40), title: clip(rec.title, 300), text: [clip(rec.question, 600)].filter(Boolean),
    options: [{ label: "Deny", about: "refuses the request" }, { label: "Allow", about: "lets it go ahead" },
      { label: "Not now", about: "hides it on this device; nothing is answered" }], details: clip(rec.question, 2500) };
}

/** The card context for a Mac dialog card (macdialogs.js model). */
export function macDialogContext(m) {
  if (!m) return null;
  return { family: "mac_dialog", kind: "mac_dialog", key: String(m.id || ""), who: clip(m.badge, 80), machine: "", title: clip(m.title, 300),
    text: [...m.sections.map((s) => clip(s.label ? `${s.label}: ${s.text}` : s.text, 600)), m.atMac].filter(Boolean),
    options: m.buttons.map((b) => ({ label: clip(b, 160), about: "a button of the dialog, pressed at the Mac" })),
    details: m.words.join("\n").slice(0, 2500) };
}

function token() {
  try {
    return localStorage.getItem(TOKEN_KEY) || "";
  } catch {
    return "";
  }
}
export const canAsk = () => Boolean(token());

async function call(method, path, json) {
  const init = { method, headers: { Authorization: `Device ${token()}` }, cache: "no-store" };
  if (json !== undefined) {
    init.headers["Content-Type"] = "application/json";
    init.body = JSON.stringify(json);
  }
  try {
    const res = await fetch(path, init);
    let body = null;
    try {
      body = await res.json();
    } catch {}
    return { status: res.status, body };
  } catch {
    return { status: 0, body: null };
  }
}

/**
 * One card's chat. opts: { context() -> the card context (terminalContext, approvalContext,
 * macDialogContext), log(ev, data), onResize(), el(tag, cls, text) } . Returns { mount(parent),
 * end(why), state } . mount() draws it (again) into parent after a re-render of the card; the thread,
 * the open state and what he typed are kept here, so a re-render, Minimize or a new screen of the
 * same prompt never loses them.
 */
export function cardAsk(opts = {}) {
  const o = { context: () => null, log() {}, onResize() {}, ...opts };
  const el = o.el || ((tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = text;
    return n;
  });
  const st = { open: false, draft: "", items: [], ended: false, focused: false };
  let box = null; // the drawn chat (the latest mount)
  let timer = 0;
  let ticker = 0;
  const lg = (what, item, extra = {}) => {
    try {
      const c = item?.ctx || {};
      o.log("prompt-ask", { what, id: item?.id || "", family: c.family || "", kind: c.kind || "", sid: String(c.sid || "").slice(0, 8),
        key: String(c.key || "").slice(0, 12), ...extra });
    } catch {}
  };

  function stopTimers() {
    clearTimeout(timer);
    clearInterval(ticker);
    timer = ticker = 0;
  }

  function pending() {
    return st.items.filter((x) => x.id && (x.state === "sending" || x.state === "waiting" || (x.state === "failed" && x.why === "no_answer" && Date.now() - x.at < LATE_MS)));
  }

  function schedule() {
    clearTimeout(timer);
    timer = 0;
    if (st.ended) return;
    const p = pending();
    if (!p.length) return void (clearInterval(ticker), (ticker = 0));
    const slow = p.every((x) => x.state === "failed");
    timer = setTimeout(poll, slow ? SLOW_POLL_MS : POLL_MS);
    if (!ticker && !slow) ticker = setInterval(drawStates, 1000); // the elapsed time, in place
    if (slow && ticker) (clearInterval(ticker), (ticker = 0));
  }

  async function poll() {
    timer = 0;
    if (st.ended) return;
    for (const item of pending()) {
      const r = await call("GET", `api/cardask/${encodeURIComponent(item.id)}`);
      if (st.ended) return;
      const b = r.body || {};
      if (r.status === 404) Object.assign(item, { state: "failed", why: "lost" });
      else if (r.status === 401) Object.assign(item, { state: "failed", why: "unpaired" });
      else if (r.status === 200 && b.state === "answered") {
        Object.assign(item, { state: "answered", answer: String(b.answer || "") });
        lg("answered", item, { secs: b.secs });
      } else if (r.status === 200 && b.state === "failed" && !(item.state === "failed" && item.why === b.why)) {
        Object.assign(item, { state: "failed", why: b.why || "unreachable" });
        lg("failed", item, { why: item.why });
      } else if (r.status === 200 && b.state) item.state = b.state;
    }
    draw();
    schedule();
  }

  async function ask(text, retryOf = null) {
    const q = String(text || "").trim().slice(0, MAX_Q);
    if (!q || st.ended) return false;
    const ctx = o.context();
    if (!ctx) return false;
    const thread = st.items.filter((x) => x.state === "answered" && x !== retryOf).map((x) => ({ q: x.q, a: x.answer }));
    const item = retryOf || { q };
    Object.assign(item, { state: "sending", at: Date.now(), id: "", why: "", answer: "", ctx });
    if (!retryOf) st.items.push(item);
    draw();
    lg(retryOf ? "retried" : "asked", item, { chars: q.length, thread: thread.length });
    const r = await call("POST", "api/cardask", { card: ctx, question: q, thread });
    if (st.ended) return true;
    const b = r.body || {};
    if (r.status === 200 && b.id) Object.assign(item, { id: b.id, state: b.state === "failed" ? "failed" : "waiting", why: b.why || "" });
    else Object.assign(item, { state: "failed", why: r.status === 401 ? "unpaired" : r.status === 429 ? "too_many" : b.why || "unreachable" });
    if (item.state === "failed") lg("failed", item, { why: item.why, http: r.status });
    draw();
    schedule();
    return true;
  }

  function drawStates() {
    if (!box) return;
    for (const line of box.querySelectorAll(".ask-state")) {
      const item = st.items[Number(line.dataset.i)];
      if (item && item.state === "waiting") line.textContent = stateLine(item);
    }
  }

  /** The thread and the field, drawn into box (in place: the card's buttons are never touched). */
  function draw() {
    if (!box) return;
    box.textContent = "";
    if (!st.open) {
      const b = el("button", "btn small ghost ask-open", ASK_WORDS.open);
      b.type = "button";
      b.dataset.act = "ask-open";
      b.addEventListener("click", () => {
        st.open = true;
        st.focused = true;
        lg("opened", { ctx: o.context() || {} });
        draw();
      });
      box.append(b);
      o.onResize();
      return;
    }
    const list = el("div", "ask-thread");
    st.items.forEach((item, i) => {
      const q = el("p", "ask-q");
      q.append(el("span", "ask-who", `${ASK_WORDS.you}: `), document.createTextNode(item.q));
      list.append(q);
      if (item.state === "answered") {
        const a = el("p", "ask-a");
        a.append(el("span", "ask-who", `${ASK_WORDS.op}: `), document.createTextNode(item.answer));
        list.append(a);
        return;
      }
      const line = el("p", `ask-state${item.state === "failed" ? " ask-failed" : ""}`, stateLine(item));
      line.dataset.i = String(i);
      list.append(line);
      if (item.state === "failed") {
        const again = el("button", "btn small ghost ask-retry", ASK_WORDS.retry);
        again.type = "button";
        again.dataset.act = "ask-retry";
        again.addEventListener("click", () => ask(item.q, item));
        list.append(again);
      }
    });
    if (st.items.length) box.append(list);
    const row = el("div", "ask-row");
    const input = el("input", "ny-text ask-text");
    Object.assign(input, { type: "text", placeholder: ASK_WORDS.placeholder, maxLength: MAX_Q, enterKeyHint: "send", value: st.draft });
    input.setAttribute("aria-label", ASK_WORDS.placeholder);
    input.addEventListener("input", () => (st.draft = input.value));
    input.addEventListener("focus", () => {
      st.focused = true;
      // The keyboard comes up: the field stays in view inside the card (it scrolls), never under it.
      setTimeout(() => {
        o.onResize();
        try {
          input.scrollIntoView({ block: "nearest" });
        } catch {}
      }, 300);
    });
    input.addEventListener("blur", () => (st.focused = false));
    const send = el("button", "btn small ask-send", ASK_WORDS.send);
    send.type = "button";
    send.dataset.act = "ask-send";
    const go = () => {
      const text = input.value.trim();
      if (!text) return;
      st.draft = "";
      st.focused = true;
      ask(text);
    };
    send.addEventListener("click", go);
    // Enter in this field asks (the card's own Enter is inert; this is the chat's field, not an answer).
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        go();
      }
    });
    row.append(input, send);
    box.append(row);
    o.onResize();
    if (st.focused) {
      try {
        input.focus({ preventScroll: true });
      } catch {}
    }
  }

  return {
    state: st,
    /** Draw the chat into parent (a fresh card render); returns its node. */
    mount(parent) {
      box = el("div", "ask-box");
      box.dataset.part = "ask";
      parent.append(box);
      draw();
      return box;
    },
    /** The card was answered, closed or went: the thread is over (and gone with the card). */
    end(why = "closed") {
      if (st.ended) return;
      st.ended = true;
      stopTimers();
      for (const item of st.items) {
        if (item.id) call("POST", `api/cardask/${encodeURIComponent(item.id)}/close`, { why });
      }
      if (st.items.length || st.open) lg("ended", { ctx: o.context() || {} }, { why, questions: st.items.length });
      box = null;
    },
    ask,
  };
}
