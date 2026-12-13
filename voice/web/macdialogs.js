// macdialogs.js: a macOS system dialog waiting on a Mac, as a card in the approvals strip
// ("1 needs you"). Bridge side: bridge/app/macdialogs.py; the looks: fleet/macdialogs.py.
// Stage 1 (the owner, 2026-12-07): shown and explained here, answered at the Mac. Stage 2 (Dec 9,
// [the owner's words, omitted]): the dialog's own buttons on the card; his tap
// makes Fleet Helper press exactly that button on that Mac (approvals.js pressMac). Password
// dialogs stay show only. An agent's plain description and the stalled call the dialog was
// seen under fill in when they arrive; the card never waits for them.
//
// Every word on the card comes from the record, which the fleet filled in from
// fleet/macdialog-cards.json (badge, title, plain-words sections, where to answer, the labels)
// or which an agent wrote (the description), plus the Mac's own words and button names. This
// file adds no wording of its own beyond the strip's existing "Not now". The card goes by itself
// when the dialog is answered (one press rule: no "Done" card to close). Settings
// "macDialogCards" (the cards) and "macDialogPress" (the buttons).

/** The card's content from a bridge record, or null when it cannot be shown. Pure. */
export function macCardModel(rec) {
  if (!rec?.id || !rec.card) return null;
  const c = rec.card;
  const words = (rec.words || []).map((t) => String(t || "").trim()).filter(Boolean);
  const buttons = (rec.buttons || []).map((t) => String(t || "").trim()).filter(Boolean);
  const d = rec.description && typeof rec.description === "object" ? rec.description : null;
  const pressable = Boolean(rec.pressable) && buttons.length > 0 && !rec.password_field && !rec.press_failed;
  return {
    id: rec.id,
    badge: String(c.badge || rec.machine || ""),
    title: String(c.title || ""),
    sections: (c.sections || []).filter((s) => s && s.text).map((s) => ({ label: String(s.label || ""), text: String(s.text) })),
    // Where to answer: the press hint when the phone can press it, else the Mac's own line.
    atMac: String((pressable && c.press_hint) || c.at_mac || ""),
    say: String(c.say || ""),
    words,
    buttons,
    wordsLabel: String(c.words_label || ""),
    buttonsLabel: String(c.buttons_label || ""),
    seenWhile: String(rec.seen_while || ""),
    meaning: d ? String(d.meaning || "").trim() : "",
    why: d ? String(d.why || "").trim() : "",
    meaningLabel: String(c.meaning_label || ""),
    whyLabel: String(c.why_label || ""),
    pressable,
    pressFailed: String(rec.press_failed || ""),
  };
}

function labelled(el, label, text) {
  const p = el("p", "appr-q appr-mac-line");
  if (label) p.append(el("strong", "", `${label}: `));
  p.append(document.createTextNode(text));
  return p;
}

/** (Re)fill the card's agent-written part: the description and the call it was seen under. */
export function fillMacAbout(node, m, el) {
  const box = node.querySelector(".appr-mac-about");
  if (!box) return;
  box.textContent = "";
  if (m.meaning) box.append(labelled(el, m.meaningLabel, m.meaning));
  if (m.why) box.append(labelled(el, m.whyLabel, m.why));
  if (m.seenWhile) box.append(el("p", "appr-meta appr-mac-seen", m.seenWhile));
  box.hidden = !(m.meaning || m.why || m.seenWhile);
  const where = node.querySelector(".appr-mac-where");
  if (where) where.textContent = m.atMac;
}

/** A card node in the strip's own classes (appr-card), with an empty .appr-actions box for the
 *  strip's buttons. el(tag, cls, text) is the strip's element maker. */
export function macCardNode(m, el) {
  const node = el("section", "appr-card appr-mac");
  node.dataset.id = m.id;
  node.dataset.kind = "mac_dialog";
  const head = el("div", "appr-head");
  head.append(el("span", "appr-badge", m.badge), el("span", "appr-left", ""));
  node.append(head, el("h3", "appr-title", m.title));
  node.append(el("div", "appr-mac-about"));
  for (const s of m.sections) node.append(labelled(el, s.label, s.text));
  if (m.words.length || m.buttons.length) {
    const fold = el("details", "appr-mac-words");
    fold.append(el("summary", "", m.wordsLabel));
    for (const t of m.words) fold.append(el("p", "appr-meta", `“${t}”`));
    if (m.buttons.length) fold.append(el("p", "appr-meta", `${m.buttonsLabel}: ${m.buttons.join(" · ")}`));
    node.append(fold);
  }
  node.append(el("p", "appr-note appr-mac-where", m.atMac));
  node.append(el("div", "appr-actions"), el("p", "appr-status"));
  fillMacAbout(node, m, el);
  return node;
}
