// mirror.js: the computer mirrors the iPhone's session (V-132). Pure; tested in tests/mirror.test.mjs.
// The owner, Dec 5, 2026: [the owner's words, omitted]
//
// and [the owner's words, omitted]
// 
//
// The toggle is shown only on a computer (the Mac app, a desktop-width browser), off by default,
// kept in this page's own storage (never synced). Every page already tells the bridge which session
// it shows (POST api/handoff/view, now with its kind); the bridge names "the phone" (the active
// device if it is a phone, else the phone that reported last) and passes its session on the live
// stream (event "phone_view") and in the 4 s active-device read the page already makes. The
// computer opens that session; nothing it does is sent to the phone. Any other session switch on
// the computer turns the mirror off.

/** What this page runs on: "phone" (an iPhone or an Android phone, the app or a browser), "mac"
 *  (the Mac app) or "desktop" (any other browser). */
export function deviceKind({ ua = "", platform = "" } = {}) {
  const u = String(ua || "");
  if (/iPhone|iPod/.test(u) || /Android.*Mobile/.test(u)) return "phone";
  if (platform === "ios" && !/iPad/.test(u)) return "phone";
  if (platform === "macos") return "mac";
  return "desktop";
}

/** The mirror toggle shows on a computer at desktop width only, never on the phone. */
export function mirrorShown({ kind, narrow }) {
  return kind !== "phone" && !narrow;
}

/** Switches that keep the mirror on: its own, the page reopening onto its last session, a
 *  session replaced by its successor. Any other (a click, a key, a swipe, a drop, a voice or button
 *  switch, Lightning round on this computer) is him choosing here: the mirror goes off. */
export const KEEPS_MIRROR = new Set(["mirror", "restore", "rebound"]);
export function endsMirror(by) {
  return !KEEPS_MIRROR.has(by);
}

/** The phone's session as the bridge reported it: {device, session_id, at}, or null. */
export function cleanView(v) {
  if (!v || typeof v !== "object") return null;
  const sid = typeof v.session_id === "string" ? v.session_id : "";
  const device = typeof v.device === "string" ? v.device : "";
  if (!sid || !device) return null;
  return { device, session_id: sid, at: Number(v.at) || 0 };
}

/**
 * One look at the phone's session. on: the mirror; view: the phone's session (cleanView shape);
 * selfId: this page's device id (a phone page is never mirrored by itself); activeId: the session
 * open here; tried: the key of the last view acted on; known(sid): the session is in this page's
 * list and can be opened. Returns { open: sid to open or null, tried: the key to keep }.
 * A view is acted on once: a later report of the same session at the same time does nothing.
 */
export function mirrorStep({ on, view, selfId = "", activeId = "", tried = "", known = () => true }) {
  const v = cleanView(view);
  if (!on || !v || v.device === selfId) return { open: null, tried };
  const key = `${v.device}|${v.session_id}|${v.at}`;
  if (key === tried) return { open: null, tried };
  if (v.session_id === activeId) return { open: null, tried: key };
  if (!known(v.session_id)) return { open: null, tried }; // not in the list yet: the next look tries again
  return { open: v.session_id, tried: key };
}

/** The icon: a hand mirror inside an iPhone outline (inline SVG, drawn in currentColor). */
export const MIRROR_ICON =
  '<svg viewBox="0 0 24 24" aria-hidden="true">' +
  '<rect class="mi-phone" x="5.5" y="1.75" width="13" height="20.5" rx="2.6"/>' +
  '<path class="mi-notch" d="M10.2 3.9h3.6"/>' +
  '<ellipse class="mi-glass" cx="12" cy="10" rx="3.3" ry="3.9"/>' +
  '<path class="mi-shine" d="M10.4 8.6a2 2 0 0 1 1.3-1.3"/>' +
  '<path class="mi-handle" d="M12 13.9v5.2"/>' +
  "</svg>";

/** The toggle's label for its state. */
export function mirrorLabel(on) {
  return on ? "Mirror iPhone: on. Choosing another session here turns it off." : "Mirror iPhone: off";
}
