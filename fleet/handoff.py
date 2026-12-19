"""handoff: the fleet standard for passing work across a /clear or a restart.

Why this exists (2026-11-28): the owner cleared an agent whose handoff said the fresh session
would start work. A cleared session runs nothing until a first message arrives, so it sat
idle for 80 minutes. The standard: each agent keeps HANDOFF.md at the root of its folder,
its CLAUDE.md says to read it on a fresh start, and the fleet kicks a fresh session whose
handoff is pending with Start: NOW (one inbox message plus the usual safe wake).

HANDOFF.md:
    # Handoff
    Status: PENDING            (PENDING, TAKEN <date time>, or NONE)
    Start: NOW                 (NOW or WAIT_FOR_OWNER)
    Written: 2026-11-28 7:55 PM
    ## In flight / ## Next action / ## Approved / ## Do not / ## Open questions

Pure: parse() and decide() do no I/O. ensure_rule() appends to one CLAUDE.md, nothing else.
"""

from __future__ import annotations

import hashlib
import os
import re
import time
from datetime import datetime
from pathlib import Path

FILE = "HANDOFF.md"
STALE_DAYS = 7
RULE_HEADING = "## Session handoff (fleet standard)"
# (2026-12-07, F-085) the middle bullet: the owner,
# Keep each
# bullet's opening words: update_block recognizes an older copy by them. (2026-12-17, F-054) the
# last bullet: his yes to an agent's clear question reaches the fleet as owner_quote, no card.
# {owner} is replaced by the owner's name from settings ("the owner" when none is set).
# WAIT_FOR_OWNER is the HANDOFF.md protocol token (parse, decide), not a name: it stays.
_BLOCK_TEMPLATE = (
    "## Session handoff (fleet standard)\n"
    "- On a fresh start or after a clear, read `HANDOFF.md` in this folder before anything "
    "else. If it says `Status: PENDING`, first change that line to `Status: TAKEN <date and "
    "time>`, then follow it: with `Start: NOW` do its Next action at once; with "
    "`Start: WAIT_FOR_OWNER` tell {owner} in one sentence what is waiting.\n"
    "- After a clear, announce yourself as soon as you have read it, before any other work: "
    "one or two short spoken sentences saying who you are and what you will do next, what is "
    "waiting on {owner}, or that you are back and nothing is pending. First line `[news]` "
    "(`[needs you]` when it waits on him), never `[quiet]`, even though the fleet's start "
    "message began the turn.\n"
    "- Before a clear, or whenever a handoff is asked for, overwrite `HANDOFF.md` with the "
    "standard sections: Status, Start, Written, In flight, Next action, Approved, Do not, "
    "Open questions. Nothing pending: `Status: NONE`.\n"
    "- When {owner} says yes to clearing you (to your own question, spoken or typed, or the "
    "operator passes his words), call `request_clear` with `owner_quote` set to his exact whole "
    "reply, even a one-word \"Yes.\", also in a later turn: then no card. Never ask him again "
    "for a clear he already approved.\n"
)


def _owner(owner: str | None = None) -> str:
    if owner is None:
        try:
            import ownername
            owner = ownername.name()
        except ImportError:  # pragma: no cover
            owner = ""
    return " ".join(str(owner or "").split()) or "the owner"


def block(owner: str | None = None) -> str:
    """The CLAUDE.md block, naming the owner (from settings when owner is None)."""
    return _BLOCK_TEMPLATE.replace("{owner}", _owner(owner))


RULE_BLOCK = block()
KICK_TEXT = ("Fleet: your HANDOFF.md has pending work marked Start: NOW. Read it, mark it "
             "TAKEN, and continue.")

_FIELD = re.compile(r"^\s*(?:[-*>]\s*)?[*_`]*\s*(status|start|written)\s*[*_`]*\s*:\s*(.*)$",
                    re.I)
_PAREN = re.compile(r"\([^)]*\)")
_DATE_FORMATS = ("%Y-%m-%d %I:%M %p", "%Y-%m-%d %I:%M%p", "%Y-%m-%d %H:%M", "%Y-%m-%d %H:%M:%S",
                 "%Y-%m-%dT%H:%M", "%Y-%m-%dT%H:%M:%S", "%Y-%m-%d", "%b %d, %Y %I:%M %p",
                 "%B %d, %Y %I:%M %p", "%b %d %Y %I:%M %p", "%b %d, %Y", "%B %d, %Y",
                 "%m/%d/%Y %I:%M %p", "%m/%d/%Y")


def _clean(v: str) -> str:
    v = _PAREN.sub(" ", v)
    return re.sub(r"\s+", " ", v.strip(" \t*`_")).strip()


def parse_written(v: str):
    """Epoch seconds (local time) for a Written value, or None when it cannot be read."""
    v = re.sub(r"\s+", " ", (v or "").strip()).replace("a.m.", "AM").replace("p.m.", "PM")
    v = re.sub(r"(?i)\b(am|pm)\b", lambda m: m.group(1).upper(), v)
    v = re.sub(r"(?i)(\d)(am|pm)\b", lambda m: m.group(1) + " " + m.group(2).upper(), v)
    v = re.sub(r"\s+(?!(?:AM|PM)$)[A-Z]{2,5}$", "", v)  # a trailing zone ("MST") is ignored
    for fmt in _DATE_FORMATS:
        try:
            return datetime.strptime(v, fmt).timestamp()
        except ValueError:
            continue
    return None


def parse(text: str) -> dict:
    """{"status": PENDING|TAKEN|NONE|"", "start": NOW|WAIT_FOR_OWNER|"", "written": epoch or
    None, "written_raw": str}. First occurrence of each field wins; case, spacing, list
    bullets, bold and the template's parenthetical notes are tolerated. Anything unreadable
    is "" (so nothing counts as pending)."""
    out = {"status": "", "start": "", "written": None, "written_raw": ""}
    seen = set()
    for line in str(text or "").splitlines():
        m = _FIELD.match(line)
        if not m:
            continue
        key = m.group(1).lower()
        if key in seen:
            continue
        seen.add(key)
        val = _clean(m.group(2))
        if key == "status":
            word = (re.findall(r"[A-Za-z]+", val) or [""])[0].upper()
            out["status"] = word if word in ("PENDING", "TAKEN", "NONE") else ""
        elif key == "start":
            norm = re.sub(r"[\s-]+", "_", val.upper())
            out["start"] = ("WAIT_FOR_OWNER" if norm.startswith("WAIT")
                            else "NOW" if re.match(r"NOW\b", norm) else "")
        else:
            out["written_raw"] = val
            out["written"] = parse_written(val)
    return out


def digest(text: str) -> str:
    return hashlib.sha256(str(text or "").encode("utf-8", "replace")).hexdigest()[:16]


def decide(parsed, digest_: str, last: dict = None, now: float = None,
           mtime: float = None) -> dict:
    """Whether a fresh session gets the kick. parsed None means no file (or unreadable).
    last: what fleet state remembers for this persona ({"hash", ...}) or None.
    Returns {"action": "kick" | "skip", "why": words, "record": bool}; record means
    remember this hash (a kick, or a stale handoff logged once)."""
    now = time.time() if now is None else now
    if parsed is None:
        return {"action": "skip", "why": "no HANDOFF.md", "record": False}
    if parsed.get("status") != "PENDING":
        return {"action": "skip", "why": f"status {parsed.get('status') or 'unreadable'}",
                "record": False}
    if parsed.get("start") == "WAIT_FOR_OWNER":
        return {"action": "skip", "why": f"Start: WAIT_FOR_OWNER (the session tells {_owner()})",
                "record": False}
    if parsed.get("start") != "NOW":
        return {"action": "skip", "why": "Start is not NOW", "record": False}
    if (last or {}).get("hash") == digest_:
        return {"action": "skip", "why": "this handoff was already handled", "record": False}
    when = parsed.get("written")
    if when is None:
        when = mtime  # an unreadable Written date: the file's own age decides
    if when is not None and now - float(when) > STALE_DAYS * 86400:
        return {"action": "skip", "why": f"written over {STALE_DAYS} days ago", "record": True,
                "stale": True}
    return {"action": "kick", "why": "pending, Start: NOW", "record": True}


def has_rule(text: str, heading: str = RULE_HEADING) -> bool:
    return any(ln.strip().casefold() == heading.casefold()
               for ln in str(text or "").splitlines())


class Unbounded(ValueError):
    """The block under a fleet standard heading cannot be bounded with confidence."""


# (2026-11-29) An update once ran from the heading to the next `## ` heading and deleted
# seven `###` sections an agent had written after its open loops block. A block is now only
# the heading plus the contiguous bullet run directly under it, and every bullet in that
# run must be one of the standard's own (same opening words); anything else is left alone.
_BULLET = re.compile(r"^[-*+]\s+(\S.*)$")
_SUBBULLET = re.compile(r"^[ \t]+(?:[-*+]|\d+[.)])\s")
_EDGE = re.compile(r"^\s*(?:#{1,6}(?:\s|$)|(?:-[ \t]*){3,}$|(?:\*[ \t]*){3,}$|(?:_[ \t]*){3,}$)")


def _opening(bullet: str) -> list:
    """The first eight words of a bullet's text, markup and case ignored."""
    return re.sub(r"[*_`]", "", bullet).casefold().split()[:8]


def _is_standard_bullet(old: str, new_bullets: list) -> bool:
    import difflib
    a = _opening(old)
    return bool(a) and any(difflib.SequenceMatcher(None, a, _opening(b)).ratio() >= 0.7
                           for b in new_bullets)


def update_block(text: str, block: str):
    """text with its fleet standard block replaced by `block`, or None when the heading is
    absent; the same text back means it is already current. Raises Unbounded when the old
    block cannot be bounded with confidence (then nothing may be rewritten).

    The old block is the heading line plus the contiguous run of bullet lines (and their
    indented continuation lines) directly under it. It ends at the first blank line, heading,
    rule or end of file; every byte from there on is kept. Unbounded when: the heading
    appears more than once, no bullet follows it directly, a bullet is not one of the
    standard's own, a nested list sits inside the run, or text runs on right after it."""
    span = _span(text, block)
    if span is None:
        return None
    lines, start, end = span
    nl = "\r\n" if lines[start].endswith("\r\n") else "\n"
    new = block.replace("\n", nl) if nl != "\n" else block
    old = "".join(lines[start:end])
    if old.rstrip("\r\n") == new.rstrip("\r\n"):
        return text
    if not old.endswith(("\n", "\r")) and end == len(lines):
        new = new.rstrip("\r\n")  # the file ended inside the block without a newline
    return "".join(lines[:start]) + new + "".join(lines[end:])


def remove_block(text: str, block: str):
    """text with its fleet standard block (bounded as in update_block, `block` being any
    version of it) taken out, with the one blank line that set it apart; None when the heading
    is absent. Raises Unbounded when the old block cannot be bounded with confidence."""
    span = _span(text, block)
    if span is None:
        return None
    lines, start, end = span
    rest = lines[end:]
    if start and not lines[start - 1].strip() and (not rest or not rest[0].strip()):
        start -= 1  # the blank line before it, when a blank line or the end follows
    return "".join(lines[:start] + rest)


def _span(text: str, block: str):
    """(lines, start, end) of the fleet standard block in text, None when its heading is
    absent; raises Unbounded (see update_block)."""
    heading = block.splitlines()[0]
    lines = text.splitlines(keepends=True)
    hits = [i for i, ln in enumerate(lines) if ln.strip().casefold() == heading.casefold()]
    if not hits:
        return None
    if len(hits) > 1:
        raise Unbounded(f"the heading appears {len(hits)} times")
    start = hits[0]
    new_bullets = [m.group(1) for m in map(_BULLET.match, block.splitlines()[1:]) if m]
    old_bullets = []
    end = start + 1
    while end < len(lines):
        ln = lines[end].rstrip("\r\n")
        m = _BULLET.match(ln)
        if m:
            old_bullets.append(m.group(1))
        elif old_bullets and ln.strip() and ln[0] in " \t":
            if _SUBBULLET.match(ln):
                raise Unbounded("a nested list sits inside the block")
        else:
            break
        end += 1
    if not old_bullets:
        raise Unbounded("no bullet list directly under the heading")
    for b in old_bullets:
        if not _is_standard_bullet(b, new_bullets):
            raise Unbounded(f"a bullet is not part of the standard: {b[:60]!r}")
    if end < len(lines):
        nxt = lines[end].rstrip("\r\n")
        if nxt.strip() and not _EDGE.match(nxt):
            raise Unbounded("text runs on right after the block, no blank line between")
    return lines, start, end


def backup_dir() -> Path:
    """Where an updated CLAUDE.md's previous bytes are kept (fleet state, never the repo)."""
    return Path.home() / ".agentoperator" / "fleet" / "backups" / "claude-md"


def _backup(real: Path, raw: bytes) -> Path:
    d = backup_dir()
    d.mkdir(parents=True, exist_ok=True)
    slug = re.sub(r"[^A-Za-z0-9._-]+", "_", str(real.parent).strip("/"))[-120:] or "root"
    stamp = datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    b = d / f"{stamp}-{slug}-{real.name}"
    with open(b, "xb") as f:
        f.write(raw)
        f.flush()
        os.fsync(f.fileno())
    return b


def _write_atomic(real: Path, data: bytes) -> None:
    mode = real.stat().st_mode & 0o7777 if real.exists() else 0o644
    tmp = real.with_name(f".{real.name}.fleet-tmp")
    with open(tmp, "wb") as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.chmod(tmp, mode)
    os.replace(tmp, real)


def ensure_block_detail(folder, block: str, update: bool = True) -> dict:
    """Add a fleet standard block (its first line is its heading) to folder/CLAUDE.md.
    {"status": ...} with status "created" (no file before), "added" (appended after the
    existing content, which is untouched), "updated" (the heading was there with older
    text: that block alone is replaced, every other byte kept, and "backup" names a copy of
    the file as it was), "present" (already current, or update False) or "needs_review"
    (the old block cannot be bounded with confidence, or no backup could be made: the file
    is untouched and "why" says what). Writes only that one file (plus the backup).
    The one inserter for every fleet standard block (handoff, open loops, human files,
    screen control)."""
    d = Path(folder).expanduser()
    if not d.is_dir():
        raise FileNotFoundError(f"no such folder: {d}")
    heading = block.splitlines()[0]
    p = d / "CLAUDE.md"
    if not p.exists():
        p.write_text(block)
        return {"status": "created"}
    real = p.resolve()  # a symlinked CLAUDE.md stays a symlink
    try:
        raw_bytes = real.read_bytes()
        raw = raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        return {"status": "needs_review", "why": "CLAUDE.md is not UTF-8"}
    if has_rule(raw, heading):
        if not update:
            return {"status": "present"}
        try:
            new = update_block(raw, block)
        except Unbounded as e:
            return {"status": "needs_review", "why": str(e)}
        if new is None or new == raw:
            return {"status": "present"}
        try:
            backup = _backup(real, raw_bytes)
        except OSError as e:
            return {"status": "needs_review", "why": f"no backup could be made ({e})"}
        _write_atomic(real, new.encode("utf-8"))
        return {"status": "updated", "backup": str(backup)}
    sep = ("" if not raw or raw.endswith("\n\n") else "\n" if raw.endswith("\n")
           else "\n\n")  # one blank line before the block
    _write_atomic(real, (raw + sep + block).encode("utf-8"))  # appended: no byte changes
    return {"status": "added"}


def remove_block_detail(folder, block: str) -> dict:
    """Take a fleet standard block (any version of `block`) out of folder/CLAUDE.md.
    {"status": ...}: "absent" (no file or no heading: nothing written), "removed" (that block
    alone is gone, every other byte kept, and "backup" names a copy of the file as it was) or
    "needs_review" (it cannot be bounded with confidence, or no backup could be made: the file
    is untouched and "why" says what)."""
    p = Path(folder).expanduser() / "CLAUDE.md"
    if not p.is_file():
        return {"status": "absent"}
    real = p.resolve()
    try:
        raw_bytes = real.read_bytes()
        raw = raw_bytes.decode("utf-8")
    except UnicodeDecodeError:
        return {"status": "needs_review", "why": "CLAUDE.md is not UTF-8"}
    try:
        new = remove_block(raw, block)
    except Unbounded as e:
        return {"status": "needs_review", "why": str(e)}
    if new is None:
        return {"status": "absent"}
    try:
        backup = _backup(real, raw_bytes)
    except OSError as e:
        return {"status": "needs_review", "why": f"no backup could be made ({e})"}
    _write_atomic(real, new.encode("utf-8"))
    return {"status": "removed", "backup": str(backup)}


def ensure_block(folder, block: str, update: bool = True) -> str:
    """ensure_block_detail's status alone."""
    return ensure_block_detail(folder, block, update)["status"]


def ensure_rule(folder) -> str:
    """Add the session handoff block to folder/CLAUDE.md (see ensure_block)."""
    return ensure_block(folder, RULE_BLOCK)
