// convlead.js: "Conversation" before a conversation loop in Lightning round (L-175, Dec 7 2026), pure.
//
// The owner, Dec 7 about 11:52 AM, asked whether the round should say [the owner's words, omitted] or [the owner's words, omitted]
// before each stop: [the owner's words, omitted]
// . Earlier that morning: [the owner's words, omitted]
//
// 
//
// So: a loop stop whose loop carries `Kind: conversation` (fleet loopfeed.py loop_kind) has the one
// word said as a preface (meta.lead, the same mechanism as "From earlier:") at the start of its
// question's clip, in the agent's voice. Every other stop says nothing extra. Said once per stop
// (ref and sig, as loopround.js loopKey): marked when that clip starts sounding (app.js onPlay), kept
// in prefs so a return to the same stop or an update reload does not say it again; a stop he skips
// before its clip starts was never marked. Node tested (tests/convlead_1207.test.mjs).

/** The one approved word (the owner, Dec 7). */
export const CONVERSATION_LEAD = "Conversation.";
/** The prefs key of the stops it was said for: {ref: {sig, at}}. */
export const PREF = "loopConvSaid";
/** How long a mark is kept (a loop's stop is offered again 24 h after an answer at most). */
export const KEEP_MS = 7 * 24 * 3600 * 1000;
const MAX = 200;

/** The loop carries Kind: conversation (only the loop's own Kind line, never the stop's kind). */
export const isConversationLoop = (it) => String(it?.loop_kind || "").trim().toLowerCase() === "conversation";

/** Already said for this stop (same loop, same question). */
export const saidFor = (said, it) => Boolean(it?.ref && said?.[it.ref] && said[it.ref].sig === (it.sig || ""));

/** The preface for this loop stop: CONVERSATION_LEAD, or "" (not a conversation, or said already). */
export function conversationLead(it, said = {}) {
  return it?.ref && isConversationLoop(it) && !saidFor(said, it) ? CONVERSATION_LEAD : "";
}

/** The speak() meta for a loop stop's question: {lead, convLead: ref|sig} or {}. */
export function leadMeta(it, said = {}) {
  const lead = conversationLead(it, said);
  return lead ? { lead, convLead: { ref: it.ref, sig: it.sig || "" } } : {};
}

/** The store with this stop marked as said (old marks dropped, at most MAX kept). */
export function markSaid(said = {}, mark = null, now = Date.now()) {
  const out = {};
  for (const [k, v] of Object.entries(said || {})) if (v && now - Number(v.at || 0) < KEEP_MS) out[k] = v;
  if (mark?.ref) {
    delete out[mark.ref];
    out[mark.ref] = { sig: mark.sig || "", at: now };
  }
  const keys = Object.keys(out);
  for (const k of keys.slice(0, Math.max(0, keys.length - MAX))) delete out[k];
  return out;
}
