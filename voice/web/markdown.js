// markdown.js: a small safe markdown renderer for reply bubbles. It builds DOM with
// createElement/textContent only (never innerHTML), so nothing in a reply can inject markup.
// Supports: paragraphs, headings, **bold**, *italic*, `inline code`, fenced code blocks,
// bullet and numbered lists, tables, blockquotes, [links](https://...) and bare URLs
// (links.js; never inside code). Speech always reads the plain text. A fenced block tagged
// `copy` (copyblock.js) is a copy card: its text as written, in the reading font, wrapped.
import { MD_LINK_SRC, SHOWN_URL_SRC, linkFromMatch, makeLink, showDest, hasLink } from "./links.js";
import { isCopyFence } from "./copyblock.js";

// Groups: 1 inline code, 2-3 markdown link (label, url), 4 bare URL, 5 bold, 6 italic.
const INLINE_RE = new RegExp(
  String.raw`(\x60[^\x60\n]+\x60)|${MD_LINK_SRC}|(${SHOWN_URL_SRC})|(\*\*[^*\n]+?\*\*|__[^_\n]+?__)|(\*[^*\s][^*\n]*?\*|(?<![A-Za-z0-9])_[^_\s][^_\n]*?_(?![A-Za-z0-9]))`,
  "g",
);

function inline(parent, text, doc, links = true) {
  const re = new RegExp(INLINE_RE.source, "g");
  let pos = 0;
  let m;
  while ((m = re.exec(text))) {
    let el;
    let end = m.index + m[0].length;
    if (m[2] != null || m[4] != null) {
      const l = linkFromMatch(m, 2);
      end = l.end;
      if (!links || !l.href || end <= m.index) {
        // not a link here: keep the characters as they are, carry on after them
        if (m.index > pos) parent.append(doc.createTextNode(text.slice(pos, m.index)));
        parent.append(doc.createTextNode(text.slice(m.index, Math.max(end, m.index + 1))));
        pos = re.lastIndex = Math.max(end, m.index + 1);
        continue;
      }
      el = makeLink(doc, l.href, m[2] != null ? null : l.label);
      if (m[2] != null) {
        inline(el, m[2], doc, false);
        showDest(doc, el, m[2], l.url); // a link never hides its address (links.js)
      }
    } else if (m[1]) {
      el = doc.createElement("code");
      el.textContent = m[0].slice(1, -1);
    } else if (m[5]) {
      el = doc.createElement("strong");
      inline(el, m[0].slice(2, -2), doc, links);
    } else {
      el = doc.createElement("em");
      inline(el, m[0].slice(1, -1), doc, links);
    }
    if (m.index > pos) parent.append(doc.createTextNode(text.slice(pos, m.index)));
    parent.append(el);
    pos = re.lastIndex = end;
  }
  if (pos < text.length) parent.append(doc.createTextNode(text.slice(pos)));
}

const splitRow = (line) => line.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
const isSep = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line) && line.includes("-");

/** Render `text` to a <div class="md-body">. */
export function renderMarkdown(text, doc = document) {
  const root = doc.createElement("div");
  root.className = "md-body";
  const lines = String(text || "").replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  const para = [];
  const flush = () => {
    if (!para.length) return;
    const p = doc.createElement("p");
    inline(p, para.join("\n"), doc);
    root.append(p);
    para.length = 0;
  };
  while (i < lines.length) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      flush();
      const copy = isCopyFence(line);
      const buf = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
      i++;
      if (copy) {
        // Text to hear and copy: shown as written (no markdown read into it, so the copy is
        // exactly what he sees); copycode.js adds its Copy button.
        const card = doc.createElement("div");
        card.className = "md-copy";
        card.textContent = buf.join("\n");
        root.append(card);
        continue;
      }
      const pre = doc.createElement("pre");
      const code = doc.createElement("code");
      code.textContent = buf.join("\n");
      pre.append(code);
      root.append(pre);
      continue;
    }
    if (line.includes("|") && i + 1 < lines.length && isSep(lines[i + 1]) && splitRow(line).length >= 2) {
      flush();
      const head = splitRow(line);
      i += 2;
      const table = doc.createElement("table");
      const thead = doc.createElement("thead");
      const hr = doc.createElement("tr");
      for (const c of head) {
        const th = doc.createElement("th");
        inline(th, c, doc);
        hr.append(th);
      }
      thead.append(hr);
      table.append(thead);
      const tbody = doc.createElement("tbody");
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) {
        const tr = doc.createElement("tr");
        const cells = splitRow(lines[i++]);
        for (let k = 0; k < head.length; k++) {
          const td = doc.createElement("td");
          inline(td, cells[k] || "", doc);
          tr.append(td);
        }
        tbody.append(tr);
      }
      table.append(tbody);
      const wrap = doc.createElement("div");
      wrap.className = "md-table";
      wrap.append(table);
      root.append(wrap);
      continue;
    }
    let m;
    if ((m = line.match(/^\s{0,3}(#{1,6})\s+(.*)$/))) {
      flush();
      const h = doc.createElement("p");
      h.className = "md-h";
      const s = doc.createElement("strong");
      inline(s, m[2], doc);
      h.append(s);
      root.append(h);
      i++;
      continue;
    }
    if (/^\s*([-*+]|\d+[.)])\s+/.test(line)) {
      flush();
      const ordered = /^\s*\d+[.)]\s+/.test(line);
      const list = doc.createElement(ordered ? "ol" : "ul");
      const first = line.match(/^\s*(\d+)[.)]/);
      if (ordered && first && first[1] !== "1") list.start = Number(first[1]);
      while (i < lines.length && (m = lines[i].match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/)) && /^\s*\d/.test(lines[i]) === ordered) {
        const li = doc.createElement("li");
        inline(li, m[1], doc);
        i++;
        // indented continuation lines belong to the item
        while (i < lines.length && /^\s{2,}\S/.test(lines[i]) && !/^\s*([-*+]|\d+[.)])\s+/.test(lines[i])) {
          li.append(doc.createTextNode(" "));
          inline(li, lines[i++].trim(), doc);
        }
        list.append(li);
      }
      root.append(list);
      continue;
    }
    if (/^\s*>\s?/.test(line)) {
      flush();
      const buf = [];
      while (i < lines.length && /^\s*>\s?/.test(lines[i])) buf.push(lines[i++].replace(/^\s*>\s?/, ""));
      const q = doc.createElement("blockquote");
      inline(q, buf.join("\n"), doc);
      root.append(q);
      continue;
    }
    if (!line.trim()) {
      flush();
      i++;
      continue;
    }
    para.push(line);
    i++;
  }
  flush();
  return root;
}

/** Does the text have any markdown worth rendering (else leave the plain text node). */
export function hasMarkdown(text) {
  return /(\*\*|`|^\s*([-*+]|\d+[.)])\s+|^\s*#{1,6}\s|^\s*>|\|\s*:?-{2,})/m.test(String(text || "")) || hasLink(text);
}
