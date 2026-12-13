// receipts.js: tell the bridge what the owner actually heard and saw of each reply.
// Batches per turn and posts {turn_id, heard, unheard, seen} to
// POST api/sessions/<id>/receipts. The bridge treats unreported sentences as unheard.

import { DRIVING_NOTE } from "./driving.js";
import { BRIEF_NOTE } from "./wake.js";

/** The owner's message without the bridge's prefix: the flag "[<his name> has not seen or heard
 * your last reply]" (any name: the bridge writes the configured one), or the older "[voice: ...]"
 * note still in past transcripts, and without the paste wrapper around a long one. */
const BRIDGE_NOTE_RE = /^\[(?:voice: [^\]]*|[^\]\n]{1,60} has not seen or heard your last reply)\]\s*/;
// A long message typed into the terminal is recorded as <pasted_content id="..">words</..>
// (Claude Code's paste wrapper): his words are what is inside.
const PASTE_WRAP_RE = /^\s*<pasted_content[^>]*>\s*([\s\S]*?)\s*<\/pasted_content[^>]*>\s*$/;
export function unwrapPaste(text) {
  const m = PASTE_WRAP_RE.exec(String(text ?? ""));
  return m ? m[1] : String(text ?? "");
}
// Driving mode's line after his words (driving.js; the relay types it on one line), and a
// "Briefly" message's line (wake.js BRIEF_NOTE, before the driving line when both are on).
const tailRe = (note) => new RegExp("\\s*" + note.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "\\s*$");
const DRIVING_RE = tailRe(DRIVING_NOTE);
const BRIEF_RE = tailRe(BRIEF_NOTE);
// A message that arrived late (bridge latenote.py, Dec 6): the line saying when he said it, right
// after his words (other notes may follow it).
export const LATE_NOTE_RE = /\s*\[Sent at \d{1,2}:\d{2} [AP]M, arrived \d+ min late\]/g;
// A message another app of his sent (bridge scoped.py, eg FitBridge): one line after his words.
const VIA_RE = /\s*\[sent from ([A-Za-z][A-Za-z0-9 ]{0,30})\]\s*$/;
// The app's note under his answer to a loop question (loopround.js loopNote, Dec 7): "(App note: ...)"
// on its own line after his words. For the agent only, never in his bubble.
export const APP_NOTE_RE = /\s+\(App note: [^\n]*\)(?=[ \t]*(?:\n|$))/g; // (also when typed onto one line)
// A feedback note the app typed as his message (bridge feedback.py, Dec 7): after his words and his
// attachment line, the agent-only block "(Feedback context fb-...: ...)" with what the app showed,
// to the end of the message (on its own lines, or on one line as a terminal pane gets it). For the
// agent only, never in his bubble.
export const FEEDBACK_CONTEXT_RE = /\s*\(Feedback context fb-[\w-]+:[\s\S]*$/;
export function stripBridgeNote(text) {
  return unwrapPaste(text).replace(FEEDBACK_CONTEXT_RE, "").replace(BRIDGE_NOTE_RE, "").replace(DRIVING_RE, "").replace(BRIEF_RE, "").replace(VIA_RE, "").replace(LATE_NOTE_RE, "").replace(APP_NOTE_RE, "");
}
/** The app a message came from ("FitBridge"), or null for his own. */
export function viaClient(text) {
  const m = VIA_RE.exec(unwrapPaste(text).replace(DRIVING_RE, "").replace(BRIEF_RE, ""));
  return m ? m[1] : null;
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
