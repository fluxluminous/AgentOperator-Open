// links.js: tappable links in message bubbles. Markdown links [text](url) and bare http(s)
// or mailto URLs become <a> elements built with createElement/textContent (never innerHTML).
// Only http, https and mailto are ever linked; anything else (javascript:, data:, file:,
// relative paths) stays plain text. Code (inline or fenced) is never linkified: markdown.js
// matches code spans before links.
//
// Opening (app.js calls openExternal from the tap): the link must leave the app's own web view.
//   - iOS shell: Capacitor.Plugins.AppControl.openURL hands it to the system (Safari). Without
//     that plugin the plain target=_blank tap still works: Capacitor's createWebViewWith sends
//     every new-window request to UIApplication.open.
//   - Tauri desktop app: a new-window request opens nothing (no on_new_window handler), so it
//     uses fvNative.openExternal (shell 0.1.0 built after 2026-11-11: the open_external command,
//     which checks the URL again and hands it to /usr/bin/open -u). An older shell has no
//     openExternal, and a shell that answers false (refused or failed) gets onFail: both copy.
//   - desktop browsers: the default target=_blank, rel=noopener noreferrer (a new tab).

import { siteName } from "./speechnoise.js";

/** A markdown link: [label](url "optional title"); one level of parentheses inside the url. */
export const MD_LINK_SRC = String.raw`\[([^\[\]\n]+)\]\(\s*<?((?:[^()\s<>]|\([^()\s<>]*\))+)>?(?:\s+"[^"\n]*")?\s*\)`;
/** A bare URL (trailing punctuation is trimmed afterwards by trimUrl). */
export const BARE_URL_SRC = String.raw`(?<![\w/@.\-])(?:https?:\/\/|mailto:)[^\s<>"'\x60]+`;
/** What is SHOWN as a link: a bare URL, or an address starting "www." with a dotted host
 *  ("www.amazon.com/dp/1"; opened as https). Never a bare word, a path or a bare domain.
 *  Display only: speech keeps BARE_URL_SRC (speakLinks), so what is said does not change
 *  (speechnoise.js already says "link to amazon.com" for a www address). Links, Dec 8 2026. */
export const SHOWN_URL_SRC = String.raw`(?<![\w/@.\-])(?:(?:https?:\/\/|mailto:)[^\s<>"'\x60]+|www\.[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+(?:[/?#:][^\s<>"'\x60]*)?)`;

const LINK_RE = () => new RegExp(`${MD_LINK_SRC}|(${BARE_URL_SRC})`, "gi"); // speech (speakLinks)
const SHOWN_RE = () => new RegExp(`${MD_LINK_SRC}|(${SHOWN_URL_SRC})`, "gi"); // what is drawn (linkify)
// Bare URLs only, as group 3 (same group numbers as LINK_RE): keeps the text exactly as it is.
const BARE_RE = () => new RegExp(`(?!)()()|(${SHOWN_URL_SRC})`, "gi");

const CLOSERS = { ")": "(", "]": "[", "}": "{" };
const count = (s, ch) => s.split(ch).length - 1;

/** Drop what ends a sentence, not the URL: trailing punctuation, quotes, markdown emphasis,
 *  and closing brackets that have no opening partner inside the URL. */
export function trimUrl(raw) {
  let s = String(raw || "");
  for (;;) {
    const c = s[s.length - 1];
    if (!c) return s;
    if (/[.,;:!?'"*_~>’”]/.test(c)) {
      s = s.slice(0, -1);
      continue;
    }
    if (CLOSERS[c] && count(s, c) > count(s, CLOSERS[c])) {
      s = s.slice(0, -1);
      continue;
    }
    return s;
  }
}

/** The href to put on a link, or null when the URL must not be linked (bad scheme, no host). */
export function safeHref(raw) {
  const s = String(raw || "").trim();
  if (!s || /[\s\u0000-\u001f\u007f]/.test(s)) return null;
  if (!/^(https?:\/\/|mailto:)/i.test(s)) return null;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol === "mailto:") return u.pathname && /@/.test(u.pathname) ? u.href : null;
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  if (!u.hostname) return null;
  return u.href;
}

/** An <a> that opens outside the app. The label is set as text, never parsed. */
export function makeLink(doc, href, label) {
  const a = doc.createElement("a");
  a.className = "msg-link";
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.draggable = false; // a mouse drag selects its text like the rest of the bubble (never drops the URL into the app)
  if (label != null) a.textContent = label;
  return a;
}

/**
 * One link match in a combined regex: groups[off] is a markdown label, groups[off + 1] its url,
 * groups[off + 2] a bare URL. Returns { end, href, label, text } where end is how much of the
 * match was used (a bare URL gives back its trailing punctuation) and href is null when the
 * thing must stay plain text.
 */
export function linkFromMatch(m, off = 1) {
  if (m[off] != null) {
    const href = safeHref(m[off + 1]);
    return { end: m.index + m[0].length, href, label: m[off], text: m[0], url: m[off + 1] };
  }
  const url = trimUrl(m[off + 2]);
  const href = /^www\./i.test(url) ? safeHref(`https://${url}`) : safeHref(url); // "www.x.com" opens as https
  return { end: m.index + url.length, href, label: url, text: url, url };
}

/** The address as a reader compares it: no scheme, no "www.", no trailing slash, any case. */
const bareAddr = (s) => String(s || "").trim().replace(/^<|>$/g, "").replace(/^(?:https?:\/\/|mailto:)/i, "").replace(/^www\./i, "").replace(/\/+$/, "").toLowerCase();

/**
 * A markdown link never hides where it goes: when its label is not its own address, the address
 * (as written in the reply) follows the label inside the link, " (https://...)". A label that IS
 * the address ("[example.com](https://example.com)") shows once. Returns a.
 */
export function showDest(doc, a, label, url) {
  if (!url || bareAddr(label) === bareAddr(url)) return a;
  const d = doc.createElement("span");
  d.className = "msg-link-dest";
  d.textContent = ` (${String(url).trim().replace(/^<|>$/g, "")})`;
  a.append(d);
  return a;
}

/** Append text to parent with its links as <a> elements (plain text bubbles: the owner's own).
 *  bareOnly: only bare URLs, so the visible text is exactly `text` (the replay sentence spans,
 *  whose character offsets must match the message text). */
export function linkify(parent, text, doc = globalThis.document, { bareOnly = false } = {}) {
  const s = String(text ?? "");
  const re = bareOnly ? BARE_RE() : SHOWN_RE();
  let pos = 0;
  let m;
  while ((m = re.exec(s))) {
    const l = linkFromMatch(m, 1);
    if (l.end <= m.index) continue;
    if (m.index > pos) parent.append(doc.createTextNode(s.slice(pos, m.index)));
    const md = m[1] != null;
    parent.append(l.href ? (md ? showDest(doc, makeLink(doc, l.href, l.label), l.label, l.url) : makeLink(doc, l.href, l.label)) : doc.createTextNode(l.text));
    pos = l.end;
    re.lastIndex = l.end;
  }
  if (pos < s.length) parent.append(doc.createTextNode(s.slice(pos)));
  return parent;
}

/** Is there anything that might become a link? (cheap; rendering decides for real) */
export function hasLink(text) {
  return /(?:https?:\/\/|mailto:)\S|\]\(\s*<?(?:https?:|mailto:)|(?<![\w/@.\-])www\.[a-z0-9-]+\.[a-z0-9]/i.test(String(text || ""));
}

/** "link to amazon.com" for a URL ("link to asana.com" for app.asana.com/1/2666...); the address for a mailto. */
export function spokenLink(raw) {
  const href = safeHref(trimUrl(raw));
  if (!href) return "link";
  const u = new URL(href);
  if (u.protocol === "mailto:") return `email link to ${decodeURIComponent(u.pathname)}`;
  return `link to ${siteName(u.hostname)}`; // the site, never the path (speechnoise.js)
}

/** Text for speech: a markdown link says its label, a bare URL "link to host". */
export function speakLinks(text) {
  const s = String(text ?? "");
  const re = LINK_RE();
  let out = "";
  let pos = 0;
  let m;
  while ((m = re.exec(s))) {
    const l = linkFromMatch(m, 1);
    if (l.end <= m.index) continue;
    out += s.slice(pos, m.index) + (m[1] != null ? m[1] : spokenLink(l.text));
    pos = l.end;
    re.lastIndex = l.end;
  }
  return out + s.slice(pos);
}

/**
 * Open href outside the app, synchronously from the tap. Returns how:
 *   "native"   fvNative.openExternal (a shell that provides it)
 *   "ios"      Capacitor AppControl.openURL (system browser)
 *   "copy"     a shell that cannot open it (a Mac app built before open_external): the caller copies it
 *   "default"  let the anchor's own target=_blank do it (browsers; iOS without AppControl)
 *   false      not a URL we open
 * onFail(url): called later when the shell's opener answers false (it could not open it).
 */
export function openExternal(href, w = globalThis, onFail = null) {
  const url = safeHref(href);
  if (!url) return false;
  const nat = w.fvNative;
  if (typeof nat?.openExternal === "function") {
    try {
      const r = nat.openExternal(url);
      r?.then?.((ok) => ok === false && onFail?.(url), () => onFail?.(url));
      return "native";
    } catch {}
  }
  const cap = w.Capacitor;
  const AC = cap?.Plugins?.AppControl;
  if (typeof AC?.openURL === "function" && (cap.isPluginAvailable?.("AppControl") ?? true)) {
    try {
      const p = AC.openURL({ url });
      p?.catch?.(() => {});
      return "ios";
    } catch {}
  }
  if (nat?.platform === "macos") return "copy";
  return "default";
}
