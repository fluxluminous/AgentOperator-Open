"""The newest Claude sessions (the roster's SDK metadata), without reading every transcript.

The SDK's `list_sessions(limit=N)` opens every transcript under ~/.claude/projects (a 64 KB head
and tail each) and only then keeps the newest N. On redmac that was about 11,900 files and
10 to 14 s per call, and the roster paid it on every read after its 20 s cache ran out: the
phone's first session list after a cold start waited for it (Dec 8: app start median 17 s).

Here the files are only stat'ed, sorted newest first, and the SDK's own per-file reader runs on
the newest until N sessions qualify. Same result as `list_sessions(limit=N)` (the SDK sorts by the
file's mtime too and keeps the newest copy of a duplicated id); about 0.15 s. When the SDK's
internals are not as expected (a new SDK), it falls back to `list_sessions`.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path
from typing import Any

log = logging.getLogger("fleetvoice.sdklist")
_warned = False


def _sdk_internals():
    from claude_agent_sdk._internal import sessions as s

    return s._get_projects_dir, s._validate_uuid, s._read_session_lite, s._parse_session_info_from_lite


def candidates(root: Path, validate) -> list[tuple[float, str, str]]:
    """(mtime, session id, path) of every transcript one level under each project folder, newest first."""
    out: list[tuple[float, str, str]] = []
    try:
        dirs = [d for d in os.scandir(root) if d.is_dir()]
    except OSError:
        return out
    for d in dirs:
        try:
            it = os.scandir(d.path)
        except OSError:
            continue
        with it:
            for e in it:
                n = e.name
                if not n.endswith(".jsonl"):
                    continue
                sid = validate(n[:-6])
                if not sid:
                    continue
                try:
                    m = e.stat().st_mtime
                except OSError:
                    continue
                out.append((m, sid, e.path))
    out.sort(key=lambda c: c[0], reverse=True)
    return out


def newest(limit: int, root: Path | None = None, internals=None) -> list[Any]:
    """The newest `limit` sessions as SDKSessionInfo, newest first (list_sessions(limit=limit))."""
    get_dir, validate, read_lite, parse = internals or _sdk_internals()
    root = Path(root) if root is not None else get_dir()
    out: list[Any] = []
    seen: set[str] = set()
    for _m, sid, path in candidates(root, validate):
        if sid in seen:
            continue  # an older copy of an id already listed (the SDK keeps the newest)
        lite = read_lite(Path(path))
        if lite is None:
            continue
        info = parse(sid, lite, None)
        if info is None:
            continue  # a sidechain or metadata-only file: the SDK leaves it out too
        seen.add(sid)
        out.append(info)
        if len(out) >= limit:
            break
    return out


def recent_sessions(limit: int) -> list[Any]:
    """newest(limit), or the SDK's own list_sessions when its internals have changed."""
    global _warned
    try:
        internals = _sdk_internals()
    except (ImportError, AttributeError) as e:
        if not _warned:
            _warned = True
            log.warning("sdk internals changed, using list_sessions (slow): %r", e)
        from claude_agent_sdk import list_sessions

        return list_sessions(limit=limit)
    return newest(limit, internals=internals)
