// soundlist.js: Settings > Sounds, every short cue by its plain name with a Play button, so
// The owner can hear and judge each one on his phone (2026-11-12). The list is the palette's
// (palette.js ORDER): a new cue shows up here by itself. Plain text, selectable; nothing covers
// the screen.

import { PALETTE, ORDER } from "./palette.js";
import { TOGGLE_SOUNDS, TOGGLE_CHOICES, toggleChoice, ROUND_SOUNDS } from "./roundsound.js";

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

// ---------- Lightning round on or off (the owner, Dec 10, 2026, about 1:00 PM) ----------
// [the owner's words, omitted]
// Each option with a
// Play button (one tap to hear it here, at the volume above) and a Use button (sets the synced
// roundToggleSound, as an agent's set_app_setting does). A last row plays the round-cleared sound
// beside them, for comparison only.

/** The rows: [{value, label, metaphor, inUse, play}] in the setting's order (off last), then the
 *  round-cleared reference {value: "cleared", reference: true} when complete is a sound (not off). */
export function toggleRows(current, complete = "off") {
  const now = toggleChoice(current);
  const rows = TOGGLE_CHOICES.map((value) => value === "off"
    ? { value, label: "Off", metaphor: "no sound when you turn the round on or off", inUse: now === "off", play: false }
    : { value, label: TOGGLE_SOUNDS[value].label, metaphor: TOGGLE_SOUNDS[value].metaphor, inUse: now === value, play: true });
  const c = ROUND_SOUNDS[complete];
  if (c) rows.push({ value: "cleared", label: `Round cleared: ${c.label}`, metaphor: "the sound when every stop is done, for comparison (its own setting)", inUse: false, play: true, reference: true });
  return rows;
}

/** Fill `el` with the rows. play(value) on a Play tap ("cleared": the round-cleared sound);
 *  use(value) on a Use tap. */
export function mountToggleList(el, { current, complete, play, use, doc = document } = {}) {
  if (!el) return;
  el.textContent = "";
  for (const r of toggleRows(current, complete)) {
    const row = doc.createElement("div");
    row.className = "sound-row";
    row.dataset.toggle = r.value;
    const txt = doc.createElement("div");
    txt.className = "sound-txt";
    const name = doc.createElement("div");
    name.className = "sound-name";
    name.textContent = r.inUse ? `${r.label} (in use)` : r.label;
    const what = doc.createElement("div");
    what.className = "hint sound-what";
    what.textContent = `${r.metaphor[0].toUpperCase()}${r.metaphor.slice(1)}.`;
    txt.append(name, what);
    row.append(txt);
    if (r.play) {
      const b = doc.createElement("button");
      b.type = "button";
      b.className = "btn small";
      b.textContent = "Play";
      b.setAttribute("aria-label", `Play ${r.label}`);
      b.addEventListener("click", () => play?.(r.value));
      row.append(b);
    }
    if (!r.reference) {
      const u = doc.createElement("button");
      u.type = "button";
      u.className = "btn small";
      u.textContent = r.inUse ? "In use" : "Use";
      u.disabled = r.inUse;
      u.setAttribute("aria-label", r.inUse ? `${r.label} is in use` : `Use ${r.label}`);
      u.addEventListener("click", () => use?.(r.value));
      row.append(u);
    }
    el.append(row);
  }
}
