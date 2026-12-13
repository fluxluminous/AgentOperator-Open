// agentstep.js: the button actions "Next agent" and "Previous agent" (catalogue ids agentNext,
// agentPrev; B-066). The owner, 2026-12-07, about his multi-button remote: [the owner's words, omitted]
//
//
//
//
// 
//
// The speaking half is not here: on Left and Right a reply speaking or paused already skips a
// sentence whatever the press is set to (sidekeys.js speakingPress). This file only decides where
// a press with nothing speaking goes, and it owns no order of its own:
//  - Lightning round on: the round's own next and back, the same targets as its edge swipes and
//    the talk button's double press there (app.js rapidSkipTarget, rapidBackTarget; its triple
//    press leaves the round since Dec 10).
//  - Off: the session after (or before) the one on screen in the side list's own order (app.js
//    visibleSorted: pins first, then his sort, hidden rows left out), skipping rows he cannot talk
//    to, through edgeswipe.js neighborSession (the edge swipes' step). No wrap at the ends.
// Never over his words (nexturgent.js blockedNow, as "Next most urgent agent").
//
// Pure, node tested (tests/agentstep.test.mjs).

import { neighborSession } from "./edgeswipe.js";
import { blockedNow } from "./nexturgent.js";

export const AGENT_NEXT = "agentNext";
export const AGENT_PREV = "agentPrev";
export const AGENT_STEP = new Set([AGENT_NEXT, AGENT_PREV]);

/**
 * Where one press goes. dir: "next" | "prev". round: Lightning round is on. roundNext: the round's
 * next target (rapidSkipTarget) or null; roundBack: its back target (rapidBackTarget) or null.
 * list: the side list's rows in its order; activeId: the session on screen; ok(row): he can talk
 * to it. talking / promptHeld: as nexturgent.js blockedNow.
 * Returns { how: "round-next", to } | { how: "round-back", to } | { how: "list", sid } |
 * { how: "none", why }.
 */
export function agentStepPlan(dir, { round = false, roundNext = null, roundBack = null, list = [], activeId = "", ok = () => true, talking = false, promptHeld = false } = {}) {
  const blocked = blockedNow({ talking, promptHeld });
  if (blocked) return { how: "none", why: blocked };
  const next = dir === "next";
  if (round) {
    if (next) return roundNext ? { how: "round-next", to: roundNext } : { how: "none", why: "round-nobody-waiting" };
    return roundBack ? { how: "round-back", to: roundBack } : { how: "none", why: "round-nobody-before" };
  }
  const row = neighborSession(list || [], activeId, next ? "next" : "prev", ok);
  if (row?.session_id) return { how: "list", sid: row.session_id };
  return { how: "none", why: (list || []).some((s) => ok(s)) ? "end-of-list" : "empty-list" };
}
