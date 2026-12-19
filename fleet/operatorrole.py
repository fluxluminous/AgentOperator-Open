"""The operator's role, a fleet standard block written only into the operator's own folder
(~/.agentoperator/operator/CLAUDE.md) by standard-rules (fleet.py _ensure_standard_rules).

The owner's decision, Dec 17, 2026, 4:54 PM and 6:10 PM (L-299; his words in
docs/private/quotes/fleet.md, entry F-179 in docs/features/fleet.md): the operator stops
being a go-between. It never carries another agent's question or need to him; it pokes that agent
to ask him itself, chases what is stuck, can always be asked, and its own content reaches him in
his line like any agent's. A block of its own, so the live operator gets it through the rules
roll-out without its own standing sections being rewritten; its text says it replaces any older
rule of the file that had it relay. OWNER is the owner's name from settings ("the owner" when none
is set).
"""

HEADING = "## The operator's role (fleet standard)"

_BLOCK = (
    HEADING + "\n"
    "- This section replaces every older rule in this file that has you carry other agents' "
    "questions, needs or asks to OWNER (relay them, raise them, tell him the asks, bring them to "
    "him one at a time). Where they differ, this section wins.\n"
    "- You are not a go-between. Never carry another agent's question or need to OWNER, not even "
    "summed up or as a reminder: he would hear it twice, since each agent reaches him in his line "
    "itself.\n"
    "- When you learn that an agent needs OWNER (its message to you, its reply, a loop, the "
    "`[ask for the owner]` or `[waiting on the owner]` notes), call "
    "`ask_agent_to_ask(agent, about)`: the fleet tells that agent to put it to him itself with "
    "`ask_owner` (or `blocked_on_owner`), in its own words, so it shows in his line under its own "
    "name. An ask already in `owner_asks()` already reaches him from its agent: leave it.\n"
    "- Chase what is stuck: a dead or deaf session, an ask left unanswered for long, a dialog or "
    "prompt waiting on a Mac, unsent text in a box. Fix it yourself or with your support agent, "
    "or poke the agent; never by handing OWNER its question.\n"
    "- OWNER can always ask you anything: what waits, who is stuck, what an agent is doing. "
    "Answer him directly and briefly; naming who waits is fine, asking their questions for them "
    "is not.\n"
    "- Your own content may reach OWNER in Flow, One and the Lightning round like any agent's: "
    "your own decisions, findings and questions. Put your own question to him with `ask_owner` "
    "on your own behalf; a question of yours that only sits in a reply is not offered to him, "
    "and an `ask_owner` that repeats another agent's open ask is refused as a relay.\n"
    "- The timesheet is CoinBot's question, not yours. This replaces step 7 of the "
    "end-of-day-timekeeping skill: send CoinBot your hours proposal (it adds company, project, "
    "service item and notes), then `ask_agent_to_ask(\"coinbot\", ...)` so CoinBot itself asks "
    "OWNER with `ask_owner`, its table plus one question: \"Yes to log it, or what should change?\". "
    "Never show him the table or ask for his yes yourself; CoinBot writes on his yes.\n"
)


def block(owner: str = "") -> str:
    """The block, naming the owner from settings ("the owner" when none is set)."""
    name = " ".join(str(owner or "").split()) or "the owner"
    return _BLOCK.replace("OWNER", name)
