"""A message that reaches the session late says when he said it.

Dec 6, 2026, 2:22 PM (OperatorLab): two of his spoken messages waited on his phone while the
page could not reach the Mac and arrived about two and a half minutes late, after later messages
he had sent another way (the Claude app). The session read them as new. The phone now sends when
he said each message (`said_at`, ms since the epoch); when it arrives LATE_S or more after that,
one fixed line goes after his words, the same way as the driving and "Briefly" notes (driving.py,
brief.py): after, not before, so his words stay first. The page strips it from his bubble
(web/receipts.js stripBridgeNote).
"""

from __future__ import annotations

import re
import time

LATE_S = 60.0  # earlier than this it is not late (a bridge restart, a slow transcription)
MAX_FUTURE_S = 120.0  # a phone clock ahead of the Mac by more than this: not trusted, no note
NOTE_RE = re.compile(r"\s*\[Sent at \d{1,2}:\d{2} [AP]M, arrived \d+ min late\]\s*$")


def _clock(t: float) -> str:
    return time.strftime("%I:%M %p", time.localtime(t)).lstrip("0")


def note_for(said_at_ms: float | int | None, now: float | None = None) -> str | None:
    """The line for a message said at said_at_ms, or None when it is not late (or the time is
    missing or not believable)."""
    if not said_at_ms:
        return None
    try:
        said = float(said_at_ms) / 1000.0
    except (TypeError, ValueError):
        return None
    now = time.time() if now is None else now
    late = now - said
    if late < LATE_S or late > 7 * 24 * 3600 or said - now > MAX_FUTURE_S:
        return None
    return f"[Sent at {_clock(said)}, arrived {max(1, round(late / 60))} min late]"


def with_note(text: str, said_at_ms: float | int | None, now: float | None = None) -> str:
    """His words with the late line after them, when the message is late. Slash commands are left
    alone, and a text that already ends with a late line is not given a second one."""
    note = note_for(said_at_ms, now)
    if not note or not text or text.lstrip().startswith("/") or NOTE_RE.search(text):
        return text
    return f"{text}\n{note}"
