"""The token audit page (V-157), read only: "Where the usage went" in the app's Plan usage sheet.

The daily audit (voice/scripts/daily_audit.py, token_treemap.py) writes one self-contained
page a day, `<day>-tokens.html`, into the main checkout's `.agent/reliability/`. These routes
only read that folder:

  GET /api/reports/tokens/newest   {"day": "YYYY-MM-DD"} of the newest page, or {"day": null}
                                   (the app shows its entry only when a day is named)
  GET /api/reports/tokens          the newest page; none yet: a short plain page saying so
  GET /api/reports/tokens/{day}    that day's page; day must be YYYY-MM-DD (else 404)

Access: the same as the web app's other private pages (uploads, images): reached over the
tailnet or the phone's link, and a scoped Client credential is refused before routing by
scoped.ScopedClientGate (403 out_of_scope), since these paths are not in its list. No
directory listing: a file name is only ever built from a validated date. Every answer is
no-store. The page runs sandboxed (its own CSP: inline script and style only, no network, no
same-origin), so its script can never read the app's storage or call the bridge.
"""

from __future__ import annotations

import datetime as dt
import os
import re
from pathlib import Path

from fastapi import APIRouter
from fastapi.responses import HTMLResponse, JSONResponse

router = APIRouter()

REPO = Path(__file__).resolve().parents[3]  # the checkout the bridge runs from (main on redmac)


def reliability_dir() -> Path:
    """The folder the daily audit writes to (AO_DATA_REPO, as the audit scripts, else this checkout)."""
    return Path(os.environ.get("AO_DATA_REPO") or REPO) / ".agent" / "reliability"


DAY_RE = re.compile(r"^(\d{4})-(\d{2})-(\d{2})$")
PAGE_RE = re.compile(r"^(\d{4}-\d{2}-\d{2})-tokens\.html$")
NO_STORE = {"Cache-Control": "no-store"}
PAGE_HEADERS = {
    **NO_STORE,
    "Content-Security-Policy": ("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; "
                                "img-src data:; sandbox allow-scripts"),
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
}
NONE_YET = ("<!DOCTYPE html><html><head><meta charset=\"utf-8\"><meta name=\"viewport\" "
            "content=\"width=device-width, initial-scale=1\"><title>Where the usage went</title>"
            "<style>body{font:16px -apple-system,system-ui,sans-serif;margin:24px;color:#222}"
            "@media (prefers-color-scheme:dark){body{background:#111;color:#ddd}}</style></head>"
            "<body><p>{msg}</p></body></html>")


def valid_day(day: str) -> bool:
    if not isinstance(day, str) or not DAY_RE.match(day):
        return False
    try:
        dt.date.fromisoformat(day)
    except ValueError:
        return False
    return True


def newest_day(folder: Path | None = None) -> str | None:
    folder = folder or reliability_dir()
    try:
        names = os.listdir(folder)
    except OSError:
        return None
    days = [m.group(1) for n in names if (m := PAGE_RE.match(n)) and valid_day(m.group(1))
            and (folder / n).is_file()]
    return max(days) if days else None


def _plain(msg: str, status: int = 200) -> HTMLResponse:
    return HTMLResponse(NONE_YET.replace("{msg}", msg), status_code=status, headers=PAGE_HEADERS)


def _page(day: str) -> HTMLResponse:
    try:
        html = (reliability_dir() / f"{day}-tokens.html").read_text()
    except OSError:
        return _plain(f"No usage page for {day}.", 404)
    return HTMLResponse(html, headers=PAGE_HEADERS)


@router.get("/api/reports/tokens/newest")
async def tokens_newest():
    return JSONResponse({"day": newest_day()}, headers=NO_STORE)


@router.get("/api/reports/tokens")
async def tokens_latest():
    day = newest_day()
    if not day:
        return _plain("No usage page yet. The daily audit makes one each morning.")
    return _page(day)


@router.get("/api/reports/tokens/{day}")
async def tokens_day(day: str):
    if not valid_day(day):
        return JSONResponse({"detail": "not found"}, status_code=404, headers=NO_STORE)
    return _page(day)
