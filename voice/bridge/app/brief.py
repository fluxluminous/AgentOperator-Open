"""One-line replies: the "Briefly" wake word (2026-12-03).

The owner: [the owner's words, omitted]


He approved "Briefly".

[the owner's words, omitted]: the page sends the words after the name with
`brief: true` (POST /api/sessions/<id>/send); the phone's own Push to Talk sends the whole
recording and the bridge finds the wake itself (proxy.ptt_wake_route). Either way the message
gets BRIEF_NOTE after his words, the same way as driving mode's note (driving.py): after, not
before (the relay and fleet match a typed prompt by its first words), one fixed line (cheap,
cache friendly), stripped from his bubbles by the page (web/receipts.js stripBridgeNote; the
page's copy is web/wake.js BRIEF_NOTE, test_brief.py checks they match). Slash commands are left
alone. The reply is an ordinary reply: the page speaks its first sentence and shows the rest.
"""

from __future__ import annotations

BRIEF_NOTE = "[One line: answer in one short spoken sentence, a confirmation or a single quick answer, nothing else.]"


def with_note(text: str, on: bool) -> str:
    """His words, plus the one-line note when on. Slash commands and an empty text unchanged."""
    if not on or not text or text.lstrip().startswith("/") or BRIEF_NOTE in text:
        return text
    return f"{text}\n{BRIEF_NOTE}"
