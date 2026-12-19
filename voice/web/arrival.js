// arrival.js: what is shown, said and marked heard when he arrives at an agent, by any route (the
// summary overhaul, .agent/handoff/summary-overhaul-design-2026-12-06.md part 3). One pure function,
// planArrival, owns it; app.js applies its answer and logs it (arrival-plan). Before, sixteen places
// decided (selectSession, pileview's waits and late looks, playSessionHeld, the round's reply choice,
// keptToOffer, the reload paths, the one-agent round) and the same situation gave different results
// (audit A3 to A21).
//
// The rule, as approved for him (Dec 6): "However you arrive at an agent, it does the same thing.
// Nothing new: it says nothing after the name. One or two new replies: it plays them in full, oldest
// first. Three or more: they fold into one summary bubble, and it says exactly what the bubble shows,
// with any question for you last. It never waits for the summary. If the summary isn't ready, the
// bubble shows a one-line headline per reply and it says those. It never plays replies hidden under
// a summary and never jumps back to something older."
//
// (headlines at
// once when the summary is late, never the newest reply in full, never a wait or the thinking sound;
// the direct answer to his last message is inside the one summary, nothing plays in full after it.)
// (pileview.js: the bubble opens and closes
// only by his hand; a fresh arrival starts folded.)
//
// The unheard set U comes from the bridge (pilesum.py brief: one list per session, quiet replies
// never in it), with the session list and the round's scan, so nothing here waits for the network.
// Replies this phone holds that the brief does not know yet (they came after it) join it.
//
// Nothing from before his latest message is in U (Dec 6, 6:12 PM)
// 6:17 PM, FitBot: a pile held replies from 11:13
// AM on): the bridge cuts at his latest turn, and the phone again at its own cut (beforesend.js,
// which also knows when his talk began). And a pile condenses or it is not a pile (6:17 PM): three
// or more replies with PILE_MIN_WORDS in all; fewer words play and show as they are.

import { backwardBlock } from "./forwardgate.js";
import { bubbleView, isPile, nwords, capWords, PILE_MIN } from "./pile.js";
import { prefacePlan } from "./unheard.js";
import { dropTwins, sameReply } from "./twins.js";

export { PILE_MIN };

/** The route of a selectSession `by` (blindname.js names). Silent routes show, never say. */
export function arrivalRoute(by = "tap") {
  if (by === "rapid") return "round";
  if (by === "chip" || by === "notice") return "notice";
  if (by === "button") return "button";
  if (by === "restore") return "reload";
  if (by === "wake" || by === "agent" || by === "mirror") return "silent";
  return "hand";
}

const nonEmpty = (texts) => (Array.isArray(texts) ? texts : []).some((t) => t && String(t).trim());
const firstSentence = (texts) => String((texts || []).find((t) => t && String(t).trim()) || "").trim();

/** U for sid: the bridge's turns, plus replies held on this phone it does not list yet (newer than
 *  the brief), oldest first. [{turn_id, t0 (ms), needs, kind, seen, headline, texts, text}]. */
/** A reply the agent marked [quiet] (declared kind "quiet", or its words start with the tag). */
export const quietReply = (t) => t?.kind === "quiet" || /^\s*\[quiet\]/i.test(String(t?.text || t?.headline || (Array.isArray(t?.texts) ? t.texts.find(Boolean) : "") || ""));

export function unheardSet(brief = null, held = []) {
  const ms = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : null;
  };
  const out = [];
  const have = new Set();
  const pileTurns = new Map(((brief?.pile?.turns) || []).map((t) => [String(t.turn_id), t]));
  for (const t of brief?.turns || []) {
    const id = String(t.turn_id);
    have.add(id);
    const p = pileTurns.get(id);
    out.push({ turn_id: id, t0: ms(t.t0), needs: Boolean(t.needs), kind: t.kind || null, seen: Boolean(t.seen), headline: t.headline || p?.headline || "",
      texts: Array.isArray(t.texts) ? t.texts : null, text: p?.text || (Array.isArray(t.texts) ? t.texts.filter(Boolean).join(" ") : ""),
      words: p?.text ? nwords(p.text) : Array.isArray(t.texts) ? nwords(t.texts.join(" ")) : null });
  }
  for (const h of held || []) {
    const id = String(h?.turn_id ?? "");
    if (!id || have.has(id) || !nonEmpty(h.texts)) continue;
    have.add(id);
    out.push({ turn_id: id, t0: ms(h.at), needs: Boolean(h.needs), kind: h.kind || null, seen: false, headline: capWords(firstSentence(h.shown || h.texts)),
      texts: h.texts, text: (h.shown || h.texts).filter(Boolean).join(" "), words: nwords(h.texts.join(" ")), local: true });
  }
  // One reply listed twice (two turn ids, the same words, first words within TWIN_MS: Dec 9,
  // PromoBot ext-4f09c6746f and ext-cbdb5e6646, 0.11 s apart) is one reply (twins.js).
  return dropTwins(out.sort((a, b) => (a.t0 ?? Infinity) - (b.t0 ?? Infinity))).kept;
}

/** The pile the bubble shows for U: the bridge's when it covers exactly U, else one made here from
 *  U's headlines, with the bridge's ready summary as the older part (prior) when all its replies are
 *  still in U. */
export function pileFor(brief, u) {
  const bp = brief?.pile || null;
  const ids = u.map((t) => t.turn_id);
  const same = bp && Array.isArray(bp.turns) && bp.turns.length === ids.length && bp.turns.every((t, i) => String(t.turn_id) === ids[i]);
  if (same) return bp;
  let prior = bp?.prior || null;
  if (bp && bp.state === "ready" && bp.summary?.text && (bp.turns || []).every((t) => ids.includes(String(t.turn_id)))) {
    prior = { changed: bp.summary.changed ?? bp.summary.text, needs: bp.summary.needs ?? "", covers: bp.turns.map((t) => String(t.turn_id)) };
  }
  const turns = u.map((t) => ({ turn_id: t.turn_id, t0: t.t0 ? t.t0 / 1000 : null, headline: capWords(t.headline), needs: t.needs, kind: t.kind, text: t.text || "" }));
  return { hash: `local-${ids.join(".")}`.slice(0, 120), local: true, count: u.length, state: "making", needs: u.some((t) => t.needs), turns, prior, summary: null };
}

/** The plan. route: arrivalRoute(by). brief: the bridge's U for sid (or null). held: this phone's
 *  held replies [{turn_id, at, texts, needs}]. roundItem: the round's own line ({kind, text}) or null:
 *  said last. canSpeak: this device may speak now (floor, talk-back, visible, not away). mark: the
 *  session's forward mark; spoken(turn, i): said here before (the restart guard). Returns {sid,
 *  route, kind ("none" | "raw" | "bubble"), show {fold, bubble, hash, landOn, turn}, pile, say
 *  [{kind: "bubble", text, hash, bubble} | {kind: "reply", turn, texts, at} | {kind: "line", text,
 *  item}], onHeardToEnd {heard, closeOwed, hash}, log}. */
/** Does U fold into one bubble? The bridge's word when its pile covers exactly U (yes) or when U is
 *  exactly its list and it made no pile (no); else the same rule here (pile.js isPile) with the
 *  words known.
 *  Dec 7, 8:55 PM, OPERATOR: the page drops replies settled at an earlier stop from the brief's
 *  turns (app.js arrivalInputs) but kept its pile, so U was one reply while the brief still said
 *  "pile": a one-reply bubble of headlines (and at 7:59 PM an empty one, n 0). Its pile is the
 *  bridge's word only for the replies it names. */
export function foldsU(brief, u) {
  const ids = u.map((t) => t.turn_id);
  const same = (list) => list.length === ids.length && list.every((x, i) => x === ids[i]);
  const bp = brief?.pile || null;
  if (bp && Array.isArray(bp.turns) && same(bp.turns.map((t) => String(t.turn_id)))) return ids.length > 0;
  if (!bp && same((brief?.turns || []).map((t) => String(t.turn_id)))) return false;
  const words = u.reduce((n, t) => n + (t.words ?? nwords(t.text || t.headline || "")), 0);
  return isPile(u, words);
}

// A reply that came while he was recording (the one exception, S-007; the owner, Dec 7, about 5:35 PM:
// The cut
// starts when his talk for his latest message began (beforesend.js), so such a reply is in U; it is
// from before his send (sentAt). When the round moved him on at once (DeskBot, 4:00:56 PM), it is
// said at his next arrival there, led by "From earlier:", and the first reply after his send by "To
// your latest:" (unheard.js prefacePlan, the same words). Only replies said in full carry them.
// fold: the catch-up summaries are on (setting replySummaries). Switched off at his request
// (the owner, Dec 10, 2026, about 9:20 AM)
// and "temporarily disable those"): every route
// then plays U as the Lightning round does, each reply in full, oldest first, under the same guards.
// reloadHeld(turn): a reply begun on this device before the page loaded, held silent until his press
// (reloadsilent.js; the owner, Dec 10, 2026); refused .
export function planArrival({ sid = "", route = "hand", brief = null, held = [], roundItem = null, canSpeak = true, mark = null, spoken = () => false, reloadHeld = () => false, forwardExempt = () => false, cut = 0, sentAt = 0, fold = true } = {}) {
  const all = unheardSet(brief, held);
  // From his latest message on (the phone's cut; the bridge already cut at his latest turn).
  const u = all.filter((t) => !cut || t.t0 == null || t.t0 >= cut); // [quiet] replies are refused below (la.quiet)
  const before = all.length - u.length;
  const silent = route === "silent";
  const speaks = canSpeak && !silent;
  const out = { sid, route, kind: "none", show: { fold: false, bubble: null, hash: null, landOn: "bottom", turn: null }, pile: null, say: [], onHeardToEnd: { heard: [], closeOwed: [], hash: null } };
  const refused = {};
  let why = u.length ? "" : "nothing new";
  // A Lightning round stop never folds into the summary bubble: the summary (a model's paraphrase)
  // or the headlines (first sentences cut to 8 words) would be words the agent did not say, said in
  // its name (the owner, Dec 9, 2026: nothing pre-written read to him in a round, no variant). There
  // the replies play as they are, oldest first; he can skip. Every other route keeps the pile.
  const unfolded = (route === "round" || !fold) && u.length > 0 && foldsU(brief, u);
  if (!unfolded && foldsU(brief, u)) {
    const pile = pileFor(brief, u);
    const v = bubbleView(pile);
    out.kind = "bubble";
    out.pile = pile;
    out.show = { fold: true, bubble: v.kind, hash: pile.hash, landOn: "bubble", turn: null };
    if (speaks && v.text) out.say.push({ kind: "bubble", text: v.text, hash: pile.hash, bubble: v.kind });
    out.onHeardToEnd = { heard: u.map((t) => t.turn_id), closeOwed: u.filter((t) => !t.needs).map((t) => t.turn_id), hash: pile.hash };
    why = v.kind === "summary" ? "summary ready" : v.kind === "mixed" ? "older summary plus headlines" : "headlines (summary not ready)";
  } else if (u.length) {
    out.kind = "raw";
    for (const t of u) {
      const texts = t.texts || [];
      // Never a reply a guard would refuse (forward only; never one heard to its end here).
      const idx = texts.map((x, i) => (x && String(x).trim() ? i : -1)).filter((i) => i >= 0);
      let no = null;
      if (!idx.length) no = "no-text";
      // A reply cut by his own jump away is owed (jumpcut.js, Dec 10, 2026): the forward gate never
      // holds it back. spoken(turn, i): played to its end here (a sentence begun and cut is not).
      else if (!forwardExempt(t.turn_id) && backwardBlock({ turn_id: t.turn_id, at: t.t0 }, mark)) no = "forward-gate";
      else if (idx.every((i) => spoken(t.turn_id, i))) no = "heard-to-end";
      else if (reloadHeld(t.turn_id)) no = "reload-started";
      if (no) {
        refused[no] = (refused[no] || 0) + 1;
        continue;
      }
      if (speaks) out.say.push({ kind: "reply", turn: t.turn_id, texts, at: t.t0 });
      out.show.landOn = out.show.landOn === "bottom" ? "turn" : out.show.landOn;
      out.show.turn ??= t.turn_id;
    }
    why = Object.keys(refused).length && !out.show.turn ? "every reply refused" : unfolded ? `${u.length} in full (${route === "round" ? "round" : "summaries off"}: no summary)` : u.length >= PILE_MIN ? `${u.length} short replies in full` : `${u.length} in full`;
  }
  const replies = out.say.filter((x) => x.kind === "reply");
  const leads = prefacePlan(replies, sentAt, (x) => x.at);
  replies.forEach((x, i) => leads[i] && (x.lead = leads[i]));
  if (roundItem?.text && speaks) out.say.push({ kind: "line", text: roundItem.text, item: roundItem.kind || null });
  out.log = {
    sid: String(sid).slice(0, 8), route, n: u.length, seen: u.filter((t) => t.seen).length, local: u.filter((t) => t.local).length,
    before: before || undefined, words: u.reduce((n, t) => n + (t.words ?? 0), 0),
    kind: out.kind, bubble: out.show.bubble || undefined, hash: out.show.hash || undefined, said: out.say.map((s) => s.kind),
    turns: out.say.filter((s) => s.kind === "reply").map((s) => s.turn), refused: Object.keys(refused).length ? refused : undefined,
    leads: leads.some(Boolean) ? replies.map((x) => x.lead || "").join(",") : undefined,
    line: roundItem?.kind || undefined, canSpeak: Boolean(canSpeak), why: silent ? "silent route" : !canSpeak ? "this device does not speak" : why,
    unfolded: unfolded || undefined,
  };
  return out;
}

/** Does the plan present anything at all (a stop with nothing is not a stop)? */
export const presents = (plan) => Boolean(plan && (plan.say.length || plan.show.fold));
/** The plan that decides whether sid is in his line (the next button, the double press, the swipe,
 *  the bolt's count): the round's plan without the reload hold. The hold (reloadsilent.js) only keeps
 *  a reply begun before the page loaded from sounding by itself; his own press that brings him there
 *  lifts it (ReloadSilence.arrived), so it never takes the agent out of his line. Until Dec 17, 2026
 *  it did: after every update reload the agent whose reply was playing (often the only one waiting)
 *  left the line as "every reply refused", and next found nobody until he messaged it again (his
 *  phone's client.log, rapid-reason-dropped reload-started at 11:59:45, 1:00:09 PM and 1:18:42 PM). */
export function linePlan(args = {}) {
  return planArrival({ ...args, route: "round", canSpeak: true, reloadHeld: () => false });
}

/** Replies of U the arrival's plan did not have (Dec 7, TideOS 4:18:29 PM: a [needs you] reply that
 *  ended 2 s before the round arrived was not in that arrival's brief yet, and the session's stream,
 *  opened after it ended, never carried it). A fresher brief while he is still there brings them:
 *  said after what is playing, oldest first, in full, as a reply arriving during playback is.
 *  plan: the arrival's plan; brief, held, cut, mark, spoken as planArrival; known(turn): this page
 *  already has it another way (its live stream, queued, settled, said by the late look before).
 *  Returns [{turn, texts, at}], the same guards as the plan (forward only, never heard to its end). */
export function lateReplies({ plan = null, brief = null, held = [], cut = 0, mark = null, spoken = () => false, reloadHeld = () => false, known = () => false, forwardExempt = () => false } = {}) {
  if (!plan) return [];
  const said = (plan.say || []).filter((x) => x.kind === "reply");
  const had = new Set([...said.map((x) => String(x.turn)), ...((plan.onHeardToEnd?.heard) || []).map(String)]);
  const out = [];
  for (const t of unheardSet(brief, held)) {
    if (had.has(t.turn_id) || known(t.turn_id)) continue;
    // A copy of a reply the plan says (or this look already added) under another id (twins.js).
    if ([...said, ...out].some((x) => sameReply({ texts: x.texts, at: x.at }, { texts: t.texts, at: t.t0 }))) continue;
    if (cut && t.t0 != null && t.t0 < cut) continue; // before his latest message: history (Dec 6, Dec 7)
    const texts = t.texts || [];
    const idx = texts.map((x, i) => (x && String(x).trim() ? i : -1)).filter((i) => i >= 0);
    if (!idx.length || (!forwardExempt(t.turn_id) && backwardBlock({ turn_id: t.turn_id, at: t.t0 }, mark)) || idx.every((i) => spoken(t.turn_id, i)) || reloadHeld(t.turn_id)) continue;
    out.push({ turn: t.turn_id, texts, at: t.t0 });
  }
  return out;
}
