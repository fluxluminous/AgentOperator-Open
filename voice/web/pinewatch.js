// pinewatch.js: what a PineTime watch shows (a device dedicated to taking in this data).
//
// The watch runs our InfiniTime fork (protocol v1, ButtonLinkPure.swift WatchStatus): its side
// button and a touch hold on its Agent face are a talk button like the Pryme ring, and it shows
// the agent's name and state with a vibration per cue. The page says what is true while it
// runs; with the page frozen the app says it itself (ButtonLink.swift watchNative).
//
//   state  listening (the owner's voice is taken) > sending > thinking (the state sounds' own inputs,
//          statesound.js), replied (the reply to the owner's message ended), failed, idle
//   cue    listening started, sent, reply arrived, failed: each is one vibration pattern on the
//          watch, so it is sent once, on the change
//
// After the owner's message the watch keeps Sending or Thinking until the reply (the thinking sound
// stops at the reply's first sentence, before it ends), for at most HOLD_MS. Switching agent
// starts over at idle. Nothing is sent twice: unchanged and no cue, nothing goes.
// Older shells have no setWatch: the first refusal turns this off.

export const HOLD_MS = 5 * 60 * 1000;

/** The next status (pure). prev: {name, state, preview, at}; inp: {name, listening, sending,
 *  thinking}. Returns {name, state, cue, preview, at}; cue is "" for none. */
export function nextStatus(prev, inp, now) {
  const p = prev || { name: "", state: "idle", preview: "", at: now };
  const name = String(inp?.name || "");
  const active = inp?.listening ? "listening" : inp?.sending ? "sending" : inp?.thinking ? "thinking" : "";
  const same = name === p.name;
  if (active) {
    let cue = "";
    if (active === "listening" && p.state !== "listening") cue = "listening";
    else if (active === "sending" && p.state !== "sending") cue = "sent";
    else if (active === "thinking" && p.state === "listening") cue = "sent";
    if (active === p.state && same) return { ...p, cue: "" };
    return { name, state: active, cue, preview: "", at: now };
  }
  if (!same) return { name, state: "idle", cue: "", preview: "", at: now };
  if (p.state === "listening") return { name, state: "idle", cue: "", preview: "", at: now }; // let go, nothing sent
  if ((p.state === "sending" || p.state === "thinking") && now - p.at > HOLD_MS) return { name, state: "idle", cue: "", preview: "", at: now };
  return { ...p, cue: "" }; // sending or thinking until the reply; replied and failed stay
}

export class PineWatch {
  /** send({name, state, cue?, preview?}) returns a promise (Capacitor ButtonLink.setWatch). */
  constructor({ send, now = () => Date.now() } = {}) {
    this.sendFn = send;
    this.now = now;
    this.cur = null;
    this.off = false;
    this.sent = 0;
  }

  /** From the state sounds' inputs, on every change (app.js syncSound). */
  sync(inp) {
    this.put(nextStatus(this.cur, inp, this.now()));
  }

  /** The reply to the owner's message ended (turn_end). */
  replied(name, text = "") {
    this.put({ name: String(name || ""), state: "replied", cue: "replied", preview: String(text || "").replace(/\s+/g, " ").trim().slice(0, 160), at: this.now() });
  }

  /** A turn of this agent ended (turn_end): the reply, if the watch waits on the owner's message
   *  (sending or thinking); any other turn changes nothing. */
  turnEnded(name, text = "") {
    const c = this.cur;
    if (!c || c.name !== String(name || "") || (c.state !== "sending" && c.state !== "thinking")) return false;
    this.replied(name, text);
    return true;
  }

  /** The session failed (an error event). */
  failed(name) {
    this.put({ name: String(name || ""), state: "failed", cue: "failed", preview: "", at: this.now() });
  }

  put(s) {
    const prev = this.cur;
    this.cur = { name: s.name, state: s.state, preview: s.preview || "", at: s.at };
    const changed = !prev || prev.name !== s.name || prev.state !== s.state || prev.preview !== (s.preview || "");
    if (!changed && !s.cue) return;
    if (prev && !changed) this.cur.at = prev.at;
    this.emit({ name: s.name, state: s.state, ...(s.cue ? { cue: s.cue } : {}), ...(s.preview ? { preview: s.preview } : {}) });
  }

  emit(msg) {
    if (this.off || typeof this.sendFn !== "function") return;
    this.sent++;
    let r;
    try {
      r = this.sendFn(msg);
    } catch {
      this.off = true;
      return;
    }
    if (r && typeof r.catch === "function") {
      r.catch((e) => {
        if (String(e?.code || e?.message || e).toUpperCase().includes("UNIMPLEMENTED")) this.off = true; // an older shell
      });
    } else if (r === undefined) this.off = true; // no plugin method at all
  }
}
