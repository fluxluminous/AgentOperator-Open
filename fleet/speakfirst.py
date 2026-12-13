"""speakfirst: the fleet standard for a one-line headline before any work (2026-12-06).

Why this exists: from button release to the first spoken word the owner waited a median 9.3 s
on Dec 5 (p90 21.8 s), and about 8 s of it was the agent working in silence before it wrote
any text. The voice bridge speaks every text block as soon as Claude Code writes it to the
transcript (voice/bridge/app/relay.py Follower.feed), so a short line written before the first
tool call is heard within seconds. The operator ran this as a trial from Dec 1 (its own
CLAUDE.md, "Speak first (OperatorLab trial ...)"): delivered to first text went from 8.6 s to
5.5 s median. The owner approved it for every agent on Dec 5, about 11:58 PM: [the owner's words, omitted]
(.agent/handoff/fast-voice-design-2026-12-05.md, stage 1; feature S-004).

The headline carries no reply-kind marker: the bridge takes a turn's kind from its first text
block (quietmode.TurnMode), so a marker on the headline would label the whole turn before the
work is done. The kind marker stays on the final reply.

Pure: block() only fills in the owner's name (it lives in fleet settings).
"""

from __future__ import annotations

import re

RULE_HEADING = "## Speak first (fleet standard)"

# OWNER is replaced by the owner's name from settings ("the owner" when none is set).
_BLOCK_TEMPLATE = (
    "## Speak first (fleet standard)\n"
    "- When OWNER speaks or writes to you, your first output, before any tool call, sub-agent "
    "or long thought, is one headline under 10 words: what you understood or what you are "
    "about to do (\"Checking the deploy log.\", \"Yes. Two things.\"). The voice app speaks it "
    "to him at once, so he hears you in seconds instead of after the whole turn.\n"
    "- The headline is its own short text with no marker. Then do the work. Your final reply "
    "starts with its kind marker as usual, leads with the answer and does not repeat the "
    "headline.\n"
    "- If the answer needs no work, skip the headline and just answer.\n"
    "- Never on a turn OWNER did not start (fleet messages, task notifications, `[quiet]` "
    "turns): those stay silent. The one exception is the fleet's start message after a clear: "
    "answer it with the spoken announcement in Session handoff.\n"
)

# An agent's own section about the same rule under another heading (the operator's trial was
# "## Speak first (OperatorLab trial, 2026-12-01, ...)"): adding the standard block next to it
# would tell the agent two different things, so the file is left for review instead.
_OWN_SECTION = re.compile(r"^#{1,6}\s+(?:speak first|headline first|headline rule)\b", re.I)


def block(owner: str = "") -> str:
    """The CLAUDE.md block, naming the owner from settings ("the owner" when none is set)."""
    name = " ".join(str(owner or "").split()) or "the owner"
    return _BLOCK_TEMPLATE.replace("OWNER", name)


def own_section(text: str) -> str:
    """The heading of an agent's own speak-first section that is not the standard one, or ''."""
    for ln in str(text or "").splitlines():
        s = ln.strip()
        if _OWN_SECTION.match(s) and s.casefold() != RULE_HEADING.casefold():
            return s
    return ""
