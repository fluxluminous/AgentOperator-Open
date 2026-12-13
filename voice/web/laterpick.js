// laterpick.js: the Later picker for a swipe right on an open loop (the owner, Dec 6, about 10:50 PM: [the owner's words, omitted]
//
// ).
//
// The choices, their rules and wording follow a Later picker he already liked (read, never imported).
// Five blocks, each shown only when it makes sense, local time, every step built from wall-clock parts
// (daylight saving safe), nothing sooner than 15 minutes out. A tap takes the block's default; press
// and slide along a block picks an exact step. His one rule for it (Nov 25 and 28): a
// finger that wanders far off the row cancels just that pick ("Release to cancel"); a slide that ends
// any other way (Escape, pointercancel, lost capture, blur, the page hidden) writes nothing.
//   Later today   now+15 min to 9 PM, every 15 min; default now+1 h; hidden from 9 PM
//   Tonight       6 PM to 11:45 PM, every 15 min; default 7 PM (about 1 h out once 7 PM is near); hidden from 11 PM
//   Tomorrow      7 AM to 11 PM, every 30 min; default noon
//   This weekend  Sat 8 AM to Sun 9 PM, hourly; default Sat noon (Sun noon once that passed); hidden from Sun 6 PM
//   Next week     Mon to Sun, 9 AM to 9 PM every 3 h; default Mon noon
// The chosen time reads "today 3:15 PM", "tomorrow 9:30 AM", "Sat 4:00 PM" within 6 days, else
// "Mon Dec 7, 9:00 AM"; the 6 second Undo bar uses it. The sheet is small, anchored to the row, one
// tap picks and closes it, a tap outside closes it and picks nothing; it never covers the app.

const MIN = 60000;
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** NEW wording: the Undo bar's lead and its button. */
export const UNDO_LABEL = "Undo";
export const UNDO_MS = 6000;
export const CANCEL_LINE = "Release to cancel";

const wall = (now, day, min) => new Date(now.getFullYear(), now.getMonth(), now.getDate() + day, 0, min);
export function ceil15(d) {
  const x = new Date(d.getTime());
  if (x.getSeconds() || x.getMilliseconds() || x.getMinutes() % 15) {
    x.setSeconds(0, 0);
    x.setMinutes(Math.floor(x.getMinutes() / 15) * 15 + 15);
  }
  return x;
}
const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
export function fmtTime(d) {
  const h = d.getHours(), m = d.getMinutes();
  return `${h % 12 || 12}:${String(m).padStart(2, "0")}${h < 12 ? " AM" : " PM"}`;
}
export function fmtIn(ms) {
  const m = Math.max(0, Math.round(ms / MIN)), h = Math.floor(m / 60), r = m % 60;
  return "in " + (h ? `${h} h${r ? ` ${r} min` : ""}` : `${r} min`);
}
function range(now, from, dayA, minA, dayB, minB, step) {
  const out = [], end = (dayB - dayA) * 1440 + minB;
  for (let t = minA; t <= end; t += step) {
    const d = wall(now, dayA, t);
    if (d < from) continue;
    if (out.length && d <= out[out.length - 1]) continue; // the skipped spring-forward hour
    out.push(d);
  }
  return out;
}
function atOrAfter(steps, t) {
  for (let i = 0; i < steps.length; i++) if (steps[i] >= t) return i;
  return steps.length - 1;
}

/** "today 3:15 PM", "tomorrow 9:30 AM", "Sat 4:00 PM" (within 6 days), else "Mon Dec 7, 9:00 AM". */
export function whenLabel(d, now = new Date()) {
  if (sameDay(d, now)) return "today " + fmtTime(d);
  if (sameDay(d, wall(now, 1, 0))) return "tomorrow " + fmtTime(d);
  if (d > now && d < wall(now, 7, 0)) return DAYS[d.getDay()] + " " + fmtTime(d);
  return `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}, ${fmtTime(d)}`;
}

/** The blocks that make sense at now: [{key, name, steps (Dates, ascending), def (index), label(d)}]. */
export function blocks(now = new Date()) {
  const hr = now.getHours(), dow = now.getDay();
  const from = ceil15(new Date(now.getTime() + 15 * MIN));
  const soon = ceil15(new Date(now.getTime() + 60 * MIN));
  const out = [];
  const add = (key, name, steps, def, label) => steps.length && out.push({ key, name, steps, def, label });
  if (hr < 21) {
    const s = range(now, from, 0, 0, 0, 21 * 60, 15);
    add("later", "Later today", s, atOrAfter(s, soon), (d) => `${fmtIn(d - now)}, ${fmtTime(d)}`);
  }
  if (hr < 23) {
    const s = range(now, from, 0, 18 * 60, 0, 23 * 60 + 45, 15), seven = wall(now, 0, 19 * 60);
    add("tonight", "Tonight", s, atOrAfter(s, seven >= from ? seven : soon), (d) => `Tonight ${fmtTime(d)}`);
  }
  {
    const s = range(now, from, 1, 7 * 60, 1, 23 * 60, 30);
    add("tomorrow", "Tomorrow", s, atOrAfter(s, wall(now, 1, 12 * 60)), (d) => `Tomorrow ${fmtTime(d)}`);
  }
  if (!(dow === 0 && hr >= 18)) {
    const sat = dow === 6 ? 0 : dow === 0 ? -1 : 6 - dow;
    const s = range(now, from, sat, 8 * 60, sat + 1, 21 * 60, 60);
    const satNoon = wall(now, sat, 12 * 60), sunNoon = wall(now, sat + 1, 12 * 60);
    add("weekend", "This weekend", s, atOrAfter(s, satNoon >= from ? satNoon : sunNoon >= from ? sunNoon : soon), (d) => `${DAYS[d.getDay()]} ${fmtTime(d)}`);
  }
  {
    const mon = ((8 - dow) % 7) || 7, s = [];
    for (let i = 0; i < 7; i++) for (let m = 9 * 60; m <= 21 * 60; m += 180) s.push(wall(now, mon + i, m));
    add("nextweek", "Next week", s, atOrAfter(s, wall(now, mon, 12 * 60)), (d) => `${DAYS[d.getDay()]} ${MONTHS[d.getMonth()]} ${d.getDate()}, ${fmtTime(d)}`);
  }
  return out;
}

/** The step under the finger: x along the track (left, width) picks one of n steps. */
export function stepAt(x, left, width, n) {
  return Math.round(Math.min(1, Math.max(0, (x - left) / (width || 1))) * (n - 1));
}
/** The finger is far off the row (the owner, Nov 28): several rows up or down, or well past an end. */
export function farOff(rc, x, y) {
  const offY = Math.max(0, rc.top - y, y - rc.bottom), offX = Math.max(0, rc.left - x, x - rc.right);
  return offY > Math.max(150, 4 * rc.height) || offX > Math.max(90, 1.5 * rc.height);
}

/** The small sheet under (or above) anchor. onPick(Date, label, how: tap | slide), onCancel(why).
 *  Returns {close(why)}. Only one is open at a time. */
export function openLaterPicker(doc, anchor, { onPick = () => {}, onCancel = () => {}, now = new Date() } = {}) {
  doc.getElementById("laterPick")?.__close?.("replaced");
  const win = doc.defaultView || globalThis;
  const sheet = doc.createElement("div");
  sheet.id = "laterPick";
  sheet.setAttribute("role", "menu");
  Object.assign(sheet.style, { position: "fixed", zIndex: "95", minWidth: "240px", maxWidth: "92vw", background: "var(--panel, #fff)", color: "inherit",
    border: "1px solid rgba(127,127,127,0.35)", borderRadius: "12px", boxShadow: "0 6px 24px rgba(0,0,0,0.25)", padding: "6px", touchAction: "none" });
  let done = false;
  const cleanup = [];
  const close = (why, picked = null) => {
    if (done) return;
    done = true;
    for (const f of cleanup) f();
    sheet.remove();
    if (picked) onPick(picked.d, picked.label, picked.how);
    else onCancel(why);
  };
  sheet.__close = (why) => close(why);
  for (const b of blocks(now)) sheet.append(blockRow(doc, b, now, (d, how) => close("picked", { d, label: whenLabel(d, now), how })));
  doc.body.append(sheet);
  const rc = anchor?.getBoundingClientRect?.() || { left: 8, bottom: 80, top: 80 };
  const h = sheet.offsetHeight || 260, vh = win.innerHeight || 800, vw = win.innerWidth || 400;
  sheet.style.left = `${Math.max(8, Math.min(vw - (sheet.offsetWidth || 260) - 8, rc.left + 8))}px`;
  sheet.style.top = `${rc.bottom + h + 8 < vh ? rc.bottom + 4 : Math.max(8, rc.top - h - 4)}px`;
  // A tap outside closes it and picks nothing; Escape, blur and a hidden page too.
  // That tap only closes the picker: its click is swallowed (else it would also close the list below).
  const outside = (e) => {
    if (sheet.contains(e.target)) return;
    const swallow = (c) => (c.stopPropagation(), c.preventDefault());
    doc.addEventListener("click", swallow, true);
    setTimeout(() => doc.removeEventListener("click", swallow, true), 450);
    close("outside");
  };
  const key = (e) => e.key === "Escape" && close("escape");
  const hid = () => doc.visibilityState === "hidden" && close("hidden");
  const blur = () => close("blur");
  setTimeout(() => !done && doc.addEventListener("pointerdown", outside, true), 0);
  doc.addEventListener("keydown", key, true);
  doc.addEventListener("visibilitychange", hid);
  win.addEventListener?.("blur", blur);
  cleanup.push(() => doc.removeEventListener("pointerdown", outside, true), () => doc.removeEventListener("keydown", key, true),
    () => doc.removeEventListener("visibilitychange", hid), () => win.removeEventListener?.("blur", blur));
  return { close, el: sheet };
}

function blockRow(doc, b, now, pick) {
  const n = b.steps.length;
  let idx = b.def, drag = null;
  const el = doc.createElement("div");
  el.setAttribute("role", "slider");
  el.tabIndex = 0;
  el.setAttribute("aria-label", b.name);
  Object.assign(el.style, { display: "flex", justifyContent: "space-between", gap: "12px", padding: "10px 12px", borderRadius: "8px", cursor: "pointer", userSelect: "none", touchAction: "none" });
  const name = Object.assign(doc.createElement("span"), { textContent: b.name });
  const t = doc.createElement("span");
  t.style.opacity = "0.75";
  el.append(name, t);
  const show = (text) => {
    const lab = text || b.label(b.steps[idx]);
    t.textContent = lab;
    el.setAttribute("aria-valuetext", lab);
  };
  show();
  const end = () => {
    const d = drag;
    drag = null;
    el.style.background = "";
    if (d) try { el.releasePointerCapture?.(d.id); } catch {}
    return d;
  };
  const cancel = () => (end(), (idx = b.def), show());
  el.addEventListener("pointerdown", (e) => {
    if (e.button > 0) return;
    drag = { x: e.clientX, id: e.pointerId, on: false, start: idx, far: false };
    try { el.setPointerCapture?.(e.pointerId); } catch {}
  });
  el.addEventListener("pointermove", (e) => {
    if (!drag || e.pointerId !== drag.id || n < 2) return;
    if (!drag.on) {
      if (Math.abs(e.clientX - drag.x) < 8) return;
      drag.on = true;
      el.style.background = "rgba(127,127,127,0.15)";
    }
    e.preventDefault();
    const rc = el.getBoundingClientRect();
    drag.far = farOff(rc, e.clientX, e.clientY);
    if (drag.far) return void ((idx = drag.start), show(CANCEL_LINE));
    idx = stepAt(e.clientX, rc.left, rc.width, n);
    show();
  });
  el.addEventListener("pointerup", (e) => {
    if (!drag || e.pointerId !== drag.id) return;
    const d = end();
    if (!d.on) return void pick(b.steps[b.def], "tap"); // a plain tap: the default
    if (d.far) return void ((idx = d.start), show()); // let go far away: nothing picked
    pick(b.steps[idx], "slide");
  });
  el.addEventListener("pointercancel", cancel);
  el.addEventListener("lostpointercapture", () => drag && cancel());
  el.addEventListener("keydown", (e) => {
    if (e.key === "Enter" || e.key === " ") (e.preventDefault(), pick(b.steps[idx], "key"));
    else if (e.key === "ArrowRight" || e.key === "ArrowLeft") (e.preventDefault(), (idx = Math.max(0, Math.min(n - 1, idx + (e.key === "ArrowRight" ? 1 : -1)))), show());
  });
  return el;
}

/** The 6 second Undo bar: "<lead> <when> · Undo". The action runs when it ends unless Undo was pressed.
 *  Returns {undo(), flush()}. */
export function undoBar(doc, lead, { onCommit = () => {}, onUndo = () => {}, ms = UNDO_MS } = {}) {
  doc.getElementById("laterUndo")?.__flush?.();
  const bar = doc.createElement("div");
  bar.id = "laterUndo";
  bar.setAttribute("role", "status");
  Object.assign(bar.style, { position: "fixed", left: "50%", transform: "translateX(-50%)", bottom: "calc(env(safe-area-inset-bottom, 0px) + 84px)", zIndex: "95",
    background: "rgba(40,40,40,0.95)", color: "#fff", borderRadius: "10px", padding: "8px 8px 8px 14px", display: "flex", gap: "12px", alignItems: "center", maxWidth: "92vw" });
  const txt = Object.assign(doc.createElement("span"), { textContent: lead });
  const b = Object.assign(doc.createElement("button"), { type: "button", textContent: UNDO_LABEL });
  Object.assign(b.style, { background: "transparent", color: "#9cf", border: "0", font: "inherit", fontWeight: "600", padding: "4px 8px" });
  bar.append(txt, b);
  doc.body.append(bar);
  let over = false;
  const finish = (undone) => {
    if (over) return;
    over = true;
    clearTimeout(timer);
    bar.remove();
    (undone ? onUndo : onCommit)();
  };
  const timer = setTimeout(() => finish(false), ms);
  b.addEventListener("click", () => finish(true));
  doc.defaultView?.addEventListener?.("pagehide", () => finish(false), { once: true }); // leaving: it stands
  bar.__flush = () => finish(false);
  return { undo: () => finish(true), flush: () => finish(false) };
}
