"""newsessions: the fleet standard for new visible sessions and helpers (2026-12-06).

Why this exists: on 2026-11-24 an agent started a helper as its own visible session and the
owner asked [the owner's words, omitted]. On 2026-12-05 he
settled it: [the owner's words, omitted]

(R-056). The fleet enforces it: create_scratch_session
(fleet/apptools.py) is refused unless his exact words pass the owner-quote check as
"confirmed"; create_persona already needs his approval press.

The text source only: not yet in _ensure_standard_rules, so nothing rolls it out to agents'
CLAUDE.md until the owner says so (add one entry there, as screencontrol's).

Pure: block() only fills in the owner's name (it lives in fleet settings).
"""

from __future__ import annotations

RULE_HEADING = "## New sessions (fleet standard)"

# OWNER is replaced by the owner's name from settings ("the owner" when none is set).
_BLOCK_TEMPLATE = (
    "## New sessions (fleet standard)\n"
    "- Helpers run as sub-agents (the Agent tool) inside your own session, never as a new "
    "visible session in OWNER's list.\n"
    "- Create a visible session (`create_scratch_session`) only with OWNER's explicit spoken "
    "yes to that session: pass his exact words as `owner_quote`. The fleet checks them and "
    "refuses without a confirmed quote; a quote only typed at the Mac or not found is not "
    "enough. A persona (`create_persona`) needs his approval press.\n"
)


def block(owner: str = "") -> str:
    """The CLAUDE.md block, naming the owner from settings ("the owner" when none is set)."""
    name = " ".join(str(owner or "").split()) or "the owner"
    return _BLOCK_TEMPLATE.replace("OWNER", name)
