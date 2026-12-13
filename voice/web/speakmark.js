// speakmark.js: light up a sentence of a rendered reply without changing its structure.
// The spoken sentence is a DOM Range that may cross element edges: a bold word, the cells and
// rows of a table, list items. Range.extractContents across such edges clones the partly
// covered elements, so unwrapping the <mark> later left split cells and extra empty ones behind
// (the owner, 2026-11-24: swiping through a reply with a table [the owner's words, omitted]). Here only
// text, and inline elements wholly inside the range, are wrapped, in one <mark> per run of
// siblings; blocks (a cell, a row, a list item, a code block) are entered, never wrapped or
// cut. A sentence inside one paragraph is one <mark>, as before; one across cells is a <mark>
// in each cell. unmarkAll puts every node back where it was.

const INLINE = new Set(["A", "ABBR", "B", "BDI", "BDO", "BR", "CITE", "CODE", "DEL", "DFN", "EM", "I", "INS", "KBD",
  "MARK", "Q", "S", "SAMP", "SMALL", "SPAN", "STRONG", "SUB", "SUP", "TIME", "U", "VAR", "WBR"]);
// Whitespace between these is layout, not text: a <mark> there would make an anonymous table cell.
const NO_TEXT = new Set(["TABLE", "THEAD", "TBODY", "TFOOT", "TR", "UL", "OL", "DL", "COLGROUP"]);

const inlineOnly = (el) => INLINE.has(el.tagName) && [...el.querySelectorAll("*")].every((d) => INLINE.has(d.tagName));

/** Wrap the text of `range` in <mark class="speaking"> elements, cutting only text nodes.
 *  `skip(node)`: a subtree to leave alone (labels, buttons). Returns the marks in page order. */
export function markRange(range, doc = document, skip = () => false) {
  let { startContainer: sc, startOffset: so, endContainer: ec, endOffset: eo } = range;
  const cut = new Set(); // parents of the text cut here, joined again by unmarkAll
  // Cut the end text node first, then the start one, so the range's ends fall between nodes.
  if (ec.nodeType === 3 && eo > 0 && eo < ec.length) (ec.splitText(eo), cut.add(ec.parentNode));
  if (sc.nodeType === 3 && so > 0 && so < sc.length) {
    cut.add(sc.parentNode);
    const rest = sc.splitText(so);
    if (ec === sc) (ec = rest), (eo -= so);
    sc = rest;
    so = 0;
  }
  // The ends between nodes: a text node wholly inside must count as inside.
  const r = doc.createRange();
  if (sc.nodeType === 3 && so === 0) r.setStartBefore(sc);
  else if (sc.nodeType === 3 && so === sc.length) r.setStartAfter(sc);
  else r.setStart(sc, so);
  if (ec.nodeType === 3 && eo === ec.length) r.setEndAfter(ec);
  else if (ec.nodeType === 3 && eo === 0) r.setEndBefore(ec);
  else r.setEnd(ec, eo);
  const at = (n) => Array.prototype.indexOf.call(n.parentNode.childNodes, n);
  const inside = (n) => r.comparePoint(n.parentNode, at(n)) === 0 && r.comparePoint(n.parentNode, at(n) + 1) === 0;
  const wrappable = (n) => {
    if (n.nodeType === 3) return n.length > 0 && (/\S/.test(n.data) || !NO_TEXT.has(n.parentNode.tagName));
    return n.nodeType === 1 && inlineOnly(n) && !skip(n);
  };
  const runs = [];
  const walk = (node) => {
    let run = null;
    for (const c of [...node.childNodes]) {
      if (!r.intersectsNode(c) || (c.nodeType === 1 && skip(c))) {
        run = null;
        continue;
      }
      if (inside(c) && wrappable(c)) {
        if (!run) runs.push((run = []));
        run.push(c);
        continue;
      }
      run = null;
      if (c.nodeType === 1) walk(c);
    }
  };
  let top = r.commonAncestorContainer;
  if (top.nodeType !== 1) top = top.parentNode;
  walk(top);
  const marks = [];
  for (const run of runs) {
    if (!run.some((n) => n.nodeType !== 3 || /\S/.test(n.data))) continue; // only spaces
    const mark = doc.createElement("mark");
    mark.className = "speaking";
    run[0].before(mark);
    mark.append(...run);
    marks.push(mark);
  }
  marks.cut = [...cut];
  return marks;
}

/** Take the marks out: their children go back where they were, cut text joined again. */
export function unmarkAll(marks) {
  const parents = new Set(marks?.cut || []);
  for (const m of marks || []) {
    if (!m.isConnected || !m.parentNode) continue;
    parents.add(m.parentNode);
    m.replaceWith(...m.childNodes);
  }
  for (const p of parents) if (p.isConnected) p.normalize();
}

/** The box around every connected mark (null when none is laid out). */
export function marksRect(marks) {
  let box = null;
  for (const m of marks || []) {
    if (!m.isConnected) continue;
    const r = m.getBoundingClientRect();
    if (!r.width && !r.height) continue;
    box = box
      ? { top: Math.min(box.top, r.top), bottom: Math.max(box.bottom, r.bottom), left: Math.min(box.left, r.left), right: Math.max(box.right, r.right) }
      : { top: r.top, bottom: r.bottom, left: r.left, right: r.right };
  }
  if (box) Object.assign(box, { width: box.right - box.left, height: box.bottom - box.top });
  return box;
}
