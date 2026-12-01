"""Quiet background replies.

Agents may be proactive, but never so much that they flood the user and leave no chance to
reply. Every fleet message woke the operator, and whatever it wrote was spoken at once, often
while the user was still answering its previous question.

The rule, decided here for every assistant turn and stamped on its events (`quiet: true`):
  - Who started the turn (transcript.prompt_origin): "him" (typed or dictated in the app, typed at
    the terminal, the owner's channels), "agent" (fleet or another session typed it: fleet.py's own rule,
    a prompt beginning "[fleet" or "[operator", except the owner's "[fleet · from voice]" and
    "[fleet · from dashboard]") or "routine" (scheduled fires, task and system notifications).
    Unknown (no prompt seen) counts as the owner's, so nothing the owner asked for is ever silenced.
  - A marker alone on the first line of the reply (web/background.js MARKS, read from there):
    "[quiet]" makes it quiet in any turn; "[attention]" (alias "[for <the owner's name>]") makes it a
    normal reply even in a turn the owner did not start. Stripped from what is shown and spoken.
  - Else the session's setting backgroundReplies (settings.py, per session): "quiet" or "normal";
    unset means quiet for every session, so fleet chatter is neither spoken nor shown as a reply
    (until then only the operator was quiet by default).
  - The answer the owner is waiting for (the owner asks A, A asks B, B answers A) arrives in a turn the fleet
    started; the fleet marks the first such answer minutes after the owner's turn (fleet.py _answer_hop,
    transcript.answer_hop) and its turn's origin is "answer": spoken like the owner's, except in the
    operator, whose fleet turns stay quiet unless [attention] (as before).
  - A voice follow-up (a background job the owner asked for by voice reporting back) counts as theirs, once
    per message of the owner's (relay.Follower): later reports in that window are background.
A quiet turn's sentences go out as "quiet_sentence" events, never "sentence": the page, the
shell's BgVoice (its own stream) and the locked phone's Push to Talk reply only ever speak
"sentence" events, so a quiet reply is never spoken on any of those paths, with no app update.
"""

from __future__ import annotations

import json
import re
from pathlib import Path

_MARKS_JS = Path(__file__).resolve().parents[2] / "web" / "background.js"
_DEFAULT_MARKS = {"quiet": ["[quiet]"], "attention": ["[attention]", "[for {name}]"]}
SETTING = "backgroundReplies"
NOT_HIS = ("agent", "routine")


def load_marks(path: Path = _MARKS_JS) -> dict:
    """The one marker table (web/background.js, between the marks lines), else the built-in copy."""
    try:
        m = re.search(r"// marks:begin\nexport const MARKS = (.*?);\n// marks:end", path.read_text(), re.S)
        d = json.loads(m.group(1)) if m else None
    except (OSError, ValueError):
        d = None
    if isinstance(d, dict) and all(isinstance(v, list) for v in d.values()):
        return d
    return dict(_DEFAULT_MARKS)


MARKS = load_marks()


def _fold(s: str) -> str:
    return " ".join(str(s).strip().lower().split())


def marks_for(name: str | None = "The owner") -> dict[str, list[str]]:
    n = _fold(name or "The owner") or "owner"
    return {k: [_fold(m.replace("{name}", n)) for m in v] for k, v in MARKS.items()}


def parse_marker(text: str, name: str | None = "The owner") -> tuple[str | None, str]:
    """(mark, text): "quiet" / "attention" when the first line of `text` is a marker alone on its
    line (case does not matter), and the text without that line; else (None, text) unchanged.
    The same rule as web/background.js parseMarker."""
    s = str(text or "")
    body = re.sub(r"^\s*\n", "", s, count=1).lstrip(" \t")
    first, sep, rest = body.partition("\n")
    f = _fold(first)
    for mark, words in marks_for(name).items():
        if f in words:
            return mark, re.sub(r"^\s*\n", "", rest, count=1) if sep else ""
    return None, s


_OPERATOR_CWD = re.compile(r"/\.agentoperator/operator/?$")


def is_operator(cwd: str | None, name: str | None = None) -> bool:
    """The operator session: by its folder (~/.agentoperator/operator) or its name, as the page's
    wake.js isOperator."""
    if _OPERATOR_CWD.search(str(cwd or "")):
        return True
    return _fold(name or "") in ("operator", "agent operator")


def user_name(config_dir: Path | None) -> str:
    try:
        from .settings import SettingsStore
        return str(SettingsStore(Path(config_dir) / "settings.json").value("userName") or "The owner")
    except Exception:  # noqa: BLE001
        return "The owner"


def holds_live_handoff(config_dir: Path, sid: str) -> bool:
    """sid is the session the owner was put through to by the live handoff now (config/live_handoff.json)."""
    try:
        d = json.loads((Path(config_dir) / "live_handoff.json").read_text())
        return bool(sid) and ((d.get("active") or {}).get("to") or {}).get("session_id") == sid
    except (OSError, ValueError, AttributeError):
        return False


def policy_quiet(config_dir: Path | None, sid: str, cwd: str | None = None, name: str | None = None) -> bool:
    """Are this session's replies to turns the owner did not start quiet? Unset: yes, every session.
    Never while it holds a live handoff (livehandoff.py): the owner was put through to it, and its
    first reply (to the fleet's brief) is its introduction."""
    v = None
    if config_dir is not None and holds_live_handoff(config_dir, sid):
        return False
    if config_dir is not None:
        try:
            from .settings import SettingsStore
            v = SettingsStore(Path(config_dir) / "settings.json").value(SETTING, f"session:{sid}")
        except Exception:  # noqa: BLE001  a broken settings file falls back to the default
            v = None
    if v in ("quiet", "normal"):
        return v == "quiet"
    return True


def decide(origin: str | None, mark: str | None, policy: bool, followup: bool = False,
           operator: bool = False) -> bool:
    """Quiet? A [quiet] marker always; an [attention] marker never; else a turn the owner did not start
    (origin agent or routine, not a follow-up the caller still lifts) in a session whose policy
    is quiet; an answer hop ("answer") only in the operator."""
    if mark == "quiet":
        return True
    if mark == "attention":
        return False
    if origin == "answer":
        return bool(policy) and operator
    return bool(policy) and origin in NOT_HIS and not followup


class TurnMode:
    """One turn's quiet state as its text blocks arrive (relay.Follower). The first text block
    decides; a later block's marker is stripped too, and [attention] there lifts a quiet turn
    (fail toward speaking), never the other way."""

    def __init__(self, origin: str | None, policy: bool, name: str | None = "The owner", followup: bool = False,
                 operator: bool = False):
        self.origin, self.policy, self.name, self.followup = origin, policy, name, followup
        self.operator = operator
        self.mark: str | None = None
        self.quiet: bool | None = None  # None until the first block

    def block(self, text: str) -> str:
        """Feed one text block; returns it without its marker line."""
        mark, text = parse_marker(text, self.name)
        if self.quiet is None:
            self.mark = mark
            self.quiet = decide(self.origin, mark, self.policy, self.followup, self.operator)
        elif mark == "attention" and self.quiet:
            self.mark, self.quiet = "attention", False
        return text

    def fields(self) -> dict:
        out = {}
        if self.quiet:
            out["quiet"] = True
        if self.mark == "attention":
            out["attention"] = True
        return out


def history_marks(items: list[dict], name: str | None = "The owner") -> None:
    """read_transcript items, oldest first, in place: markers stripped from replies, and each reply
    tagged with its turn's mark ("mark": "quiet" | "attention"), turn by turn (a turn: the replies
    after one of the owner's prompts or a prompt that started a turn)."""
    turn: list[dict] = []
    mark: str | None = None
    for it in items:
        if it.get("role") != "assistant":
            turn, mark = [], None
            continue
        m, it["text"] = parse_marker(it.get("text") or "", name)
        if not turn:
            mark = m
        elif m == "attention":
            mark = "attention"
        turn.append(it)
        for t in turn:
            if mark:
                t["mark"] = mark
            else:
                t.pop("mark", None)


_HOUSEKEEPING = re.compile(r"handed (?:over|back)")


def is_housekeeping(text: str) -> bool:
    """The word a live handoff tool tells the agent to write if the harness still asks for output
    after hand_to / hand_back ("Handed over.", "Handed back."): never a reply to show or speak.
    Without this, "Handed back." could be the newest visible bubble, with a play button."""
    t = re.sub(r"[^a-z ]+", " ", str(text or "").lower())
    return _HOUSEKEEPING.fullmatch(" ".join(t.split())) is not None


def apply_history(items: list[dict], policy: bool, operator: bool = False) -> list[dict]:
    """The history for the page: each reply's "quiet" from its origin, mark and the policy. A
    handoff's housekeeping word is always quiet (folded); a spoken handoff opening never is."""
    for it in items:
        if it.get("role") != "assistant" or it.get("handoff_opening"):
            continue
        mark = it.pop("mark", None)
        if is_housekeeping(it.get("text") or ""):
            it["quiet"] = True
            continue
        if decide(it.get("origin"), mark, policy, operator=operator):
            it["quiet"] = True
        if mark == "attention":
            it["attention"] = True
    return items
