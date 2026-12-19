// buttongrid.js: the Bluetooth buttons' gestures in Settings as one small grid (the owner,
// 2026-11-19: user configurable "in a way that doesn't just eat up a huge amount of visual real
// estate in the settings which is already bloated"). One "Buttons" line opens it in place
// (nothing covers the app): rows Single, Double, Triple, 4 and more (one line that opens to
// its counts), Hold; one column per button (Talk, Left, Right). A cell shows its action in a
// few words; a tap opens the action picker (the cell's own select, the same choices as
// before). Actions that act on a reply being spoken say so ("while speaking").
//
// Pure HTML (node tested, tests/buttongrid.test.mjs); buttonmap.js renders it and its change
// handler stores the choice (the selects carry the same data-btn / data-slot / data-presses).

import { pressFor, TALK_IDS, AGENT_PREFIX, ACTIONS_BY_ID } from "./buttonactions.js";
import { SPEECH_ACTIONS, speakingPress } from "./sidekeys.js";

export const GRID_ID = "buttonsGrid";
/** The counts the "4 and more" line opens to. */
export const MORE_COUNTS = [4, 5, 6];

/** An action in a few words: [main, while speaking] ("" when it does not depend on speech). */
const SHORT = {
  talk: "Talk", quiet: "Talk, silent", toggle: "Tap to talk", send: "Send", sendQuiet: "Send silently",
  cancel: "Cancel", text: "To text field", stop: "Stop voice", repeat: "Repeat reply", stopTask: "Stop task",
  playPrev: "Back", playNext: "Forward", msgPrev: "Message back", msgNext: "Message on", speedUp: "Faster", speedDown: "Slower",
  operator: "Operator", lastSpoke: "Last speaker", next: "Next pin", prev: "Previous pin", swap: "Swap agent",
  handsfree: "Hands-free", micoff: "Mute", nextUrgent: "Next agent",
};
const SPEAKING = {
  playPrev: "speaking: a sentence back", playNext: "speaking: a sentence on",
  speedUp: "while speaking, +0.5x", speedDown: "while speaking, -0.5x",
};

export function shortLabel(a, nameOf = () => "") {
  if (!a) return ["Nothing", ""];
  if (String(a).startsWith(AGENT_PREFIX)) return [nameOf(a.slice(AGENT_PREFIX.length)) || "One agent", ""];
  const n = ACTIONS_BY_ID[a]?.n;
  if (n) return [`Pin ${n}`, ""];
  return [SHORT[a] || ACTIONS_BY_ID[a]?.label || a, SPEAKING[a] || ""];
}

export const speechNote = (a) => SPEECH_ACTIONS.has(a);

/** "left" | "right" | null: a side key's role (buttonmap.js sideRole: its label, else the channel keys). */
export function sideRoleOf(b) {
  const l = String(b?.label || "").replace(/\s*\(.*\)$/, "").trim().toLowerCase();
  if (l === "left" || l === "right") return l;
  return b?.key === "ch_up" ? "left" : b?.key === "ch_down" ? "right" : null;
}

/** The single press of Left or Right: a sentence back / on while a reply speaks, whatever is
 *  saved (sidekeys.js speakingPress); the saved action otherwise. [main, while speaking, said
 *  in full] (the full line is the picker's name, "Back a sentence while speaking, otherwise
 *  Previous pinned agent"). */
export function singleLabel(role, a, nameOf) {
  const skip = speakingPress(role, "playing");
  const [main, when] = shortLabel(a, nameOf);
  if (!skip) return [main, when, ""];
  const full = `${skip === "playPrev" ? "Back" : "Forward"} a sentence while speaking, otherwise ` +
    (a === skip ? (skip === "playPrev" ? "the message before" : "the next message") : a ? (ACTIONS_BY_ID[a]?.label || main) : "nothing");
  return [main, SPEAKING[skip], full];
}

/** The column's name for a button (his Pryme: Talk, Left, Right). */
export function columnName(b, s) {
  if (TALK_IDS.has(s?.hold)) return "Talk";
  const l = String(b?.label || b?.key || "");
  return l.replace(/\s*\(.*\)$/, "");
}

/**
 * The grid for one device. o: { esc, devIndex, buttons: [{key, label}], slots(key) -> {press,
 * hold, presses}, devId, label(b), multipress, choices(where, cur), countChoices(cur), nameOf(sid),
 * moreOpen }.
 * A talk button's single press is a picker too (B-022, Dec 5): "Pause or resume" (the built-in
 * rule, o.singleDefault, never stored) or any press action (o.singleChoices); on a shell without
 * multi-press its press slot is a picker as before and its counts are not shown.
 */
export function deviceGrid(o) {
  const esc = o.esc;
  const cols = o.buttons.map((b) => {
    const s = o.slots(b.key);
    const talk = TALK_IDS.has(s.hold);
    return { b, s, talk, name: o.label(b), side: talk ? null : sideRoleOf(b) };
  });
  const role = (c) => (c.talk ? "talk" : "side");
  const counted = (c) => !c.talk || o.multipress; // counts from 2 up work on this button
  const cell = (c, rowName, sel, cur, where) => {
    const [main, when, full] = where === "s1" && cur === o.singleDefault ? ["Pause or resume", "", o.singleDefaultLabel || ""] : where === "p1" && c.side ? singleLabel(c.side, cur, o.nameOf) : shortLabel(cur, o.nameOf);
    const id = `bg-${o.devIndex}-${esc(c.b.key)}-${where}`;
    return `<label class="bg-cell${when ? " bg-speech" : ""}" for="${id}"${full ? ` title="${esc(full)}"` : ""}><span class="bg-short">${esc(main)}</span>` +
      (when ? `<span class="bg-when">${esc(when)}</span>` : "") +
      `<select id="${id}" aria-label="${esc(`${c.name}, ${rowName}${full ? `: ${full}` : ""}`)}" data-btn="${esc(`${o.devId}|${c.b.key}`)}" ${sel}>${where === "hold" ? o.choices("hold", cur) : where === "p1" ? o.choices("press", cur) : where === "s1" ? o.singleChoices(cur) : o.countChoices(cur)}</select></label>`;
  };
  const fixed = (text) => `<div class="bg-cell bg-fixed"><span class="bg-short">${text}</span></div>`;
  const head = `<div class="bg-corner"></div>` + cols.map((c) => `<div class="bg-col">${esc(c.name)}</div>`).join("");
  const row = (name, cells) => `<div class="bg-row">${esc(name)}</div>${cells.join("")}`;
  const countRow = (n, name) =>
    row(name, cols.map((c) => (counted(c) ? cell(c, name, `data-presses="${n}"`, pressFor(c.s.presses, n, role(c)), `p${n}`) : fixed("&ndash;"))));
  let h = head;
  const singleCur = (c) => (c.s.presses && Object.hasOwn(c.s.presses, "1") ? c.s.presses["1"] : o.singleDefault);
  h += row("Single", cols.map((c) => (c.talk && o.multipress ? (o.singleChoices ? cell(c, "Single", 'data-presses="1"', singleCur(c), "s1") : fixed("Pause or resume")) : cell(c, "Single", 'data-slot="press"', c.s.press, "p1"))));
  h += countRow(2, "Double");
  h += countRow(3, "Triple");
  // 4 and more: one line; open, its counts.
  const moreSummary = (c) => {
    if (!counted(c)) return "&ndash;";
    const set = MORE_COUNTS.map((n) => pressFor(c.s.presses, n, role(c))).filter(Boolean);
    if (!set.length) return "Nothing";
    const pins = set.every((a) => ACTIONS_BY_ID[a]?.n);
    return pins ? "Pins" : `${set.length} set`;
  };
  h += `<button type="button" class="bg-row bg-more" aria-expanded="${o.moreOpen ? "true" : "false"}">4 and more</button>` +
    cols.map((c) => `<div class="bg-cell bg-fixed bg-sum"><span class="bg-short">${moreSummary(c)}</span></div>`).join("");
  if (o.moreOpen) for (const n of MORE_COUNTS) h += countRow(n, `${n} presses`);
  h += row("Hold", cols.map((c) => cell(c, "Hold", 'data-slot="hold"', c.s.hold, "hold")));
  return `<div class="bgrid" style="grid-template-columns: 4.6em repeat(${cols.length}, minmax(0, 1fr))">${h}</div>`;
}
