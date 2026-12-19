// blockcard.js: a blocked agent of his shows as a red card over whatever he is on (Dec 18, 2026).
//
// the owner, Dec 18, about 3:20 PM and 3:49 PM (docs/private/quotes/voice-app.md V-182): a card that is
// blocking pops up without taking him to its session, also while only some agents are selected, and a
// red needs-you card always can pop up. That afternoon ZESTFX sat at a permission prompt for about 45
// minutes while he worked with a picked group: its red pill was left out with the group (pills-excluded
// "a11898e4:group"), the interrupt rule held its line ("started-long-ago") and the prompt banner was
// folded into that pill (banner-folded), so nothing reached him.
//
// Now: any of his agents blocked on him (a terminal prompt the fleet can answer from the phone, a hard
// block from blocked_on_owner) is a red card at the top, in every mode, whatever his picked group, mute
// or left-out state. Name, Mac, what is asked in plain words, the answer buttons. One press answers and
// closes it; he stays where he is. "Go to agent" is offered, never automatic. Several stack, oldest
// first, in a box that ends above the talk controls. The X puts a card away as a small red chip that
// reopens it. Announced with one line at the next pause: "<name> is blocked on a prompt." Another
// person's agents (setting blockCardSkip) keep the old behaviour. The session he is on is left to the
// needs-you card (needsyou.js), as before.

import { cardModel } from "./needsyou.js";

export const SETTING = "blockCard"; // the cards on or off (default on)
export const SKIP_SETTING = "blockCardSkip"; // names of agents that are not his (comma separated)
export const SKIP_DEFAULT = "TeamClip, FelixBot";
export const ARM_MS = 600; // a card's buttons take no press this soon after it appears (a tap meant for what was there)
export const REFRESH_MS = 10000; // a shown prompt's screen is read again this often (its fingerprint moves on)

/** A name folded for comparing: lower case, letters and digits only. */
export const fold = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

/** The setting's names as a set of folded names. */
export function skipSet(text = SKIP_DEFAULT) {
  return new Set(String(text ?? SKIP_DEFAULT).split(/[,\n;]/).map(fold).filter(Boolean));
}

/** Is this row another person's agent (not his)? */
export function notHis(row, skip, nameOf = (r) => r?.name || "") {
  if (!row) return false;
  return [nameOf(row), row.name, row.persona, row.persona_name].some((n) => n && skip.has(fold(n)));
}

/** A row stopped at a terminal prompt (needsyou.js shouldLook's row half). */
export const atPrompt = (r) => Boolean(r && r.mode === "relay" && r.state === "needs_attention");

const secs = (v) => {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return n < 1e11 ? n * 1000 : n; // seconds or ms
};

/**
 * Who has a block card now, oldest first. rows: roster rows; attn: attention items ({id, sid,
 * hard_block, headline, at}); activeId: the session on screen (left to the needs-you card);
 * waiting: Map sid -> ms of a pane_prompt "waiting" seen before the roster says so; skip: skipSet.
 * Returns [{sid, kind: "prompt"|"block", key, since, name, machine, text, attnId}].
 */
export function candidates({ rows = [], attn = [], activeId = "", waiting = new Map(), skip = skipSet(), nameOf = (r) => r?.name || "", machineOf = (r) => r?.machine || "" } = {}) {
  const out = [];
  const bySid = new Map((rows || []).filter((r) => r?.session_id).map((r) => [r.session_id, r]));
  for (const r of bySid.values()) {
    const sid = r.session_id;
    if (sid === activeId || notHis(r, skip, nameOf)) continue;
    const wait = waiting.get(sid);
    if (!atPrompt(r) && !wait) continue;
    const since = secs(r.need_at) || wait || 0;
    out.push({ sid, kind: "prompt", key: atPrompt(r) && r.need_at != null ? String(r.need_at) : `w:${wait}`, since, name: nameOf(r), machine: machineOf(r), text: "" });
  }
  for (const it of attn || []) {
    if (!it?.hard_block || !it.sid || it.sid === activeId || out.some((c) => c.sid === it.sid)) continue;
    const r = bySid.get(it.sid);
    if (!r || notHis(r, skip, nameOf)) continue;
    out.push({ sid: it.sid, kind: "block", key: `ask:${it.id}`, since: secs(it.at || it.created || it.ts) || 0, name: nameOf(r), machine: machineOf(r), text: String(it.headline || "").trim(), attnId: it.id });
  }
  return out.sort((a, b) => (a.since || Infinity) - (b.since || Infinity) || String(a.sid).localeCompare(String(b.sid)));
}

/** The one spoken line: "ZESTFX is blocked on a prompt." / "ZESTFX and OTTERS are blocked on a prompt." */
export function blockCardLine(names = []) {
  const list = [...new Set(names.map((n) => String(n || "").trim()).filter(Boolean))];
  if (!list.length) return "";
  if (list.length === 1) return `${list[0]} is blocked on a prompt.`;
  return `${list.slice(0, -1).join(", ")} and ${list[list.length - 1]} are blocked on a prompt.`;
}

/** The buttons a press can answer with (a choice card's options; never a switch row, a text row
 *  or one kept at the Mac). */
export function choiceButtons(model) {
  if (!model || model.kind !== "choice") return [];
  return (model.options || []).filter((o) => !o.toggle && !o.text && !o.macOnly && o.choice != null)
    .map((o) => ({ choice: o.choice, label: String(o.help || o.label || "").trim() || `Option ${o.choice}`, caution: Boolean(o.caution), usual: Boolean(o.usual) }));
}

/** What is asked, in plain words, from the card's model (never the raw terminal block). */
export function plainAsk(model, name = "") {
  if (!model) return "";
  const title = String(model.title || "");
  const own = name && title.startsWith(`${name} `) ? title.slice(name.length + 1) : title;
  // A known screen's plain words, else what the fleet read it as ("wants to run a command"), else its question.
  const t = model.helpText || (model.plain ? own : "") || model.question || model.ask || model.text || "";
  return String(t || own).trim();
}

/** The kinds a block card shows: what the fleet can answer from here, or open in place. */
const SHOWN_KINDS = new Set(["choice", "keys", "secret", "mac"]);

/**
 * The stack's state. load(sid) -> screen view (GET api/sessions/{sid}/screen); post(sid, body) ->
 * {status, body} (POST api/sessions/{sid}/answer). Pure apart from those two.
 */
export class BlockStack {
  constructor({ load, post, now = () => Date.now(), log = () => {} } = {}) {
    this.load = load;
    this.post = post;
    this.now = now;
    this.log = log;
    this.items = new Map(); // sid -> {c, model, readAt, shownAt, sending, error}
    this.dismissed = new Set(); // `${sid}|${key}` put away as a chip
    this.answered = new Set(); // `${sid}|${key}` answered here: never back for that key
    this.announced = new Set(); // `${sid}|${key}` said once
    this.reading = new Set();
  }

  static ref(c) {
    return `${c.sid}|${c.key}`;
  }

  /** Take the current candidates. Returns the sids whose screen should be read now. */
  update(cands = []) {
    const want = new Set(cands.map((c) => c.sid));
    for (const sid of [...this.items.keys()]) if (!want.has(sid)) this.items.delete(sid);
    const read = [];
    for (const c of cands) {
      if (this.answered.has(BlockStack.ref(c))) continue;
      const it = this.items.get(c.sid);
      if (!it || it.c.key !== c.key) {
        if (!c.since) c = { ...c, since: this.now() }; // no time of its own (a hard block): first seen here
        this.items.set(c.sid, { c, model: null, readAt: 0, shownAt: 0, sending: false, error: "" });
        if (c.kind === "prompt") read.push(c.sid);
        continue;
      }
      it.c = { ...c, since: it.c.since || c.since };
      if (c.kind === "prompt" && !it.sending && this.now() - it.readAt >= REFRESH_MS) read.push(c.sid);
    }
    return read.filter((sid) => !this.reading.has(sid));
  }

  /** Read sid's screen: its model, or the card goes (nothing asked there now). */
  async read(sid) {
    if (!this.load || this.reading.has(sid)) return;
    this.reading.add(sid);
    try {
      const view = await this.load(sid);
      const it = this.items.get(sid);
      if (!it) return;
      it.readAt = this.now();
      this.take(it, view);
    } catch {
      // the next tick reads again
    } finally {
      this.reading.delete(sid);
    }
  }

  take(it, view) {
    const m = view ? cardModel(view, { asked: false }) : null;
    it.model = m && SHOWN_KINDS.has(m.kind) ? m : null;
    if (it.model && view?.machine && !it.c.machine) it.c.machine = view.machine;
  }

  /** The cards to draw, oldest first: [{c, model, chip}] (chip: put away by his X). */
  list() {
    const out = [];
    for (const it of this.items.values()) {
      const ref = BlockStack.ref(it.c);
      if (this.answered.has(ref)) continue;
      if (it.c.kind === "prompt" && !it.model) continue; // not read yet, or nothing he can answer
      if (!it.shownAt) it.shownAt = this.now();
      out.push({ c: it.c, model: it.model, chip: this.dismissed.has(ref), sending: it.sending, error: it.error, armed: this.now() - it.shownAt >= ARM_MS });
    }
    return out.sort((a, b) => (a.c.since || Infinity) - (b.c.since || Infinity));
  }

  covers(sid) {
    return this.list().some((x) => x.c.sid === sid);
  }

  dismiss(sid) {
    const it = this.items.get(sid);
    if (!it) return;
    this.dismissed.add(BlockStack.ref(it.c));
    this.log("block-card-chip", { sid: String(sid).slice(0, 8) });
  }

  reopen(sid) {
    const it = this.items.get(sid);
    if (!it) return;
    this.dismissed.delete(BlockStack.ref(it.c));
    this.log("block-card-reopen", { sid: String(sid).slice(0, 8) });
  }

  /** One press: the answer goes, and on success the card closes. Never moves him. */
  async answer(sid, choice) {
    const it = this.items.get(sid);
    if (!it || !it.model || it.sending || !this.post) return false;
    if (this.now() - it.shownAt < ARM_MS) return false; // a tap meant for what was there before
    it.sending = true;
    it.error = "";
    let r = { status: 0, body: null };
    try {
      r = await this.post(sid, { fingerprint: it.model.fingerprint, choice });
    } catch {}
    it.sending = false;
    const ok = r && r.status >= 200 && r.status < 300;
    this.log("block-card-answer", { sid: String(sid).slice(0, 8), choice, ok, http: r?.status || 0 });
    if (ok) {
      this.answered.add(BlockStack.ref(it.c));
      this.items.delete(sid);
      return true;
    }
    // The screen moved on (another device answered, a new prompt): show what is there now.
    if (r?.body?.screen) this.take(it, r.body.screen);
    else it.readAt = 0;
    it.error = r?.status === 409 ? "" : "That did not go through. Try again.";
    if (!it.model && r?.status === 409) this.items.delete(sid); // nothing to answer any more
    return false;
  }

  /** The names to announce now (each block once), marking them said. */
  takeAnnounce() {
    const names = [];
    for (const x of this.list()) {
      const ref = BlockStack.ref(x.c);
      if (this.announced.has(ref)) continue;
      this.announced.add(ref);
      names.push({ sid: x.c.sid, name: x.c.name });
    }
    if (this.announced.size > 400) this.announced = new Set([...this.announced].slice(-200));
    return names;
  }
}

function el(doc, tag, cls, text) {
  const e = doc.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

/**
 * Draw the stack into box (a fixed element the page owns). h: {answer(sid, choice), dismiss(sid),
 * reopen(sid), go(sid), open(sid)}. Cards for a choice get one button per option; any other kind
 * gets "Open" (the full card here, in place). Every card has "Go to agent" and the X.
 */
export function renderStack(doc, box, list, h) {
  const cards = list.filter((x) => !x.chip);
  const chips = list.filter((x) => x.chip);
  box.replaceChildren();
  box.hidden = !list.length;
  box.dataset.n = String(list.length);
  for (const x of cards) {
    const { c, model } = x;
    const card = el(doc, "div", "bc-card");
    card.dataset.sid = c.sid;
    card.dataset.kind = c.kind;
    card.setAttribute?.("role", "alertdialog");
    const head = el(doc, "div", "bc-head");
    head.append(el(doc, "strong", "bc-name", c.name || "An agent"));
    if (c.machine) head.append(el(doc, "span", "bc-mac", c.machine));
    const x1 = el(doc, "button", "bc-x", "×");
    x1.type = "button";
    x1.setAttribute?.("aria-label", "Put away");
    x1.addEventListener("click", () => h.dismiss(c.sid));
    head.append(x1);
    card.append(head);
    const ask = c.kind === "block" ? c.text : plainAsk(model, c.name);
    card.append(el(doc, "p", "bc-ask", ask || "Needs you."));
    if (model?.command) card.append(el(doc, "code", "bc-cmd", model.command));
    const acts = el(doc, "div", "bc-actions");
    const btns = choiceButtons(model);
    for (const b of btns) {
      const bt = el(doc, "button", `bc-btn${b.caution ? " bc-caution" : ""}${b.usual ? " bc-usual" : ""}`, b.label);
      bt.type = "button";
      bt.dataset.choice = String(b.choice);
      bt.disabled = Boolean(x.sending);
      bt.addEventListener("click", () => h.answer(c.sid, b.choice));
      acts.append(bt);
    }
    if (!btns.length && c.kind === "prompt") {
      const op = el(doc, "button", "bc-btn", "Open");
      op.type = "button";
      op.addEventListener("click", () => h.open(c.sid));
      acts.append(op);
    }
    card.append(acts);
    if (x.error) card.append(el(doc, "p", "bc-err", x.error));
    const go = el(doc, "button", "bc-go", "Go to agent");
    go.type = "button";
    go.addEventListener("click", () => h.go(c.sid));
    card.append(go);
    box.append(card);
  }
  if (chips.length) {
    const row = el(doc, "div", "bc-chips");
    for (const x of chips) {
      const ch = el(doc, "button", "bc-chip", x.c.name || "Blocked");
      ch.type = "button";
      ch.dataset.sid = x.c.sid;
      ch.addEventListener("click", () => h.reopen(x.c.sid));
      row.append(ch);
    }
    box.append(row);
  }
}
