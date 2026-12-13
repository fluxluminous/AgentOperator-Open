// firstrun.js: where speech and dictation start on a new install of the iPhone app.
//
// The owner, 2026-12-05: [the owner's words, omitted]
// A fresh install (no device id stored yet when the page loads, so
// the app never ran here) with the phone engines in its shell starts both on the phone, and the
// downloads start as if he had picked them in Settings; until they are ready the usual fallback
// to the Mac applies (phonetts.js, phonestt.js). A device that ran the app before keeps what it
// had: a stored choice stays, and no stored choice is written down as the Mac it already used.
// Shells without the plugins, browsers and the Mac app: nothing changes.

/** No device id when this module loaded: the app has never run on this device (app.js writes
 *  one at every start, after the modules load). */
export const FRESH_AT_LOAD = (() => {
  try {
    return typeof localStorage !== "undefined" && localStorage.getItem("fleetvoice.deviceId") == null;
  } catch {
    return false;
  }
})();

/** What to do with a speech mode at start (pure). stored: the raw stored value or null; fresh:
 *  a new install; available: the shell has the engine; phone: the phone mode's name.
 *  {write: mode | null, download: boolean}. */
export function firstRunMode({ stored = null, fresh = false, available = false, phone = "phone" } = {}) {
  if (!available || stored != null) return { write: null, download: false };
  return fresh ? { write: phone, download: true } : { write: "mac", download: false };
}
