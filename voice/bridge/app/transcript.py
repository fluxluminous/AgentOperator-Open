"""Read recent user/assistant text from a Claude Code session JSONL.

Files can be 100+ MB, so we read backwards from the end in blocks and stop
once we have enough messages (or hit MAX_SCAN bytes).
"""

from __future__ import annotations

import json
import os
import re
from pathlib import Path

PROJECTS_DIR = Path.home() / ".claude" / "projects"
BLOCK = 1 << 20
MAX_SCAN = 64 << 20

_SKIP_PREFIXES = (
    "<command-name>", "<command-message>", "<command-args>",
    "<local-command-stdout>", "<local-command-stderr>", "<local-command-caveat>",
    "<system-reminder>", "<bash-input>", "<bash-stdout>", "<bash-stderr>",
    "Caveat: The messages below were generated",
)


# Harness notifications recorded as user entries: never shown or spoken as messages.
HARNESS_PREFIXES = ("<task-notification", "<system-reminder", "[SYSTEM NOTIFICATION", "<tool-use-id>")


def is_harness_notification(text: str) -> bool:
    return str(text or "").lstrip().startswith(HARNESS_PREFIXES)


# Claude Code's compaction (verified in a 2.1.319 transcript): a system record
# {"subtype": "compact_boundary", "compactMetadata": {"preTokens", "postTokens", "trigger"}},
# then a user-role record flagged "isCompactSummary": true (and isVisibleInTranscriptOnly)
# whose text starts with COMPACT_PREFIX. It is not the owner's message: shown as one collapsed
# "Context compacted" row, never spoken, never unread.
COMPACT_PREFIX = "This session is being continued from a previous conversation that ran out of context"


def is_compact_summary(rec: dict) -> bool:
    """The compaction summary record: by its flag, or (older files) by its opening words."""
    if not isinstance(rec, dict) or rec.get("type") != "user":
        return False
    if rec.get("isCompactSummary"):
        return True
    return _text_of((rec.get("message") or {}).get("content")).lstrip().startswith(COMPACT_PREFIX)


def compact_boundary(rec: dict) -> dict | None:
    """{pre_tokens, post_tokens, trigger, ts} of a compact_boundary record, else None."""
    if not isinstance(rec, dict) or rec.get("type") != "system" or rec.get("subtype") != "compact_boundary":
        return None
    meta = rec.get("compactMetadata") or {}
    num = lambda v: v if isinstance(v, int) and v >= 0 else None  # noqa: E731
    return {"pre_tokens": num(meta.get("preTokens")), "post_tokens": num(meta.get("postTokens")),
            "trigger": meta.get("trigger"), "ts": rec.get("timestamp")}


def compaction_item(rec: dict, boundary: dict | None = None) -> dict:
    """The transcript item / stream payload for a compaction summary record."""
    b = boundary or {}
    return {"role": "compaction", "text": _text_of((rec.get("message") or {}).get("content")).strip(),
            "ts": b.get("ts") or rec.get("timestamp"),  # when it compacted, else when summarized
            "pre_tokens": b.get("pre_tokens"), "post_tokens": b.get("post_tokens"),
            "trigger": b.get("trigger")}


# WHO STARTED A TURN (measured on six live transcripts): Claude Code stamps every
# prompt record with "turnOrigin": "human" (typed or pasted into the terminal: the owner at the Mac,
# the bridge relaying the owner's app message, or fleet typing on another session's behalf),
# "scheduled" (a cron / scheduled-task fire, also isMeta and wakeupSource), "task_notification"
# (a background task finished), "peer" (another session's message; origin.kind "channel" for a
# Telegram / Discord / iMessage message) or "system". A prompt absorbed into a running turn is
# an "attachment" record of type "queued_command" carrying origin.kind instead.
# The bridge's three classes:
#   "him"     the owner's turn: the reply may be spoken and counts as unheard (today's behaviour)
#   "agent"   another session or fleet typed it: shown, not spoken, not unheard
#   "routine" scheduled, heartbeat, hook, task or system notification: shown, not spoken
# Fleet types into panes as a human would, so its own marker (fleet.py) identifies it.
# The same rule as fleet.py _prompt_origin (quietmode.py): a prompt beginning
# "[fleet" or "[operator" is the fleet's, except the owner's own surfaces (fleet.py HUMAN_WAKE_TAGS: the
# voice sidecar and the dashboard type the owner's words as "[fleet · from voice]" / "... dashboard]").
FLEET_PREFIXES = ("[fleet", "[operator")
HUMAN_WAKE_TAGS = ("[fleet · from voice]", "[fleet · from dashboard]")
_ROUTINE_TURNS = {"scheduled", "task_notification", "system"}
_ROUTINE_KINDS = {"task-notification", "scheduled", "system"}


def _origin_of(kind: str | None, text: str) -> str:
    t = text.lstrip()
    if t.startswith(HUMAN_WAKE_TAGS):
        return "him"
    if t.startswith(FLEET_PREFIXES):
        return "agent"
    if kind == "peer":
        return "agent"
    if kind in _ROUTINE_KINDS:
        return "routine"
    return "him"


# THE ANSWER HOP (fleet.py _answer_hop): a fleet turn that brings the first answer to
# a message the session sent in the owner's turn, minutes ago, is their exchange. The fleet's hook puts
# ANSWER_TAG at the start of a line of the context it delivers with that prompt (an "attachment"
# record of type hook_additional_context right after the prompt); such a turn's origin becomes
# "answer" (spoken like the owner's, quietmode.decide). Message text is indented there, so it cannot fake it.
ANSWER_TAG = "[fleet answer]"
_ANSWER_RE = re.compile(r"(?m)^" + re.escape(ANSWER_TAG))
ANSWERABLE = ("agent", "routine")  # the origins an answer hop lifts


def answer_hop(rec: dict) -> bool:
    """True for the fleet hook's context record that marks an answer hop."""
    if not isinstance(rec, dict) or rec.get("type") != "attachment" or rec.get("isSidechain"):
        return False
    a = rec.get("attachment") or {}
    if a.get("type") != "hook_additional_context":
        return False
    c = a.get("content")
    return any(isinstance(p, str) and _ANSWER_RE.search(p) for p in (c if isinstance(c, list) else [c]))


def prompt_origin(rec: dict) -> str | None:
    """"him" / "agent" / "routine" for a record that starts (or joins) a turn: a prompt record
    or a queued_command attachment. None for everything else (tool results, side chains,
    compaction summaries, and meta records riding inside a turn, such as an image or a
    system reminder, which do not change who started it)."""
    if not isinstance(rec, dict) or rec.get("isSidechain"):
        return None
    if rec.get("type") == "attachment":
        a = rec.get("attachment") or {}
        if a.get("type") != "queued_command":
            return None
        kind = (a.get("origin") or {}).get("kind")
        if a.get("commandMode") == "task-notification":
            kind = kind or "task-notification"
        return _origin_of(kind, str(a.get("prompt") or ""))
    if rec.get("type") != "user" or is_compact_summary(rec):
        return None
    content = (rec.get("message") or {}).get("content")
    if isinstance(content, list):
        if any(isinstance(b, dict) and b.get("type") == "tool_result" for b in content):
            return None
    text = _unwrap_paste(_text_of(content))
    origin = rec.get("origin") or {}
    kind = origin.get("kind")
    to = rec.get("turnOrigin")
    if isinstance(to, str):  # Claude Code's own record of who started the turn
        if kind == "channel":
            return "him"  # the owner's Telegram / Discord / iMessage message (today: theirs)
        if to in _ROUTINE_TURNS:
            return "routine"
        return _origin_of("peer" if to == "peer" else kind, text)
    # Older Claude Code (no turnOrigin): the record's other fields, then its shape.
    if kind == "channel":
        return "him"
    if kind or rec.get("promptSource"):
        return _origin_of("system" if rec.get("promptSource") == "system" and kind != "peer" else kind, text)
    if rec.get("isMeta") or text.lstrip().startswith(("<system-reminder", "Caveat:", "<local-command",
                                                      "[Request interrupted")):
        return None  # rides inside a turn
    if is_harness_notification(text):
        return "routine"
    return _origin_of(None, text) if text.strip() else None


# THE OWNER'S LATEST TURN (the "My latest interaction" sort): the time of the newest prompt whose origin
# is "him" (app, terminal, Claude app, the owner's Telegram), never a routine or another agent's turn.
# Read backwards from the end, then only the appended bytes (cached by path), so a roster poll
# costs a stat per session.
_HIM_CACHE: dict[str, tuple[int, int | None]] = {}  # path -> (bytes read up to, the owner's newest ms)
HIM_MAX_SCAN = 16 << 20


def _iso_ms(ts) -> int | None:
    from datetime import datetime

    try:
        return int(datetime.fromisoformat(str(ts).replace("Z", "+00:00")).timestamp() * 1000)
    except (TypeError, ValueError):
        return None


def _him_ms_in(lines) -> int | None:
    """The time of the owner's newest prompt among raw JSONL lines (iterated newest first)."""
    for raw in lines:
        if b'"user"' not in raw and b"queued_command" not in raw:
            continue  # cheap filter: only prompt records and queued commands can start a turn
        try:
            rec = json.loads(raw)
        except ValueError:
            continue
        if prompt_origin(rec) == "him":
            t = _iso_ms(rec.get("timestamp"))
            if t:
                return t
    return None


def last_him_ms(path: Path | None, max_scan: int = HIM_MAX_SCAN) -> int | None:
    """Epoch ms of the owner's newest turn in a session file, or None (never, or not in the last
    max_scan bytes)."""
    if path is None:
        return None
    key = str(path)
    try:
        size = path.stat().st_size
    except OSError:
        return None
    done, val = _HIM_CACHE.get(key, (-1, None))
    if done == size:
        return val
    try:
        with open(path, "rb") as f:
            if 0 <= done < size:
                # Appended since the last read: only the new complete lines.
                f.seek(done)
                chunk = f.read(size - done)
                end = chunk.rfind(b"\n") + 1
                hit = _him_ms_in(reversed(chunk[:end].split(b"\n")))
                _HIM_CACHE[key] = (done + end, hit or val)
                return hit or val
            # First read (or the file shrank): backwards from the end in blocks.
            pos, rest, found, first = size, b"", None, True
            end_at = size
            while pos > 0 and size - pos < max_scan and found is None:
                n = min(BLOCK, pos)
                pos -= n
                f.seek(pos)
                buf = f.read(n) + rest
                if first:
                    first = False
                    cut = buf.rfind(b"\n") + 1  # a line still being written waits for the next read
                    end_at = pos + cut
                    buf = buf[:cut]
                lines = buf.split(b"\n")
                rest = lines[0] if pos > 0 else b""
                found = _him_ms_in(reversed(lines[1:] if pos > 0 else lines))
            _HIM_CACHE[key] = (end_at, found)
            return found
    except OSError:
        return val


def project_slug(cwd: str) -> str:
    try:
        from claude_agent_sdk import project_key_for_directory

        return project_key_for_directory(cwd)
    except Exception:  # pragma: no cover - fallback mirrors CLI behaviour
        import re

        return re.sub(r"[^A-Za-z0-9]", "-", cwd)


def find_session_file(session_id: str, cwd: str | None = None,
                      projects_dir: Path = PROJECTS_DIR) -> Path | None:
    if cwd:
        p = projects_dir / project_slug(cwd) / f"{session_id}.jsonl"
        if p.exists():
            return p
    for p in projects_dir.glob(f"*/{session_id}.jsonl"):
        return p
    return None


def _unwrap_paste(text: str) -> str:
    from . import panesend as ps  # fleet/panesend.py: the one paste-wrapper rule

    return ps.unwrap_paste(text)


def _text_of(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for b in content:
            if isinstance(b, dict) and b.get("type") == "text":
                parts.append(b.get("text") or "")
        return "\n".join(p for p in parts if p)
    return ""


def parse_record(rec: dict) -> dict | None:
    """Return {role, text, ts, mid} for a speakable user/assistant record, else None."""
    if not isinstance(rec, dict):
        return None
    t = rec.get("type")
    if t not in ("user", "assistant"):
        return None
    if rec.get("isSidechain") or rec.get("isMeta") or rec.get("isCompactSummary"):
        return None
    msg = rec.get("message")
    if not isinstance(msg, dict):
        return None
    text = _text_of(msg.get("content")).strip()
    if t == "user":
        text = _unwrap_paste(text).strip()  # a long prompt typed as a paste: the owner's words, as the live stream shows them
    if not text:
        return None  # tool_use, tool_result, thinking-only records
    if t == "user" and (text.startswith(_SKIP_PREFIXES) or is_harness_notification(text)):
        return None
    return {"role": t, "text": text, "ts": rec.get("timestamp"),
            "mid": msg.get("id") if t == "assistant" else None}


# A MESSAGE TYPED WHILE THE SESSION WORKS (seen on workmac): Claude Code may fold
# it into the running turn as a queued_command attachment and never write a user record for it
# (checked on 8 transcripts: 190 such prompts; the one whose words were also in a user record
# was a separate earlier send of the same words, 26 s before). History
# showed none of them, so the page drew the owner's delivered message again under the history for ten
# minutes (restoreDeliveryBubbles), below replies written after it, then lost it.
def absorbed_prompt(rec: dict) -> dict | None:
    """{role: "user", text, ts, mid} for a prompt typed into the terminal and folded into a
    running turn, shown where the transcript has it, under the same rules as a user record:
    meta ones (another agent's message, a channel message) and task notifications are not."""
    if not isinstance(rec, dict) or rec.get("type") != "attachment" or rec.get("isSidechain") or rec.get("isMeta"):
        return None
    a = rec.get("attachment") or {}
    if a.get("type") != "queued_command" or a.get("isMeta") or a.get("commandMode") == "task-notification":
        return None
    p = a.get("prompt")
    text = _unwrap_paste(p if isinstance(p, str) else _text_of(p)).strip()
    if not text or text.startswith(_SKIP_PREFIXES) or is_harness_notification(text):
        return None
    return {"role": "user", "text": text, "ts": rec.get("timestamp") or a.get("timestamp"), "mid": None}


def _iter_lines_reverse(path: Path):
    with open(path, "rb") as f:
        f.seek(0, os.SEEK_END)
        pos = f.tell()
        scanned = 0
        tail = b""
        while pos > 0 and scanned < MAX_SCAN:
            step = min(BLOCK, pos)
            pos -= step
            f.seek(pos)
            chunk = f.read(step) + tail
            scanned += step
            lines = chunk.split(b"\n")
            tail = lines[0]  # may be partial; keep for next block
            for line in reversed(lines[1:]):
                if line.strip():
                    yield line
        if pos == 0 and tail.strip():
            yield tail


def read_transcript(path: Path, limit: int = 50, name: str | None = None) -> list[dict]:
    """The last `limit` messages: {role, text, ts}, oldest first. A compaction summary comes
    back as role "compaction" with pre_tokens / post_tokens from its boundary record. A reply
    to a turn the owner did not start carries "origin": "agent" or "routine" (prompt_origin of the
    prompt that started its turn, or "him" from a message of the owner's absorbed into it); their own
    carry no origin, as before."""
    limit = max(1, min(int(limit), 500))
    rev: list[dict] = []
    pending: dict | None = None  # a compaction item still looking for its boundary (earlier in the file)
    waiting: list[dict] = []  # replies still looking for the prompt that started their turn
    grace = 0  # lines scanned past the limit while looking for that boundary or prompt
    hop = False  # an answer hop's context record was seen; its prompt is next (answer_hop)
    for line in _iter_lines_reverse(path):
        if len(rev) > limit:
            grace += 1
            if (pending is None and not waiting) or grace > 200:
                break
        # Cheap pre-filter before json parsing.
        if b'"user"' not in line and b'"assistant"' not in line and b"compact_boundary" not in line \
                and b"queued_command" not in line and ANSWER_TAG.encode() not in line:
            continue
        try:
            rec = json.loads(line)
        except (json.JSONDecodeError, UnicodeDecodeError):
            continue
        b = compact_boundary(rec)
        if b:
            if pending is not None:
                pending.update({k: v for k, v in b.items() if k != "ts"})
                pending["ts"] = b["ts"] or pending["ts"]
                pending = None
            continue
        if answer_hop(rec):
            hop = True  # read backwards: its prompt comes next
            continue
        origin = prompt_origin(rec)
        if origin is not None and rec.get("type") != "attachment":
            if hop and origin in ANSWERABLE:
                origin = "answer"
            hop = False
        # A prompt absorbed into a running turn (a queued_command attachment) does not change
        # who started it, unless it is the owner's: a task notification or another agent's message
        # landing while the owner's turn runs leaves the owner's reply theirs (two of their replies
        # came back as "routine" and "agent"; the live stream already had this rule).
        if origin is not None and (origin == "him" or rec.get("type") != "attachment"):
            for w in waiting:
                w["origin"] = origin
            waiting = []
        if len(rev) > limit:
            continue
        if not rec.get("isSidechain") and is_compact_summary(rec):
            item = {**compaction_item(rec), "mid": None}
            rev.append(item)
            pending = item
            continue
        item = parse_record(rec) or absorbed_prompt(rec)
        if not item:
            continue
        # Merge consecutive assistant records from the same API message.
        if rev and item["role"] == "assistant" and item["mid"] and rev[-1]["mid"] == item["mid"]:
            rev[-1]["text"] = item["text"] + "\n\n" + rev[-1]["text"]
            rev[-1]["ts"] = item["ts"] or rev[-1]["ts"]
            continue
        rev.append(item)
        if item["role"] == "assistant":
            waiting.append(item)
    out = list(reversed(rev[:limit]))
    from .quietmode import history_marks  # markers stripped, each reply tagged with its turn's mark
    history_marks(out, name or "The owner")
    res = []
    for i in out:
        if i["role"] == "compaction":
            res.append({k: v for k, v in i.items() if k != "mid"})
            continue
        r = {"role": i["role"], "text": i["text"], "ts": i["ts"]}
        if i.get("origin") not in (None, "him"):
            r["origin"] = i["origin"]
        if i.get("mark"):
            r["mark"] = i["mark"]
        res.append(r)
    return res


def items_since(items: list[dict], since: str | None) -> list[dict]:
    """The history from the first item stamped at or after `since` (ISO or ms), oldest first:
    what the app does not have yet, starting with the newest item it has (so it can tell the
    history it holds still ends that way; if not, it asks for all of it). No `since`: all."""
    if not since:
        return items
    s = _iso_ms(since)
    if s is None:
        try:
            s = int(float(since))
        except ValueError:
            return items
    for i, it in enumerate(items):
        t = _iso_ms(it.get("ts"))
        if t is not None and t >= s:
            return items[i:]
    return []
