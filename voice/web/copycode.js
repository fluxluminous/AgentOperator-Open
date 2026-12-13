// copycode.js: copy terminal commands out of reply bubbles. Every fenced code block gets a
// small copy button (top right); app.js makes a short tap on inline code copy it too. Every
// blockquote (a text for him to copy) gets the same button, copying the quote's
// plain text. A copy card (a fenced block tagged `copy`) gets it too, copying its text as
// written. Every message (his and the bot's) has a copy icon beside its time that copies
// the whole message.
// Copies only on an explicit tap. On the phone, Universal Clipboard carries it to the Mac.
//
// Clipboard paths, in order:
//   1. navigator.clipboard.writeText: needs a secure context and a user gesture. The iOS shell
//      (Capacitor WKWebView) loads the bridge over https, desktop browsers too, so this is the
//      normal path. Called synchronously inside the tap handler.
//   2. a hidden readonly textarea plus document.execCommand("copy"): for a page without the
//      async API (plain http, older WebKit) or when writeText is refused.
//   3. a native Capacitor "Clipboard" plugin, only if the shell ever registers one (it does
//      not today).

const COPY_ICON =
  '<svg class="i-copy" viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/></svg>' +
  '<svg class="i-done" viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';

/** The text a copy puts on the clipboard: exactly the block, minus blank edges and trailing whitespace. */
export function codeText(raw) {
  return String(raw ?? "").replace(/\r\n?/g, "\n").replace(/^(?:[ \t]*\n)+/, "").replace(/\s+$/, "");
}

/** A blockquote's plain text: no ">" markers (the renderer already dropped them), links as
 *  their text, line breaks kept, paragraphs one blank line apart, no trailing spaces. */
/** A quote's words as he wrote them: a link's label, not the address shown after it (links.js
 *  showDest adds " (https://...)" so a link never hides where it goes; a copied draft keeps the
 *  label only, as before). */
export function shownWords(node) {
  const c = node.cloneNode(true);
  for (const d of c.querySelectorAll(".msg-link-dest")) d.remove();
  return c.textContent;
}

export function quoteText(raw) {
  return String(raw ?? "").replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").replace(/\n{3,}/g, "\n\n").trim();
}

/** Copy through a hidden textarea and execCommand. Synchronous, so it keeps the tap's user gesture. */
export function execCopy(text, doc = globalThis.document) {
  if (!doc?.body || typeof doc.execCommand !== "function") return false;
  const active = doc.activeElement;
  const sel = doc.getSelection?.();
  const ranges = [];
  for (let i = 0; sel && i < sel.rangeCount; i++) ranges.push(sel.getRangeAt(i));
  const ta = doc.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", ""); // no keyboard on iOS
  ta.setAttribute("aria-hidden", "true");
  ta.setAttribute("tabindex", "-1");
  ta.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;padding:0;border:0;opacity:0;font-size:16px;pointer-events:none;";
  doc.body.appendChild(ta);
  let ok = false;
  try {
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, text.length); // iOS ignores select() on a readonly field
    ok = doc.execCommand("copy") === true;
  } catch {
    ok = false;
  }
  ta.remove();
  try {
    if (active && active !== doc.body && typeof active.focus === "function") active.focus({ preventScroll: true });
    if (sel && ranges.length) {
      sel.removeAllRanges();
      for (const r of ranges) sel.addRange(r);
    }
  } catch {}
  return ok;
}

/**
 * Put text on the clipboard. Call it straight from the tap handler (no await before it).
 * Resolves to the path that worked ("clipboard", "execCommand", "native") or false.
 */
export async function copyText(text, w = globalThis) {
  const nav = w.navigator;
  if (typeof nav?.clipboard?.writeText === "function" && w.isSecureContext !== false) {
    try {
      await nav.clipboard.writeText(text);
      return "clipboard";
    } catch {}
  }
  if (execCopy(text, w.document)) return "execCommand";
  try {
    const cap = w.Capacitor;
    if (cap?.isPluginAvailable?.("Clipboard") && cap.Plugins?.Clipboard?.write) {
      await cap.Plugins.Clipboard.write({ string: text });
      return "native";
    }
  } catch {}
  return false;
}

/** Is el (or its ancestor) an inline code span of a rendered reply (not inside a fenced block)? */
export function inlineCodeAt(target) {
  const el = target?.closest?.("code");
  if (!el || el.closest("pre, a") || !el.closest(".md-body")) return null; // code in a link label: the link wins
  return el;
}

/** A button that keeps its presses to itself: never a message tap, long-press read or scrub. */
function quietButton(doc, className, label, onClick) {
  const b = doc.createElement("button");
  b.type = "button";
  b.className = className;
  b.setAttribute("aria-label", label);
  b.title = "Copy";
  b.innerHTML = COPY_ICON;
  for (const ev of ["pointerdown", "pointerup", "pointercancel"]) b.addEventListener(ev, (e) => e.stopPropagation());
  b.addEventListener("contextmenu", (e) => (e.preventDefault(), e.stopPropagation()));
  b.addEventListener("click", (e) => {
    e.preventDefault();
    e.stopPropagation();
    onClick(b);
  });
  return b;
}

/** The whole message as written: line endings normalized, blank edges gone. */
export function messageText(raw) {
  return String(raw ?? "").replace(/\r\n?/g, "\n").trim();
}

/**
 * The small copy icon beside a bubble's time. getText() is read at tap time, so it is the
 * whole message as it stands then (its plain text, not the rendered HTML).
 */
export function messageCopyButton(getText, onCopy, doc = globalThis.document) {
  return quietButton(doc, "msg-copy", "Copy message", (b) => onCopy(messageText(getText()), b));
}

/**
 * Give every fenced block, copy card and blockquote in a rendered reply (renderMarkdown's .md-body)
 * a copy button. A quote's button is the code block's (same look, same strip at the top right).
 * The button keeps its pointer events to itself: never a message tap (read, stop a replay),
 * a long-press read-from-here or a scrub. onCopy(text, button) does the copy and the feedback.
 */
export function addCopyButtons(root, onCopy, doc = globalThis.document) {
  for (const pre of root.querySelectorAll("pre")) {
    if (pre.parentElement?.classList.contains("code-wrap")) continue;
    const wrap = doc.createElement("div");
    wrap.className = "code-wrap";
    pre.replaceWith(wrap);
    wrap.append(pre);
    wrap.append(quietButton(doc, "code-copy", "Copy code", (b) => onCopy(codeText(pre.textContent), b)));
  }
  // A copy card (a fenced block tagged `copy`, copyblock.js): the same button, copying the
  // block's text exactly (no fence, no trailing newline).
  for (const card of root.querySelectorAll(".md-copy")) {
    if (card.parentElement?.classList.contains("code-wrap")) continue;
    const wrap = doc.createElement("div");
    wrap.className = "code-wrap copy-wrap";
    card.replaceWith(wrap);
    wrap.append(card);
    wrap.append(quietButton(doc, "code-copy", "Copy text", (b) => onCopy(codeText(card.textContent), b)));
  }
  for (const q of root.querySelectorAll("blockquote")) {
    if (q.parentElement?.classList.contains("quote-wrap")) continue;
    const wrap = doc.createElement("div");
    wrap.className = "quote-wrap";
    q.replaceWith(wrap);
    wrap.append(q);
    wrap.append(quietButton(doc, "code-copy quote-copy", "Copy quote", (b) => onCopy(quoteText(shownWords(q)), b)));
  }
  return root;
}
