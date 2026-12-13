"""Plan usage stays current without the keychain and always says how old it is
(2026-11-19: the numbers froze at 6:32 PM the day before and were shown as current).

All models comes from the rate_limits Claude Code hands a statusline script; Fable
only from the usage endpoint, so it carries its age."""
import io
import json
import time
from datetime import datetime, timedelta

import pytest

import fleet
import keychain

# The real endpoint shape (cache of 2026-11-18, 6:32 PM): Fable is the weekly_scoped entry.
RAW = {"five_hour": None,
       "seven_day": {"utilization": 43.0, "resets_at": "2099-11-21T07:59:59+00:00"},
       "seven_day_opus": None, "seven_day_sonnet": None,
       "limits": [
           {"kind": "weekly_all", "group": "weekly", "percent": 43,
            "resets_at": "2099-11-21T07:59:59+00:00", "scope": None, "is_active": True},
           {"kind": "weekly_scoped", "group": "weekly", "percent": 37,
            "resets_at": "2099-11-21T07:59:59+00:00",
            "scope": {"model": {"id": None, "display_name": "Fable"}, "surface": None},
            "is_active": False}]}
# RAW's window, in epoch seconds as the statusline gives them (the same window)
RESET = datetime.fromisoformat("2099-11-21T07:59:59+00:00").timestamp()


TX = {"dir": None}  # where statusline() writes transcripts (set by the cache fixture)


def statusline(week, five=None, reset=RESET, sid="s1", api_ms=1000, cost=0.5, tx_at="now"):
    """The JSON Claude Code hands a statusline script (fields seen in 2.1.332):
    session_id, transcript_path, cost.{total_api_duration_ms, total_cost_usd},
    rate_limits.{five_hour, seven_day}.{used_percentage, resets_at}. tx_at is when the
    session's transcript was last written ("now" = real now, None = no transcript)."""
    rl = {"seven_day": {"used_percentage": week, "resets_at": reset}}
    if five is not None:
        rl["five_hour"] = {"used_percentage": five, "resets_at": reset - 3600}
    d = {"model": {"display_name": "Opus"}, "rate_limits": rl, "session_id": sid,
         "cost": {"total_api_duration_ms": api_ms, "total_cost_usd": cost,
                  "total_duration_ms": 123456}}
    if tx_at is not None and TX["dir"] is not None:
        p = TX["dir"] / f"{sid}.jsonl"
        p.write_text("{}\n")
        t = time.time() if tx_at == "now" else tx_at
        import os
        os.utime(p, (t, t))
        d["transcript_path"] = str(p)
    return d


@pytest.fixture
def cache(monkeypatch, tmp_path):
    path = tmp_path / "quota-cache.json"
    monkeypatch.setattr(fleet, "QUOTA_CACHE", path)
    TX["dir"] = tmp_path

    def no_net(*a, **k):
        raise AssertionError("no network in these tests")
    import urllib.request
    monkeypatch.setattr(urllib.request, "urlopen", no_net)
    return path


def local(days_ago, hour, minute):
    d = datetime.now().astimezone() - timedelta(days=days_ago)
    return d.replace(hour=hour, minute=minute, second=0, microsecond=0).timestamp()


# ------------------------------------------------------------ the age label

def test_age_label_reads_like_a_person_says_it():
    now = local(0, 14, 15)
    assert fleet._quota_as_of_text(local(0, 13, 5), now) == "as of 1:05 PM"
    assert fleet._quota_as_of_text(local(1, 18, 32), now) == "as of 6:32 PM yesterday"
    assert fleet._quota_as_of_text(local(1, 0, 7), now) == "as of 12:07 AM yesterday"
    three = datetime.fromtimestamp(local(3, 9, 0))
    assert fleet._quota_as_of_text(local(3, 9, 0), now) == \
        f"as of 9:00 AM {three.strftime('%A')}, {three.strftime('%b')} {three.day}"
    old = datetime.fromtimestamp(local(10, 12, 30))
    assert fleet._quota_as_of_text(local(10, 12, 30), now) == f"as of {old.strftime('%b')} {old.day}, 12:30 PM"
    assert fleet._quota_as_of_text(None, now) == ""


def test_rows_not_confirmed_in_10_minutes_say_they_may_be_out_of_date(cache):
    now = time.time()
    cache.write_text(json.dumps({"raw": RAW, "fetched_at": now - 9 * 60, "attempted_at": now}))
    out = fleet._quota()
    assert all(not r["stale"] and r["as_of_text"] == "" for r in out["rows"])
    assert out["stale_note"] == ""
    cache.write_text(json.dumps({"raw": RAW, "fetched_at": now - 10 * 60, "attempted_at": now}))
    assert all(r["stale"] for r in fleet._quota()["rows"])
    cache.write_text(json.dumps({"raw": RAW, "fetched_at": now - 1168 * 60, "attempted_at": now}))
    out = fleet._quota()
    want = fleet._quota_as_of_text(now - 1168 * 60, now) + ", may be out of date"
    assert [r["as_of_text"] for r in out["rows"]] == [want, want]
    assert all(r["stale"] and r["age_min"] == 1168 for r in out["rows"])
    assert out["stale_note"] == f"All models is {want}. Fable is {want}."


def test_fable_is_the_weekly_scoped_entry_named_fable(cache):
    rows = fleet._quota_rows(RAW)
    assert [r["scope"] for r in rows] == ["All models", "Fable"]
    assert rows[0]["seven_day"]["pct"] == 43.0 and rows[1]["seven_day"]["pct"] == 37.0
    assert rows[1]["five_hour"] is None


def test_a_window_whose_reset_has_passed_is_expired_not_current(cache, capsys):
    """2026-11-22: Fable 37% from Wednesday was shown as current after its window reset
    on Saturday. An endpoint window past its resets_at has no pct; the row says it expired."""
    now = time.time()
    raw = json.loads(json.dumps(RAW))
    raw["limits"][1]["resets_at"] = "2026-11-21T07:59:59.829350+00:00"
    rows = fleet._quota_rows(raw, now)
    assert rows[1]["seven_day"] is None
    assert rows[1]["expired"] == {"seven_day": {"last_pct": 37.0,
                                                "resets_at": "2026-11-21T07:59:59.829350+00:00"}}
    assert rows[0]["seven_day"]["pct"] == 43.0 and "expired" not in rows[0]
    # end to end: a live statusline All models, the expired Fable never reads as a number
    cache.write_text(json.dumps({"raw": raw, "fetched_at": now - 5689 * 60, "attempted_at": now}))
    fleet._quota_ingest_statusline(statusline(17), now=now)
    out = fleet._quota()
    allm, fable = out["rows"]
    assert allm["seven_day"]["pct"] == 17.0 and fable["seven_day"] is None and fable["expired"]
    assert fable["predates_reset"]  # 17% fresh after a 43% fetch in the same window
    assert out["stale_note"] == ""  # no stale number is left to warn about
    assert fleet._quota_warning() == ""
    fleet.cmd_quota([])
    line = [x for x in capsys.readouterr().out.splitlines() if x.startswith("Fable")][0]
    assert "expired" in line and "37" not in line


# ------------------------------------------------------------ the statusline source

def test_statusline_reading_is_kept_and_wins_for_all_models(cache):
    now = time.time()
    cache.write_text(json.dumps({"raw": RAW, "fetched_at": now - 1168 * 60, "attempted_at": now}))
    assert fleet._quota_ingest_statusline(statusline(51, five=12), now=now - 60)
    out = fleet._quota()
    allm, fable = out["rows"]
    assert allm["scope"] == "All models" and allm["source"] == "Claude Code statusline"
    assert allm["seven_day"]["pct"] == 51.0 and allm["five_hour"]["pct"] == 12.0
    assert allm["seven_day"]["resets_at"].startswith("2099-")  # ISO, like the endpoint's
    assert not allm["stale"] and allm["as_of_text"] == "" and allm["age_min"] == 1
    assert fable["scope"] == "Fable" and fable["source"] == "usage endpoint"
    assert fable["stale"] and fable["seven_day"]["pct"] == 37.0
    assert out["stale_note"].startswith("Fable is as of ")
    assert "predates_reset" not in fable  # 51% is above the endpoint's 43%: no reset implied


def test_no_rate_limits_keeps_nothing(cache):
    assert not fleet._quota_ingest_statusline({"model": {}}, now=1.0)
    assert not fleet._quota_ingest_statusline({"rate_limits": {"seven_day": {"used_percentage": "x"}}})
    assert not cache.exists()


def test_a_window_past_its_reset_is_dropped(cache):
    now = time.time()
    fleet._quota_ingest_statusline(statusline(40, five=90, reset=RESET), now=now)
    c = json.loads(cache.read_text())
    c["statusline_sessions"]["s1"]["wins"]["five_hour"]["resets_at"] = now - 10
    c["attempted_at"] = now
    cache.write_text(json.dumps(c))
    row = fleet._quota()["rows"][0]
    assert row["five_hour"] is None and row["seven_day"]["pct"] == 40.0


def test_an_endpoint_read_newer_than_the_statusline_wins(cache):
    now = time.time()
    fleet._quota_ingest_statusline(statusline(40), now=now - 300)
    c = json.loads(cache.read_text())
    c.update(raw=RAW, fetched_at=now - 60, attempted_at=now)
    cache.write_text(json.dumps(c))
    allm = fleet._quota()["rows"][0]
    assert allm["source"] == "usage endpoint" and allm["seven_day"]["pct"] == 43.0


def test_statusline_command_never_touches_the_keychain(cache, monkeypatch):
    """Even with a terminal on both ends, --statusline sets FLEET_NO_KEYCHAIN first, so
    the endpoint attempt stops at the guard: no lock check, no `security`."""
    import os
    monkeypatch.setenv("FLEET_NO_KEYCHAIN", "")  # unset in effect; removed after the test
    # interactive() as written, with a terminal on stdin and stderr
    monkeypatch.setattr(keychain, "interactive", lambda: not os.environ.get("FLEET_NO_KEYCHAIN"))
    assert keychain.interactive()
    monkeypatch.setattr(fleet.sys, "platform", "darwin")
    monkeypatch.setattr(keychain.sys, "platform", "darwin")

    def no_lock_check():
        raise AssertionError("the lock check ran")
    monkeypatch.setattr(keychain, "login_keychain_unlocked", no_lock_check)
    monkeypatch.setattr(fleet.sys, "stdin", io.StringIO(json.dumps(statusline(47, five=9))))
    fleet.cmd_quota(["--statusline"])
    c = json.loads(cache.read_text())
    assert c["statusline"]["seven_day"]["pct"] == 47.0
    assert c["error"].startswith("not refreshed in the background")
    assert c["attempted_at"] > 0  # the statusline's 10 minute gate sees the attempt


def test_statusline_command_survives_junk_on_stdin(cache, monkeypatch, capsys):
    monkeypatch.setenv("FLEET_NO_KEYCHAIN", "")
    monkeypatch.setattr(fleet.sys, "stdin", io.StringIO("not json"))
    fleet.cmd_quota(["--statusline"])
    assert "no data yet" in capsys.readouterr().out


# ------------------------------------------------------------ every text display says the age

def test_cli_and_heartbeat_say_the_age(cache, monkeypatch, capsys):
    now = time.time()
    raw = json.loads(json.dumps(RAW))
    raw["limits"][1]["percent"] = 95
    cache.write_text(json.dumps({"raw": raw, "fetched_at": now - 1168 * 60, "attempted_at": now}))
    fleet._quota_ingest_statusline(statusline(51), now=now)
    want = fleet._quota_as_of_text(now - 1168 * 60, now) + ", may be out of date"
    line = fleet._quota_warning()
    assert f"Fable 5h ?% 7d 95.0% (resets in" in line and line.endswith(f", {want})")
    assert "All models 5h ?% 7d 51.0% (resets in" in line
    fleet.cmd_quota([])
    out = capsys.readouterr().out
    assert f"{want} (usage endpoint)" in out
    assert "0m ago (Claude Code statusline)" in out


def test_mcp_tool_text_carries_the_age(cache):
    now = time.time()
    cache.write_text(json.dumps({"raw": RAW, "fetched_at": now - 1168 * 60, "attempted_at": now}))
    data = json.loads(json.dumps(fleet._quota()))  # what fleet_quota returns, as JSON
    assert data["stale_note"] and all(r["as_of_text"].startswith("as of ") for r in data["rows"])


# ------------------------------------------------------------ fresh versus stale (2026-11-25)
# He reset his weekly usage: his own status line said 4% All models while the fleet
# kept 99% "as of 12:20 AM", because a lower reading in the same window was taken
# for an older one. Freshness now comes from the session's activity, never the value.

def kept(cache):
    return json.loads(cache.read_text())


def shown(cache):
    """(pct, fresh_at, confirmed) of the All models 7 day reading the fleet would show."""
    e = fleet._quota_statusline_pick(fleet._quota_sessions(kept(cache)))
    return e["wins"]["seven_day"]["pct"], e.get("fresh_at"), bool(e.get("fresh_at"))


def test_the_reset_he_hit_99_kept_then_fresh_3_and_4_are_shown(cache):
    """The real case: 99% kept from 12:20 AM; after his reset his sessions reported 3 to 4%."""
    t = local(0, 0, 20)
    assert fleet._quota_ingest_statusline(statusline(99, sid="a", api_ms=500, tx_at=t), now=t)
    t2 = t + 36 * 60  # 12:56 AM
    assert fleet._quota_ingest_statusline(statusline(3, sid="a", api_ms=900, tx_at=t2), now=t2)
    assert shown(cache) == (3, t2, True)
    assert fleet._quota_ingest_statusline(statusline(4, sid="b", api_ms=50, tx_at=t2 + 60), now=t2 + 60)
    assert shown(cache) == (4, t2 + 60, True)


def test_a_sharp_fresh_drop_in_the_same_window_is_accepted_and_logged(cache):
    assert fleet._quota_ingest_statusline(statusline(99, api_ms=100, tx_at=1000.0), now=1000.0)
    assert fleet._quota_ingest_statusline(statusline(5, api_ms=200, tx_at=1100.0), now=1100.0)
    assert shown(cache)[0] == 5
    log = (cache.parent / "quota.log").read_text()
    assert "usage dropped, likely a reset" in log and "99% -> 5%" in log
    assert kept(cache)["last_drop"] == {"at": 1100.0, "from": 99.0, "to": 5.0}


def test_an_idle_redraw_with_unchanged_counters_is_ignored_and_writes_nothing(cache):
    assert fleet._quota_ingest_statusline(statusline(51, api_ms=100, tx_at=1000.0), now=1000.0)
    before = cache.read_text()
    assert not fleet._quota_ingest_statusline(statusline(51, api_ms=100, tx_at=1000.0), now=5000.0)
    assert cache.read_text() == before


def test_a_stale_idle_redraw_with_a_higher_old_number_never_beats_a_newer_fresh_one(cache):
    # session "old" last talked two days ago at 99%; "live" just got 4% after the reset
    assert fleet._quota_ingest_statusline(statusline(4, sid="live", api_ms=10, tx_at=1000.0), now=1000.0)
    old = statusline(99, sid="old", api_ms=9999, tx_at=1000.0 - 2 * 86400)
    assert not fleet._quota_ingest_statusline(old, now=1010.0)  # first sighting, old transcript
    assert not fleet._quota_ingest_statusline(old, now=1020.0)  # redraw
    assert shown(cache) == (4, 1000.0, True)
    assert kept(cache)["statusline"]["seven_day"]["pct"] == 4  # the old-shape mirror too


def test_two_sessions_interleaving_the_newest_fresh_one_wins_higher_or_lower(cache):
    ing = fleet._quota_ingest_statusline
    assert ing(statusline(40, sid="a", api_ms=1, tx_at=1000.0), now=1000.0)
    assert ing(statusline(41, sid="b", api_ms=1, tx_at=1010.0), now=1010.0)
    assert shown(cache)[0] == 41
    assert not ing(statusline(40, sid="a", api_ms=1), now=1020.0)  # a idles: repeat
    assert shown(cache)[0] == 41
    assert ing(statusline(42, sid="a", api_ms=2), now=1030.0)      # a talks again
    assert shown(cache) == (42, 1030.0, True)
    assert ing(statusline(6, sid="b", api_ms=5), now=1040.0)       # b after a reset: lower, fresh
    assert shown(cache) == (6, 1040.0, True)
    assert not ing(statusline(42, sid="a", api_ms=2), now=1050.0)  # a redraws its old 42
    assert shown(cache)[0] == 6


def test_changed_values_with_no_counters_count_as_fresh(cache):
    """Claude Code refreshes rate_limits only on an API response, so a changed value is
    itself evidence, even when cost is missing."""
    d = statusline(10, tx_at=1000.0)
    del d["cost"]
    assert fleet._quota_ingest_statusline(d, now=1000.0)
    d2 = statusline(12, tx_at=1000.0)
    del d2["cost"]
    assert fleet._quota_ingest_statusline(d2, now=1200.0)
    assert shown(cache) == (12, 1200.0, True)


def test_missing_fields_are_tolerated(cache):
    # no session_id, no transcript, no cost: kept, but nothing vouches for it
    assert not fleet._quota_ingest_statusline({"rate_limits": {"seven_day": {"used_percentage": 30}}},
                                              now=1000.0)
    pct, _, confirmed = shown(cache)
    assert pct == 30 and not confirmed
    c = kept(cache)
    c["attempted_at"] = time.time()
    cache.write_text(json.dumps(c))
    allm = fleet._quota()["rows"][0]
    assert allm["stale"] and not allm["confirmed"]
    assert allm["as_of_text"] == "age unknown, may be out of date"
    # junk counters and a missing transcript file never raise
    d = statusline(31, sid="x", tx_at=None)
    d["cost"] = {"total_api_duration_ms": "?", "total_cost_usd": None}
    d["transcript_path"] = str(cache.parent / "gone.jsonl")
    assert not fleet._quota_ingest_statusline(d, now=1000.0)


def test_a_new_resets_at_is_handled_by_newest_fresh(cache):
    assert fleet._quota_ingest_statusline(statusline(97, api_ms=1, tx_at=1000.0), now=1000.0)
    assert fleet._quota_ingest_statusline(statusline(1, reset=RESET + 7 * 86400, api_ms=2), now=2000.0)
    wins = kept(cache)["statusline_sessions"]["s1"]["wins"]
    assert wins["seven_day"] == {"pct": 1.0, "resets_at": RESET + 7 * 86400}
    # only the window moved (no counter): still new information
    assert fleet._quota_ingest_statusline(statusline(1, reset=RESET + 8 * 86400, api_ms=2), now=3000.0)


def test_staleness_is_marked_at_10_minutes_from_the_last_fresh_reading(cache):
    now = time.time()
    fleet._quota_ingest_statusline(statusline(20, api_ms=1, tx_at=now - 9 * 60), now=now - 9 * 60)
    c = kept(cache)
    c["attempted_at"] = now
    cache.write_text(json.dumps(c))
    allm = fleet._quota()["rows"][0]
    assert not allm["stale"] and allm["as_of_text"] == ""
    # an idle redraw now does not make it fresher
    assert not fleet._quota_ingest_statusline(statusline(20, api_ms=1, tx_at=now - 9 * 60), now=now)
    c = kept(cache)
    c["statusline_sessions"]["s1"]["fresh_at"] = now - 10 * 60
    cache.write_text(json.dumps(c))
    allm = fleet._quota()["rows"][0]
    want = fleet._quota_as_of_text(now - 10 * 60, now) + ", may be out of date"
    assert allm["stale"] and allm["as_of_text"] == want and allm["age_min"] == 10


def test_sessions_are_pruned(cache, monkeypatch):
    monkeypatch.setattr(fleet, "QUOTA_SESSIONS_MAX", 5)
    for i in range(12):
        fleet._quota_ingest_statusline(statusline(10 + i, sid=f"s{i}", tx_at=1000.0 + i), now=1000.0 + i)
    s = kept(cache)["statusline_sessions"]
    assert len(s) == 5 and "s11" in s and "s0" not in s
    # a session unseen for more than 8 days is forgotten, unless it is the one shown
    fleet._quota_ingest_statusline(statusline(3, sid="new", tx_at=None), now=1000.0 + 9 * 86400)
    assert set(kept(cache)["statusline_sessions"]) == {"s11", "new"}


def test_the_old_cache_shape_migrates_and_an_old_writer_is_still_read(cache):
    """Old cache: only "statusline" = {seven_day, observed_at}. Old fleet versions keep
    writing that shape (no "mirror" marker); it is read as a reading as of observed_at."""
    now = time.time()
    cache.write_text(json.dumps({"attempted_at": now, "statusline": {
        "seven_day": {"pct": 99.0, "resets_at": RESET}, "observed_at": now - 36 * 60}}))
    allm = fleet._quota()["rows"][0]
    assert allm["seven_day"]["pct"] == 99.0 and allm["stale"]
    # a fresh lower reading replaces it (the bug: it used to be refused)
    assert fleet._quota_ingest_statusline(statusline(3), now=now)
    c = kept(cache)
    assert c["statusline"]["mirror"] == 1 and c["statusline"]["seven_day"]["pct"] == 3
    assert c["statusline_sessions"]["_legacy"]["legacy"]
    assert fleet._quota()["rows"][0]["seven_day"]["pct"] == 3.0
    # an older fleet version overwrites "statusline" with a newer reading of its own
    c["statusline"] = {"seven_day": {"pct": 5.0, "resets_at": RESET}, "observed_at": now + 5}
    cache.write_text(json.dumps(c))
    assert fleet._quota()["rows"][0]["seven_day"]["pct"] == 5.0


def test_fable_fetched_before_a_reset_says_so(cache):
    now = time.time()
    raw = json.loads(json.dumps(RAW))
    raw["seven_day"]["utilization"] = 99.0
    cache.write_text(json.dumps({"raw": raw, "fetched_at": now - 3 * 86400, "attempted_at": now}))
    fleet._quota_ingest_statusline(statusline(4), now=now)
    out = fleet._quota()
    fable = out["rows"][1]
    assert fable["predates_reset"] and fable["stale"] and fable["seven_day"]["pct"] == 37.0
    assert fable["as_of_text"].endswith(", may be out of date, from before the usage reset")
    assert "Fable is as of " in out["stale_note"] and "from before the usage reset" in out["stale_note"]
    # its All models window ended since the fetch: also before a reset
    raw["seven_day"]["resets_at"] = "2020-01-01T00:00:00+00:00"
    cache.write_text(json.dumps({"raw": raw, "fetched_at": now - 3 * 86400, "attempted_at": now}))
    assert fleet._quota()["rows"][1]["predates_reset_why"] == "its 7 day window has ended"


def test_refresh_without_a_terminal_explains_what_it_can_and_cannot_do(cache, monkeypatch):
    monkeypatch.setenv("FLEET_NO_KEYCHAIN", "1")
    now = time.time()
    cache.write_text(json.dumps({"raw": RAW, "fetched_at": now - 3 * 86400, "attempted_at": 0}))
    fleet._quota_ingest_statusline(statusline(4), now=now - 120)
    out = fleet._quota(refresh=True)
    assert out["error"].startswith(fleet.QUOTA_BG_ERROR)
    note = out["refresh_note"]
    assert "follows live Claude Code sessions automatically and is current (confirmed 2 min ago)" in note
    assert "Fable comes only from the usage endpoint and is as of " in note
    assert "`fleet.py quota` runs in an interactive terminal" in note and "Never ask a person" in note
    assert chr(0x2014) not in note  # no em dash
    assert "refresh_note" not in fleet._quota(refresh=False)


# ------------------------------------------------------------ Fable from the statusline (A31)
# Read from the installed 2.1.337 CLI's code (2026-12-06): its statusline JSON carries only
# five_hour, seven_day and spend_limit. The per-model rows live in its /usage answer, as
# model_scoped[] ({display_name, utilization, resets_at}) and as the endpoint's limits[].
# The ingest takes either shape when a statusline carries it, so Fable follows live sessions.

def test_fable_from_a_statusline_model_scoped_window_wins_over_an_old_endpoint_read(cache):
    now = time.time()
    cache.write_text(json.dumps({"raw": RAW, "fetched_at": now - 18 * 86400, "attempted_at": now}))
    d = statusline(51, five=12)
    d["rate_limits"]["model_scoped"] = [
        {"display_name": "Fable", "utilization": 62.0, "resets_at": "2099-11-21T07:59:59+00:00"}]
    assert fleet._quota_ingest_statusline(d, now=now - 60)
    fable = {r["scope"]: r for r in fleet._quota()["rows"]}["Fable"]
    assert fable["source"] == "Claude Code statusline"
    assert fable["seven_day"]["pct"] == 62.0 and fable["five_hour"] is None
    assert not fable["stale"] and fable["as_of_text"] == "" and "predates_reset" not in fable
    assert "statusline carries Fable 7 day: 62%" in cache.with_name("quota.log").read_text()


def test_fable_from_a_statusline_limits_row_in_the_endpoint_shape(cache):
    now = time.time()
    d = statusline(40)
    d["rate_limits"]["limits"] = RAW["limits"]
    fleet._quota_ingest_statusline(d, now=now)
    fable = {r["scope"]: r for r in fleet._quota()["rows"]}["Fable"]
    assert fable["source"] == "Claude Code statusline" and fable["seven_day"]["pct"] == 37.0


def test_without_a_scoped_window_fable_stays_the_endpoints(cache):
    """Today's statusline (2.1.337): nothing scoped, Fable stays the endpoint's, with its age."""
    now = time.time()
    cache.write_text(json.dumps({"raw": RAW, "fetched_at": now - 18 * 86400, "attempted_at": now}))
    fleet._quota_ingest_statusline(statusline(51), now=now - 60)
    fable = {r["scope"]: r for r in fleet._quota()["rows"]}["Fable"]
    assert fable["source"] == "usage endpoint" and fable["stale"]


def test_an_endpoint_fable_read_newer_than_the_statusline_wins(cache):
    now = time.time()
    d = statusline(40)
    d["rate_limits"]["model_scoped"] = [{"display_name": "Fable", "utilization": 10,
                                         "resets_at": RESET}]
    fleet._quota_ingest_statusline(d, now=now - 600)
    c = json.loads(cache.read_text())
    c.update(raw=RAW, fetched_at=now - 60, attempted_at=now)
    cache.write_text(json.dumps(c))
    fable = {r["scope"]: r for r in fleet._quota()["rows"]}["Fable"]
    assert fable["source"] == "usage endpoint" and fable["seven_day"]["pct"] == 37.0
