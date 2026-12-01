// receipts.js: tell the bridge what the user actually heard and saw of each reply.
// Batches per turn and posts {turn_id, heard, unheard, seen} to
// POST api/sessions/<id>/receipts. The bridge treats unreported sentences as unheard.

import { DRIVING_NOTE } from "./driving.js";

/** The user's message without the bridge's prefix: the flag "[the owner has not seen or heard
 * your last reply]", or the older "[voice: ...]" note still in past transcripts, and without
 * the paste wrapper around a long one. */
const BRIDGE_NOTE_RE = /^\[(?:voice: [^\]]*|the owner has not seen or heard your last reply)\]\s*/;
// A long message typed into the terminal is recorded as <pasted_content id="..">words</..>
// (Claude Code's paste wrapper): the user's words are what is inside.
const PASTE_WRAP_RE = /^\s*<pasted_content[^>]*>\s*([\s\S]*?)\s*<\/pasted_content[^>]*>\s*$/;
export function unwrapPaste(text) {
  const m = PASTE_WRAP_RE.exec(String(text ?? ""));
  return m ? m[1] : String(text ?? "");
}
// Driving mode's line after the user's words (driving.js; the relay types it on one line).
const DRIVING_RE = new RegExp("\\s*" + DRIVING_NOTE.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*$");
export function stripBridgeNote(text) {
  return unwrapPaste(text).replace(BRIDGE_NOTE_RE, "").replace(DRIVING_RE, "");
}

export class ReceiptTracker {
  /** post(sessionId, body) -> Promise */
  constructor(post, delayMs = 300) {
    this.post = post;
    this.delayMs = delayMs;
    this.pending = new Map(); // "sid turn" -> {sid, turn_id, heard:Set, unheard:Set, seen}
    this.timer = null;
  }

  _rec(sid, turnId) {
    const key = `${sid} ${turnId}`;
    let r = this.pending.get(key);
    if (!r) {
      r = { sid, turn_id: turnId, heard: new Set(), unheard: new Set(), seen: null, muted: false };
      this.pending.set(key, r);
    }
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), this.delayMs);
    return r;
  }

  heard(sid, turnId, index) {
    if (sid && turnId != null && index != null) this._rec(sid, turnId).heard.add(index);
  }

  unheard(sid, turnId, index) {
    if (sid && turnId != null && index != null) this._rec(sid, turnId).unheard.add(index);
  }

  /** Not spoken because talk-back is muted. */
  muted(sid, turnId, index) {
    if (sid && turnId != null) {
      const r = this._rec(sid, turnId);
      r.muted = true;
      if (index != null) r.unheard.add(index);
    }
  }

  seen(sid, turnId, visible) {
    if (sid && turnId != null) {
      const r = this._rec(sid, turnId);
      r.seen = Boolean(visible) || r.seen === true;
    }
  }

  /** Send everything now (awaited before a new message so the bridge is up to date). */
  async flush() {
    clearTimeout(this.timer);
    const batch = [...this.pending.values()];
    this.pending.clear();
    await Promise.all(
      batch.map((r) =>
        this.post(r.sid, { turn_id: r.turn_id, heard: [...r.heard], unheard: [...r.unheard], seen: r.seen, muted: r.muted }).catch(() => {
          // Offline or the bridge restarting: keep it and send it with the next batch.
          const key = `${r.sid} ${r.turn_id}`;
          const cur = this.pending.get(key);
          if (!cur) this.pending.set(key, r);
          else {
            r.heard.forEach((i) => cur.heard.add(i));
            r.unheard.forEach((i) => cur.unheard.add(i));
            cur.seen = cur.seen || r.seen;
            cur.muted = cur.muted || r.muted;
          }
          clearTimeout(this.timer);
          this.timer = setTimeout(() => this.flush(), 5000);
        })
      )
    );
  }
}
