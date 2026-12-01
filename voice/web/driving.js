// driving.js: driving mode, the page side. Pure, node tested (tests/driving.test.mjs).
//
// The setting drivingMode is global and lives on the bridge (settings.py; agents set it with
// set_app_setting, an iOS Shortcut with GET /api/driving/on|off). While it is on the bridge
// adds DRIVING_NOTE after every message the app sends (bridge driving.py), and the page:
//   - shows a "Driving" pill in the header,
//   - takes navigation prompts off the very start or end of a dictation (the owner's maps app speaking
//     while the owner talks: "In 500 feet, turn right onto Mill Street."), and notes in their bubble
//     what it took off, so nothing is silently lost.
//
// The phrase list follows what Apple Maps and Google Maps say (distance, then a maneuver,
// optionally "onto <street>"; "continue for 2 miles"; "your destination is on the left";
// "rerouting"). It is cautious: a bare maneuver ("turn left") counts only when punctuation
// sets it apart, and nothing in the middle of a dictation is ever touched.

/** The bridge's line (voice/bridge/app/driving.py DRIVING_NOTE; a bridge test checks they match). */
export const DRIVING_NOTE = "[Driving mode: the user is driving and hears your reply aloud. Answer in at most two short sentences, no lists, tables, code or links unless they ask. Navigation phrases in their words, like \"in 500 feet turn right\", are background audio from their maps app, not theirs.]";

const NUM = "(?:\\d[\\d,]*(?:\\.\\d+)?|a|an|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|half|quarter|a\\s+half|a\\s+quarter|one\\s+quarter|three\\s+quarters?|half\\s+a)";
const UNIT = "(?:feet|foot|ft|miles?|mi|yards?|meters?|metres?|kilometers?|kilometres?|km)";
// "500 feet", "a quarter mile", "two hundred feet", "1.5 miles", "half a mile", "a mile and a half"
const AMOUNT = `(?:about\\s+|approximately\\s+|roughly\\s+)?${NUM}(?:[\\s-]+${NUM}){0,3}(?:\\s+of\\s+a)?\\s+${UNIT}(?:\\s+and\\s+a\\s+half)?`;
const DIST = `in\\s+${AMOUNT}`;
const SIDE = "(?:left|right)";
const SUFFIX = "(?:street|st|avenue|ave|road|rd|boulevard|blvd|drive|dr|lane|ln|way|highway|hwy|freeway|fwy|expressway|expy|parkway|pkwy|court|ct|place|pl|circle|cir|terrace|ter|trail|trl|turnpike|pike|bridge|tunnel|square|sq|alley|row|crescent|loop)";
const BOUND = "(?:north|south|east|west|northbound|southbound|eastbound|westbound|n|s|e|w)";
// A road whose end is clear: words then a suffix ("Mill Street", "Old Quarry Hill Road"),
// or a numbered road ("I-7", "US 7 North", "Route 9", "Highway 12"). At most four words before the suffix.
const ROAD = `(?:the\\s+)?(?:(?:[\\w'.-]+\\s+){0,4}${SUFFIX}\\.?|(?:i|interstate|us|u\\.s\\.|sr|state\\s+route|route|highway|hwy|ca|county\\s+road|cr|m|a)[\\s-]?\\d{1,4}[a-z]?)(?:\\s+${BOUND}\\.?)?`;
// A road named without a suffix ("onto Fernhill."): only when punctuation or the end follows it.
const ROAD_LOOSE = "(?:[\\w'.-]+\\s+){0,2}[\\w'.-]+(?=\\s*[.,;:!?]|\\s*$)";
const MOVE = [
  `(?:turn|bear|keep|stay|veer|make\\s+a)\\s+(?:slight(?:ly)?\\s+|sharp\\s+)?${SIDE}`,
  `(?:slight|sharp)\\s+${SIDE}`,
  "make\\s+a\\s+u[\\s-]?turn(?:\\s+when\\s+possible)?",
  "(?:take|use)\\s+(?:the\\s+)?(?:exit|ramp)(?:\\s+\\d+[a-z]?)?(?:\\s+on\\s+the\\s+(?:left|right))?",
  "(?:take|use)\\s+exit\\s+\\d+[a-z]?",
  "at\\s+the\\s+(?:roundabout|traffic\\s+circle|rotary),?\\s+take\\s+the\\s+(?:first|second|third|fourth|fifth|1st|2nd|3rd|4th|5th)\\s+exit",
  `merge(?:\\s+${SIDE})?`,
  "(?:go|continue)\\s+straight",
  `exit(?:\\s+${SIDE})?`,
].join("|");
// A maneuver with an optional "onto <road>" (or "to stay on <road>", "toward <road>").
const MANEUVER = `(?:${MOVE})(?:\\s+(?:onto|on\\s+to|on|to\\s+stay\\s+on|to\\s+merge\\s+onto|toward|towards)\\s+(?:${ROAD}|${ROAD_LOOSE}))?(?:,?\\s+(?:and\\s+then|then|and)\\s+(?:${MOVE}))?`;
const CONTINUE = `(?:continue|stay|keep\\s+going|drive)(?:\\s+straight)?(?:\\s+(?:on|along)\\s+${ROAD})?\\s+for\\s+${AMOUNT}`;
const ARRIVE = [
  `(?:your\\s+)?destination\\s+(?:is|will\\s+be)\\s+(?:on\\s+(?:the|your)\\s+${SIDE}|ahead|straight\\s+ahead)`,
  "(?:you\\s+have|you've)\\s+(?:arrived|reached\\s+your\\s+destination)(?:\\s+at\\s+your\\s+destination)?",
  "arriving\\s+at\\s+(?:your\\s+)?destination",
  "(?:rerouting|recalculating(?:\\s+(?:the\\s+)?route)?|proceed\\s+to\\s+the\\s+(?:highlighted\\s+)?route)",
].join("|");
// Longer forms first: the first alternative that matches wins.
const PHRASES = [
  CONTINUE,
  ARRIVE,
  `(?:then\\s+|and\\s+then\\s+)?(?:${DIST},?\\s+)?(?:then\\s+)?(?:${MANEUVER})`,
  `head\\s+${BOUND}(?:\\s+on\\s+${ROAD})?`,
  DIST, // a distance alone ("In 500 feet,"): only when punctuation follows it
];
// "Strong" phrases carry a sure sign (a distance, a road, an exit number, arriving); a bare
// maneuver ("turn left", "keep right", "merge") is taken only when punctuation sets it apart.
const STRONG = new RegExp(`${DIST}|\\s(?:onto|on\\s+to)\\s|\\bexit\\s+\\d|roundabout|traffic\\s+circle|rotary|u[\\s-]?turn|destination|arrived|rerouting|recalculating|\\bfor\\s+${AMOUNT}|^head\\s`, "i");
const ONE = new RegExp(`^(?:${PHRASES.join("|")})`, "i");
const WHOLE = new RegExp(`^(?:${PHRASES.join("|")})[\\s.,;:!?]*$`, "i");
const HARD = /^\s*(?:[.,;:!?]|$)/;
const DIST_ONLY = new RegExp(`^${DIST}$`, "i");
// At the end of a dictation with no punctuation before it, only a phrase that starts with a
// sure sign is taken ("...the build in 500 feet turn right"); "should I turn right onto Alder"
// is the owner's.
const SURE_START = new RegExp(`^(?:${DIST}|${CONTINUE}|${ARRIVE})`, "i");

function strong(s) {
  return STRONG.test(s);
}

/** Take nav phrases off the start, one after another. Returns [removed[], rest]. */
function fromStart(text) {
  const removed = [];
  let rest = text;
  for (let guard = 0; guard < 6; guard++) {
    const lead = rest.match(/^[\s.,;:!?-]*/)[0];
    const body = rest.slice(lead.length);
    const m = ONE.exec(body);
    if (!m || !m[0].trim()) break;
    const after = body.slice(m[0].length);
    // The phrase must end at a word's end, then: punctuation or the end, or (a sure sign only) a space.
    if (/^[\w'-]/.test(after)) break;
    if (!HARD.test(after) && (!strong(m[0]) || DIST_ONLY.test(m[0].trim()))) break;
    const punct = after.match(/^\s*[.,;:!?]*/)[0];
    removed.push((m[0] + punct).trim());
    rest = after.slice(punct.length);
  }
  return [removed, rest.replace(/^[\s.,;:!?-]+/, "")];
}

/** Take nav phrases off the end, one after another. Returns [removed[] (in spoken order), rest]. */
function fromEnd(text) {
  const removed = [];
  let rest = text;
  for (let guard = 0; guard < 6; guard++) {
    let hit = -1;
    // The longest tail that is one whole phrase (starting at a word, after a space or punctuation).
    const re = /(^|[\s.,;:!?]+)(?=[\w])/g;
    for (let m = re.exec(rest); m; m = re.exec(rest)) {
      const at = m.index + m[1].length;
      if (WHOLE.test(rest.slice(at))) {
        hit = at;
        break;
      }
      if (re.lastIndex === m.index) re.lastIndex++;
    }
    if (hit < 0) break;
    const tail = rest.slice(hit);
    const before = rest.slice(0, hit);
    // Punctuation before it sets it apart; else only a sure sign counts.
    if (hit > 0 && !/[.,;:!?]\s*$/.test(before) && !SURE_START.test(tail)) break;
    removed.unshift(tail.trim());
    rest = before;
  }
  return [removed, rest.replace(/[\s,;:-]+$/, "")];
}

/** {text, removed}: the dictation without navigation prompts at its very start or end, and what
 *  was taken off (in order). A dictation that is all navigation comes back as text "". */
export function stripNavPhrases(input) {
  const text = String(input ?? "");
  const [head, mid] = fromStart(text);
  const [tail, rest] = fromEnd(mid);
  const removed = [...head, ...tail];
  if (!removed.length) return { text, removed };
  return { text: rest.trim(), removed };
}

/** The bubble's note for what was taken off. */
export function removedNote(removed) {
  const list = (removed || []).map((r) => `“${r}”`).join(" ");
  return list ? `Left out as navigation audio: ${list}` : "";
}

/** The audio mode driving mode uses (the one that lets a maps app speak): callPlain, no voice processing, so Maps can speak. */
export const DRIVING_LOCK = "callPlain";

/** Driving mode and this device's audio mode (audioLock), as a step on plain values.
 *  before: the audio mode saved when driving mode came on (null: none saved).
 *  On with nothing saved: save the current mode and switch to DRIVING_LOCK. Off with one saved:
 *  put it back and clear it. Anything else changes nothing, so a mode the owner picks by hand while
 *  driving stays until driving mode turns off, and a reload never switches twice. */
export function drivingLockStep({ driving, lock, before }) {
  const saved = typeof before === "string" && before ? before : null;
  if (driving && !saved) return { lock: DRIVING_LOCK, before: lock || "call", changed: lock !== DRIVING_LOCK };
  if (!driving && saved) return { lock: saved, before: null, changed: lock !== saved };
  return { lock, before: saved, changed: false };
}
