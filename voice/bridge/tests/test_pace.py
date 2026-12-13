from datetime import datetime, timedelta, timezone

from app import pace

RESET = datetime(2026, 11, 14, 15, 0, tzinfo=timezone.utc)
RS = RESET.isoformat()
START = RESET - timedelta(days=7)


def at(hours_in):
    return (START + timedelta(hours=hours_in)).timestamp()


def hist(points, scope="Fable"):
    return [{"ts": at(h), "scope": scope, "five_hour": None, "seven_day": u, "resets_at": RS} for h, u in points]


def test_steady_safe():
    # 0.3 pct/h for 100 h: 30 pct, elapsed 59.5 pct, projects 50 at reset
    h = hist([(x, 0.3 * x) for x in range(0, 101, 2)])
    p = pace.pace_for("Fable", 30.0, RS, h, now=at(100))
    assert p["status"] == "safe" and p["projected_hit_at"] is None
    assert abs(p["rate_12h"] - 0.3) < 0.01 and abs(p["rate_3h"] - 0.3) < 0.01
    assert p["sentence"].startswith("Safe at this pace, about 50 percent")
    assert abs(p["week_elapsed_pct"] - 59.5) < 0.1


def test_accelerating_over():
    # slow for 100 h then 1.2 pct/h for the last 12 h
    pts = [(x, 0.2 * x) for x in range(0, 89)] + [(88 + k, 17.6 + 1.2 * k) for k in range(1, 13)]
    p = pace.pace_for("Fable", 32.0, RS, hist(pts), now=at(100))
    assert p["rate_12h"] > 1.0 and p["rate_week"] < 0.4
    assert p["status"] == "over" and p["projected_hit_at"]
    assert p["hours_to_hit"] < p["hours_to_reset"]
    assert "runs out" in p["sentence"] and "before the reset" in p["sentence"]


def test_short_history_falls_back_to_average():
    # caseys example: 4.5 days left, 50 used, only two minutes of history
    now = RESET.timestamp() - 4.5 * 86400
    h = [{"ts": now - 120, "scope": "Fable", "five_hour": None, "seven_day": 50.0, "resets_at": RS}]
    p = pace.pace_for("Fable", 50.0, RS, h, now=now)
    assert p["rate_12h"] is None and p["rate_basis"] == "week average"
    assert p["status"] == "over" and p["pace_ratio"] > 1.3


def test_tight_by_ratio():
    # ahead of the week (ratio 1.3) but the last 12 h are slow: no projected hit, still tight
    pts = [(x, 0.8 * x) for x in range(0, 61)] + [(60 + k, 48 + 0.1 * k) for k in range(1, 13)]
    p = pace.pace_for("All models", 49.2, RS, hist(pts, "All models"), now=at(72))
    assert p["pace_ratio"] > 1.1 and p["projected_hit_at"] is None
    assert p["status"] == "tight" and p["sentence"].startswith("Tight")


def test_record_dedupes(tmp_path):
    f = tmp_path / "h.jsonl"
    d = {"rows": [{"scope": "Fable", "five_hour": None, "seven_day": {"pct": 5.0, "resets_at": RS}}]}
    assert pace.record(d, f, now=1000.0) == 1
    assert pace.record(d, f, now=1060.0) == 0
    assert pace.record(d, f, now=1400.0) == 1
    assert len(pace.load(f)) == 2


def test_compute_worst():
    d = {"rows": [{"scope": "All models", "seven_day": {"pct": 10.0, "resets_at": RS}},
                  {"scope": "Fable", "seven_day": {"pct": 80.0, "resets_at": RS}}]}
    out = pace.compute(d, [], now=at(60))
    assert out["status"] == "over" and len(out["rows"]) == 2


def test_compute_says_how_old_a_stale_row_is():
    """The fleet marks rows older than 20 minutes; the spoken sentence leads with that age."""
    d = {"rows": [{"scope": "All models", "seven_day": {"pct": 10.0, "resets_at": RS}, "as_of_text": ""},
                  {"scope": "Fable", "seven_day": {"pct": 10.0, "resets_at": RS},
                   "as_of_text": "as of 6:32 PM yesterday"}]}
    out = pace.compute(d, [], now=at(60))
    allm, fable = out["rows"]
    assert allm["sentence"].startswith("Safe at this pace") and "as_of_text" not in allm
    assert fable["sentence"].startswith("As of 6:32 PM yesterday: safe at this pace")
    assert fable["as_of_text"] == "as of 6:32 PM yesterday"
    assert "As of 6:32 PM yesterday: safe" in out["sentence"]


def test_compute_skips_a_window_that_is_over():
    """A Fable 7d past its reset (an older fleet still sending it) is not paced; the fleet's
    own shape for it (seven_day None, "expired") gives no row either."""
    d = {"rows": [{"scope": "All models", "seven_day": {"pct": 10.0, "resets_at": RS}},
                  {"scope": "Fable", "seven_day": {"pct": 37.0, "resets_at": "2000-01-01T00:00:00+00:00"}},
                  {"scope": "Fable2", "seven_day": None, "expired": {"seven_day": {"last_pct": 37.0}}}]}
    out = pace.compute(d, [], now=at(60))
    assert [p["scope"] for p in out["rows"]] == ["All models"]
