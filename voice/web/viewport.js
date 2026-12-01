// The on-screen keyboard on a phone (I10). In the iOS shell (and Safari) the keyboard shrinks
// only the visual viewport and scrolls the page up under it: the header and the conversation
// slide off the top and a blank band is left. Instead the page is sized to the visual viewport
// while the keyboard is up: the header stays, the transcript shrinks (keeping the latest message
// in view if it was) and the text field sits right on the keyboard. A desktop window never has
// a gap between its layout and visual viewports, so nothing changes there.

/** A gap smaller than this is browser chrome (a URL bar), not a keyboard. */
export const KB_MIN_PX = 120;

/** How much of the window the keyboard covers (0 when it is down, or when pinch zoom explains
 * the gap). */
export function keyboardGap(innerH, vvH, scale = 1) {
  if (!(innerH > 0) || !(vvH > 0) || Math.abs((scale || 1) - 1) > 0.01) return 0;
  const gap = innerH - vvH;
  return gap >= KB_MIN_PX ? Math.round(gap) : 0;
}

/** Keep the page fitted to the visual viewport. Sets `kb-open` and `--app-h` on <html> while a
 * keyboard is up, then calls onFit (where the transcript should be is the app's decision).
 * Returns a function that refits now (and is what the events call). */
export function fitToKeyboard({ win = window, doc = document, transcript = null, onFit = null } = {}) {
  const vv = win.visualViewport;
  if (!vv) return () => {};
  const root = doc.documentElement;
  const atBottom = () => !transcript || transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 80;
  // A field in a sheet or an approval card: those are fixed layers that iOS scrolls into view
  // on its own; leave the page where iOS put it.
  const inLayer = () => !!doc.activeElement?.closest?.(".sheet, .ctl-sheet, .appr-layer");
  let open = false;
  let height = 0;
  const fit = () => {
    // WKWebView shrinks innerHeight with the keyboard too; the root's clientHeight (the
    // layout viewport) keeps the full height in Safari, the shell and Chrome alike.
    const gap = keyboardGap(Math.max(win.innerHeight, root.clientHeight), vv.height, vv.scale);
    const h = Math.round(vv.height);
    if (!gap && !open) return;
    const keep = atBottom();
    if (gap) {
      if (!open || h !== height) {
        root.style.setProperty("--app-h", `${h}px`);
        root.classList.add("kb-open");
        open = true;
        height = h;
      }
      if (!inLayer() && (win.scrollY || vv.offsetTop)) win.scrollTo(0, 0);
    } else {
      root.classList.remove("kb-open");
      root.style.removeProperty("--app-h");
      open = false;
      height = 0;
      if (win.scrollY) win.scrollTo(0, 0);
    }
    // The app's view arbiter decides where the transcript goes (viewfollow.js); alone, the
    // latest message stays in view if it was.
    if (onFit) onFit();
    else if (keep && transcript) transcript.scrollTop = transcript.scrollHeight;
  };
  vv.addEventListener("resize", fit);
  vv.addEventListener("scroll", fit);
  return fit;
}
