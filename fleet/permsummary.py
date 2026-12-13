"""permsummary: what a permission card says at its top, in the agent's own words (the owner,
2026-12-07: "This pop-up would be completely meaningless to a non-technical person a summary
for things like this absolutely has to be an option").

Pure (stdlib only, no I/O): the voice bridge loads it by path (as paneprompt.py and explain.py)
and fleet tests cover it. Where the words come from, best first:

1. The tool call itself. The pending tool_use at the end of the session's transcript (Claude
   Code writes it before it asks), or at the end of one of its sub-agents' transcripts (a
   helper agent's command asks in the same pane; 2026-12-07, an agent's card), or a PermissionRequest / PreToolUse hook payload
   ({tool_name, tool_input}). A Bash call carries the agent's own `description`; that sentence is
   shown verbatim, never reworded. A long command pushes the dialog's header and description off
   the top of the pane (the 2026-12-07 screenshot); the transcript still has them.
2. Claude Code's own reason line in the dialog ("Dangerous rm operation on possibly-empty
   variable"): the rows between the command and the question that are not the command.
3. The fleet's existing plain-words rules for a command (paneprompt.describe_command, already on
   the card when the pane shows the header): passed in as `hint_of`, used only when the pane
   could not tell what kind of request it is.

Never a guess: a transcript call is used only when it matches what the pane shows (the tool's
kind, its file, its domain, or the command's visible rows); none or more than one match gives
nothing. Information only: it never answers, and the card's details stay as they are.
"""

from __future__ import annotations

import importlib.util
import json
import re
import sys
from pathlib import Path

SAID_CHARS = 200      # the agent's description on the card, clipped at a word
# Claude Code's reason is shown in full, however many rows it wraps to (2026-12-07: "Claude Code
# can't be sure it read this command the way the shell will, ..." is 182 characters, 3 to 5 rows).
# These caps only stop a misread pane from pouring a whole screen into the line.
WARN_CHARS = 1000     # the reason paragraph, clipped at a word only past this
WARN_ROWS = 16        # rows of reason text under the command, at most
MIN_MATCH = 12        # a pane row must be at least this long (no spaces) to prove a command

_CTRL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f​-‏‪-‮⁦-⁩]")
_SEP = re.compile(r"^\s*[╌┄┈╍▔▁─━═-]{6,}\s*$")
_EDGE = re.compile(r"^[\s│┃║▎▏]+|[\s│┃║]+$")
_HEADER = re.compile(r"^(?:Bash command|(?:Edit|Update|Create|Read|Write) (?:file|notebook)|Fetch|Web ?Search|Tool use)\b", re.I)
_QUESTION = re.compile(r"^(?:Do you want|Would you like)\b", re.I)
_TIP = re.compile(r"^(?:Tip|Note|Hint):|^Esc to cancel", re.I)
_WARN_MARK = re.compile(r"^[⚠❗!\s]+")
_URL = re.compile(r"https?://([^/\s'\"<>)]+)", re.I)

# The pane's kind (paneprompt.describe "kind") and the tools that can be behind it.
_TOOLS = {"command": ("Bash",), "edit": ("Edit", "MultiEdit", "NotebookEdit"), "create": ("Write",),
          "write": ("Write",), "read": ("Read",), "fetch": ("WebFetch",), "search": ("WebSearch",)}


def _one(s) -> str:
    return " ".join(_CTRL.sub(" ", str(s or "")).split())


def clip(s, n: int) -> str:
    """s on one line, at most n characters, cut at a word with "..." when longer."""
    t = _one(s)
    if len(t) <= n:
        return t
    cut = t[:n - 3]
    sp = cut.rfind(" ")
    return (cut[:sp] if sp > n // 2 else cut).rstrip(" ,;:") + "..."


def _nows(s) -> str:
    return re.sub(r"\s+", "", str(s or ""))


def _row(s) -> str:
    return _EDGE.sub("", str(s or "")).strip()


# --------------------------------------------------------------------------
# The tool call
# --------------------------------------------------------------------------
def from_hook(payload) -> dict | None:
    """{name, input} from a PermissionRequest or PreToolUse hook payload, or None."""
    if not isinstance(payload, dict):
        return None
    name, inp = payload.get("tool_name"), payload.get("tool_input")
    if not isinstance(name, str) or not name:
        return None
    return {"id": str(payload.get("tool_use_id") or ""), "name": name, "input": inp if isinstance(inp, dict) else {}}


def pending_calls(data, sidechains: bool = False) -> list:
    """The main thread's tool calls with no result yet, oldest first, from the end of a
    transcript (bytes or text). Lines cut at the start of the tail, a subagent's records
    (isSidechain) and calls that already have a tool_result are left out.
    sidechains: True for a sub-agent's own transcript (<session>/subagents/agent-*.jsonl),
    where every record is marked isSidechain."""
    text = data.decode("utf-8", "replace") if isinstance(data, (bytes, bytearray)) else str(data or "")
    calls, done = {}, set()
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if not isinstance(rec, dict) or (rec.get("isSidechain") and not sidechains):
            continue
        msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
        content = msg.get("content")
        if not isinstance(content, list):
            continue
        for b in content:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "tool_use" and rec.get("type") == "assistant" and b.get("id"):
                calls[b["id"]] = {"id": b["id"], "name": str(b.get("name") or ""),
                                  "input": b.get("input") if isinstance(b.get("input"), dict) else {}}
            elif b.get("type") == "tool_result" and b.get("tool_use_id"):
                done.add(b["tool_use_id"])
    return [c for i, c in calls.items() if i not in done]


def _base(p) -> str:
    p = str(p or "").rstrip("/")
    return p.rsplit("/", 1)[-1]


def _command_rows(rows: list, cmd: str) -> list:
    """Indexes of pane rows that are part of cmd (whitespace ignored; a row cut with "..." or
    an ellipsis by the terminal counts by what is left)."""
    whole = _nows(cmd)
    out = []
    for i, r in enumerate(rows):
        t = _nows(re.sub(r"(?:…|\.\.\.)$", "", r))
        if t and t in whole:
            out.append(i)
    return out


def _command_end(rows: list, hit: list) -> int:
    """The last pane row of the command: the end of the run of command rows (blank rows inside
    it allowed) that holds its first long row, or the last long command row further down. A
    short row of the reason that happens to occur in the command ("it does.") never ends it
    early or late."""
    hits = set(hit)
    long_ = [i for i in hit if len(_nows(rows[i])) >= MIN_MATCH]
    if not long_:
        return hit[-1]
    end = i = long_[0]
    while i + 1 < len(rows) and (i + 1 in hits or not _nows(rows[i + 1])):
        i += 1
        if i in hits:
            end = i
    return max(end, long_[-1])


def matches(call: dict, view: dict) -> bool:
    """Does this tool call fit what the pane shows? Never on a guess."""
    if not call or not isinstance(view, dict):
        return False
    about = view.get("about") or {}
    kind, name, inp = about.get("kind") or "", call.get("name") or "", call.get("input") or {}
    if kind in _TOOLS:
        if name not in _TOOLS[kind]:
            return False
        if kind == "command":
            shown = _nows(about.get("command"))
            return not shown or shown in _nows(inp.get("command"))
        if kind in ("edit", "create", "write", "read"):
            tgt = _base(about.get("target"))
            path = inp.get("file_path") or inp.get("notebook_path") or ""
            return not tgt or tgt == _base(path)
        if kind == "fetch":
            m = _URL.search(str(inp.get("url") or ""))
            dom = (m.group(1).lower() if m else "")
            tgt = about.get("target") or ""
            mt = _URL.search(tgt)
            return not mt or mt.group(1).lower() == dom
        return True
    if kind == "tool":
        if not name.startswith("mcp__"):
            return False
        m = re.search(r" - ([\w.-]+)\(", about.get("target") or "")
        return not m or name.endswith("__" + m.group(1))
    if kind:
        return False  # a trust, plan or other prompt: not a tool call
    # The pane could not tell (its header is off the top): a Bash call whose command holds at
    # least one long row of what the pane shows.
    if name != "Bash":
        return False
    rows = [_row(c) for c in view.get("context") or []]
    hit = _command_rows(rows, inp.get("command"))
    return any(len(_nows(rows[i])) >= MIN_MATCH for i in hit)


def pick(calls: list, view: dict) -> dict | None:
    """The one pending call that matches the pane; None for none or more than one."""
    found = [c for c in calls or [] if matches(c, view)]
    return found[0] if len(found) == 1 else None


# --------------------------------------------------------------------------
# The reason line
# --------------------------------------------------------------------------
def warning(view: dict, cmd: str = "", said: str = "") -> str:
    """Claude Code's reason for asking, verbatim: the rows under the command and above the
    question that are not the command, its description, a header, a rule or a tip. Only for a
    command; "" when the command's rows cannot be told apart (no command known)."""
    about = (view or {}).get("about") or {}
    cmd = cmd or about.get("command") or ""
    if not cmd:
        return ""
    q = _one((view or {}).get("question"))
    rows = [_row(c) for c in (view or {}).get("context") or []]
    hit = _command_rows(rows, cmd)
    if not hit:
        return ""
    out = []
    for r in rows[_command_end(rows, hit) + 1:]:
        t = _one(r)
        if not t or _SEP.match(t) or _HEADER.match(t) or _TIP.match(t):
            continue
        if t == q or _QUESTION.match(t):
            break
        if said and t == _one(said):
            continue
        out.append(_WARN_MARK.sub("", t))
    out = [x for x in out if x][:WARN_ROWS]
    return clip(" ".join(out), WARN_CHARS) if out else ""


# --------------------------------------------------------------------------
# The outside-text guard's reason (fleet/guardhook.py, F-148)
# --------------------------------------------------------------------------
_GH_NAME = "agentoperator_fleet_guardhook"
GUARD_ANY = ("Why it asks: this agent reads email, messages or web pages from other people, "
             "and it wants to take a risky step.")


def _guardhook():
    gh = sys.modules.get(_GH_NAME)
    if gh is None:
        try:
            spec = importlib.util.spec_from_file_location(_GH_NAME, Path(__file__).with_name("guardhook.py"))
            gh = importlib.util.module_from_spec(spec)
            spec.loader.exec_module(gh)
            sys.modules[_GH_NAME] = gh
        except Exception:  # noqa: BLE001 - no guard file: no guard line
            return None
    return gh


def guard_line(view: dict, call: dict = None) -> str:
    """The card's plain line for an ask by the outside-text guard, "" for any other prompt.
    Known only from the guard's own reason in the dialog (its MARK, which no other prompt
    says); the kind of step comes from that reason, else from the matched tool call."""
    gh = _guardhook()
    if gh is None or not isinstance(view, dict):
        return ""
    shown = " ".join(_one(_row(c)) for c in view.get("context") or [])
    if gh.MARK not in shown:
        return ""
    kind = gh.kind_of_reason(shown)
    if not kind and call and call.get("name") == "Bash":
        kind = gh.classify(str((call.get("input") or {}).get("command") or ""))
    return gh.card_line(kind) or GUARD_ANY


# --------------------------------------------------------------------------
# The summary
# --------------------------------------------------------------------------
def summary(view: dict, calls=None, hint_of=None) -> dict | None:
    """The card's summary for a permission prompt, or None when the view is not one.
    calls: pending tool calls (pending_calls or [from_hook(...)]), or None when the transcript
    could not be had. hint_of(cmd) -> (risk, hint): the fleet's plain-words rules for a command.
    {said, source, tool, warning, risk, hint, guard?}: guard is the outside-text guard's plain
    line (guard_line), only on its own asks; said is the agent's own description ("" when
    there is none: the card says so), source "transcript" | "pane" | "" for where it came from,
    risk/hint only when the pane could not tell what kind of request it is."""
    if not isinstance(view, dict) or view.get("kind") != "choice" or not view.get("gate") \
            or view.get("unclear") or view.get("secret"):
        return None
    about = view.get("about") or {}
    kind = about.get("kind") or ""
    if kind in ("trust", "plan", "dev_channels"):
        return None
    call = pick(calls, view) if calls else None
    inp = (call or {}).get("input") or {}
    name = (call or {}).get("name") or ""
    said, source = "", ""
    if call and name in ("Bash", "Agent", "Task") and _one(inp.get("description")):
        said, source = clip(inp.get("description"), SAID_CHARS), "transcript"
    elif kind == "command" and _one(about.get("target")):
        said, source = clip(about.get("target"), SAID_CHARS), "pane"
    cmd = str(inp.get("command") or "") if name == "Bash" else ""
    out = {"said": said, "source": source, "tool": name,
           "warning": warning(view, cmd, inp.get("description") or about.get("target") or "") if (cmd or kind == "command") else "",
           "risk": "", "hint": ""}
    guard = guard_line(view, call)
    if guard:  # one plain line says why; the guard's own reason (and any "Hook" prefix) is not repeated
        out["guard"] = guard
        gh = _guardhook()
        if gh and gh.MARK in _one(out["warning"]):
            out["warning"] = ""
    if not kind and cmd and hint_of:
        try:
            out["risk"], out["hint"] = hint_of(cmd)
        except Exception:  # noqa: BLE001 - no hint is fine
            out["risk"], out["hint"] = "", ""
    # "No description" is said only where one belongs: a command, or a prompt the pane could not name.
    out["none"] = not said and (kind in ("command", "") or name == "Bash")
    return out
