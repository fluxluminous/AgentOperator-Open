// waitlog.js: how long each wait the owner sees on screen lasted (2026-12-06). One [the owner's words, omitted] event in the
// client log when a waiting state ends: {what, ms, to, hidden}. Read by the daily report
// (voice/scripts/startups.py) next to the events that say why.
//
// The owner, Dec 6 2026: [the owner's words, omitted]
//
// 
//
// The waits, by the words on screen:
//   status pill  "Reconnecting" (reconnecting), "Getting audio" (audio-wait), "Speech is slow"
//                (audio-slow, counted inside the same audio wait)
//   mic label    "Starting microphone...", "Starting...", "Resuming audio...",
//                "Reconnecting the microphone"
// Only ids and times leave the page: the label is mapped to a short name, never sent as text.

const PILL = { reconnecting: "reconnecting", "audio-wait": "audio-wait", "audio-slow": "audio-wait" };
const MIC = [
  [/^Starting microphone/, "mic-starting"],
  [/^Starting\.\.\./, "mic-starting"],
  [/^Resuming audio/, "mic-resuming"],
  [/^Reconnecting the microphone/, "mic-reconnecting"],
];
export const MIN_MS = 250; // shorter than this nobody saw it

function micWait(label) {
  const s = String(label || "");
  for (const [re, name] of MIC) if (re.test(s)) return name;
  return null;
}

function micTo(label) {
  const s = String(label || "");
  if (/^Mic failed|blocked/i.test(s)) return "failed";
  if (/^Mic off|^Tap to start/i.test(s)) return "off";
  return micWait(s) || "other";
}

/** A tracker per source; deps injectable for the node tests. */
export function createWaitLog({ now = () => Date.now(), hidden = () => globalThis.document?.visibilityState === "hidden" } = {}) {
  const cur = { pill: null, mic: null };
  function change(source, value, log) {
    const what = source === "pill" ? PILL[value] || null : micWait(value);
    const open = cur[source];
    if (open && open.what === what) {
      if (source === "pill" && value === "audio-slow") open.slow = true;
      return;
    }
    if (open) {
      const ms = now() - open.at;
      if (ms >= MIN_MS && typeof log === "function") {
        const to = source === "pill" ? String(value || "idle").slice(0, 20) : micTo(value);
        log("wait", { what: open.what, ms, to, hidden: hidden(), hiddenAtStart: open.hidden, ...(open.slow ? { slow: true } : {}) });
      }
      cur[source] = null;
    }
    if (what) cur[source] = { what, at: now(), hidden: hidden(), slow: source === "pill" && value === "audio-slow" };
  }
  return { change, _cur: cur };
}

const shared = createWaitLog();
/** app.js: noteWait("pill", statusState, clog) where the status pill changes state, and
 * noteWait("mic", mainLabel, clog) where the mic label is set. */
export function noteWait(source, value, log) {
  try {
    shared.change(source, value, log);
  } catch {}
}
