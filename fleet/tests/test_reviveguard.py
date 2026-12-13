"""The revive guards (reviveguard.py, F-159 to F-163), from the bluemac incident of Dec 10 to 12:
a boot with the clock at April 1, 1976, three resumed conversations deleted as 50 years old, then
880 resumes of the missing conversations every 5 minutes with nobody told.

The revive pass runs in test_revive_launcher's fake world (no real tmux, process or claude).
"""
import datetime as dt
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import fleet  # noqa: E402
import reviveguard as rg  # noqa: E402
from test_revive_launcher import KYNK, OKR, fx, revive, rows_by_name  # noqa: E402,F401

# The real functions, before conftest's quiet fixture replaces them for every other test.
REAL_GATE = fleet._clock_gate
REAL_EXISTS = fleet._revive_transcript_exists

T1976 = dt.datetime(1976, 4, 1, 9, 0).timestamp()
T2026 = dt.datetime(2026, 12, 12, 18, 0).timestamp()


# -- the clock ---------------------------------------------------------------------------
def test_a_1976_clock_is_wrong_against_the_local_floor():
    v = rg.judge_clock(T1976, T2026, [])
    assert v["ok"] is False and "years" in v["why"]


def test_a_clock_at_or_just_under_the_floor_is_right():
    assert rg.judge_clock(T2026, T2026, [])["ok"]
    assert rg.judge_clock(T2026 - rg.FLOOR_MARGIN_S + 5, T2026, [])["ok"]
    assert rg.judge_clock(T2026, 0, [])["ok"]  # nothing to compare: never blocks


def test_a_peer_that_agrees_settles_it_even_under_a_high_floor():
    assert rg.judge_clock(T2026, T2026 + 86400, [("goldmac", 30.0)])["ok"]


def test_peers_that_disagree_make_it_wrong():
    v = rg.judge_clock(T2026, 0, [("goldmac", 1200.0)])
    assert v["ok"] is False and "behind goldmac" in v["why"]
    assert rg.judge_clock(T2026, 0, [("redmac", None), ("goldmac", 10.0)])["ok"]


def test_the_floor_is_the_newest_stamp():
    assert rg.clock_floor(None, 5, 9.5, "x", True) == 9.5 and rg.clock_floor() == 0.0


def test_a_bad_clock_holds_every_start_and_tells_him_once(monkeypatch, tmp_path):
    told = []
    monkeypatch.setattr(fleet, "_clock_gate", REAL_GATE)
    monkeypatch.setattr(fleet, "_revive_guard_tell", lambda sid, text, level: told.append((text, level)) or True)
    monkeypatch.setattr(fleet, "_clock_floor_now", lambda: T2026)
    monkeypatch.setattr(fleet, "_clock_peers", lambda: [])
    monkeypatch.setattr(fleet, "_this_machine", lambda: "bluemac")
    why = fleet._clock_gate("revive", now=T1976)
    assert why.startswith("not started:") and "1976" in why
    assert fleet._clock_gate("create", now=T1976 + 300)  # still held, not told again
    assert len(told) == 1 and told[0][1] == 2
    assert "bluemac's clock is wrong" in told[0][0] and "1976" in told[0][0]
    log = [json.loads(x) for x in fleet.REVIVE_GUARD_LOG.read_text().splitlines()]
    assert [r["by"] for r in log if r["event"] == "clock-held"] == ["revive", "create"]
    # the clock is right again: nothing held, one quiet note, incident cleared
    assert fleet._clock_gate("revive", now=T2026) == ""
    assert len(told) == 2 and told[1][1] == 1 and "right again" in told[1][0]
    assert "clock" not in json.loads(fleet.REVIVE_GUARD_STATE.read_text())
    assert fleet._clock_gate("revive", now=T2026 + 60) == "" and len(told) == 2


def test_a_good_peer_check_is_reused_but_not_across_a_clock_jump(monkeypatch):
    calls = []
    monkeypatch.setattr(fleet, "_clock_floor_now", lambda: 0)
    monkeypatch.setattr(fleet, "_clock_peers", lambda: calls.append(1) or [("goldmac", 2.0)])
    assert fleet._clock_judge(now=T2026)["ok"] and fleet._clock_judge(now=T2026 + 60)["ok"]
    assert len(calls) == 1
    fleet._clock_judge(now=T1976)  # the clock jumped back: checked again
    assert len(calls) == 2


def test_revive_with_a_bad_clock_starts_nothing(fx, capsys, monkeypatch):
    monkeypatch.setattr(fleet, "_clock_gate", lambda by: "not started: this Mac's clock is wrong")
    fleet.cmd_revive([])
    out = json.loads(capsys.readouterr().out)
    assert out == {"error": "not started: this Mac's clock is wrong", "started": 0}
    assert not fx.box.new_sessions() and fx.told == []


def test_create_refuses_on_a_bad_clock(monkeypatch, tmp_path):
    monkeypatch.setattr(fleet, "_clock_gate", lambda by: f"not started: clock ({by})")
    monkeypatch.setattr(fleet, "_require_tmux", lambda: "")
    monkeypatch.setattr(fleet, "_find_bin", lambda n: "/bin/" + n)
    ran = []
    import subprocess
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: ran.append(a))
    r = fleet._spawn_persona("Probe", str(tmp_path), "")
    assert r == {"error": "not started: clock (create)"} and ran == []


# -- backoff and missing conversations -------------------------------------------------------
def test_backoff_times():
    assert [rg.delay_after(n) for n in range(0, 6)] == [0, 300, 900, 3600, 21600, 21600]


def test_two_failures_alert_once_then_backoff_holds(fx, capsys, monkeypatch):
    told = []
    monkeypatch.setattr(fleet, "_revive_guard_tell", lambda sid, text, level: told.append((sid, text, level)) or True)
    real = fx.box.tmux

    def tmux(*a):  # okrbot never comes up
        if a[0] == "new-session" and "okr" in a:
            fx.box.calls.append(a)
            return 1, ""
        return real(*a)
    monkeypatch.setattr(fx.box, "tmux", tmux)

    def okr_tries():
        return sum(1 for c in fx.box.calls if c[0] == "new-session" and "okr" in c)

    revive(capsys)
    st = json.loads(fleet.REVIVE_GUARD_STATE.read_text())["personas"][OKR]
    assert st["fails"] == 1 and st["next_try"] - st["last_try"] == 300 and told == []
    assert okr_tries() == 1
    # within the 5 minutes: held, not started
    row = rows_by_name(revive(capsys))["okrbot"]
    assert row["status"].startswith("waiting before trying again") and okr_tries() == 1
    # the wait is over: tried, fails again, he is told once
    st = json.loads(fleet.REVIVE_GUARD_STATE.read_text())
    st["personas"][OKR]["next_try"] = 0
    fleet.REVIVE_GUARD_STATE.write_text(json.dumps(st))
    revive(capsys)
    st = json.loads(fleet.REVIVE_GUARD_STATE.read_text())["personas"][OKR]
    assert okr_tries() == 2 and st["fails"] == 2 and st["next_try"] - st["last_try"] == 900
    assert len(told) == 1 and told[0][0] == OKR and told[0][2] == 2
    assert "okrbot on redmac is down since" in told[0][1] and "two tries" in told[0][1]
    # a third failure: no second alert
    st2 = json.loads(fleet.REVIVE_GUARD_STATE.read_text())
    st2["personas"][OKR]["next_try"] = 0
    fleet.REVIVE_GUARD_STATE.write_text(json.dumps(st2))
    revive(capsys)
    assert len(told) == 1 and okr_tries() == 3
    # it comes up: incident cleared, one quiet "back up" note
    monkeypatch.setattr(fx.box, "tmux", real)
    st3 = json.loads(fleet.REVIVE_GUARD_STATE.read_text())
    st3["personas"][OKR]["next_try"] = 0
    fleet.REVIVE_GUARD_STATE.write_text(json.dumps(st3))
    assert rows_by_name(revive(capsys))["okrbot"]["status"] == "revived"
    assert OKR not in json.loads(fleet.REVIVE_GUARD_STATE.read_text())["personas"]
    assert told[-1] == (OKR, "okrbot on redmac is back up.", 1)


def test_a_missing_conversation_is_told_at_once_and_never_retried(fx, capsys, monkeypatch):
    told = []
    monkeypatch.setattr(fleet, "_revive_guard_tell", lambda sid, text, level: told.append((sid, text, level)) or True)
    monkeypatch.setattr(fleet, "_revive_transcript_exists", lambda sid: sid != OKR)
    for _ in range(3):
        row = rows_by_name(revive(capsys))["okrbot"]
        assert row["status"].startswith("not started: its conversation is gone")
    assert not any("okr" in c for c in fx.box.new_sessions())
    assert len(told) == 1 and told[0][2] == 2 and "its conversation is gone" in told[0][1]
    assert json.loads(fleet.REVIVE_GUARD_STATE.read_text())["personas"][OKR]["state"] == "missing"
    # restored: tried once at once
    monkeypatch.setattr(fleet, "_revive_transcript_exists", lambda sid: True)
    assert rows_by_name(revive(capsys))["okrbot"]["status"] == "revived"


def test_reset_clears_a_held_persona(fx, capsys, monkeypatch):
    monkeypatch.setattr(fleet, "_revive_transcript_exists", lambda sid: sid != OKR)
    revive(capsys)
    fleet.cmd_revive_guard(["reset", "okrbot"])
    assert json.loads(capsys.readouterr().out) == {"reset": [OKR]}
    assert OKR not in json.loads(fleet.REVIVE_GUARD_STATE.read_text())["personas"]


def test_missing_versus_a_changed_entry():
    rec, alert = rg.record_fail(None, 100.0, "ZestFX", "fp1", missing=True)
    assert alert and rec["state"] == "missing"
    assert rg.due(rec, 200.0, "fp1", False)[:1] == (False,)
    assert rg.due(rec, 200.0, "fp2", True) == (True, None, "")  # its entry changed: fresh
    may, keep, _ = rg.due(rec, 200.0, "fp1", True)  # the file is back
    assert may and keep["fails"] == 0 and "state" not in keep
    rec2, alert2 = rg.record_fail(rec, 300.0, "ZestFX", "fp1", missing=True)
    assert not alert2  # once per incident


def test_the_conversation_file_check(monkeypatch, tmp_path):
    monkeypatch.setenv("HOME", str(tmp_path))
    proj = tmp_path / ".claude" / "projects" / "-Users-x-code-ZestFX"
    proj.mkdir(parents=True)
    assert REAL_EXISTS("abc") is False
    (proj / "abc.jsonl").write_text(json.dumps({"type": "summary", "summary": "stub"}) + "\n")
    assert REAL_EXISTS("abc") is False  # a title stub resumes nothing
    (proj / "abc.jsonl").write_text(json.dumps({"type": "user", "message": {}}) + "\n")
    assert REAL_EXISTS("abc") is True


# -- stale names --------------------------------------------------------------------------
def test_unregistered_launcher_names_stay_out_of_the_roll_call_and_are_logged_once(fx, capsys):
    rows = rows_by_name(revive(capsys))
    assert rows["ZestFX"]["status"].startswith("down; not registered")
    assert fleet._revive_kind(rows["ZestFX"]) == "skip"
    rep = json.loads(fleet.REVIVE_REPORT.read_text())
    assert all(r["persona"] != "ZestFX" for r in rep["not_up"])
    revive(capsys)
    noted = [json.loads(x) for x in fleet.REVIVE_GUARD_LOG.read_text().splitlines()]
    assert [r["name"] for r in noted if r["event"] == "unregistered"] == ["ZestFX"]


def test_a_moved_name_is_not_listed(fx, capsys, monkeypatch):
    moved = fleet.FLEET_DIR / "moved.json"
    moved.write_text(json.dumps({"x1": {"name": "ZestFX", "to": "goldmac"}}))
    monkeypatch.setattr(fleet, "MOVED", moved)
    assert "ZestFX" not in rows_by_name(revive(capsys))


# -- transcript retention -----------------------------------------------------------------
def test_retention_merge_keeps_other_keys_and_is_idempotent():
    s = {"hooks": {"Stop": [1]}, "model": "x", "cleanupPeriodDays": 30}
    new, changed, before = rg.retention_merge(s)
    assert changed and before == 30 and new["cleanupPeriodDays"] == rg.RETENTION_DAYS
    assert {k: v for k, v in new.items() if k != "cleanupPeriodDays"} == {"hooks": {"Stop": [1]}, "model": "x"}
    assert rg.retention_merge(new)[1] is False
    assert rg.retention_merge({"cleanupPeriodDays": 99999})[1] is False  # a longer keep stays
    assert rg.retention_merge(["not", "a", "dict"])[1] is False


def test_retention_file_backup_valid_json_and_broken_file_untouched(tmp_path):
    p = fleet.CLAUDE_USER_SETTINGS
    p.write_text(json.dumps({"hooks": {"Stop": []}, "theme": "dark"}))
    r = fleet._transcript_retention(ensure=True)
    assert r["changed"] and r["before"] is None and Path(r["backup"]).exists()
    got = json.loads(p.read_text())
    assert got == {"hooks": {"Stop": []}, "theme": "dark", "cleanupPeriodDays": rg.RETENTION_DAYS}
    r2 = fleet._transcript_retention(ensure=True)
    assert r2["ok"] and not r2.get("changed") and r2["value"] == rg.RETENTION_DAYS
    p.write_text("{ broken")
    r3 = fleet._transcript_retention(ensure=True)
    assert "does not parse" in r3["error"] and p.read_text() == "{ broken"


def test_check_reads_only(tmp_path):
    p = fleet.CLAUDE_USER_SETTINGS
    p.write_text("{}")
    r = fleet._transcript_retention(ensure=False)
    assert r["ok"] is False and r["value"] is None and p.read_text() == "{}"
    assert "not set" in fleet._keep_row_text(r)
