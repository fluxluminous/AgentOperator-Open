// Test helper (not a test): the live round's view (liveround.js, L-240) with every agent of these loop
// items ready, its opening its first loop's line in the round's order. Since Dec 9, 7:05 PM the round
// never presents a stored Question line (Casey: [the owner's words, omitted]
// ): tests of the round's mechanics (holds, order, counts) that ran on the stored lines give
// the feed this view instead, so each agent's stop is its own opening.
import { orderItems } from "../loopround.js";

export function allReady(items = [], { n = 1, here = "", now } = {}) {
  const agents = {};
  for (const it of orderItems(items || [], now)) {
    if (!it?.sid || agents[it.sid]) continue;
    agents[it.sid] = { status: "ready", opening: it.line || `${it.agent} ${it.id}?`, n, loop: it.id, round: "r1" };
  }
  return { agents, here };
}

/** A live() for createLoopFeed that follows the feed's own items: allReady(feed.state.items). The
 *  returned function also has use(sid) (that agent's opening was presented: used) and at(sid) (he is
 *  at that agent's live stop: here). */
export function liveOf(getFeed, opts = {}) {
  const used = new Set();
  let here = opts.here || "";
  const fn = () => {
    const v = allReady(getFeed()?.state?.items || [], { ...opts, here });
    for (const sid of used) if (v.agents[sid]) v.agents[sid] = { ...v.agents[sid], status: "used" };
    return v;
  };
  fn.use = (sid) => used.add(sid);
  fn.at = (sid) => (here = sid || "");
  return fn;
}
