"""systemasks: the fleet standard that keeps people out of Terminal for the system itself
(2026-12-10).

Why this exists: on 2026-12-10 an agent on Greta's Mac asked her to run a tmux command. The
owner's words: [the owner's words, omitted]

Scope, his clarification the same day:
it is about Agent Operator itself; an agent's own technical project with a technical user is
not covered (.claude/memory/feedback_users_never_see_terminal.md).

Pure: block() takes the owner's name only for the same signature as the other blocks; the
text names "the person" (the one at the Mac or phone, owner or not).
"""

from __future__ import annotations

RULE_HEADING = "## Agent Operator itself (fleet standard)"

_BLOCK = (
    "## Agent Operator itself (fleet standard)\n"
    "- For anything about Agent Operator itself, never ask the person to use Terminal or tmux "
    "or to deal with technical details: do it yourself, or tell the operator. Your own "
    "project's technical work with a technical user is not covered. This includes setup, "
    "restarts, permission mode, updates, connecting, waking or fixing agents, and sign-in; the "
    "one exception is the documented one-line install on a brand new Mac.\n"
)


def block(owner: str = "") -> str:  # noqa: ARG001 (same signature as the other blocks)
    """The CLAUDE.md block."""
    return _BLOCK
