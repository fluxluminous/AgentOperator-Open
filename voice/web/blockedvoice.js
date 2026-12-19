// blockedvoice.js: a short line in the system voice when a session becomes blocked on a
//
// - Blocked: the roster row says "needs_attention" (the fleet's Notification hook: a permission
//   ask; the CLI's generic idle notice is already "idle" on the bridge). need_at (the hook's time,
//   bridge sessions.py attention_state) tells one ask from the next, so a second prompt in the
//   same turn is a new block; an old bridge without it: one line until the row leaves the state.
// - Once per block: what was said (or decided) is kept per session in the device's prefs, so a
//   reload never says it again. A session that unblocks before the gap comes is not said.
// - Only in a gap (inGap): nothing playing or queued, no talk open, nothing waiting to play after
//   one, the shell not speaking for the page, no reply sentence in the last moments. The line
//   then goes through the page's own speak path (app.js speakSystem), so mute, the device that
//   speaks and every other rule apply as they do to any line.
// - Setting "blockedVoice" (global, default on; settings.js / bridge settings.py). Off: nothing
//   is said and what is blocked meanwhile is noted as handled.
// Pure apart from the storage it is given; node tested (tests/blockedvoice.test.mjs).

export const SETTING = "blockedVoice";
export const SEEN_KEY = "blockedVoiceSeen";
export const SETTLE_MS = 2500; // quiet this long after speech or a reply sentence before the line
export const SEEN_MAX = 200;

const COUNT = ["", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine", "Ten"];

/** This row's block, as a key that changes for a new ask; null when it is not blocked. */
export function blockKey(row) {
  if (!row || row.state !== "needs_attention") return null;
  return row.need_at != null && row.need_at !== "" ? String(row.need_at) : "on";
}

/** "A, B and C". */
function listOf(names) {
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;
}

export const SAY_MAX = 60; // a plain "wants to ..." longer than this is not spoken

/** The spoken line: "Sketch2CNC is blocked and needs you." or "Two sessions are blocked:
 *  Sketch2CNC and SproutBot." With one session and what its prompt wants in plain words
 *  (paneprompt.py describe "say", e.g. "wants to query a database"), short enough to hear in
 *  one breath: "CoinProjects needs you: it wants to query a database." */
export function blockedLine(names = [], say = "") {
  const list = names.map((n) => String(n || "").trim()).filter(Boolean);
  if (!list.length) return "";
  const s = String(say || "").replace(/[.\s]+$/, "").trim();
  if (list.length === 1 && s && s.length <= SAY_MAX && /^(wants|asks|is asking)\b/.test(s) && !/[.!?;:](\s|$)/.test(s)) {
    return `${list[0]} needs you: it ${s}.`;
  }
  if (list.length === 1) return `${list[0]} is blocked and needs you.`;
  const n = COUNT[list.length] || String(list.length);
  return `${n} sessions are blocked: ${listOf(list)}.`;
}

export const SPEAK_MAX = 480; // characters of a description that are spoken (the bridge sends at most ~60 words)

/** One session's prompt line. Only who needs him, never the details of the request (the owner,
 *  "AntiChat needs
 *  a permission." when it is a permission prompt (the helper described it, or its plain words say it
 *  wants or asks something), else "AntiChat is blocked and needs you.". The description stays on the
 *  card and is spoken when he taps it (needsyou.js onReadDetails). speak and say only pick the words. */
export function promptStopLine(name, speak = "", say = "") {
  const n = String(name || "").trim();
  if (!n) return "";
  const d = String(speak || "").trim();
  const s = String(say || "").trim();
  if (d || /^(wants|asks|is asking)\b|permission/i.test(s)) return `${n} needs a permission.`;
  return `${n} is blocked and needs you.`;
}

/** A round stop that is only a terminal prompt, when no card came up for it (the owner, Dec 15, 9:05 PM)
 *  A block stop shows the menu and its buttons, or it
 *  is not a stop: he is never taken there. why (needsyou.js missOf): "none" (read: it asks nothing now,
 *  the block cleared on his way) or "unread" (the terminal could not be read) drop the stop for this
 *  block; "busy" or "" (another card is sending, a read cut short) keep it for the next tick. said: its
 *  blocked line was said to him lately; then one line closes it ("ZestFX's menu was just handled."),
 *  else nothing is said. Returns {drop, line}. */
export function promptMissPlan(why, name, said = false) {
  const drop = why === "none" || why === "unread";
  const n = String(name || "").trim();
  const line = drop && said && n ? (why === "none" ? `${n}'s menu was just handled.` : `${n}'s menu could not be read. It stays in the Sessions list.`) : "";
  return { drop, line };
}

/** The description said on its own when it came after the stop's plain line was spoken: "AntiChat:
 *  It wants to ...". "" when there is nothing to say. */
export function describedFollowLine(name, speak = "") {
  const n = String(name || "").trim();
  const d = String(speak || "").replace(/\s+/g, " ").trim();
  if (!n || !d || d.length > SPEAK_MAX) return "";
  return `${n}: ${/[.!?]$/.test(d) ? d : `${d}.`}`;
}

/** Is now a gap where the line may start? f: { speaking (the queue has something), talking
 *  (a talk open, dictating or composing), waiting (lines held for after a talk), away (the
 *  shell's background voice speaks for the page), quiet (replies held after a reload),
 *  replyAt (last reply sentence or text seen), playEnd (last speech ended), now }. */
export function inGap(f = {}) {
  if (f.speaking || f.talking || f.waiting || f.away || f.quiet) return false;
  const now = f.now ?? Date.now();
  return now - (f.replyAt || 0) >= SETTLE_MS && now - (f.playEnd || 0) >= SETTLE_MS;
}

export class BlockedWatch {
  /** storage: {get(k, d), set(k, v)} (the app's prefs). */
  constructor(storage) {
    this.storage = storage;
    const raw = storage.get(SEEN_KEY, null);
    this.seen = raw && typeof raw === "object" && !Array.isArray(raw) ? { ...raw } : {}; // sid -> key handled
    this.pending = new Map(); // sid -> { name, key }, waiting for a gap
  }

  _save() {
    const ids = Object.keys(this.seen);
    if (ids.length > SEEN_MAX) for (const id of ids.slice(0, ids.length - SEEN_MAX)) delete this.seen[id];
    this.storage.set(SEEN_KEY, this.seen);
  }

  /** The roster as it is now. rows: roster rows; nameOf(row): its shown name; on: the setting.
   *  A row missing from this list (a Mac that missed one poll) changes nothing.
   *  Returns the sessions newly waiting for a gap. */
  observe(rows = [], nameOf = (r) => r?.name || "", on = true) {
    const added = [];
    let changed = false;
    for (const r of rows || []) {
      const sid = r?.session_id;
      if (!sid) continue;
      const key = blockKey(r);
      if (key == null) {
        this.pending.delete(sid); // unblocked before the gap: not said
        if (sid in this.seen) (delete this.seen[sid], (changed = true));
        continue;
      }
      if (this.seen[sid] === key) {
        if (this.pending.has(sid)) this.pending.get(sid).name = nameOf(r) || this.pending.get(sid).name;
        continue;
      }
      this.seen[sid] = key;
      changed = true;
      if (on) {
        this.pending.set(sid, { name: nameOf(r) || "A session", key });
        added.push(sid);
      } else this.pending.delete(sid);
    }
    if (!on && this.pending.size) this.pending.clear();
    if (changed) this._save();
    return added;
  }

  /** The line to say now, for every session waiting (they leave the list), or null.
   *  sayOf(sid): what that session's prompt wants in plain words, if the page has read it. */
  take(sayOf = () => "", descOf = () => "") {
    if (!this.pending.size) return null;
    const sids = [...this.pending.keys()];
    let say = "";
    let desc = "";
    if (sids.length === 1) {
      try {
        say = sayOf(sids[0]) || "";
        desc = descOf(sids[0]) || "";
      } catch {}
    }
    const names = sids.map((s) => this.pending.get(s).name);
    const line = sids.length === 1 ? promptStopLine(names[0], desc, say) : blockedLine(names, say);
    this.pending.clear();
    return line ? { line, sids } : null;
  }
}
