// dictscreen.js: the Dictionary screen, reached from Settings (Dec 12, 2026).
//
// The owner, Dec 12: [the owner's words, omitted]
//
// Each entry: what is heard, what is meant, and whether it was learned from his
// edits or added. One tap on Remove takes an entry away; he can add one. All text selectable.
// The bridge keeps it (bridge/app/dictionary.py) and leaves agent names off the list.
// rowLines is pure (node tested: tests/dictlearn.test.mjs); openDictionary draws the sheet.

/** The words of one row: {main, sub}. */
export function rowLines(r) {
  const main = r.heard ? `"${r.heard}" is written "${r.meant}"` : r.meant;
  return { main, sub: r.learned ? "Learned from your edits" : "Added" };
}

/** The sheet. api: {dictionary(), dictionaryAdd(body), dictionaryRemove(body)}. */
export function openDictionary({ api, log = () => {}, flash = () => {}, onClose = () => {} } = {}) {
  closeDictionary();
  const el = (tag, props = {}) => Object.assign(document.createElement(tag), props);
  const close = () => {
    closeDictionary();
    onClose();
  };
  const scrim = el("div", { id: "dictScrim", className: "ctl-scrim" });
  scrim.addEventListener("click", close);
  const sheet = el("div", { id: "dictSheet", className: "ctl-sheet dict-sheet" });
  const head = el("div", { className: "sheet-head" });
  head.append(el("h2", { className: "ctl-title", textContent: "Dictionary" }),
    el("button", { type: "button", className: "btn ghost small ctl-close", textContent: "Done", onclick: close }));
  const hint = el("div", { className: "ctl-note", textContent: "Names and words spelled your way when you dictate. Agent names are always included, so they are not listed." });
  const form = el("form", { className: "dict-add" });
  const meant = el("input", { type: "text", className: "name-input", maxLength: 60, autocomplete: "off", placeholder: "Spelled like this" });
  meant.setAttribute("aria-label", "Spelled like this");
  meant.setAttribute("autocapitalize", "words");
  const heard = el("input", { type: "text", className: "name-input", maxLength: 60, autocomplete: "off", placeholder: "Often heard as (optional)" });
  heard.setAttribute("aria-label", "Often heard as");
  const addBtn = el("button", { type: "submit", className: "ctl-btn on", textContent: "Add" });
  form.append(meant, heard, addBtn);
  const note = el("div", { className: "ctl-note dict-note", ariaLive: "polite" });
  const list = el("ul", { className: "dict-list" });
  sheet.append(head, hint, form, note, list);
  document.body.append(scrim, sheet);

  const render = (entries) => {
    list.replaceChildren();
    if (!entries.length) {
      list.append(el("li", { className: "dict-empty", textContent: "Nothing here yet. When you fix a dictated word before sending, the app offers to add it." }));
      return;
    }
    for (const r of entries) {
      const { main, sub } = rowLines(r);
      const li = el("li", { className: "dict-row" });
      const words = el("div", { className: "dict-words" });
      words.append(el("div", { className: "dict-main", textContent: main }), el("div", { className: "dict-sub", textContent: sub }));
      const rm = el("button", { type: "button", className: "btn ghost small", textContent: "Remove" });
      rm.addEventListener("click", async () => {
        li.remove(); // one tap: gone at once
        log("dict-remove", { learned: r.learned, heard: Boolean(r.heard) });
        try {
          const out = await api.dictionaryRemove({ heard: r.heard, meant: r.meant });
          if (!out?.ok) throw new Error(out?.why || "not removed");
        } catch (err) {
          log("dict-remove-failed", { err: String(err?.message || err).slice(0, 80) });
          note.textContent = "That could not be removed just now. It is back on the list.";
        }
        load();
      });
      li.append(words, rm);
      list.append(li);
    }
  };
  const load = async () => {
    try {
      const out = await api.dictionary();
      if (document.getElementById("dictSheet") !== sheet) return;
      render(Array.isArray(out?.entries) ? out.entries : []);
      log("dict-screen", { count: out?.entries?.length || 0 });
    } catch (err) {
      log("dict-screen-failed", { err: String(err?.message || err).slice(0, 80) });
      note.textContent = "The dictionary cannot be reached right now. It shows again when the Mac answers.";
    }
  };
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const m = meant.value.trim();
    if (!m) return void meant.focus();
    const h = heard.value.trim();
    addBtn.disabled = true;
    note.textContent = "";
    try {
      const out = await api.dictionaryAdd({ heard: h, meant: m, learned: false });
      if (!out?.ok) throw new Error(out?.why || "not added");
      meant.value = "";
      heard.value = "";
      note.textContent = out.note || `Added "${out.meant}".`;
      log("dict-add", { heard: Boolean(h), kept: Boolean(out.heard) });
    } catch (err) {
      const why = err?.body?.why || (String(err?.message || "").startsWith("That") ? err.message : "");
      note.textContent = why || "That could not be added just now. Try again in a moment.";
      log("dict-add-failed", { err: String(err?.message || err).slice(0, 80) });
    } finally {
      addBtn.disabled = false;
    }
    load();
  });
  list.append(el("li", { className: "dict-empty", textContent: "Loading..." }));
  load();
  return sheet;
}

export function closeDictionary() {
  document.getElementById("dictSheet")?.remove();
  document.getElementById("dictScrim")?.remove();
}
