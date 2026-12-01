"""Plan usage pace: history of quota samples and a projection of when the week's limit is hit."""
from __future__ import annotations

import json
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path

WEEK_S = 7 * 86400
MIN_GAP_S = 240          # do not store samples closer than this per scope
MARGIN_PCT = 15.0        # "safe" needs the projection at reset to stay this far under 100
TIGHT_RATIO = 1.1
HISTORY = Path(__file__).resolve().parent.parent / "logs" / "quota-history.jsonl"


def _parse(ts):
    try:
        d = datetime.fromisoformat(str(ts))
    except ValueError:
        return None
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)


def record(data: dict, path: Path | None = None, now: float | None = None) -> int:
    """Append one sample per scope from an /api/quota body. Returns how many were written."""
    path = path or HISTORY
    now = time.time() if now is None else now
    last: dict[str, float] = {}
    for s in load(path):
        last[s["scope"]] = s["ts"]
    out = []
    for r in data.get("rows") or []:
        scope = r.get("scope")
        if not scope or now - last.get(scope, 0) < MIN_GAP_S:
            continue
        sd = r.get("seven_day") or {}
        if sd.get("pct") is None:
            continue
        out.append({"ts": round(now, 1), "scope": scope, "five_hour": (r.get("five_hour") or {}).get("pct"),
                    "seven_day": sd.get("pct"), "resets_at": sd.get("resets_at")})
    if out:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a") as f:
            for o in out:
                f.write(json.dumps(o) + "\n")
    return len(out)


def load(path: Path | None = None) -> list[dict]:
    path = path or HISTORY
    rows = []
    try:
        for line in path.read_text().splitlines():
            try:
                rows.append(json.loads(line))
            except ValueError:
                continue
    except OSError:
        pass
    return rows


def _rate(samples: list[dict], now: float, window_h: float, used: float) -> float | None:
    """Pct per hour over the last window_h, from the oldest sample inside it to the current value.
    None when the history inside the window spans less than a quarter of it."""
    inside = [s for s in samples if s["ts"] >= now - window_h * 3600]
    if not inside:
        return None
    first = min(inside, key=lambda s: s["ts"])
    span_h = (now - first["ts"]) / 3600
    if span_h < window_h * 0.25:
        return None
    return max(0.0, (used - first["seven_day"]) / span_h)


def _day_time(dt: datetime, now: datetime) -> str:
    h = dt.hour % 12 or 12
    ap = "am" if dt.hour < 12 else "pm"
    clock = f"{h} {ap}" if dt.minute < 15 else (f"{h}:{dt.minute:02d} {ap}")
    if dt.minute >= 45:
        dt2 = dt + timedelta(hours=1)
        h = dt2.hour % 12 or 12
        clock, dt = f"{h} {'am' if dt2.hour < 12 else 'pm'}", dt2
    if dt.date() == now.date():
        return f"today {clock}"
    if dt.date() == (now + timedelta(days=1)).date():
        return f"tomorrow {clock}"
    return f"{dt.strftime('%A')} {clock}"


def _span(h: float) -> str:
    if h >= 48:
        return f"{round(h / 24)} days"
    h = max(1, round(h))
    return f"{h} hour{'s' if h != 1 else ''}"


def pace_for(scope: str, used: float, resets_at: str, samples: list[dict], now: float | None = None) -> dict | None:
    now = time.time() if now is None else now
    reset = _parse(resets_at)
    if reset is None or used is None or reset.timestamp() <= now:  # no window, or it is over
        return None
    reset_ts = reset.timestamp()
    start_ts = reset_ts - WEEK_S
    elapsed_s = min(max(now - start_ts, 1.0), WEEK_S)
    elapsed_pct = 100.0 * elapsed_s / WEEK_S
    ratio = used / elapsed_pct if elapsed_pct > 0 else None
    hours_to_reset = max(0.0, (reset_ts - now) / 3600)
    mine = [s for s in samples if s.get("scope") == scope and s.get("seven_day") is not None
            and (_parse(s.get("resets_at")) is not None)
            and abs(_parse(s["resets_at"]).timestamp() - reset_ts) < 3600 and s["ts"] <= now]
    avg = used / (elapsed_s / 3600)
    r3 = _rate(mine, now, 3, used)
    r12 = _rate(mine, now, 12, used)
    rweek = avg
    chosen = r12 if r12 is not None else avg
    hours_to_hit = None
    hit_at = None
    if chosen > 0 and used < 100:
        hours_to_hit = (100.0 - used) / chosen
    elif used >= 100:
        hours_to_hit = 0.0
    if hours_to_hit is not None and hours_to_hit < hours_to_reset:
        hit_at = datetime.fromtimestamp(now + hours_to_hit * 3600, timezone.utc)
    else:
        hours_to_hit = hours_to_hit if hit_at else None
    at_reset = used + chosen * hours_to_reset
    if hit_at is not None:
        status = "over"
    elif at_reset > 100 - MARGIN_PCT or (ratio is not None and ratio > TIGHT_RATIO):
        status = "tight"
    else:
        status = "safe"
    local_now = datetime.fromtimestamp(now).astimezone()
    if status == "over":
        sentence = (f"At this pace {scope} runs out {_day_time(hit_at.astimezone(), local_now)}, "
                    f"{_span(hours_to_reset - hours_to_hit)} before the reset.")
    elif status == "tight":
        sentence = f"Tight at this pace, about {round(min(at_reset, 100))} percent by reset."
    else:
        sentence = f"Safe at this pace, about {round(at_reset)} percent by reset."
    rnd = lambda v: None if v is None else round(v, 3)  # noqa: E731
    return {
        "scope": scope, "used_pct": round(used, 1), "week_elapsed_pct": round(elapsed_pct, 1),
        "pace_ratio": rnd(ratio),
        "rate_3h": rnd(r3), "rate_12h": rnd(r12), "rate_week": rnd(rweek),
        "rate_used": rnd(chosen), "rate_basis": "12h" if r12 is not None else "week average",
        "projected_hit_at": hit_at.astimezone().isoformat() if hit_at else None,
        "hours_to_hit": rnd(hours_to_hit), "hours_to_reset": round(hours_to_reset, 2),
        "projected_at_reset": round(at_reset, 1),
        "status": status, "sentence": sentence,
    }


def compute(data: dict, samples: list[dict] | None = None, now: float | None = None) -> dict:
    samples = load() if samples is None else samples
    rows = []
    for r in data.get("rows") or []:
        sd = r.get("seven_day") or {}
        p = pace_for(r.get("scope", "?"), sd.get("pct"), sd.get("resets_at"), samples, now)
        if p:
            old = r.get("as_of_text") or ""  # the fleet's "as of 6:32 PM yesterday" when stale
            if old:
                p["as_of_text"] = old
                p["sentence"] = f"{old[0].upper()}{old[1:]}: {p['sentence'][0].lower()}{p['sentence'][1:]}"
            rows.append(p)
    order = {"safe": 0, "tight": 1, "over": 2}
    worst = max((p["status"] for p in rows), key=order.get, default="safe")
    return {"rows": rows, "status": worst, "sentence": " ".join(p["sentence"] for p in rows),
            "fetched_at": data.get("fetched_at")}
