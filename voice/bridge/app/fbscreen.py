"""The automatic screenshot of a feedback note and the customer's copy to the makers (Dec 12, 2026,
step 2 of .agent/handoff/feedback-in-every-app-design-2026-12-12.md).

the owner's answers (Lightning round, Dec 12): screenshots kept 30 days ([the owner's words, omitted]
); the thumbnail with an x ([the owner's words, omitted]); a customer's
note to the makers off unless chosen each time, words and app state only ("Yes, please.").

THE SCREENSHOT. The page (web/fbsnap.js) sends `screen: {html, w, h, at}`: a copy of its own page
as he saw it, inputs blanked and private views blacked out. It is cleaned again here (scripts,
frames, event attributes and javascript: links removed; a Content-Security-Policy that loads
nothing put first) and stored beside the state record as config/feedback/<fid>/screen.html
(folder 700, file 600). It stays on the bridge Mac only (never copied to another Mac, never in
git or fleet messages), so the 30 days are enforced in one place.

RETENTION. prune() deletes each screen.* file 30 days (KEEP_DAYS) after the later of its note and
its fix (a feedback.jsonl line {"id": fid, "outcome": "fixed", "ts": ...}, written once notes can
be marked fixed); his words, the note line and state.json are kept. It runs at bridge start, every
PRUNE_EVERY_S after (prune_loop, wired in main.py) and after every note.

THE MAKERS' COPY. Offered only on an install whose site.json names `makers_feedback_url` (none on
the makers' own installs, so the owner never sees it). Chosen per note (`makers: true`), never by
default. The copy holds his words and the cleaned state record only: never the screenshot, the
conversation items, the voice clip, the log text or the attachments. It is appended first to
config/feedback/makers-outbox.jsonl (mode 600), then posted (MAKERS_TIMEOUT s); the outcome goes
in feedback.jsonl.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import time
import urllib.request
from pathlib import Path

from . import fbstate, site

log = logging.getLogger("fleetvoice.feedback")

KEEP_DAYS = 30
PRUNE_EVERY_S = 6 * 3600
MAX_HTML = 2_000_000
NAME = "screen.html"
OUTBOX = "makers-outbox.jsonl"
MAKERS_TIMEOUT = 5.0
CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:; font-src data:"
SCREEN_LINE = ("- Screenshot (the app's own page as he saw it, inputs blanked; open it in a browser only "
               "if the state record does not explain it; deleted after 30 days): ")

_BLOCKS = re.compile(r"<(script|iframe|object|embed|frame|frameset|noscript|template)\b.*?</\1\s*>", re.I | re.S)
_SINGLE = re.compile(r"<(script|iframe|object|embed|frame|base|link)\b[^>]*>", re.I)
_REFRESH = re.compile(r"<meta\b[^>]*http-equiv\s*=\s*[\"']?(refresh|content-security-policy)[^>]*>", re.I)
_EVENTS = re.compile(r"\s+on[a-z]+\s*=\s*(\"[^\"]*\"|'[^']*'|[^\s>]+)", re.I)
_JSURL = re.compile(r"(href|src|action|formaction|xlink:href)\s*=\s*([\"']?)\s*javascript:[^\"'>\s]*\2", re.I)


def clean_html(html) -> str:
    """The page's copy with anything that could run or load removed, and a policy that loads nothing."""
    if not isinstance(html, str) or not html.strip():
        return ""
    h = html[:MAX_HTML]
    for _ in range(3):  # nested leftovers
        h = _BLOCKS.sub("", h)
    h = _SINGLE.sub("", h)
    h = _REFRESH.sub("", h)
    h = _EVENTS.sub("", h)
    h = _JSURL.sub(r'\1=""', h)
    meta = f'<meta http-equiv="Content-Security-Policy" content="{CSP}">'
    m = re.search(r"<head\b[^>]*>", h, re.I)
    return h[:m.end()] + meta + h[m.end():] if m else meta + h


def save(config_dir: Path, fid: str, screen) -> Path | None:
    """config/feedback/<fid>/screen.html (folder 700, file 600). None when there is none or on failure."""
    try:
        html = clean_html(screen.get("html") if isinstance(screen, dict) else None)
        if not html:
            return None
        d = fbstate.folder(config_dir, fid)
        Path(config_dir, fbstate.DIR).mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(Path(config_dir, fbstate.DIR), 0o700)
        d.mkdir(mode=0o700, exist_ok=True)
        os.chmod(d, 0o700)
        p = d / NAME
        fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        try:
            os.fchmod(fd, 0o600)
            os.write(fd, html.encode())
        finally:
            os.close(fd)
        return p
    except Exception as e:  # noqa: BLE001  never in the way of the note
        log.warning("feedback: screenshot not saved: %r", e)
        return None


def fixed_times(config_dir: Path) -> dict[str, float]:
    """{fid: when it was marked fixed} from feedback.jsonl."""
    out: dict[str, float] = {}
    p = Path(config_dir) / "feedback.jsonl"
    try:
        with open(p, encoding="utf-8", errors="replace") as f:
            for raw in f:
                if '"fixed"' not in raw:
                    continue
                try:
                    d = json.loads(raw)
                except ValueError:
                    continue
                if d.get("outcome") == "fixed" and isinstance(d.get("ts"), (int, float)) and d.get("id"):
                    out[str(d["id"])] = max(out.get(str(d["id"]), 0.0), float(d["ts"]))
    except OSError:
        pass
    return out


def prune(config_dir: Path, now: float | None = None, keep_days: float = KEEP_DAYS) -> int:
    """Delete every screenshot older than keep_days since the later of its note and its fix. -> how many."""
    now = time.time() if now is None else now
    root = Path(config_dir) / fbstate.DIR
    if not root.is_dir():
        return 0
    fixed = fixed_times(config_dir)
    gone = 0
    for d in root.iterdir():
        if not d.is_dir():
            continue
        for f in d.glob("screen.*"):
            try:
                start = max(f.stat().st_mtime, fixed.get(d.name, 0.0))
                if now - start > keep_days * 86400:
                    f.unlink()
                    gone += 1
            except OSError as e:
                log.warning("feedback: screenshot prune %s: %r", f, e)
    if gone:
        log.info("feedback: %d screenshot%s deleted after %s days", gone, "" if gone == 1 else "s", keep_days)
    return gone


async def prune_loop(config_dir) -> None:
    """At start and every PRUNE_EVERY_S. config_dir: a path or a callable giving one."""
    while True:
        try:
            d = config_dir() if callable(config_dir) else config_dir
            if d:
                await asyncio.to_thread(prune, Path(d))
        except Exception as e:  # noqa: BLE001
            log.warning("feedback: screenshot prune: %r", e)
        await asyncio.sleep(PRUNE_EVERY_S)


# ---------------------------------------------------------------------------- the makers' copy

def makers_url() -> str:
    u = str(site.SITE.get("makers_feedback_url") or "").strip()
    return u if u.startswith("https://") else ""


def makers_copy(fid: str, words: str, state: dict | None, at, build: str) -> dict:
    """What goes to the makers: his words and the app's state, nothing else."""
    return {"id": fid, "at": at, "words": words, "build": build,
            **({"state": state} if isinstance(state, dict) and state else {})}


def _post(url: str, body: dict, timeout: float) -> tuple[bool, str]:
    data = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode()
    req = urllib.request.Request(url, data=data, method="POST", headers={"Content-Type": "application/json",
                                                                         "User-Agent": "AgentOperator-feedback"})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310  https only (makers_url)
            return 200 <= r.status < 300, f"HTTP {r.status}"
    except Exception as e:  # noqa: BLE001
        return False, type(e).__name__


def send_makers(config_dir: Path, copy: dict, poster=None) -> tuple[str, str]:
    """Kept first in the outbox, then posted (blocking: run it off the event loop).
    -> (outcome "sent" | "kept" | "off", detail)."""
    url = makers_url()
    if not url:
        return "off", "no makers_feedback_url on this install"
    from .feedback import append  # one writer, mode 600
    append(Path(config_dir) / fbstate.DIR / OUTBOX, copy)
    try:
        os.chmod(Path(config_dir) / fbstate.DIR, 0o700)
    except OSError:
        pass
    ok, detail = (poster or _post)(url, copy, MAKERS_TIMEOUT)
    return ("sent" if ok else "kept"), detail
