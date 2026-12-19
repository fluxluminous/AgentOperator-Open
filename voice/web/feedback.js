// feedback.js: a feedback note from where he is (Dec 7, 2026).
//
// A hold on the agent's name in the header (HOLD_MS, as the bolt's hold; a right-click with the
// mouse) opens a small box under the header: a text field, Cancel and Send. While it is open,
// everything he says (the talk button, a remote button, a swipe to the text field) lands in the
// box and nothing goes to the session underneath (routeSpeech). Send posts his words and what the
// app showed (payload) to the bridge (POST /api/feedback, bridge feedback.py), which sends them to
// the session in the synced setting feedbackSession; empty (the default) and the hold does nothing.
// A tap on the name does what it did before (nothing). Pure apart from bindNameHold and mountBox,
// which take the element or document they work on (node tested: tests/feedback.test.mjs).
// Words a talk lands in the box replace his selection there, or go in at his caret, as in the
// message field (talkinsert.js, V-163).
import { talkSelection, spliceWords } from "./talkinsert.js";

export const HOLD_MS = 600; // as the bolt held for the open loops list (loopslist.js HOLD_MS)
export const MOVE_PX = 12; // a finger that moves this far is a scroll or a swipe, not a hold

// Every visible string (proposals awaiting the owner's yes; .agent/handoff/feedback-note-wording-2026-12-07.md).
export const TEXT = {
  title: (to) => `Feedback to ${to}`,
  placeholder: "Type, or hold the talk button",
  send: "Send", // the app's own label (the text field's Send)
  cancel: "Cancel", // the app's own label
  attach: "Attach a photo or file", // the app's own label (the + by the text field)
  picks: { camera: "Camera", library: "Photo Library", files: "Files" }, // the app's own menu
  sent: (to) => `Sent to ${to}`,
  failed: "Couldn't send it. Your words are still in the box.",
  kept: "Couldn't send it now. It is saved on the Mac.",
  shot: "Screenshot of this screen", // the automatic screenshot (fbsnap.js; his yes Dec 12: "Yeah, I love that.")
  shotRemove: "Remove the screenshot",
  makers: "Also send to the makers", // a customer's copy (his yes Dec 12: "Yes, please."), off each time
  makersNote: "Only your words and the app's state go to them, never the screenshot or the conversation.",
};

export const MAX_WORDS = 4000;
export const MAX_ITEMS = 8;
export const MAX_ITEM = 600;
export const LOG_WINDOW_MS = 90_000;
export const MAX_EVENTS = 25;
export const MAX_EVENT = 300;
export const MAX_FILES = 10; // pictures and files per note (the bridge's own cap, feedback.py)

/** The setting's session ("" when off). */
export function recipient(v) {
  return typeof v === "string" ? v.trim().slice(0, 80) : "";
}

/** What a finished utterance becomes while the box may be open.
 * -> "box" (its words go into the box) | "drop" (waiting-for-Hey listening: room noise, never the box) | null (as before).
 * to: a row's hold (that session, on purpose) stays as it is. began: a hold (the talk button, a
 * headset or Bluetooth button) that started with the box open (the owner, Dec 13)
 * its words
 * are the box's even if the box closed before they were transcribed, so a closed box never sends
 * them to the agent (the closed box takes nothing: they are dropped). */
export function routeSpeech({ open = false, began = false, stats = null, standby = false, to = null } = {}) {
  if (began && !to) return "box";
  if (!open || to) return null;
  if (stats && standby) return "drop";
  return "box";
}

/** The box's text with new words added at the end, one space between. */
export function landWords(cur, text) {
  const a = String(cur || "").replace(/\s+$/, "");
  const b = String(text || "").trim();
  if (!b) return String(cur || "");
  return a ? `${a} ${b}` : b;
}

/** The kind of a transcript element, from its classes and data flags. */
export function kindOf({ className = "", loopQ = false, fastAck = false, id = "" } = {}) {
  const c = ` ${className} `;
  if (id === "needsYou") return "prompt card";
  if (loopQ) return "loop question";
  if (fastAck) return "quick acknowledgement";
  if (c.includes(" pile-bubble ")) return "folded replies";
  if (c.includes(" msg ") && c.includes(" user ")) return c.includes(" pending ") ? "his message (sending)" : "his message";
  if (c.includes(" msg ") && c.includes(" assistant ")) return c.includes(" quiet ") ? "quiet reply" : "reply";
  if (c.includes(" msg ") && c.includes(" system ")) return "app line";
  return (String(className).trim().split(/\s+/)[0] || "item").slice(0, 30);
}

/** The last items as the app showed them: [{kind, text}], oldest first, bounded. nodes: element-likes. */
export function itemsOf(nodes = [], { max = MAX_ITEMS, maxChars = MAX_ITEM } = {}) {
  const out = [];
  for (const n of [...nodes].reverse()) {
    if (out.length >= max) break;
    const text = String(n?.textContent || "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    out.push({ kind: kindOf({ className: typeof n.className === "string" ? n.className : "", loopQ: Boolean(n.dataset?.loopQ != null), fastAck: Boolean(n.dataset?.fastAck != null), id: n.id || "" }), text: text.slice(0, maxChars) });
  }
  return out.reverse();
}

/** The app's own log lines of the last LOG_WINDOW_MS: {from, to, events}, each event one JSON line, bounded. */
export function recentEvents(ring = [], now = Date.now(), { windowMs = LOG_WINDOW_MS, max = MAX_EVENTS, maxChars = MAX_EVENT } = {}) {
  const from = now - windowMs;
  const kept = ring.filter((e) => e && Number(e.t) >= from).slice(-max);
  return { from, to: now, events: kept.map((e) => JSON.stringify(e).slice(0, maxChars)) };
}

/** Only short plain values of an object, for the payload. */
export function prims(o, n = 12, w = 200) {
  const out = {};
  for (const [k, v] of Object.entries(o || {}).slice(0, n * 2)) {
    if (Object.keys(out).length >= n) break;
    if (v == null || v === "") continue;
    if (typeof v === "string") out[k] = v.slice(0, w);
    else if (typeof v === "number" || typeof v === "boolean") out[k] = v;
  }
  return out;
}

/** The POST /api/feedback body: his words and what the app showed, every part bounded. state: the
 * state record (feedbackstate.js), sent only when it is an object; a missing one leaves the body as before. */
export function payload({ words = "", at = Date.now(), session = null, device = {}, build = "", ua = "", round = {}, items = [], clip = {}, log = { events: [] }, view = {}, to = null, attachments = [], state = null, screen = null, makers = false } = {}) {
  const s = session || {};
  return {
    ...(state && typeof state === "object" && !Array.isArray(state) ? { state } : {}),
    ...(screen && typeof screen.html === "string" ? { screen: { html: screen.html, w: screen.w ?? null, h: screen.h ?? null, at: screen.at ?? null } } : {}),
    ...(makers === true ? { makers: true } : {}),
    words: String(words || "").trim().slice(0, MAX_WORDS),
    at,
    session: { id: String(s.session_id || s.id || ""), name: String(s.name || ""), machine: String(s.machine || "") },
    device: prims(device, 3, 64),
    build: String(build || "").slice(0, 40),
    ua: String(ua || "").slice(0, 160),
    round: prims(round),
    items: (items || []).slice(-MAX_ITEMS).map((x) => ({ kind: String(x.kind || "").slice(0, 30), text: String(x.text || "").slice(0, MAX_ITEM) })),
    clip: prims(clip, 8, MAX_ITEM),
    log: { from: log?.from ?? null, to: log?.to ?? null, events: (log?.events || []).slice(-MAX_EVENTS).map((e) => String(e).slice(0, MAX_EVENT)) },
    view: prims(view, 12, 300),
    attachments: (attachments || []).slice(0, MAX_FILES).map((x) => String(x?.path || x || "")).filter(Boolean),
    to: to ? { name: String(to.name || ""), session_id: String(to.session_id || ""), machine: String(to.machine || "") } : {},
  };
}

/** The setting's session among the rows (by name, any case, or id), or null. */
export function rowFor(rows = [], target = "") {
  const t = recipient(target).toLowerCase();
  if (!t) return null;
  return rows.find((r) => r && (String(r.session_id || "").toLowerCase() === t)) || rows.find((r) => r && String(r.name || "").toLowerCase() === t) || null;
}

/** Press and hold el (HOLD_MS, still) or right-click it: onHold(how). A tap stays a tap: the click
 * after a hold is swallowed. A touch press turns off text selection and the iOS callout on el for
 * the press only (class fb-pressing), so the name is still selectable with a mouse. -> unbind(). */
export function bindNameHold(el, { onHold, holdMs = HOLD_MS, movePx = MOVE_PX, haptic = () => {}, timers = globalThis } = {}) {
  let t = null;
  let fired = false;
  let at = null;
  const end = () => {
    timers.clearTimeout(t);
    t = null;
    at = null;
    el.classList?.remove("fb-pressing");
  };
  const fire = (how) => {
    fired = true;
    try {
      haptic();
    } catch {}
    onHold?.(how);
  };
  const down = (e) => {
    if (e.button != null && e.button !== 0) return; // a right-click is the contextmenu below
    fired = false;
    end();
    at = { x: e.clientX, y: e.clientY };
    if (e.pointerType !== "mouse") el.classList?.add("fb-pressing");
    t = timers.setTimeout(() => {
      t = null;
      fire(e.pointerType === "mouse" ? "mouse-hold" : "hold");
    }, holdMs);
  };
  const move = (e) => at && Math.hypot(e.clientX - at.x, e.clientY - at.y) > movePx && end();
  let lastType = "";
  const ctx = (e) => {
    e.preventDefault?.(); // never the iOS callout or the browser's menu
    if (lastType && lastType !== "mouse") return; // a touch's own long-press menu: the timer decides
    end();
    fire("right-click");
  };
  const note = (e) => (lastType = e.pointerType || "");
  const click = (e) => {
    if (!fired) return;
    fired = false;
    e.preventDefault?.();
    e.stopImmediatePropagation?.();
  };
  const sel = (e) => el.classList?.contains("fb-pressing") && e.preventDefault?.();
  const on = [["pointerdown", note], ["pointerdown", down], ["pointermove", move], ["pointerup", end], ["pointercancel", end], ["pointerleave", end], ["contextmenu", ctx], ["click", click], ["selectstart", sel]];
  for (const [k, f] of on) el.addEventListener(k, f);
  return () => {
    end();
    for (const [k, f] of on) el.removeEventListener(k, f);
  };
}

/** The box, built in doc: {el, input, send, tray, land(text), busy(on), words(), close(why), shotKept(), makers()}.
 * shot: {src} the automatic screenshot's thumbnail, shown first with an x; the x removes it
 * (onShotRemove) and the note goes without it. A thumbnail that cannot be drawn (no src, or the
 * picture fails to load) is never shown as a broken tile: it goes, and so does the screenshot
 * (onShotUndrawn), so the note carries only what he saw (Dec 13, 9:36 AM: "looks broken"). makersOffer: a customer's install offers a copy to
 * the makers, a switch that starts off every time; makers() says whether he chose it for this note.
 * onSend(words), onClose(why) ("cancel", "escape", "sent", "replaced"); onPick("camera" | "library"
 * | "files"): the app's own pickers (the owner, 6:15 PM)
 * the tray shows the pictures as the text field's tray does.
 * files(): how many are attached (Send needs words or a picture). One press of Cancel closes it. */
/** The automatic screenshot in the box: the saved page itself (shot.html, fbsnap.js) drawn in a
 *  frame that runs nothing (sandbox, and the page's own CSP), scaled to the thumbnail. The same
 *  page the agent opens, so it looks like what he saw; the older SVG picture (thumbSrc) lost
 *  most of the screen on the iPhone (2026-12-15: the header, then black). */
export const SHOT_THUMB_PX = 64; // .att-item's width (styles.css)
export function shotFrame(doc, { html, w = 390, h = 844 } = {}) {
  const f = doc.createElement("iframe");
  f.className = "fb-shot-frame";
  f.setAttribute("sandbox", "");
  f.setAttribute("aria-hidden", "true");
  f.setAttribute("tabindex", "-1");
  f.setAttribute("scrolling", "no");
  f.setAttribute("srcdoc", String(html || ""));
  const k = SHOT_THUMB_PX / Math.max(1, w);
  f.setAttribute("style", `width:${w}px;height:${h}px;transform:scale(${k.toFixed(4)})`);
  return f;
}

export function mountBox(doc, { to = "", words = "", onSend = () => {}, onClose = () => {}, onPick = null, files = () => 0, shot = null, onShotRemove = () => {}, onShotUndrawn = () => {}, makersOffer = false } = {}) {
  const mk = (tag, props = {}) => Object.assign(doc.createElement(tag), props);
  const el = mk("div", { id: "feedbackBox", className: "ctl-sheet fb-sheet" });
  el.setAttribute("role", "dialog");
  el.setAttribute("aria-label", TEXT.title(to));
  const head = mk("div", { className: "sheet-head" });
  const cancel = mk("button", { type: "button", className: "btn ghost small ctl-close", id: "feedbackCancel", textContent: TEXT.cancel });
  head.append(mk("h2", { className: "ctl-title", textContent: TEXT.title(to) }), cancel);
  const input = mk("textarea", { id: "feedbackInput", className: "name-input fb-input", rows: 3, placeholder: TEXT.placeholder, value: words });
  input.setAttribute("aria-label", TEXT.title(to));
  input.setAttribute("autocomplete", "off");
  const send = mk("button", { type: "button", className: "btn", id: "feedbackSend", textContent: TEXT.send }); // as the text field's Send
  const tray = mk("div", { id: "feedbackTray", className: "attach-tray fb-tray", hidden: true });
  const row = mk("div", { className: "ctl-row fb-row" });
  let shotEl = null;
  if (shot && !shot.src && !shot.html) onShotUndrawn("no-picture");
  if (shot?.src || shot?.html) {
    shotEl = mk("div", { id: "feedbackShot", className: "attach-tray fb-tray fb-shot-tray" });
    const item = mk("div", { className: "att-item fb-shot" });
    if (shot.html) item.append(shotFrame(doc, shot));
    else {
      const img = mk("img", { src: shot.src, alt: "" });
      img.addEventListener("error", () => {
        if (!shotEl) return;
        shotEl.remove();
        shotEl = null;
        onShotUndrawn("load-error");
      });
      item.append(img);
    }
    const x = mk("button", { type: "button", className: "att-remove", id: "feedbackShotRemove", textContent: "\u00d7" });
    x.setAttribute("aria-label", TEXT.shotRemove);
    x.addEventListener("click", () => {
      shotEl?.remove();
      shotEl = null;
      onShotRemove();
    });
    item.append(x);
    shotEl.append(item);
  }
  let makersBox = null;
  let makersWrap = null;
  if (makersOffer) {
    makersWrap = mk("label", { className: "fb-makers", id: "feedbackMakersRow" });
    makersBox = mk("input", { type: "checkbox", id: "feedbackMakers", checked: false });
    makersWrap.append(makersBox, mk("span", { textContent: TEXT.makers }), mk("small", { className: "fb-makers-note", textContent: TEXT.makersNote }));
  }
  let menu = null;
  if (onPick) {
    const plus = mk("button", { type: "button", className: "btn attach-btn", id: "feedbackAttach", textContent: "+" });
    plus.setAttribute("aria-label", TEXT.attach);
    plus.setAttribute("aria-expanded", "false");
    menu = mk("div", { className: "attach-menu fb-attach-menu", id: "feedbackAttachMenu", hidden: true });
    for (const [k, label] of Object.entries(TEXT.picks)) {
      const b = mk("button", { type: "button", textContent: label });
      b.dataset.pick = k;
      b.addEventListener("click", () => {
        menu.hidden = true;
        plus.setAttribute("aria-expanded", "false");
        onPick(k);
      });
      menu.append(b);
    }
    plus.addEventListener("click", () => {
      menu.hidden = !menu.hidden;
      plus.setAttribute("aria-expanded", String(!menu.hidden));
    });
    row.append(plus, menu);
  }
  row.append(send);
  // The automatic screenshot and his own pictures sit side by side, left to right, wrapping (the
  // owner, 2026-12-15 9:05 PM: they used to stack, one row each, so he had to scroll).
  const pics = mk("div", { className: "fb-pics" });
  pics.append(...(shotEl ? [shotEl] : []), tray);
  el.append(head, input, pics, ...(makersWrap ? [makersWrap] : []), row);
  let open = true;
  let pending = 0;
  // His words live while he holds to dictate (2026-12-15): the box as it was before them, and
  // where they go; the final words replace them (land), a cancel puts the box back (live(null)).
  let preview = null; // { value, sel }
  const render = () => (send.disabled = pending > 0 || (!input.value.trim() && !files()));
  const close = (why) => {
    if (!open) return;
    open = false;
    el.remove();
    onClose(why);
  };
  cancel.addEventListener("click", () => close("cancel"));
  send.addEventListener("click", () => !send.disabled && onSend(input.value.trim()));
  el.addEventListener("click", (e) => menu && !menu.hidden && !e.target.closest?.("#feedbackAttachMenu, #feedbackAttach") && (menu.hidden = true));
  input.addEventListener("input", render);
  let kept = null; // the selection as he left the box (a talk replaces it, V-163)
  input.addEventListener("blur", () => !preview && (kept = { value: input.value, start: input.selectionStart, end: input.selectionEnd }));
  const whereTalkGoes = () => {
    const focused = doc.activeElement === input;
    return talkSelection({ focused, value: input.value, live: focused ? { start: input.selectionStart, end: input.selectionEnd } : null, kept });
  };
  input.addEventListener("keydown", (e) => {
    if (e.key === "Escape") return e.preventDefault(), close("escape");
    if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) return e.preventDefault(), send.click();
  });
  render();
  return {
    el,
    input,
    send,
    tray,
    render,
    get open() {
      return open;
    },
    words: () => input.value,
    shotKept: () => Boolean(shotEl),
    makers: () => Boolean(makersBox?.checked),
    /** The words so far of a talk into the box (null: that talk is gone, the box as it was). */
    live(text) {
      if (!open) return false;
      if (text == null) {
        if (!preview) return false;
        input.value = preview.value;
        preview = null;
        render();
        return true;
      }
      if (!preview) preview = { value: input.value, sel: whereTalkGoes() };
      input.value = preview.sel ? spliceWords(preview.value, preview.sel, text).text : landWords(preview.value, text);
      input.scrollTop = input.scrollHeight;
      render();
      return true;
    },
    land(text) {
      if (!open) return false;
      let sel;
      if (preview) {
        input.value = preview.value; // the live words make way for the final ones
        sel = preview.sel;
        preview = null;
      } else sel = whereTalkGoes();
      if (!sel) input.value = landWords(input.value, text);
      else {
        const r = spliceWords(input.value, sel, text);
        input.value = r.text;
        try {
          input.setSelectionRange(r.caret, r.caret);
        } catch {}
      }
      kept = null;
      render();
      return true;
    },
    pending(n) {
      pending = Math.max(0, pending + n);
      if (!pending && preview) (input.value = preview.value), (preview = null); // the talk gave no words: as it was
      render();
    },
    busy(on) {
      el.classList.toggle("busy", Boolean(on));
      input.disabled = Boolean(on);
      if (on) send.disabled = true;
      else render();
    },
    close,
  };
}
