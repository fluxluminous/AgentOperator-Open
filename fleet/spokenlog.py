"""The spoken log, read for agents and for the owner: every line the voice app said, with its words.

The voice bridge writes it (voice/bridge/app/spokenlog.py: the pages' records, the bridge's own
clips, the iPhone shell's speech) in ~/.agentoperator/voice/spoken/YYYY-MM-DD.jsonl on the bridge
Mac, 15 days kept, local only. fleet.py's own macOS `say` lines (alerts, reminders) are written
here too (note). The owner, 2026-12-10: [the owner's words, omitted]


`fleet.py spoken [-n 20] [--session X] [--kind K] [--stage S] [--since 10m] [--text T] [--all]
[--json]` and the fleet tool spoken_log print short readable lines with 12-hour times:

    12:31:05 PM  iPhone  said     reply  CoinBot  "The build passed."  [t 3f2a #2]  (onSentence<handle)
    12:31:09 PM  iPhone  cut      reply  CoinBot  "And the tests..."  1.4 of 3.2 s, flush (stopForTalk)
    12:31:10 PM  Mac     refused  reply  CoinBot  "The build passed."  another-device

By default the lines that say what was heard or why not: said (started), cut, dropped, refused,
held, lost, and the clips no page reported (the shell's own speech, fleet `say`). --all adds
queued, finished and every clip the bridge made.
"""

from __future__ import annotations

import json
import os
import re
import time
from pathlib import Path

KEEP_DAYS = 15
DEFAULT_STAGES = frozenset({"started", "cut", "dropped", "refused", "held", "lost", "say"})
SHOWN = {"started": "said", "finished": "done", "tts": "made", "say": "said"}


def spoken_dir() -> Path:
    p = os.environ.get("FLEETVOICE_SPOKEN_DIR")
    return Path(p) if p else Path.home() / ".agentoperator" / "voice" / "spoken"


def note(text: str, kind: str = "alert", path: str = "fleet-say", now: float | None = None, **extra) -> None:
    """One line fleet.py says aloud with macOS `say`. Never raises."""
    now = time.time() if now is None else now
    row = {"at": round(now, 3), "src": "fleet", "device": "mac", "stage": "say", "kind": kind,
           "text": str(text or "")[:2000], "path": path, "by": "app"}
    row.update({k: v for k, v in extra.items() if v not in (None, "")})
    try:
        d = spoken_dir()
        d.mkdir(parents=True, exist_ok=True, mode=0o700)
        f = d / (time.strftime("%Y-%m-%d", time.localtime(now)) + ".jsonl")
        fd = os.open(f, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        with os.fdopen(fd, "a") as fh:
            fh.write(json.dumps(row, ensure_ascii=False) + "\n")
    except OSError:
        pass


def parse_since(s: str, now: float | None = None) -> float | None:
    """'10m', '2h', '1d', '90s', '12:30 PM' (today), or an epoch number. None: no limit."""
    s = str(s or "").strip()
    if not s:
        return None
    now = time.time() if now is None else now
    m = re.fullmatch(r"(\d+(?:\.\d+)?)\s*([smhd])", s, re.I)
    if m:
        return now - float(m.group(1)) * {"s": 1, "m": 60, "h": 3600, "d": 86400}[m.group(2).lower()]
    m = re.fullmatch(r"(\d{1,2})(?::(\d{2}))?\s*([ap])\.?m\.?", s, re.I)
    if m:
        h = int(m.group(1)) % 12 + (12 if m.group(3).lower() == "p" else 0)
        lt = time.localtime(now)
        return time.mktime((lt.tm_year, lt.tm_mon, lt.tm_mday, h, int(m.group(2) or 0), 0, 0, 0, -1))
    try:
        return float(s)
    except ValueError:
        raise ValueError(f"since: not understood: {s!r} (try 10m, 2h, 1d or 12:30 PM)")


def rows(since: float | None = None, now: float | None = None, d: Path | None = None) -> list[dict]:
    """Every row from `since` (default: today) on, oldest first."""
    now = time.time() if now is None else now
    d = d or spoken_dir()
    start = since if since is not None else now - 86400
    first = time.strftime("%Y-%m-%d", time.localtime(max(start, now - KEEP_DAYS * 86400)))
    out = []
    try:
        files = sorted(f for f in d.glob("*.jsonl") if f.stem >= first)
    except OSError:
        return []
    for f in files:
        try:
            with open(f, encoding="utf-8") as fh:
                for ln in fh:
                    try:
                        r = json.loads(ln)
                    except ValueError:
                        continue
                    if isinstance(r, dict) and float(r.get("at") or 0) >= start:
                        out.append(r)
        except OSError:
            continue
    out.sort(key=lambda r: float(r.get("at") or 0))
    return out


def _time(r: dict) -> float:
    """The moment it happened: the page's own clock when it sent one (ms), else the bridge's."""
    t = r.get("t")
    if isinstance(t, (int, float)) and t > 1e12:
        return t / 1000
    return float(r.get("at") or 0)


def _ampm(ts: float) -> str:
    return time.strftime("%I:%M:%S %p", time.localtime(ts)).lstrip("0")


def query(n: int = 20, session: str = "", kind: str = "", stage: str = "", since: str = "", text: str = "",
          all_stages: bool = False, now: float | None = None, d: Path | None = None) -> list[dict]:
    """The last n matching rows, oldest first, each with its words filled in from its line's other
    rows (a cut or a dropped row names only the line's id)."""
    now = time.time() if now is None else now
    since_ts = parse_since(since, now)
    allr = rows(since_ts, now, d)
    words, page_said = {}, set()
    for r in allr:
        sid = r.get("said")
        if sid and r.get("text") and sid not in words:
            words[sid] = r
        if sid and r.get("src") in ("page", "native"):
            page_said.add(sid)
    stages = {s.strip() for s in stage.split(",") if s.strip()} if stage else None
    sess = session.casefold().strip()
    kinds = {k.strip() for k in kind.split(",") if k.strip()} if kind else None
    needle = text.casefold().strip()
    out = []
    for r in allr:
        st = r.get("stage")
        if stages is not None:
            if st not in stages:
                continue
        elif not all_stages:
            # A clip the bridge made that no page reported: the shell's (or another client's) own speech.
            orphan = st == "tts" and r.get("said") not in page_said and not str(r.get("path") or "").startswith(("page", "presynth", "blend"))
            if st not in DEFAULT_STAGES and not orphan:
                continue
        if kinds is not None and r.get("kind") not in kinds:
            continue
        r = dict(r)
        if not r.get("text") and r.get("said") in words:
            src = words[r["said"]]
            for k in ("text", "lead", "name", "sid", "kind", "turn", "index"):
                if r.get(k) in (None, "") and src.get(k) not in (None, ""):
                    r[k] = src[k]
        if sess and sess not in str(r.get("sid") or "").casefold() and sess not in str(r.get("name") or "").casefold():
            continue
        if needle and needle not in str(r.get("text") or "").casefold() and needle not in str(r.get("lead") or "").casefold():
            continue
        out.append(r)
    return out[-max(1, int(n)):] if n else out


def fmt(r: dict, width: int = 160) -> str:
    """One short readable line."""
    st = r.get("stage") or "?"
    who = r.get("name") or (str(r.get("sid") or "")[:8] or "")
    words = ((r.get("lead") + " ") if r.get("lead") else "") + str(r.get("text") or "")
    words = words if len(words) <= width else words[:width - 3] + "..."
    dev = r.get("ua") if r.get("ua") not in (None, "", "other") else str(r.get("device") or r.get("src") or "")[:12]
    parts = [_ampm(_time(r)), f"{dev:<6}", f"{SHOWN.get(st, st):<8}", f"{r.get('kind') or '?':<8}"]
    if who:
        parts.append(who)
    if st == "lost":
        parts.append(f"{r.get('n')} records lost on the device (its queue was full)")
        return "  ".join(parts)
    parts.append(json.dumps(words, ensure_ascii=False) if words else "(no words)")
    tail = []
    if r.get("turn") is not None:
        tail.append(f"[t {str(r['turn'])[:6]}" + (f" #{r['index']}" if r.get("index") is not None else "") + "]")
    if st in ("cut", "finished") and r.get("sec") is not None:
        tail.append(f"{r['sec']}" + (f" of {r['dur']}" if r.get("dur") is not None else "") + " s")
    for k in ("guard", "end"):
        if r.get(k):
            tail.append(str(r[k]))
    if st == "tts":
        tail.append(f"{r.get('how') or ''} {r.get('ms') or 0} ms, {r.get('path') or ''}".strip())
    if r.get("why"):
        tail.append(f"why {r['why']}")
    if r.get("by") == "him":
        tail.append("his press")
    if r.get("path") and st != "tts":
        tail.append(f"({r['path']})")
    return "  ".join(parts + tail)
