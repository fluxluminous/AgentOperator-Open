// poke.js: Poke agents, the Flow button's hold menu (the owner, Dec 17, 2026; docs/features/voice-app.md V-177).
// One tap asks the agents in his selected group (everyone when none) to ask for what they need now.
// The bridge (poke.py) decides who and logs it; the page only says what happened, briefly.

/** The request body. agents: [{key, sid}] in the menu; has(key): in the group; narrowed: the group is
 *  fewer than everyone; leftOut: sids the page leaves out of rounds (skipped unless in the group). */
export function pokeBody({ agents = [], has = () => true, narrowed = false, leftOut = [] } = {}) {
  return {
    group: narrowed ? agents.filter((a) => has(a.key)).map((a) => a.sid).filter(Boolean) : null,
    left_out: [...new Set(leftOut.filter(Boolean))],
  };
}

/** The short confirmation for the bridge's answer ({poked, recent}), or for no answer at all. */
export function pokeLine(res) {
  if (!res || res.ok === false) return "Could not poke agents";
  const n = Number(res.poked) || 0;
  if (n > 0) return `Poked ${n} agent${n === 1 ? "" : "s"}`;
  if (Number(res.recent) > 0) return "Already poked a moment ago";
  return "No agents to poke";
}
