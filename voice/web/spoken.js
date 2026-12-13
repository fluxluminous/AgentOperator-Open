// spoken.js: what the speech engines cannot read, spelled out. The page's half of one rule set
// (replay, read from here, runs); the bridge's half is bridge/app/spoken.py (live replies) and
// the two say the same words. tests/spoken-cases.json holds cases both test suites load.
//
// The owner (2026-11-18): the phone's own voice (Kokoro-82M in Core ML, no number normalizer) said
// "macOS 15.8.3" and "12:27" as "ex, ex, ex", ESP32 "esp-air", Owen "seen". So: 15.8.3 "fifteen
// point eight point three", 12:27 PM "twelve twenty seven P M", ESP32 "E S P thirty two", $599
// "five hundred ninety nine dollars", 11/18/2026 "November eighteenth, twenty twenty six", and
// names from one dictionary (voice/pronounce.txt, served by the bridge at api/pronounce).
// Plain numbers, years, ordinals and other words are left for the engines. Shown text never
// changes; the read-along finds a spelled sentence through spellMapped (replay.js).
import { unfenceCopy } from "./copyblock.js";

const ONES = ("zero one two three four five six seven eight nine ten eleven twelve thirteen " +
  "fourteen fifteen sixteen seventeen eighteen nineteen").split(" ");
const TENS = ["", "", "twenty", "thirty", "forty", "fifty", "sixty", "seventy", "eighty", "ninety"];
const SCALES = [[1e12, "trillion"], [1e9, "billion"], [1e6, "million"], [1000, "thousand"]];
const MONTHS = ("January February March April May June July August September October November " +
  "December").split(" ");
const ORD = { one: "first", two: "second", three: "third", five: "fifth", eight: "eighth", nine: "ninth", twelve: "twelfth" };
const FRACTION = { 2: ["half", "halves"], 3: ["third", "thirds"], 4: ["quarter", "quarters"], 5: ["fifth", "fifths"],
  6: ["sixth", "sixths"], 7: ["seventh", "sevenths"], 8: ["eighth", "eighths"], 9: ["ninth", "ninths"] };
const CURRENCY = { $: ["dollar", "dollars", "cent", "cents"], "€": ["euro", "euros", "cent", "cents"], "£": ["pound", "pounds", "penny", "pence"] };
const SCALE_WORD = { k: "thousand", K: "thousand", M: "million", B: "billion", bn: "billion" };
const UNITS = { ms: ["millisecond", "milliseconds"], s: ["second", "seconds"], min: ["minute", "minutes"],
  h: ["hour", "hours"], hr: ["hour", "hours"], hrs: ["hour", "hours"], px: ["pixel", "pixels"], Hz: ["hertz", "hertz"],
  kHz: ["kilohertz", "kilohertz"], MHz: ["megahertz", "megahertz"], GHz: ["gigahertz", "gigahertz"],
  mAh: ["milliamp hour", "milliamp hours"], mm: ["millimeter", "millimeters"], cm: ["centimeter", "centimeters"],
  km: ["kilometer", "kilometers"], kg: ["kilogram", "kilograms"] };

/** 42 is "forty two" (no hyphens, no "and"). spoken.py number_words. */
export function numberWords(n) {
  if (n < 0) return "minus " + numberWords(-n);
  if (n < 20) return ONES[n];
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? " " + ONES[n % 10] : "");
  if (n < 1000) return ONES[Math.floor(n / 100)] + " hundred" + (n % 100 ? " " + numberWords(n % 100) : "");
  for (const [v, name] of SCALES) {
    if (n >= v) return numberWords(Math.floor(n / v)) + " " + name + (n % v ? " " + numberWords(n % v) : "");
  }
  return String(n);
}

const digitWords = (s) => [...s].map((c) => ONES[+c]).join(" ");

/** 2026 "twenty twenty six", 2005 "two thousand five", 1905 "nineteen oh five". */
export function yearWords(y) {
  if (y < 1000 || y > 9999) return numberWords(y);
  if ((y >= 2000 && y <= 2009) || y % 1000 === 0) return numberWords(y);
  const hi = Math.floor(y / 100);
  const lo = y % 100;
  if (lo === 0) return numberWords(hi) + " hundred";
  return numberWords(hi) + " " + (lo < 10 ? "oh " + ONES[lo] : numberWords(lo));
}

function ordinalWords(n) {
  const words = numberWords(n).split(" ");
  let last = words.pop();
  if (ORD[last]) last = ORD[last];
  else if (last.endsWith("y")) last = last.slice(0, -1) + "ieth";
  else last += "th";
  return [...words, last].join(" ");
}

function intWords(s) {
  s = s.replace(/,/g, "");
  return s.length > 1 && s[0] === "0" ? digitWords(s) : numberWords(parseInt(s, 10));
}

const amount = (whole, dec) => intWords(whole) + (dec ? " point " + digitWords(dec) : "");

function date(month, day, year) {
  if (!(month >= 1 && month <= 12 && day >= 1 && day <= 31)) return null;
  const out = `${MONTHS[month - 1]} ${ordinalWords(day)}`;
  return year ? `${out}, ${yearWords(parseInt(year, 10))}` : out;
}

// The phone reads "AM" as the word "am" and the Mac "A M." at a sentence end as "uh M": "A em".
const ampm = (x) => (!x ? "" : /[Aa]/.test(x) ? " A em" : " P M");

function slashPair(m, a, b) {
  a = +a;
  b = +b;
  if (a > 0 && a < b && b <= 9) return `${numberWords(a)} ${FRACTION[b][a === 1 ? 0 : 1]}`;
  if (b === 10 && a >= 0 && a <= 10) return `${numberWords(a)} out of ten`;
  if (a >= 1 && a <= 12 && b >= 11 && b <= 31) return date(a, b, null) || m;
  return m;
}

function money(m, sym, whole, cents, short, long) {
  const [one, many, cent, centsWord] = CURRENCY[sym];
  const scale = SCALE_WORD[short || ""] || long;
  if (scale) return `${amount(whole, cents)} ${scale} ${many}`;
  const n = parseInt(whole.replace(/,/g, ""), 10);
  const c = cents ? parseInt(cents.padEnd(2, "0"), 10) : 0;
  const parts = [];
  if (n || !c) parts.push(`${intWords(whole)} ${n === 1 ? one : many}`);
  if (c) parts.push(`${numberWords(c)} ${c === 1 ? cent : centsWord}`);
  return parts.join(" and ");
}

function time(m, hh, mm, ap) {
  const h = +hh;
  const mins = +mm;
  let said;
  if (mins === 0) said = numberWords(h) + (ap ? "" : h <= 12 ? " o'clock" : " hundred");
  else if (mins < 10) said = `${numberWords(h)} oh ${ONES[mins]}`;
  else said = `${numberWords(h)} ${numberWords(mins)}`;
  return said + ampm(ap);
}

function version(m, v, nums) {
  const parts = nums.split(".");
  const said = parts.map(intWords).join(parts.length >= 4 ? " dot " : " point ");
  return (v ? "version " : "") + said;
}

function unit(m, whole, dec, u) {
  if (u === "s" && !dec && whole.length >= 2 && whole.endsWith("0")) return m; // the 1990s, the 80s
  const [one, many] = UNITS[u];
  return `${amount(whole, dec)} ${whole === "1" && !dec ? one : many}`;
}

function letters(run) {
  if (/^[A-Z]+$/.test(run) || run.length <= 2 || (run.length <= 3 && !/^(?:[a-z]+|[A-Z][a-z]+)$/.test(run))) {
    return [...run.toUpperCase()].join(" ");
  }
  return run;
}

function digits(run) {
  if (run.length > 1 && run[0] === "0") return digitWords(run);
  if (run.length === 4) return yearWords(+run);
  return run.length < 4 ? numberWords(+run) : digitWords(run);
}

const MIXED = /[A-Za-z]\d|\d[A-Za-z]/;
const KEEP_PART = /^(?:\d+(?:st|nd|rd|th)|\d+0s|\d+)$/;
const HEX_ID = /^(?:0x[0-9a-fA-F]+|(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{4,})$/;

function token(tok) {
  if (!MIXED.test(tok) || HEX_ID.test(tok)) return tok;
  const out = [];
  for (const part of tok.split("-")) {
    if (!MIXED.test(part) || KEEP_PART.test(part)) {
      out.push(part);
      continue;
    }
    for (const r of part.match(/[A-Za-z]+|\d+/g)) out.push(/\d/.test(r[0]) ? digits(r) : letters(r));
  }
  return out.join(" ");
}

const MONTH_FULL = Object.fromEntries(MONTHS.map((m) => [m.slice(0, 3), m]));
const UNIT_SRC = Object.keys(UNITS).sort((a, b) => b.length - a.length).join("|");

// Present-tense "read" said "reed" (the owner, 2026-12-05: [the owner's words, omitted]
// ), only in clear patterns; a past "read" stays "red". spoken.py
// _READ_PRE, _READ_ALOUD and _READ_ONLY say the same.
const reed = (w) => (w === w.toUpperCase() ? "REED" : w[0] + "eed");
const READ_SUBJ = "(?:you|i|we|they|he|she|it|someone|anyone|everyone|somebody|anybody|everybody)";
const READ_PRE = new RegExp(
  String.raw`\b((?:to|please|let(?:['’]s|\s+(?:me|us|him|her|them))|[a-z]+['’]ll` +
    String.raw`|(?:will|would|can|could|should|shall|may|might|must|cannot|can['’]t|won['’]t` +
    String.raw`|wouldn['’]t|couldn['’]t|shouldn['’]t|do|does|did|don['’]t|doesn['’]t` +
    String.raw`|didn['’]t)(?:\s+not)?(?:\s+${READ_SUBJ})?)\s+)(read)(?![\w'’])`, "gi");
const READ_PAST_BEFORE = ["was", "were", "been", "being", "has", "had", "have", "is", "are", "be", "he", "she", "it",
  "who", "just", "already"].map((w) => String.raw`(?<!\b${w} )`).join("") + String.raw`(?<!['’]ve )(?<!['’]d )`;
const READ_ALOUD = new RegExp(READ_PAST_BEFORE + String.raw`\b(read)(?=\s+(?:(?:it|them|this|that|these|those)\s+)?(?:aloud|out\s+loud)\b` +
  String.raw`|\s+(?:it|them|this|that|these|those)\s+out\b)`, "gi");
const READ_ONLY = /\b(read)(?=-(?:only|write)\b)/gi;

// The rules, in order (spoken.py _RULES). Each: [regex, (match, ...groups) => spoken].
const RULES = [
  [READ_PRE, (m, pre, w) => pre + reed(w)],
  [READ_ALOUD, (m, w) => reed(w)],
  [READ_ONLY, (m, w) => reed(w)],
  [/(?<![\w/.-])(\d{4})-(\d{2})-(\d{2})(?![\w/-]|[.,]\d)/g, (m, y, mo, d) => date(+mo, +d, y) || m],
  [/(?<![\w/.-])(\d{1,2})\/(\d{1,2})\/(\d{4}|\d{2})(?![\w/]|[.,]\d)/g, (m, mo, d, y) => date(+mo, +d, y) || m],
  [/\b(Jan|Feb|Mar|Apr|Jun|Jul|Aug|Sep|Sept|Oct|Nov|Dec)\.?(?= \d{1,2}\b)/g, (m, mon) => MONTH_FULL[mon.slice(0, 3)]],
  [/(?<![\w/.-])(\d{1,2})\/(\d{1,2})(?![\w/]|[.,]\d)/g, slashPair],
  [/(?<![^\s(])-(?=\d)/g, () => "minus "],
  [/(?<![^\s(])~(?=\d)/g, () => "about "],
  [/(?<![\w.,/:-])(\d{1,3})-(\d{1,3})(?![\w/:-]|[.,]\d)/g, (m, a, b) => (+a < +b ? `${a} to ${b}` : m)],
  [/(?<![\w$€£])([$€£])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d{1,2}))?(?!\d)(?:(k|K|M|B|bn)(?![\w])| (thousand|million|billion|trillion)\b)?/g, money],
  [/(?<![\w:.,])([01]?\d|2[0-3]):([0-5]\d)(?![\d:]|[.,]\d)(?: ?([AaPp])\.?[Mm](?![A-Za-z]))?/g, time],
  [/(?<![\w:.,])(1[0-2]|0?[1-9]) ?([AaPp])\.?[Mm](?![A-Za-z])/g, (m, h, ap) => numberWords(+h) + ampm(ap)],
  [/(?<![\w.])([vV]?)(\d+(?:\.\d+){2,})(?![\w]|\.\d)/g, version],
  [/(?<![\w.])[vV](\d+)\.(\d+)(?![\w]|\.\d)/g, (m, a, b) => `version ${intWords(a)} point ${intWords(b)}`],
  [/(?<![\w.,])(\d+)(?:\.(\d+))?[x×](?!\w)/g, (m, a, b) => amount(a, b) + " times"],
  [/(?<![\w.,])(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))? ?%/g, (m, a, b) => amount(a, b) + " percent"],
  [new RegExp(String.raw`(?<![\w.,])(\d+)(?:\.(\d+))?(${UNIT_SRC})(?![\w])`, "g"), unit],
  [/(?<![\w.,])(\d{1,3}(?:,\d{3})+)(?:\.(\d+))?(?![\w%]|[.,]\d)/g, (m, a, b) => amount(a, b)],
  [/(?<![\w.,])(\d+)\.(\d+)(?![\w%]|[.,]\d)/g, (m, a, b) => amount(a, b)],
  [/(?<![\w.@'-])[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*(?![\w@]|[.-]\w)/g, token],
];

// -- the dictionary ------------------------------------------------------------------------------

/** Lines "Word = spoken form"; "#" starts a comment (spoken.py parse_lexicon). */
export function parseLexicon(text) {
  const out = [];
  for (let line of String(text || "").split(/\r?\n/)) {
    line = line.split("#")[0].trim();
    const eq = line.indexOf("=");
    if (eq < 0) continue;
    const word = line.slice(0, eq).trim();
    const say = line.slice(eq + 1).trim();
    if (word && say && word !== say) out.push([word, say]);
  }
  return out;
}

const variants = (w) => (/^[^a-z]+$/.test(w) ? [w] : [...new Set([w, w.toLowerCase(), w[0].toUpperCase() + w.slice(1)])]);
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\\-]/g, "\\$&");

let lex = new Map();
let lexRe = null;

/** Use this dictionary text (voice/pronounce.txt). */
export function setLexicon(text) {
  const next = new Map();
  for (const [word, say] of parseLexicon(text)) for (const v of variants(word)) if (!next.has(v)) next.set(v, say);
  lex = next;
  const alts = [...next.keys()].sort((a, b) => b.length - a.length).map(escapeRe).join("|");
  lexRe = next.size ? new RegExp(String.raw`(?<![\w.@])(?:${alts})(?![\w@]|\.\w)`, "g") : null;
}

/** Fetch the bridge's dictionary once (the page; node tests call setLexicon). */
export async function loadLexicon(fetcher = globalThis.fetch) {
  try {
    const r = await fetcher("api/pronounce");
    if (r.ok) setLexicon(await r.text());
  } catch {}
}
if (typeof window !== "undefined" && typeof fetch === "function") loadLexicon();

// -- applying it ---------------------------------------------------------------------------------

/** One rule over { s, map } (map[i]: the shown-text offset of s[i]). A replacement's first
 *  character maps to its source's start, the rest to its last character, so a span found in
 *  the spelled text ends where its source ends. */
function apply(state, re, fn) {
  const { s, map } = state;
  let out = "";
  const omap = [];
  let last = 0;
  re.lastIndex = 0;
  s.replace(re, (...args) => {
    const hasGroups = typeof args[args.length - 1] === "object";
    const at = args[args.length - (hasGroups ? 3 : 2)];
    const m = args[0];
    const rep = fn(...args.slice(0, args.length - (hasGroups ? 3 : 2)));
    out += s.slice(last, at);
    for (let i = last; i < at; i++) omap.push(map[i]);
    if (rep === m) {
      out += m;
      for (let i = at; i < at + m.length; i++) omap.push(map[i]);
    } else if (rep.length === m.length) {
      out += rep; // same length ("can you read" said "can you reed"): letter for letter
      for (let i = at; i < at + m.length; i++) omap.push(map[i]);
    } else {
      out += rep;
      for (let i = 0; i < rep.length; i++) omap.push(i === 0 ? map[at] : map[at + m.length - 1]);
    }
    last = at + m.length;
    return m;
  });
  out += s.slice(last);
  for (let i = last; i < s.length; i++) omap.push(map[i]);
  return { s: out, map: omap };
}

/** The spelled text and, for each of its characters, where it came from in `text`. */
export function spellMapped(text) {
  const src = String(text ?? "");
  let state = { s: src, map: Array.from({ length: src.length }, (_, i) => i) };
  for (const [re, fn] of RULES) state = apply(state, re, fn);
  if (lexRe) state = apply(state, lexRe, (m) => lex.get(m) ?? m);
  return state;
}

/** Dates, times, money, percentages, versions, speeds, letter-digit names and dictionary names
 *  said in words. Running it twice changes nothing more. spoken.py spell_for_speech.
 *  A copy block's fence lines in a raw line (an opening an agent wrote) are not said; its
 *  words are (copyblock.js unfenceCopy). */
export function spellForSpeech(text) {
  return spellMapped(unfenceCopy(text)).s;
}
