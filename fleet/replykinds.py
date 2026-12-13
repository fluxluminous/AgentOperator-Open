"""replykinds: the fleet standard for marking what each reply is to the owner (2026-12-05).

Why this exists: the voice app's Lightning round takes the owner from one agent that needs him to
the next. On Dec 5 it also brought him to plain replies, and he said: [the owner's words, omitted]

and [the owner's words, omitted]
He approved ("Sounds great.")
the agent declaring the kind of each reply with a marker alone on its first line, the same scheme
as [quiet] (voice/web/background.js MARKS, voice/web/replykind.js, voice/bridge/app/quietmode.py).

Copy blocks (2026-12-09): text he should hear and copy goes in a fenced block tagged `copy`, which
the voice app shows with one Copy button and reads aloud; plain code blocks stay silent. His words:
[the owner's words, omitted]
(voice/web/copyblock.js,
voice/bridge/app/copyblock.py).

Pure: block() only fills in the owner's name (it lives in fleet settings).
"""

from __future__ import annotations

RULE_HEADING = "## Reply kinds (fleet standard)"

# OWNER is replaced by the owner's name from settings ("the owner" when none is set).
_BLOCK_TEMPLATE = (
    "## Reply kinds (fleet standard)\n"
    "- Start each reply to OWNER with one marker alone on the first line. The voice app strips it; "
    "its Lightning round takes OWNER only to replies that need him.\n"
    "- `[needs you]`: you are asking OWNER something or are blocked on him. End with the one question.\n"
    "- `[news]`: information OWNER asked for or should know (a result, a finding, a warning).\n"
    "- `[ack]`: you are only confirming (\"got it\", \"noted, will do\"), in one or two short "
    "sentences that carry nothing OWNER has not heard. Shown, never spoken in Lightning round, never pulls "
    "him over. A finding, an answer to something he said, a plan, a result or a problem is `[news]` "
    "(or `[needs you]` if it asks him something). The app treats an `[ack]` longer than two "
    "sentences, or one that asks him something, as `[news]`.\n"
    "- `[quiet]` as before: a pure progress note on a turn OWNER did not start. `[needs you]` and "
    "`[news]` are shown and spoken even on a turn he did not start, like `[attention]`. The "
    "announcement after a clear (Session handoff) is `[news]` or `[needs you]`, never `[quiet]`.\n"
    "- Unmarked replies are guessed: a short one (two sentences at most) with no question counts as `[ack]`, one ending "
    "in a question as `[needs you]`, anything else as `[news]`.\n"
    "- Text OWNER should hear and be able to copy (a message draft, an address, a name, a prompt) "
    "goes in a fenced block tagged `copy`: the voice app shows it with a Copy button and reads it "
    "aloud. A command he should run stays in a plain code block, which is shown and not spoken.\n"
)


def block(owner: str = "") -> str:
    """The CLAUDE.md block, naming the owner from settings ("the owner" when none is set)."""
    name = " ".join(str(owner or "").split()) or "the owner"
    return _BLOCK_TEMPLATE.replace("OWNER", name)
