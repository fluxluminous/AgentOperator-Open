// soundlist.js: Settings > Sounds, every short cue by its plain name with a Play button, so
// the user can hear and judge each one on the phone. The list is the palette's
// (palette.js ORDER): a new cue shows up here by itself. Plain text, selectable; nothing covers
// the screen.

import { PALETTE, ORDER } from "./palette.js";

/** The rows to show: [{name, label, metaphor, when, ms}] in the Settings order. */
export function soundRows(palette = PALETTE, order = ORDER) {
  const names = [...order.filter((n) => palette[n]), ...Object.keys(palette).filter((n) => !order.includes(n))];
  return names.map((name) => ({ name, label: palette[name].label, metaphor: palette[name].metaphor, when: palette[name].when, ms: palette[name].ms }));
}

/** Fill `el` with the rows; play(name) is called on a Play tap. */
export function mountSoundList(el, { play, doc = document } = {}) {
  if (!el) return;
  el.textContent = "";
  for (const r of soundRows()) {
    const row = doc.createElement("div");
    row.className = "sound-row";
    row.dataset.cue = r.name;
    const txt = doc.createElement("div");
    txt.className = "sound-txt";
    const name = doc.createElement("div");
    name.className = "sound-name";
    name.textContent = r.label;
    const what = doc.createElement("div");
    what.className = "hint sound-what";
    what.textContent = `${r.metaphor}. ${r.when[0].toUpperCase()}${r.when.slice(1)}.`;
    txt.append(name, what);
    const b = doc.createElement("button");
    b.type = "button";
    b.className = "btn small";
    b.textContent = "Play";
    b.setAttribute("aria-label", `Play ${r.label}`);
    b.addEventListener("click", () => play?.(r.name));
    row.append(txt, b);
    el.append(row);
  }
}
