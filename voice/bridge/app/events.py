"""Interaction trace queries over the client event stream (client.log plus the in-memory tail).

GET /api/admin/events and /api/admin/timeline use these. The web client (web/trace.js) logs
"ui-gesture" (one per press: g, target, gesture, ms, dx, dy), "action" (name, g) and "state"
(name, from, to, g) events; the timeline joins them into gesture -> action -> state chains."""
from __future__ import annotations

import json
import re
import time
from pathlib import Path

from .health import TAIL_S, HealthTracker

_UNITS = {"s": 1, "m": 60, "h": 3600, "d": 86400}
MAX_SCAN_BYTES = 40_000_000


def parse_when(v: str | None, now: float, default_ago: float | None = None) -> float | None:
    """'15m', '2h', '90s' (ago), a unix time, or an ISO time (local if no zone)."""
    if not v:
        return None if default_ago is None else now - default_ago
    v = v.strip()
    m = re.fullmatch(r"(\d+(?:\.\d+)?)([smhd])", v)
    if m:
        return now - float(m.group(1)) * _UNITS[m.group(2)]
    try:
        n = float(v)
        return n / 1000.0 if n > 1e11 else n
    except ValueError:
        pass
    from datetime import datetime
    try:
        return datetime.fromisoformat(v.replace("Z", "+00:00")).timestamp()
    except ValueError:
        raise ValueError(f"bad time {v!r}: use 15m, 2h or an ISO time")


def client_matches(client: str | None, ip: str | None, ua: str | None) -> bool:
    if not client or client == "all":
        return True
    c = client.lower()
    ua_l = (ua or "").lower()
    if c == "phone":
        return any(w in ua_l for w in ("iphone", "ipad", "ios"))
    if c == "mac":
        return "macintosh" in ua_l and "iphone" not in ua_l
    return c == (ip or "").lower() or c in ua_l


def ev_filter(spec: str | None):
    words = [w.strip().lower() for w in (spec or "").split(",") if w.strip()]
    if not words:
        return lambda name: True
    return lambda name: any(w in name.lower() for w in words)


def _event_ts(e: dict, rec_ts: float) -> float:
    t = e.get("t")
    return t / 1000.0 if isinstance(t, (int, float)) and abs(t / 1000.0 - rec_ts) < 86400 else rec_ts


def _row(ts, ip, ua, e):
    return {"ts": ts, "ip": ip, "ua": (ua or "")[:60], **e}


def _scan_files(log_dir: Path, since: float, until: float):
    for name in ("client.log.1", "client.log"):
        path = log_dir / name
        try:
            size = path.stat().st_size
            with open(path, "rb") as f:
                f.seek(max(0, size - MAX_SCAN_BYTES))
                lines = f.read().decode("utf-8", "replace").splitlines()
        except OSError:
            continue
        for line in lines:
            try:
                r = json.loads(line)
            except ValueError:
                continue
            rts = r.get("ts", 0) if isinstance(r, dict) else 0
            if rts < since - 3600 or rts > until + 3600 or not isinstance(r.get("events"), list):
                continue
            for e in r["events"]:
                if isinstance(e, dict) and e.get("ev"):
                    ts = _event_ts(e, rts)
                    if since <= ts <= until:
                        yield _row(ts, r.get("ip"), r.get("ua"), e)


def query_events(tracker: HealthTracker, log_dir: Path | None, *, client=None, since=None, until=None,
                 ev=None, limit=500, now: float | None = None) -> list[dict]:
    now = now or time.time()
    t0 = parse_when(since, now, 15 * 60)
    t1 = parse_when(until, now) or now + 60
    want = ev_filter(ev)
    rows: list[dict] = []
    if t0 >= now - TAIL_S + 30:
        for key, dq in tracker.tails.items():
            ip, _, ua = key.partition("|")
            if not client_matches(client, ip, ua):
                continue
            for ts, e in dq:
                if t0 <= ts <= t1 and want(str(e.get("ev", ""))):
                    rows.append(_row(ts, ip, ua, e))
    elif log_dir:
        for r in _scan_files(log_dir, t0, t1):
            if client_matches(client, r["ip"], r["ua"]) and want(str(r.get("ev", ""))):
                rows.append(r)
    rows.sort(key=lambda r: r["ts"])
    limit = max(1, min(int(limit), 5000))
    return rows[-limit:]


def _brief(r: dict) -> dict:
    skip = {"ts", "ip", "ua", "t", "ev", "chain", "dtMs"}
    return {k: v for k, v in r.items() if k not in skip}


def build_timeline(rows: list[dict]) -> dict:
    """Sort, add dtMs (since the previous row), and join gesture -> action -> state by g.
    Each action/state row gets chain "g17"; chains lists every gesture with what it caused."""
    rows = sorted(rows, key=lambda r: r["ts"])
    chains: dict = {}
    prev = None
    for r in rows:
        r["dtMs"] = None if prev is None else round((r["ts"] - prev) * 1000)
        prev = r["ts"]
        g = r.get("g")
        if g is None:
            continue
        key = (r.get("ip"), r.get("ua"), g)
        ch = chains.setdefault(key, {"g": g, "ip": r.get("ip"), "gesture": None, "actions": [], "states": []})
        r["chain"] = f"g{g}"
        if r["ev"] == "ui-gesture":
            ch["gesture"] = r
        elif r["ev"] == "action":
            ch["actions"].append(r)
        elif r["ev"] == "state":
            ch["states"].append(r)
    out = []
    for ch in chains.values():
        gst = ch["gesture"]
        head = (f"gesture {ch['g']} {gst.get('gesture')} on {gst.get('target')} ({gst.get('ms')} ms, dx {gst.get('dx')} dy {gst.get('dy')})"
                if gst else f"gesture {ch['g']} (end not seen)")
        steps = [f"action {a.get('name')}" for a in ch["actions"]]
        steps += [f"state {s.get('name')} {s.get('from')}->{s.get('to')}" for s in ch["states"]]
        out.append({"g": ch["g"], "ip": ch["ip"], "summary": " -> ".join([head] + steps),
                    "gesture": _brief(gst) if gst else None,
                    "actions": [{"ts": a["ts"], **_brief(a)} for a in ch["actions"]],
                    "states": [{"ts": s["ts"], **_brief(s)} for s in ch["states"]]})
    out.sort(key=lambda c: (c["gesture"] or {}).get("downT") or 0)
    return {"count": len(rows), "events": rows, "chains": out}
