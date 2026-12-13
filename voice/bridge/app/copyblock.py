"""A fenced block tagged `copy` is text for him to hear AND copy (a note, an address,
a name, a prompt). The owner, 2026-12-09: [the owner's words, omitted]
The page shows it as a card with one Copy button; speech reads
its words in place like any sentence (chunker.py for live replies, spell_for_speech for a raw
line such as an agent's opening). A plain fenced code block stays shown and not spoken.

The info string after the backticks: `copy`, `text copy` or `copy text`, any case. The page's
web/copyblock.js says the same.
"""

from __future__ import annotations

import re

COPY_INFO = re.compile(r"(?:copy|text\s+copy|copy\s+text)", re.I)
_FENCE = re.compile(r"^[ \t]*```(.*)$")


def is_copy_info(info: str) -> bool:
    """Is this info string (the words after ```) a copy block's?"""
    return COPY_INFO.fullmatch(str(info or "").strip()) is not None


def is_copy_fence(line: str) -> bool:
    """Is this line an opening fence of a copy block ("```copy")?"""
    m = _FENCE.match(str(line or ""))
    return bool(m) and is_copy_info(m.group(1))


def unfence_copy(text: str) -> str:
    """Text as it is spoken when nothing else has prepared it: a copy block's fence lines go, its
    words stay where they were. Plain code blocks are left exactly as they are. Running it twice
    changes nothing more."""
    s = str(text or "")
    if "```" not in s:
        return s
    lines = s.split("\n")
    in_copy = in_code = False
    for i, line in enumerate(lines):
        m = _FENCE.match(line)
        if not m:
            continue
        if in_copy:
            lines[i], in_copy = "", False
        elif in_code:
            in_code = False
        elif is_copy_info(m.group(1)):
            lines[i], in_copy = "", True
        else:
            in_code = True
    return "\n".join(lines)
