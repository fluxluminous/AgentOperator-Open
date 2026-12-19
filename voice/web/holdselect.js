// A long press on a control never starts the system's text selection, loupe, callout or menu
// (the owner, Dec 17: a long press on the Flow button ).
// One rule for every press-and-hold control and the menu it pops:
//   .hold-ctl    a control or the menu a hold opens: never selectable, no callout (styles.css).
//   .hold-press  content that also has a hold (the agent's name at the top, a notice): stays
//                selectable, but not while a press on it is down.
// While any press on either is down, body.hold-pressing makes the whole page unselectable, so the
// still-held finger cannot select text in the menu that just opened under it; a selection that
// appears then anyway is cleared. Replies, names, paths and errors stay selectable otherwise.

export const HOLD_SEL = ".hold-ctl, .hold-press";

const elOf = (t) => (t && t.nodeType === 1 ? t : t?.parentElement || null);
export const inHold = (t) => Boolean(elOf(t)?.closest?.(HOLD_SEL));

/** Clear any text selection (a hold's menu opens, the press may have started one behind it). */
export function clearSelection(win = globalThis) {
  try {
    const s = win.getSelection?.();
    if (s && s.rangeCount && !s.isCollapsed) s.removeAllRanges();
  } catch {}
}

/** Wire the page once: no selectstart / contextmenu on hold controls, nothing selected during a hold. */
export function installHoldSelect(doc = globalThis.document, win = globalThis) {
  if (!doc || doc.__holdSelect) return;
  doc.__holdSelect = true;
  const body = () => doc.body;
  let downs = 0;
  const release = () => {
    downs = 0;
    body()?.classList.remove("hold-pressing");
  };
  doc.addEventListener("pointerdown", (e) => {
    if (!inHold(e.target)) return;
    downs++;
    body()?.classList.add("hold-pressing");
  }, true);
  for (const ev of ["pointerup", "pointercancel"]) doc.addEventListener(ev, () => downs && setTimeout(release, 0), true);
  win.addEventListener?.("blur", release);
  // Bubble phase: a control's own contextmenu handler (the mic's right-click) still runs first.
  const block = (e) => (inHold(e.target) || body()?.classList.contains("hold-pressing")) && e.preventDefault();
  doc.addEventListener("selectstart", block);
  doc.addEventListener("contextmenu", (e) => inHold(e.target) && e.preventDefault());
  doc.addEventListener("selectionchange", () => body()?.classList.contains("hold-pressing") && clearSelection(win));
}
