// fbsnap.js: the automatic screenshot of a feedback note (step 2 of
// .agent/handoff/feedback-in-every-app-design-2026-12-12.md; the owner, Dec 12, to the thumbnail with
// Taken the moment he holds the agent's name, before the box draws.
//
// What it is: a copy of the app's own page as it looked (its elements and its styles), never a
// pixel grab, so no permission prompt anywhere and no phone build: the page clones itself, the same
// on the iPhone, the Mac page and a browser. Every input and text field is blanked (his typing is
// not in it), every [data-private] element is emptied and blacked out, scripts, frames and media
// are dropped, a scrolled list keeps only the rows that were in view. The saved file carries a
// Content-Security-Policy that loads nothing, so opening it in a browser runs nothing.
// The thumbnail in the box is the same copy drawn as an SVG picture (thumbSrc).
// Pure apart from the doc and win it is handed; never throws (null instead).

export const MAX_HTML = 1_500_000; // characters; bigger and the note goes without a screenshot
export const SKIP_IDS = ["feedbackBox"];
const DROP = "script, noscript, iframe, object, embed, audio, video, canvas, template, link, meta";
const CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:";

/** The page's own style rules as one text (sheets it cannot read are skipped). */
export function cssText(doc) {
  const out = [];
  for (const sheet of [...(doc?.styleSheets || [])]) {
    try {
      for (const r of [...(sheet.cssRules || [])]) out.push(r.cssText);
    } catch {}
  }
  return out.join("\n");
}

const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");

/** Text an XML picture can hold: characters XML 1.0 forbids (control characters, lone surrogates,
 *  U+FFFE/U+FFFF) removed. One of them anywhere and the whole SVG picture fails to load: on his
 *  iPhone (Dec 13, 9:36 AM) the mic card's data-words="|\x01\x01" (dictcard.js) broke the
 *  thumbnail, which showed only its words "Screenshot of this screen". */
export function xmlSafe(s) {
  return String(s).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

/** How far (px, usually negative) the rows kept from a scrolled list move in the copy, which does
 *  not scroll: in the copy the first kept row sits where the list's first row sat unscrolled
 *  (firstTop + scrollTop on screen), and it must sit where he saw it (keptTop). */
export function scrolledShift(firstTop, keptTop, scrollTop) {
  const d = Math.round(keptTop - firstTop - scrollTop);
  return Number.isFinite(d) ? d : 0;
}

/** The clone of doc.body as he saw it: {body (the clone), w, h}. */
export function cloneView(doc, win, { skipIds = SKIP_IDS } = {}) {
  const src = doc.body;
  const copy = src.cloneNode(true);
  const a = [...src.querySelectorAll("*")];
  const b = [...copy.querySelectorAll("*")];
  const gone = [];
  for (let i = 0; i < a.length && i < b.length; i++) {
    const o = a[i];
    const c = b[i];
    if (skipIds.includes(o.id) || c.matches?.(DROP)) {
      gone.push(c);
      continue;
    }
    if (o.hasAttribute?.("data-private")) {
      c.textContent = "";
      c.setAttribute("style", `${c.getAttribute("style") || ""};background:#000!important;color:#000!important`);
      continue;
    }
    const tag = o.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      if (c.hasAttribute("value")) c.setAttribute("value", "");
      if (tag === "TEXTAREA") c.textContent = "";
      c.removeAttribute("placeholder");
    }
    if (tag === "IMG") {
      const s = c.getAttribute("src") || "";
      if (!s.startsWith("data:")) c.removeAttribute("src");
      c.removeAttribute("srcset");
    }
    for (const at of [...(c.attributes || [])]) {
      if (/^on/i.test(at.name) || /^\s*javascript:/i.test(at.value)) c.removeAttribute(at.name);
    }
    // A scrolled list: only the rows that were in view, nothing scrolls in the copy. The rows kept
    // are moved up by what was scrolled past, so a row taller than the list (an approval card he
    // had scrolled down to its buttons, Dec 13) shows the part he saw, not its top.
    if (o.scrollTop > 0 && o.children?.length) {
      const box = o.getBoundingClientRect();
      const kids = [...o.children];
      const ck = [...c.children];
      const rects = kids.map((k) => k.getBoundingClientRect());
      const kept = [];
      kids.forEach((k, j) => {
        const r = rects[j];
        if (r.bottom <= box.top || r.top >= box.bottom) ck[j] && gone.push(ck[j]);
        else kept.push(j);
      });
      const dy = kept.length ? scrolledShift(rects[0].top, rects[kept[0]].top, o.scrollTop) : 0;
      if (dy) {
        for (const j of kept) {
          const pos = win?.getComputedStyle?.(kids[j])?.position || "static";
          if (ck[j] && (pos === "static" || pos === "relative")) {
            ck[j].setAttribute("style", `${ck[j].getAttribute("style") || ""};position:relative;top:${dy}px`);
          }
        }
      }
      c.setAttribute("style", `${c.getAttribute("style") || ""};overflow:hidden`);
    }
  }
  for (const g of gone) g.remove();
  return { body: copy, w: Math.round(win?.innerWidth || 390), h: Math.round(win?.innerHeight || 844) };
}

/** The screenshot: {html, w, h, at} (one file the agent opens in a browser), or null. */
export function snapshot(doc, win, { at = Date.now(), skipIds = SKIP_IDS, max = MAX_HTML } = {}) {
  try {
    const v = cloneView(doc, win, { skipIds });
    const root = doc.documentElement;
    const css = cssText(doc).replace(/<\/style/gi, "<\\/style");
    const html = `<!doctype html><html class="${esc(root.className || "")}" style="${esc(root.getAttribute("style") || "")}"><head><meta charset="utf-8">`
      + `<meta http-equiv="Content-Security-Policy" content="${CSP}"><meta name="viewport" content="width=${v.w}">`
      + `<title>Feedback screenshot</title><style>${css}</style><style>html,body{width:${v.w}px;height:${v.h}px;overflow:hidden}</style></head>`
      + v.body.outerHTML + "</html>";
    if (html.length > max) return null;
    return { html, w: v.w, h: v.h, at, body: v.body, css };
  } catch {
    return null;
  }
}

/** Style rules for inside the thumbnail: :root and html rules move to the copy's own root. */
export function thumbCss(css) {
  return String(css || "")
    .replace(/:root\b/g, ".fbsnap-root")
    .replace(/(^|[\s,}>])html(?=[\s,{.:[>])/g, "$1.fbsnap-root");
}

/** The thumbnail picture of a snapshot: a data: URL of an SVG holding the copy, or "". */
export function thumbSrc(snap, { serializer = globalThis.XMLSerializer, rootClass = "", rootStyle = "" } = {}) {
  try {
    if (!snap?.body || !serializer) return "";
    const body = xmlSafe(new serializer().serializeToString(snap.body));
    const css = xmlSafe(thumbCss(snap.css)).replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${snap.w}" height="${snap.h}" viewBox="0 0 ${snap.w} ${snap.h}">`
      + `<foreignObject x="0" y="0" width="${snap.w}" height="${snap.h}">`
      + `<div xmlns="http://www.w3.org/1999/xhtml" class="fbsnap-root ${esc(xmlSafe(rootClass))}" style="${esc(xmlSafe(rootStyle))};width:${snap.w}px;height:${snap.h}px;overflow:hidden">`
      + `<style>${css}</style>${body}</div></foreignObject></svg>`;
    return "data:image/svg+xml;charset=utf-8," + encodeURIComponent(svg);
  } catch {
    return "";
  }
}

/** What goes in the note's body: {html, w, h, at} without the live parts, or null. */
export function payloadOf(snap) {
  return snap && typeof snap.html === "string" ? { html: snap.html, w: snap.w, h: snap.h, at: snap.at } : null;
}
