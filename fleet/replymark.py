"""replymark: a reply to the owner's own message must carry a reply-kind marker (2026-12-07).

Why: the fleet standard (replykinds.py) asks every agent to start each reply to the owner with a
marker alone on its first line ([needs you], [news], [ack], [quiet]). On the night of Dec 6 to 7
DeskBot, TeamClip and ProChat sent unmarked replies all night; the app guessed their kind and 5
plain confirmations became Lightning round stops. The owner, Dec 7: [the owner's words, omitted]
.

So the Stop hook (fleet.py _marker_gate) refuses ONCE the end of a turn he started whose final
reply has no first-line marker, and tells the agent how to add it. Never twice: Claude Code sets
stop_hook_active on the second Stop, which lets any reply through (the app guesses, as before).
Only the final reply is checked (the hook's last_assistant_message), never the unmarked
speak-first headline that precedes the work.

How the agent adds it, so he never hears a reply twice or loses one (voice/bridge relay.py,
quietmode.py TurnMode: a kind marker on a later text block of the same turn declares the turn's
kind): a long reply was already shown and spoken, so the agent sends the marker line alone; a short
one (at most SHORT_WORDS words) may have been held back as a possible headline and is never spoken
if more text follows, so the agent sends it again whole under its marker.

Pure; the marker list mirrors voice/web/background.js MARKS (pinned by a test).
"""

from __future__ import annotations

import re

# voice/web/background.js MARKS, lowercased; "[for <his name>]" is matched by _FOR_HIM.
MARKERS = ("[quiet]", "[attention]", "[needs you]", "[needs]", "[news]", "[ack]")
_FOR_HIM = re.compile(r"^\[for [^\[\]]{1,40}\]$")
_HOUSEKEEPING = re.compile(r"^handed (?:over|back)$")  # live handoff: never shown or spoken
SHORT_WORDS = 15  # the bridge holds a one-sentence first block of at most 12 words (HEADLINE_WORDS)


def first_line(text) -> str:
    """The reply's first non-blank line, folded (lowercase, single spaces)."""
    for line in str(text or "").splitlines():
        if line.strip():
            return " ".join(line.lower().split())
    return ""


def marked(text) -> bool:
    """True when the first non-blank line is a reply-kind marker alone."""
    f = first_line(text)
    return f in MARKERS or bool(_FOR_HIM.match(f))


def needs_marker(text) -> bool:
    """True when a final reply has words and no first-line marker. An empty reply or the live
    handoff's "Handed over." / "Handed back." never needs one."""
    t = str(text or "").strip()
    if not t or marked(t):
        return False
    return not _HOUSEKEEPING.match(" ".join(re.sub(r"[^a-z ]+", " ", t.lower()).split()))


def refusal(text) -> str:
    """The Stop hook's reason (only the agent sees it): one or two plain sentences."""
    kinds = "[needs you], [news] or [ack]"
    if len(str(text or "").split()) <= SHORT_WORDS:
        return (f"Fleet reply check (runs once): your reply to the owner has no kind marker. Send "
                f"the same reply again, unchanged, with {kinds} alone on its first line.")
    return (f"Fleet reply check (runs once): your reply to the owner has no kind marker. Send only "
            f"the right marker, {kinds}, alone as your whole message; do not repeat the reply.")
