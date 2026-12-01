// names.js: session names for the wake word (pure, node tested).
//
// The name is always the session's real name as Claude Code has it (the bridge reads it;
// rename it in Claude, never here). Nicknames are optional extra spoken addresses (up to 5)
// for "Hey" (and Quietly, Silently), matched in addition to the real name. Saved on the bridge
// (PUT /api/sessions/{id}/name {nicknames}, bridge app/names.py), which puts them on the row
// (nicknames) and into its aliases, so wake matching (bridge and wakeTargets here) uses them.
// The similarity rule mirrors app/names.py; both are tested against
// bridge/tests/fixtures/name_pairs.json.

export const MAX_NICKNAMES = 5;
export const MAX_LEN = 40;
export const MIN_LETTERS = 3;
export const COMMAND_WORDS = ["hey", "hi", "hello", "okay", "quietly", "silently", "send it", "send", "over", "that's all", "end message", "cancel", "never mind", "scratch that", "forget it", "standby", "stand by", "hands free", "let's talk", "conversation mode", "stop", "tell", "ask", "message", "yes", "no", "done"];
export const COMMON_WORDS = ["about", "again", "also", "back", "call", "check", "code", "come", "could", "down", "find", "fine", "first", "from", "good", "great", "help", "here", "home", "just", "know", "like", "look", "make", "more", "need", "next", "nice", "note", "open", "please", "read", "really", "right", "said", "same", "show", "some", "start", "sure", "talk", "test", "text", "thanks", "thank you", "that", "then", "there", "they", "thing", "think", "this", "time", "today", "update", "wait", "want", "well", "what", "when", "where", "which", "with", "work", "would", "write", "yeah", "your"];
const SIMILAR = 0.75;
const SIMILAR_WORD = 0.8;

/** Case and punctuation insensitive form: "Atlas-Bot" === "atlasbot". */
export const norm = (s) => String(s || "").toLowerCase().replace(/[^a-z0-9]/g, "");

function lev(a, b) {
  if (a === b) return 0;
  if (!a || !b) return a.length + b.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] !== b[j - 1] ? 1 : 0)));
    prev = cur;
  }
  return prev[b.length];
}

const DIGRAPHS = [["ph", "f"], ["th", "t"], ["sh", "s"], ["ch", "k"], ["ck", "k"], ["gh", ""], ["wh", "w"], ["wr", "r"], ["qu", "kw"], ["x", "ks"]];
const MAP = { b: "p", d: "t", g: "k", q: "k", z: "s", v: "f", j: "k" };
const VOWELS = new Set("aeiouy");

/** A metaphone-style sound key ("AtlasBot" -> "atlspt", "Clair" and "Claire" -> "klr"). */
export function phonKey(s) {
  let w = norm(s);
  if (w.startsWith("kn")) w = w.slice(1);
  for (const [a, b] of DIGRAPHS) w = w.split(a).join(b);
  w = w.replace(/c(?=[eiy])/g, "s").replace(/c/g, "k").replace(/[bdgqzvj]/g, (c) => MAP[c]);
  const out = [];
  for (let i = 0; i < w.length; i++) {
    const ch = w[i];
    const nxt = w[i + 1] || "";
    if (i && VOWELS.has(ch)) continue;
    if (i && ch === "h" && !VOWELS.has(w[i - 1])) continue;
    if (i && ch === "w" && !VOWELS.has(nxt)) continue;
    if (out.length && out[out.length - 1] === ch) continue;
    out.push(ch);
  }
  return out.join("");
}

const ratio = (a, b) => (!a || !b ? 0 : 1 - lev(a, b) / Math.max(a.length, b.length));

/** Why two names could be confused: "same", "sounds the same", "prefix", "close", or null. */
export function compare(a, b, prefix = true) {
  const na = norm(a), nb = norm(b);
  if (!na || !nb) return null;
  if (na === nb) return "same";
  const ka = phonKey(a), kb = phonKey(b);
  if (ka && ka === kb && ka.length >= 2) return "sounds the same";
  const [short, long] = na.length <= nb.length ? [na, nb] : [nb, na];
  if (prefix && short.length >= MIN_LETTERS && long.startsWith(short)) return "prefix";
  const bar = prefix ? SIMILAR : SIMILAR_WORD;
  if (ratio(na, nb) >= bar || (Math.min(ka.length, kb.length) >= 3 && ratio(ka, kb) >= bar)) return "close";
  return null;
}

export const cleanName = (s) => String(s || "").replace(/\s+/g, " ").trim().slice(0, MAX_LEN) || null;

/** Up to 5, trimmed, no repeats (case and punctuation insensitive), not the real name. */
export function cleanNicknames(nicks, name = null) {
  const seen = new Set(name ? [norm(name)] : []);
  const out = [];
  for (const raw of nicks || []) {
    const a = cleanName(raw);
    if (!a || seen.has(norm(a)) || norm(a).length < MIN_LETTERS) continue;
    seen.add(norm(a));
    out.push(a);
  }
  return out.slice(0, MAX_NICKNAMES);
}

/** A row's nicknames (an older bridge sent them as alternates). */
export const nicknamesOf = (s) => s?.nicknames || s?.alternates || [];

/** [[word, whose name, "name" | "nickname"]] for every other live session. */
function others(sessions, sid) {
  const out = [];
  for (const s of sessions || []) {
    if (s.session_id === sid || !s.live) continue;
    if (s.name) out.push([s.name, s.name, "name"]);
    for (const w of nicknamesOf(s)) if (w) out.push([w, s.name || "", "nickname"]);
  }
  return out;
}

/** Nicknames another session already answers to by nickname: [{word, session}] (the bridge
 *  refuses these). Another session's real name is a warning only. */
export function conflicts(nicknames, sessions, sid) {
  const taken = new Map();
  for (const [w, who, kind] of others(sessions, sid)) if (kind === "nickname" && !taken.has(norm(w))) taken.set(norm(w), who);
  return (nicknames || []).filter((w) => w && taken.has(norm(w))).map((w) => ({ word: w, session: taken.get(norm(w)) }));
}

/** Close calls that do not block, for the real name and each nickname:
 *  [{word, against, session, kind, why}] (as app/names.py). */
export function warnings(name, nicknames, sessions = [], sid = null) {
  const out = [];
  const oth = others(sessions, sid);
  for (const w of [name, ...(nicknames || [])].filter(Boolean)) {
    for (const [o, who, kind] of oth) {
      const why = compare(w, o);
      if (why && (why !== "same" || (kind === "name" && w !== name))) out.push({ word: w, against: o, session: who, kind: "session", why });
    }
    for (const [kind, words] of [["command", COMMAND_WORDS], ["common", COMMON_WORDS]]) {
      for (const c of words) {
        const why = compare(w, c, false);
        if (why) out.push({ word: w, against: c, session: null, kind, why });
      }
    }
  }
  return out;
}

/** One plain sentence per warning, with the fix (add a nickname) rather than a demand. */
export function warningText(w) {
  if (w.kind === "session") {
    if (w.why === "same") return `"${w.word}" is ${w.session}'s name: "Hey ${w.word}" could wake either.`;
    if (w.why === "prefix") {
      const [short, long] = norm(w.word).length < norm(w.against).length ? [w.word, w.against] : [w.against, w.word];
      return `"${short}" is the start of "${long}": if the end is misheard, it goes to ${short}.`;
    }
    return `"${w.word}" sounds close to ${w.session && norm(w.session) !== norm(w.against) ? `${w.session}'s "${w.against}"` : `"${w.against}"`}.`;
  }
  if (w.kind === "command") return `"${w.word}" sounds like "${w.against}", a word the app listens for.`;
  return `"${w.word}" sounds like the everyday word "${w.against}".`;
}

/** The nicknames sheet's one line on where the name came from (the row's name_source, from
 *  the bridge): Claude (a human set it there), the fleet persona, or the app's default. */
export function nameSourceHint(source) {
  if (source === "claude") return "Name from Claude. Rename changes it there too; add nicknames here.";
  if (source === "persona") return "Name from fleet. Rename sets it in Claude; add nicknames here.";
  return "Rename sets it in Claude; add nicknames here.";
}

// ---------- rename in Claude (bridge rename.py) ----------
export const MAX_NAME = 60;

/** What a typed new name would do: {name, error, canSave}. The bridge's own rule (one line,
 *  1 to 60 characters, no control characters, not starting with / or !), so Save is only
 *  offered for a name it will take. current: the row; the same name again is not a change. */
export function renameState(typed, current) {
  const raw = String(typed ?? "");
  const name = raw.replace(/\s+/g, " ").trim();
  let error = null;
  if (/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2060-\u2064\ufeff]/.test(raw)) error = "A name is one line of plain text.";
  else if (name.length > MAX_NAME) error = `A name can be at most ${MAX_NAME} characters.`;
  else if (/^[/!]/.test(name)) error = "A name cannot start with / or !.";
  const same = name === String(current?.name || "") && current?.name_source === "claude";
  return { name, error, canSave: Boolean(name) && !error && !same };
}

/** The one line under the field: what Save does to this session. */
export function renameNote(row) {
  if (row?.live) return "Renames it in Claude too. A running session is renamed when it is idle and nobody is typing in it.";
  return "Renames it in Claude too.";
}

/** "7:42 PM" (12-hour) for a time in ms. */
export function clock12(ms) {
  const d = new Date(ms);
  if (isNaN(d)) return "";
  const h = d.getHours();
  return `${h % 12 || 12}:${String(d.getMinutes()).padStart(2, "0")} ${h < 12 ? "AM" : "PM"}`;
}

/** A rename that waits for the session to be idle (the row's rename_pending), in a sentence. */
export function renameWaitText(p) {
  if (!p?.name) return "";
  const why = p.reason ? `: ${p.reason}` : "";
  const until = p.until ? ` Gives up at ${clock12(p.until)}.` : "";
  return `Waiting to rename it to "${p.name}"${why}.${until}`;
}

/** One line for the status line when a rename did not happen and its sheet is not open (closed
 *  while saving, or a "rename when it is idle" that gave up): what was asked, and why not. */
export function renameFailedText(name, why) {
  let w = String(why || "").trim();
  if (w && !/[.!?]$/.test(w)) w += ".";
  w = w.charAt(0).toUpperCase() + w.slice(1);
  return `Not renamed to "${name}".${w ? " " + w : ""}`;
}

/** A failed rename in plain words: {text, canWait}. canWait: the bridge says the session
 *  cannot take it right now, so "Rename when it is idle" is offered. */
export function renameError(err) {
  const body = err?.body && typeof err.body === "object" ? err.body : {};
  if ((err?.status === 404 || err?.status === 405) && !body.code) return { text: "This bridge can't rename yet. It needs an update.", canWait: false };
  return { text: body.detail || err?.detail || "Couldn't rename it.", canWait: Boolean(body.can_wait) };
}

/** The nicknames form's state from what is typed: {name, nicknames, conflicts, warnings,
 *  tooShort, canSave, changed}. current: the row ({name, nicknames}); its name is read-only. */
export function formState(current, typedNicks, sessions = []) {
  const sid = current?.session_id || null;
  const name = current?.name || "";
  const tooShort = (typedNicks || []).some((t) => cleanName(t) && norm(cleanName(t)).length < MIN_LETTERS);
  const nicknames = cleanNicknames(typedNicks, name);
  const c = conflicts(nicknames, sessions, sid);
  const changed = nicknames.join("\n") !== nicknamesOf(current).join("\n");
  return { name, nicknames, conflicts: c, warnings: warnings(name, nicknames, sessions, sid), tooShort, canSave: !tooShort && !c.length && changed, changed };
}

const HEY_WORDS = new Set(["hey", "hay", "hi", "he", "a", "ok", "okay", "k", "kay", "quietly", "silently", "pay", "play", "they"]);

/** "Test it": what the owner said, whether it woke this session, and a nickname to offer.
 *  r: the recognition answer ({text, wake, near}); s: the row being named.
 *  {heard, matched, other, close, suggest} (suggest: the heard name words, or null). */
export function testVerdict(r, s) {
  const heard = String(r?.text || "").trim();
  const matched = Boolean(r?.wake && r.wake.id === s.session_id);
  const other = r?.wake && r.wake.id && !matched ? r.wake.name || "another session" : null;
  const words = heard.replace(/[^A-Za-z0-9' ]+/g, " ").split(/\s+/).filter(Boolean);
  while (words.length && HEY_WORDS.has(words[0].toLowerCase())) words.shift();
  const said = words.slice(0, 4).join(" ");
  const own = [s.name, ...nicknamesOf(s)];
  const nearHit = (r?.near?.candidates || []).some((c) => c.id === s.session_id);
  const close = !matched && Boolean(said) && (nearHit || own.some((n) => compare(said, n) && compare(said, n) !== "same" || ratio(norm(said), norm(n)) >= 0.5));
  const suggest = close && norm(said).length >= MIN_LETTERS && !own.some((n) => norm(n) === norm(said)) ? said : null;
  return { heard, matched, other, close, suggest };
}
