// sidedrop.js: drop files onto a session's row in the sidebar (V-133). The session opens and the
// files join its message box (the same tray, types, limits and upload as a drop on the open
// thread, filedrop.js); nothing is sent until Send.
// The owner, Dec 5, 2026: [the owner's words, omitted]
//
//
// 
//
// While files are over the sidebar the row under the pointer takes the class "drop-over" (the
// selected row's look, styles.css). The sidebar scrolls by itself while the pointer rests near its
// top or bottom edge, so the whole list is reachable even where the wheel does not scroll during a
// drag; a wheel scroll that does happen re-picks the row under the pointer. A drop the sidebar
// takes is marked on the event (fvClaimed) so the thread's drop handler leaves it alone.
import { dragHasFiles, filesOf } from "./filedrop.js";

export const ROW = ".session[data-sid]";

/** The session row an element is in (inside root), or null. */
export function rowOf(el, root = null) {
  const r = el && typeof el.closest === "function" ? el.closest(ROW) : null;
  return r && (!root || root.contains(r)) ? r : null;
}

/** Pixels to scroll this frame with the pointer at y in a list from top to bottom: up (negative)
 *  in the top band, down in the bottom band, faster nearer the edge; 0 in between. */
export function edgeStep(y, top, bottom, { band = 56, max = 14 } = {}) {
  const h = bottom - top;
  if (!(h > 0)) return 0;
  const b = Math.min(band, h / 3);
  if (y < top + b) return -Math.max(1, Math.round(max * (1 - Math.max(0, y - top) / b)));
  if (y > bottom - b) return Math.max(1, Math.round(max * (1 - Math.max(0, bottom - y) / b)));
  return 0;
}

/**
 * Make the session rows inside `scroller` file drop targets. onDrop(sid, files) gets the drop;
 * canDrop(sid) says whether a row takes files (a session that cannot be opened does not).
 * Returns an uninstall function.
 */
export function installRowDrop({ scroller, doc = scroller.ownerDocument, onDrop, canDrop = () => true, idleMs = 1200,
  every = 16, setTimer = setTimeout, clearTimer = clearTimeout, setTick = setInterval, clearTick = clearInterval }) {
  let lit = null; // the highlighted row
  let idle = null;
  let tick = null;
  let at = null; // {x, y}: the pointer's last place over the sidebar
  const light = (row) => {
    if (row === lit) return;
    lit?.classList.remove("drop-over");
    lit = row;
    lit?.classList.add("drop-over");
  };
  const stopTick = () => {
    if (tick) clearTick(tick);
    tick = null;
  };
  const off = () => {
    if (idle) clearTimer(idle);
    idle = null;
    stopTick();
    at = null;
    light(null);
  };
  const usable = (row) => Boolean(row && row.dataset.sid && canDrop(row.dataset.sid));
  /** The row under the pointer now (after a scroll the pointer rests on another one). */
  const repick = () => {
    if (!at || typeof doc.elementFromPoint !== "function") return;
    const row = rowOf(doc.elementFromPoint(at.x, at.y), scroller);
    light(usable(row) ? row : null);
  };
  const step = () => {
    if (!at) return stopTick();
    const r = scroller.getBoundingClientRect();
    const d = edgeStep(at.y, r.top, r.bottom);
    if (!d) return stopTick();
    const before = scroller.scrollTop;
    scroller.scrollTop = before + d;
    if (scroller.scrollTop === before) return stopTick(); // at the end
    repick();
  };

  const onOver = (e) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    at = { x: e.clientX, y: e.clientY };
    if (idle) clearTimer(idle);
    idle = setTimer(off, idleMs);
    const r = scroller.getBoundingClientRect();
    if (edgeStep(at.y, r.top, r.bottom) && !tick) tick = setTick(step, every);
    const row = rowOf(e.target, scroller);
    if (!usable(row)) return light(null); // the thread's handler says "not here" and swallows a drop
    e.preventDefault();
    e.fvClaimed = true;
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    light(row);
  };
  const onLeave = (e) => {
    if (e.relatedTarget && scroller.contains(e.relatedTarget)) return;
    off();
  };
  const onDropHere = (e) => {
    if (!dragHasFiles(e.dataTransfer)) return;
    const row = rowOf(e.target, scroller);
    off();
    if (!usable(row)) return;
    e.preventDefault();
    e.fvClaimed = true;
    const files = filesOf(e.dataTransfer);
    if (files.length) onDrop(row.dataset.sid, files);
  };
  const onScroll = () => {
    if (at) repick();
  };
  const onEnd = () => off();

  scroller.addEventListener("dragenter", onOver);
  scroller.addEventListener("dragover", onOver);
  scroller.addEventListener("dragleave", onLeave);
  scroller.addEventListener("drop", onDropHere);
  scroller.addEventListener("scroll", onScroll, { passive: true });
  doc.addEventListener("dragend", onEnd);
  doc.addEventListener("drop", onEnd);
  return () => {
    off();
    scroller.removeEventListener("dragenter", onOver);
    scroller.removeEventListener("dragover", onOver);
    scroller.removeEventListener("dragleave", onLeave);
    scroller.removeEventListener("drop", onDropHere);
    scroller.removeEventListener("scroll", onScroll);
    doc.removeEventListener("dragend", onEnd);
    doc.removeEventListener("drop", onEnd);
  };
}
