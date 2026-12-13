// heardagain.js: the app names every path that is about to say a reply sentence he already heard
// (the owner, Dec 10, 8:32 AM, AntiChat: [the owner's words, omitted]
// ). Until now a repeat showed in the log only as a second
// speech grant for the turn, with no sentence index and no word on which code path queued it.
//
// The rule (pure here; app.js speak() wires it right before a sentence is queued, log
// speak-heard-again; tests/heardagain.test.mjs):
//  - Only what the app starts by itself: his press (force), a replay and the app's own lines
//    (system) are never logged.
//  - heard: "visit" (heard to its end since he came to this session: the strongest, this should
//    never happen now), "owed" (an owed answer's sentence recorded heard), "started" (begun on this
//    device before: the approved restarts land here, a reopened session or a reload, Dec 5 and 6).
//  - why: the code path, read from the call stack (the functions that called speak, nearest
//    first), so a remaining case names itself without anyone adding a label to each caller.

/** Which record says this sentence was heard before, strongest first, or null. */
export function heardBefore({ visit = false, owed = false, started = false } = {}) {
  if (visit) return "visit";
  if (owed) return "owed";
  if (started) return "started";
  return null;
}

// THE CHOKE POINT (Dec 10, 12:37 PM, his feedback: [the owner's words, omitted]
//
// ). He heard sentences 0 to 3 from the round, scrubbed forward and
// heard 6 to 11 by his own press; when that replay ended the 1 s net (keptToOffer) offered all 12
// again: 0 to 3 were stopped, 4 (cut by his scrub), 5 (scrubbed past) and 6 to 11 (heard by the
// replay) went through. Every automatic speak of a reply sentence now passes heardRefusal in
// app.js speakRun, whatever path made it:
//  - "visit": heard to its end in this visit (his replays included): refused, always.
//  - "owed": an owed answer's sentence recorded heard: refused, except on arriving at the session
//    (reopen: the arrival plan or the round's arrival), where a part-heard reply plays from its first
//    sentence (Dec 5, 10:45 PM: [the owner's words, omitted]
//    ).
//  - "passed": before the first sentence his own press played of that reply in this visit (a scrub
//    forward, a tap further on): he chose to pass it, so it is not said by itself in this visit.
/** Why an automatic speak of this sentence is refused ("visit" | "owed" | "passed"), or null. */
export function heardRefusal({ visit = false, owed = false, passed = false, reopen = false } = {}) {
  if (visit) return "visit";
  if (passed) return "passed";
  if (owed && !reopen) return "owed";
  return null;
}

/** Is this speak one the app starts by itself (the only kind logged)? */
export const automatic = (meta = {}) => Boolean(meta && meta.turn_id != null && meta.index != null && !meta.force && !meta.replay && !meta.system);

const SKIP = new Set(["speak", "speakRun", "speakSystem", "noteHeardAgain", "heardRefused", "speakPath", "Error", "anonymous", "eval", "global code", "module code"]);
/** The functions that called speak, nearest first, from an Error stack (JavaScriptCore
 *  "name@url:line:col" or V8 "    at name (url:line:col)"), at most `max`, joined by "<".
 *  Anonymous frames read "?" ; nothing readable: "unknown". skip: more frame names to pass over
 *  (the spoken log's own machinery, spokenlog.js). */
export function speakPath(stack = "", max = 3, skip = null) {
  const names = [];
  for (const raw of String(stack || "").split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let name = null;
    const v8 = /^at\s+(?:async\s+)?([^\s(]+)?\s*\(?/.exec(line);
    if (line.startsWith("at ")) name = v8?.[1] && !v8[1].includes("/") && !v8[1].includes(":") ? v8[1] : "?";
    else if (line.includes("@")) name = line.slice(0, line.indexOf("@")) || "?";
    else if (/^(Error|TypeError)\b/.test(line)) continue;
    else name = line.includes("/") || line.includes(":") ? "?" : line;
    name = name.replace(/^Object\./, "").replace(/^async\s+/, "").replace(/^\*/, "");
    const short = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : name;
    if (SKIP.has(short) || SKIP.has(name) || skip?.has(short)) continue;
    names.push(short || "?");
    if (names.length >= max) break;
  }
  return names.length ? names.join("<") : "unknown";
}
