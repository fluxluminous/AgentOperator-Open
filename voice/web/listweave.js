// RETIRED Dec 9, 2026, 7:55 PM: app.js no longer uses this module. No list item is a Lightning round
// stop; the agent that owns it is asked to prepare and presents it in its own words (liveround.js
// listStops). The owner: [the owner's words, omitted]
// Kept (pure, still node tested) as the record of H-047.
// listweave.js: his lists woven into Lightning round (H-047, Dec 8, 2026), the state of one pass,
// pure (no page). The rules of order and rhythm are listmix.js; app.js asks this module which list
// stop (if any) comes now and runs it through the list round's own one-item mode (listroundrun.js
// startOne), so a list stop reads and answers exactly as the list round does.
//
// The owner, Dec 8, about 2:20 to 2:30 AM: [the owner's words, omitted]
// To the
// rhythm (two agent questions, then one list item, the lists taking turns; three at a time once the
// questions are done): "That sounds good."
//
//   weaveLists(data, {mode, done, skips, doing, now})   the lists now, in round order (listmix
//        listOrder: quick, Important, due, the list's order; skipped to the bottom of their own list).
//        Only what may be offered unprompted: the list round's own filter (feedItems: not before its
//        time, not held for another context), not a feed whose own not_before is still ahead ("he
//        may start it himself"), not what was dealt with this pass (done: "feed:id").
//   createWeave({every, after})   one pass (Lightning round on, until it goes off or the page reloads):
//        question()                a question stop was reached (the rhythm counts them)
//        due(lists, {questions, own})   the list stop due now ({feed, item, batch}) or null.
//                                  questions: stops waiting; own: his own next (the next-agent control)
//        started(c) / finished(c, why)  a list stop began / ended ({batchEnded} when the batch of
//                                  three is over: the round then ends as any round end)
//        add(feed, id, why)        the list round dealt with it (no double visit)
//        passIds()                 "feed:id" of everything dealt with this pass
//        left(lists)               list items his next could still be offered (0: none from the lists)

import { listOrder, EVERY, AFTER, feeds as listFeedsInTurn, nextFeed } from "./listmix.js";
import { feedItems, feedsOf } from "./listround.js";

export const SETTING = "roundListWeave"; // the kill switch: false restores the round without list stops
export const SKIPS_KEY = "roundListSkips"; // the skip-to-bottom record (listmix.js skipAdd), by list
// Ends that leave the item where it is (not dealt with): he said stop, the round went off, he started
// the list round himself, a command or leave phrase took over.
const KEEP = new Set(["stop", "off", "replaced", "command"]);

const msOf = (v) => {
  const t = Date.parse(String(v || ""));
  return Number.isFinite(t) ? t : 0;
};

/** A fleet loop's Priority line ("1", "P2", "high") as listmix's Important (high, normal, low). */
export function importanceOf(p) {
  const t = String(p ?? "").trim().toLowerCase();
  if (!t) return "";
  const m = t.match(/\d+/);
  if (m) return Number(m[0]) <= 1 ? "high" : Number(m[0]) === 2 ? "normal" : "low";
  if (/^(?:high|urgent|critical|top)/.test(t)) return "high";
  if (/^low/.test(t)) return "low";
  return "normal";
}

export function weaveLists(data, { mode = "all", done = new Set(), skips = {}, doing = null, now = Date.now() } = {}) {
  const out = Object.fromEntries(listFeedsInTurn().map((f) => [f, []]));
  const feeds = feedsOf(mode);
  for (const feed of feeds) {
    const f = data?.[feed];
    if (!f?.ok) continue;
    if (f.not_before && msOf(f.not_before) > now) continue;
    const items = feedItems(f, { now, skipHeld: true })
      .filter((it) => !done.has(`${feed}:${it.id}`))
      .map((it) => (it.important || !it.priority ? it : { ...it, important: importanceOf(it.priority) }));
    out[feed] = listOrder(items, { skipped: skips?.[feed] || {} });
  }
  // He said "doing it now" earlier: the to-dos' next stop is the list round's own "done, or stopped?".
  if (doing?.id && feeds.includes("todos") && !done.has(`todos:${doing.id}`)) out.todos = [{ id: String(doing.id), doing: true }, ...out.todos.filter((it) => it.id !== doing.id)];
  return out;
}

/** The lists with the items the round cannot stop at taken out, all at once (Dec 9, 2026, L-217:
 *  at 12:21 PM a picked group's round walked fifteen items of agents left out of the group, one per
 *  tick, 16 s, before it could end). out(feed, item): "" (it may be a stop) or why not ("noowner":
 *  its agent has no row he can be put in; "unpicked": its agent is left out of the group). Returns
 *  {lists, out: [{feed, item, why}]}; the order of what stays is kept. */
export function listsFor(lists, out = () => "") {
  const kept = {};
  const gone = [];
  for (const [feed, items] of Object.entries(lists || {})) {
    kept[feed] = [];
    for (const item of items || []) {
      const why = out(feed, item) || "";
      if (why) gone.push({ feed, item, why });
      else kept[feed].push(item);
    }
  }
  return { lists: kept, out: gone };
}

export function createWeave({ every = EVERY, after = AFTER } = {}) {
  const s = { since: 0, turn: listFeedsInTurn()[0], batch: null, stop: null, paused: false, done: new Map() };
  const per = () => Math.max(1, Math.floor(Number(typeof every === "function" ? every() : every) || EVERY) - 1);
  const other = (f) => nextFeed(f);
  function take(lists) {
    const order = listFeedsInTurn();
    let f = "";
    for (let i = 0, g = s.turn; i < order.length && !f; i++, g = other(g)) if ((lists?.[g] || []).length) f = g;
    return f ? { feed: f, item: lists[f][0] } : null;
  }
  return {
    state: s,
    reset() {
      Object.assign(s, { since: 0, turn: listFeedsInTurn()[0], batch: null, stop: null, paused: false, done: new Map() });
    },
    question() {
      s.since += 1;
      s.batch = null; // a question came between: the next emptying is a new batch
    },
    due(lists, { questions = 0, own = false } = {}) {
      if (s.stop) return null;
      // Two questions reached since the last list item: one list item (also when they were the last).
      if (s.since >= per() && !(s.paused && !own)) {
        const t = take(lists);
        if (t) return { ...t, batch: false };
      }
      if (questions > 0) return null;
      // The questions are done: three at a time; the next three on his own next.
      if ((s.batch?.ended || s.paused) && !own) return null;
      const t = take(lists);
      return t && { ...t, batch: true, fresh: Boolean(s.batch?.ended) };
    },
    started(c) {
      s.stop = c;
      s.since = 0;
      s.turn = other(c.feed);
      if (c.batch) {
        if (!s.batch || s.batch.ended || c.fresh) s.batch = { n: 0, ended: false };
        s.batch.n += 1;
      }
    },
    finished(c, why = "answered") {
      if (s.stop === c) s.stop = null;
      if (!KEEP.has(why)) s.done.set(`${c.feed}:${c.item.id}`, why);
      if (why === "stop") s.paused = true; // no more list stops by themselves this pass; his next still offers them
      const batchEnded = Boolean(c.batch && s.batch && !s.batch.ended && s.batch.n >= (Number(after) || AFTER));
      if (batchEnded) s.batch.ended = true;
      return { batchEnded };
    },
    add(feed, id, why = "answered") {
      if (listFeedsInTurn().includes(feed) && id) s.done.set(`${feed}:${id}`, why);
    },
    passIds() {
      return new Set(s.done.keys());
    },
    left(lists) {
      return listFeedsInTurn().reduce((n, f) => n + (lists?.[f] || []).length, 0);
    },
  };
}
