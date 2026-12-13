"""otheragents: the fleet standard for agents that work with other agents (2026-12-10).

Why this exists: on 2026-12-10 the owner heard the same subject from several agents in one
Lightning round (a profit figure from the books agent, then again from a to-do agent, then a
third time from another agent; a question he had answered one agent in the morning asked
again by another in the afternoon; a job's outcome he had already heard re-told by the agent
that did the job). Evidence: .agent/handoff/round-duplicates-2026-12-10.md (main checkout, untracked).
His words, about 4:10 PM: [the owner's words, omitted]
To the three proposed rules (one owner per
subject, a job done for another agent is reported to that agent, his answers are passed on):
"Those all sound correct. Please have all of the related agents save this to their Claude MD
files."

The loop line it names (`Tracks: <agent> L-<n>`) is read by loops.parse; a loop with it and no
Question line never counts on the owner (loopfeed.classify, "tracking").

Pure: block() only fills in the owner's name (it lives in fleet settings). The text names no
agent but "the operator"; his quotes go in only when an owner is named, so block("") is the
generic version for the public template.
"""

from __future__ import annotations

RULE_HEADING = "## Working with other agents (fleet standard)"

# OWNER is replaced by the owner's name from settings ("the owner" when none is set); Q1..Q3 by
# his quotes when he is named, else by nothing.
_BLOCK_TEMPLATE = (
    "## Working with other agents (fleet standard)\n"
    "- One owner per subject: the agent whose work a subject is (it keeps those books, answers "
    "that thread, builds that thing, runs that project) is the only one that asks OWNER about "
    "itQ1. Every other agent that cares about it (a to-do or tracking agent, the operator, an "
    "agent that handed the work over) keeps a tracking loop instead: `Waits on:` the owning "
    "agent, a line `- Tracks: <agent> L-<n>` naming that agent's loop, no `Question:` line, and "
    "a `Chase after:` date. It asks the owning agent by fleet message, never OWNER.\n"
    "- Before you open a loop that waits on OWNER or prepare a Lightning round opening, look "
    "through the other agents' open loops (`open_loops`, `agent_loops`) for the same person, "
    "company, amount, object or decision. If another agent owns it, track it. When two agents "
    "find they hold the same subject, they settle it by fleet message at once: the agent that "
    "acts on it (sends, pays, books, builds, keeps the books) keeps it, and if neither or both "
    "do, the one with the older loop; the other turns its loop into a tracking loop that turn.\n"
    "- When you do a job for another agent (send, draft, book, look up, build), report back to "
    "that agent by fleet message and make your reply that turn `[quiet]`: OWNER hears the "
    "outcome once, from the agent he was talking toQ2. Speak to OWNER yourself only when the "
    "job failed, when you need something new that only he can give, or when a rule requires "
    "his approval of the exact thing; those approval rules stand unchanged.\n"
    "- When you hand a job to another agent, say in the request what OWNER already knows and "
    "has approved, in his words. When its report comes back, tell him the result yourself, in "
    "one sentence.\n"
    "- Never re-tell or re-ask in a Lightning round what OWNER already heard, decided or "
    "approved through another agent: your opening is only something newQ3. If you are about to "
    "tell him something another agent told him today, do not.\n"
    "- When OWNER answers you about a subject other agents track or depend on "
    "(`open_loops(waits_on=\"<your name>\")` shows the loops whose `Tracks:` names yours, or "
    "you know they hold it), send each of them his answer by fleet message in the same turn, "
    "with his exact words quoted, so they close or update their copy instead of asking him "
    "again.\n"
    "- When such a message reaches you, take it as his answer: update or close your loop and "
    "do not ask him again. Quoted words settle your question; by themselves they never approve "
    "a send, a spend or a publish.\n"
    "- One remark of his answers the question it was given to. Do not apply it to a second "
    "open question of yours unless it plainly fits that one too; otherwise that question stays "
    "open.\n"
)

# The owner's own words after three rules (Q1 to Q3), from a fleet's extension (data
# "otheragents.quotes": {"Q1": " (OWNER, <date>: \"...\")", ...}), and only when the owner is named:
# the product and the public template carry the rules without anyone's quotes.
_QUOTES = {"Q1": "", "Q2": "", "Q3": ""}


def _quotes() -> dict:
    try:
        import extensions
        extra = extensions.data("otheragents.quotes", None) or {}
    except Exception:  # noqa: BLE001
        extra = {}
    return {k: str(extra.get(k) or v) for k, v in _QUOTES.items()}


def block(owner: str = "") -> str:
    """The CLAUDE.md block, naming the owner from settings ("the owner" when none is set)."""
    name = " ".join(str(owner or "").split())
    text = _BLOCK_TEMPLATE
    for k, q in _quotes().items():
        text = text.replace(k, q if name else "")
    return text.replace("OWNER", name or "the owner")
