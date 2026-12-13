"""outofusage: an agent that cannot work right now (its account is out of usage, or its Mac is signed out).

the owner, Dec 12, 2026, 8:46 PM, in Lightning round at TeamClip on greenmac: [the owner's words, omitted]
. greenmac's Claude account had used its week
(until Dec 16 at 2 AM); every turn of TeamClip, FelixBot and tideos ended with the harness's own
line "You've hit your weekly limit · resets Dec 16 at 2am (America/Boise)". The four counted
loops were all TeamClip's, the round took him there as a wait stop and held him, and the limit
line was spoken to him twice as if it were a reply.

One place decides it (this module), from the session's own transcript: its newest assistant record
is the harness's API error (`"isApiErrorMessage": true`, written by Claude Code with model
"<synthetic>") with error "rate_limit" and a usage-limit line, or "authentication_failed" (signed
out). Shapes seen in the fleet's transcripts (Dec 12, all three Macs): "You've hit your weekly limit ·
resets Dec 16 at 2am (America/Boise)", "... · resets 1am (America/Boise)", "Not logged in · Please
run /login", "Login reached its time limit · Please run /login". The 5-hour form follows the same
"You've hit your session limit · resets 3pm (...)" shape (the fleet's menu screen pattern,
fleet/menuscreens.py usage_limit). The reset time comes from the line, else from the fleet's own
quota cache for that session (quota-cache.json statusline_sessions: a window at 100 % and its
resets_at). It clears by itself: the session writes any real reply (its newest assistant record is no
longer an error), or the reset time passes.

The roster row carries `cannot_work: {why, until, at}` (why: "week", "hours", "usage", "signin";
until: epoch seconds or null). The page (web/outofusage.js) keeps such an agent out of the round and
its count, tells him once per Mac, and marks its loops in the list. The limit line itself is never a
reply that needs him (quietmode: quiet, never spoken). Pure where it can be; node and pytest tested.
"""

from __future__ import annotations

import json
import os
import re
import time
from datetime import datetime, timedelta
from pathlib import Path

try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover
    ZoneInfo = None  # type: ignore

# A line that is only the harness's own words (an agent writing about limits is never this short
# and never starts this way). The apostrophe may be straight or curly.
_LIMIT = re.compile(r"^\s*(?:You[’']ve hit your (?P<what>weekly |session |usage |5-hour |daily |Opus |Sonnet |Fable )?limit"
                    r"|(?:Claude AI )?usage limit reached|5-hour limit reached|weekly limit reached)\b", re.I)
_SIGNIN = re.compile(r"^\s*(?:Not logged in\b|Login reached its time limit\b|Failed to authenticate\b)", re.I)
LINE_MAX = 240  # longer text is an agent's own words, never the harness line
NO_RESET_S = 5 * 3600.0  # a usage line with no reset time we can read: assumed over after this
SIGNIN_STALE_S = 6 * 3600.0  # a sign-in line this old may be long fixed: the round may ask it again
TAIL_BYTES = 300_000

_MONTHS = {m: i + 1 for i, m in enumerate(("jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"))}
_RESET = re.compile(r"resets\s+(?:(?P<mon>[A-Za-z]{3})[a-z]*\s+(?P<day>\d{1,2})(?:,?\s+at)?\s+)?"
                    r"(?P<h>\d{1,2})(?::(?P<m>\d{2}))?\s*(?P<ap>am|pm)\b(?:\s*\((?P<tz>[A-Za-z_]+/[A-Za-z_/]+)\))?", re.I)
_EPOCH = re.compile(r"\|(\d{10})\b")  # an older shape: "Claude AI usage limit reached|1734567890"


def classify(text: str | None, error: str | None = None) -> str | None:
    """"week", "hours", "usage", "signin", or None: is this text the harness's own can't-work line?
    error: the record's "error" field when known ("rate_limit", "authentication_failed")."""
    t = str(text or "").strip()
    if not t or len(t) > LINE_MAX:
        return None
    m = _LIMIT.match(t)
    if m and error in (None, "rate_limit"):
        what = (m.group("what") or "").strip().lower()
        if what == "weekly" or t.lower().startswith("weekly limit"):
            return "week"
        if what in ("session", "5-hour") or t.lower().startswith("5-hour"):
            return "hours"
        return "usage"
    if _SIGNIN.match(t) and error in (None, "authentication_failed"):
        return "signin"
    return None


def reset_epoch(text: str | None, at: float | None = None, tz: str | None = None) -> float | None:
    """The reset time a limit line names, epoch seconds, or None. at: when the line was written (the
    reset is the first such time after it); tz: the zone when the line names none."""
    t = str(text or "")
    m = _EPOCH.search(t)
    if m:
        return float(m.group(1))
    m = _RESET.search(t)
    if not m:
        return None
    zone = None
    name = m.group("tz") or tz
    if name and ZoneInfo is not None:
        try:
            zone = ZoneInfo(name)
        except Exception:  # noqa: BLE001  an unknown zone: the Mac's own
            zone = None
    base = datetime.fromtimestamp(at if at else time.time(), zone) if zone else datetime.fromtimestamp(at if at else time.time())
    h = int(m.group("h")) % 12 + (12 if m.group("ap").lower() == "pm" else 0)
    mi = int(m.group("m") or 0)
    if m.group("mon"):
        mon = _MONTHS.get(m.group("mon").lower()[:3])
        if not mon:
            return None
        try:
            cand = base.replace(month=mon, day=int(m.group("day")), hour=h, minute=mi, second=0, microsecond=0)
        except ValueError:
            return None
        if cand < base - timedelta(days=1):
            cand = cand.replace(year=cand.year + 1)  # "resets Jan 2" written on Dec 30
    else:
        cand = base.replace(hour=h, minute=mi, second=0, microsecond=0)
        if cand <= base:
            cand += timedelta(days=1)
    return cand.timestamp()


def _iso(ts) -> float | None:
    if not isinstance(ts, str) or not ts:
        return None
    try:
        return datetime.fromisoformat(ts.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return None


def _rec_text(rec: dict) -> str:
    msg = rec.get("message") if isinstance(rec.get("message"), dict) else {}
    c = msg.get("content")
    if isinstance(c, str):
        return c
    if isinstance(c, list):
        return " ".join(b.get("text") or "" for b in c if isinstance(b, dict) and b.get("type") == "text")
    return ""


def from_record(rec: dict | None) -> dict | None:
    """The newest assistant record of a session -> {why, until, at, line} when it is the harness's
    can't-work line, else None (a real reply: the agent works)."""
    if not isinstance(rec, dict) or rec.get("type") != "assistant" or not rec.get("isApiErrorMessage"):
        return None
    text = _rec_text(rec).strip()
    why = classify(text, rec.get("error") if isinstance(rec.get("error"), str) else None)
    if not why:
        return None
    at = _iso(rec.get("timestamp")) or time.time()
    until = reset_epoch(text, at) if why != "signin" else None
    return {"why": why, "until": until, "at": at, "line": text[:LINE_MAX]}


def active(st: dict | None, now: float | None = None) -> dict | None:
    """The state while it still holds: its reset time not passed (a usage line with none: NO_RESET_S)."""
    if not isinstance(st, dict) or not st.get("why"):
        return None
    now = time.time() if now is None else now
    until = st.get("until")
    if isinstance(until, (int, float)) and until:
        return st if now < until else None
    age = now - float(st.get("at") or now)
    if age > (SIGNIN_STALE_S if st["why"] == "signin" else NO_RESET_S):
        return None  # asked again, a session still out writes the line again at once
    return st


# ---------- reading a transcript ----------

_cache: dict[str, tuple] = {}


def last_assistant(lines) -> dict | None:
    """The newest main-thread assistant record among transcript lines (bytes or str), newest last."""
    for line in reversed(list(lines)):
        if (b'"assistant"' if isinstance(line, bytes) else '"assistant"') not in line:
            continue  # cheap pre-filter; the record itself decides below
        try:
            rec = json.loads(line)
        except (json.JSONDecodeError, UnicodeDecodeError, ValueError):
            continue
        if isinstance(rec, dict) and rec.get("type") == "assistant" and not rec.get("isSidechain"):
            return rec
    return None


def local_state(path) -> dict | None:
    """from_record of a local transcript's newest assistant record (its tail only), cached on size+mtime."""
    if not path:
        return None
    p = str(path)
    try:
        st = os.stat(p)
    except OSError:
        return None
    key = (st.st_size, st.st_mtime)
    hit = _cache.get(p)
    if hit and hit[0] == key:
        return hit[1]
    try:
        with open(p, "rb") as f:
            f.seek(max(0, st.st_size - TAIL_BYTES))
            data = f.read(TAIL_BYTES)
    except OSError:
        return None
    out = from_record(last_assistant(data.splitlines()))
    if len(_cache) > 300:
        _cache.clear()
    _cache[p] = (key, out)
    return out


# ---------- another Mac: the bridge's probe (remote.py PROBE) ----------

# @@OUT: each live session's newest assistant record, printed only when it is an API error (one line
# of about 1.5 KB; a longer one is cut and then not read). @@QUOTA: the fleet's quota cache there.
PROBE_SECTION = (
    'echo "@@OUT"; for s in $(printf "%s" "$A" | grep -oE "[0-9a-f]{8}-[0-9a-f-]{27}"); do '
    f'for f in ~/.claude/projects/*/$s.jsonl(N); do l=$(tail -c {TAIL_BYTES} "$f" | grep \'"type":"assistant"\' '
    '| grep -v \'"isSidechain":true\' | tail -1); case "$l" in *\'"isApiErrorMessage":true\'*) '
    'printf "%s\\t%s\\n" "$s" "$(printf "%s" "$l" | head -c 4000)";; esac; done; done 2>/dev/null; '
    'echo "@@QUOTA"; cat ~/.agentoperator/fleet/quota-cache.json 2>/dev/null | head -c 20000; echo; ')


def parse_out(lines: list[str], skew: float = 0.0) -> dict[str, dict]:
    """@@OUT lines "<sid>\\t<record json>" -> {sid: state} on this Mac's clock."""
    out: dict[str, dict] = {}
    for line in lines or []:
        sid, _, raw = line.strip().partition("\t")
        if not sid or not raw:
            continue
        try:
            st = from_record(json.loads(raw))
        except (json.JSONDecodeError, ValueError):
            continue
        if st:
            st["at"] = st["at"] + skew
            if st.get("until"):
                st["until"] = st["until"] + skew
            out[sid] = st
    return out


def parse_quota(text: str | None, skew: float = 0.0) -> dict[str, float]:
    """The fleet's quota cache -> {sid: the latest resets_at of a window at 100 %} (this Mac's clock)."""
    try:
        d = json.loads(text or "{}")
    except (json.JSONDecodeError, ValueError):
        return {}
    out: dict[str, float] = {}
    for sid, s in ((d.get("statusline_sessions") or {}) if isinstance(d, dict) else {}).items():
        for w in ((s or {}).get("wins") or {}).values() if isinstance(s, dict) else []:
            if isinstance(w, dict) and float(w.get("pct") or 0) >= 100 and w.get("resets_at"):
                out[sid] = max(out.get(sid, 0.0), float(w["resets_at"]) + skew)
    return out


def local_quota(fleet_dir: Path | None = None) -> dict[str, float]:
    p = (fleet_dir or Path.home() / ".agentoperator" / "fleet") / "quota-cache.json"
    try:
        return parse_quota(p.read_text()[:20000])
    except OSError:
        return {}


# ---------- the roster ----------

def annotate(rows: list[dict], machine: str, remote: dict | None = None, path_of=None,
             quota: dict | None = None, now: float | None = None) -> list[str]:
    """Each row whose agent cannot work now gets `cannot_work`; others lose it. remote: the bridge's
    probe cache by Mac (each with "out" and "quota" from parse_probe); path_of(row): a local row's
    transcript path; quota: this Mac's local_quota(). Returns the session ids marked."""
    now = time.time() if now is None else now
    marked = []
    for r in rows:
        r.pop("cannot_work", None)
        sid = r.get("session_id")
        if not sid or not r.get("live"):
            continue  # a finished session (a one-off run that met "Not logged in") is no agent of his
        m = r.get("machine") or machine
        if m == machine:
            st = local_state(path_of(r)) if path_of else None
            q = (quota or {}).get(sid)
        else:
            d = (remote or {}).get(m) or {}
            st = (d.get("out") or {}).get(sid)
            q = (d.get("quota") or {}).get(sid)
        if st and not st.get("until") and st["why"] != "signin" and q and q > now:
            st = {**st, "until": q}  # the line named no reset time: the fleet's quota cache knows it
        st = active(st, now)
        if st:
            r["cannot_work"] = {"why": st["why"], "until": st.get("until"), "at": st.get("at")}
            marked.append(sid)
    return marked


def out_sids(rows: list[dict] | None) -> set[str]:
    return {r["session_id"] for r in rows or [] if r.get("cannot_work") and r.get("session_id")}


_seen: dict[str, str] = {}


def roster(mgr, rows: list[dict]) -> None:
    """sessions.py roster: annotate the rows (this Mac's transcripts, the other Macs' probe) and log one
    line each time an agent starts or stops being unable to work. Never raises."""
    import logging
    log = logging.getLogger("fleetvoice.outofusage")
    try:
        from .transcript import find_session_file

        annotate(rows, mgr.machine, getattr(mgr, "remote_cache", None),
                 path_of=lambda r: find_session_file(r["session_id"], r.get("cwd")), quota=local_quota())
        now = {r["session_id"]: f'{r["cannot_work"]["why"]}:{r["cannot_work"].get("until") or ""}'
               for r in rows if r.get("cannot_work")}
        for sid in set(_seen) | set(now):
            if _seen.get(sid) != now.get(sid):
                r = next((x for x in rows if x.get("session_id") == sid), {})
                log.info("cannot work %s on %s: %s -> %s", r.get("name") or sid[:8], r.get("machine") or "?",
                         _seen.get(sid) or "works", now.get(sid) or "works")
        _seen.clear()
        _seen.update(now)
    except Exception as e:  # noqa: BLE001  a roster read never fails over this
        log.warning("cannot-work check failed: %r", e)
