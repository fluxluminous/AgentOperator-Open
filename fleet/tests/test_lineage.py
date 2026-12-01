"""Session lineage: a session id replaced by /clear (or a relaunch in the same
terminal) resolves to its live successor, and what the old id owned moves.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests -q
"""
import json
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402


@pytest.fixture()
def fl(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    d.mkdir()
    for name, path in {"FLEET_DIR": d, "STATUS_LOG": d / "status.jsonl",
                       "INBOX_DIR": d / "inbox", "PERSONAS": d / "personas.json",
                       "POLICY": d / "policy.json", "NAG_MUTES": d / "nag-mutes.json",
                       "LINEAGE": d / "lineage.json", "OPERATOR": d / "operator.json"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_pane_alive", lambda pane: pane in {"%1", "%2", "%3"})
    return fleet


T0 = 1_800_000_000.0


def rec(event, sid, ts, cwd="/p", **kw):
    return {"event": event, "session_id": sid, "ts": T0 + ts, "cwd": cwd,
            "transcript_path": "", **kw}


def clear(st, old, new, ts, **origin):
    """The two records a /clear produces, folded in order."""
    links = fleet._lineage_step(st, rec("SessionEnd", old, ts, reason="clear", **origin))
    links += fleet._lineage_step(st, rec("SessionStart", new, ts + 0.2, source="clear", **origin))
    return links


def log(fl, *recs):
    with fl.STATUS_LOG.open("a") as f:
        for r in recs:
            f.write(json.dumps(r) + "\n")


def hook(fl, r):
    """What cmd_log does for a lifecycle record: append, then fold + carry over."""
    log(fl, r)
    return fl._lineage_record(r)


# ---------------------------------------------------------------- matching

def test_single_hop_by_pid(fl):
    st = {}
    fl._lineage_step(st, rec("SessionStart", "A", 0, source="startup", pid=7))
    assert clear(st, "A", "B", 100, pid=7) == [("A", "B")]
    assert st["successor"]["A"]["via"] == "pid"
    assert fl._follow("A", st["successor"]) == ["A", "B"]


def test_pid_slot_learned_from_session_end(fl):
    """A session that started before this code shipped has no slot yet; the
    SessionEnd of its /clear carries the pid, which is enough."""
    st = {}
    assert clear(st, "A", "B", 0, pid=7) == [("A", "B")]


def test_multi_hop_chain(fl):
    st = {}
    clear(st, "A", "B", 0, pid=7)
    clear(st, "B", "C", 50, pid=7)
    clear(st, "C", "D", 90, pid=7)
    succ = st["successor"]
    assert fl._follow("A", succ) == ["A", "B", "C", "D"]
    assert fl._lineage_index(succ) == {"D": ["C", "B", "A"]}


def test_pane_match_after_relaunch(fl):
    st = {}
    pane = {"pane": "%3", "tmux": "/tmp/tmux-501/default,99"}
    fl._lineage_step(st, rec("SessionStart", "A", 0, source="startup", pid=7, **pane))
    fl._lineage_step(st, rec("SessionEnd", "A", 10, reason="prompt_input_exit", pid=7, **pane))
    links = fl._lineage_step(st, rec("SessionStart", "B", 400, source="startup", pid=8, **pane))
    assert links == [("A", "B")] and st["successor"]["A"]["via"] == "pane"


def test_pane_ids_are_per_tmux_server(fl):
    st = {}
    fl._lineage_step(st, rec("SessionEnd", "A", 0, pid=7, pane="%0", tmux="/tmp/default,1"))
    links = fl._lineage_step(st, rec("SessionStart", "B", 5, pid=8, pane="%0",
                                     tmux="/tmp/other,2"))
    assert links == []


def test_pane_match_needs_same_cwd(fl):
    st = {}
    fl._lineage_step(st, rec("SessionEnd", "A", 0, cwd="/one", pid=7, pane="%3", tmux="s,1"))
    assert fl._lineage_step(st, rec("SessionStart", "B", 5, cwd="/two", pid=8,
                                    pane="%3", tmux="s,1")) == []


def test_cwd_fallback_for_legacy_records(fl):
    st = {}
    assert clear(st, "A", "B", 0) == [("A", "B")]
    assert st["successor"]["A"]["via"] == "cwd"


def test_cwd_fallback_window(fl):
    st = {}
    fl._lineage_step(st, rec("SessionEnd", "A", 0))
    assert fl._lineage_step(st, rec("SessionStart", "B", 30)) == []


def test_no_false_match_two_sessions_in_one_cwd(fl):
    """X exits while an unrelated Y starts in the same project a second later."""
    st = {}
    fl._lineage_step(st, rec("SessionStart", "X", 0, source="startup", pid=7))
    fl._lineage_step(st, rec("SessionStart", "Z", 1, source="startup", pid=9))
    fl._lineage_step(st, rec("SessionEnd", "X", 100, reason="prompt_input_exit", pid=7))
    assert fl._lineage_step(st, rec("SessionStart", "Y", 101, source="startup", pid=8)) == []
    assert "Z" not in st["successor"] and "X" not in st["successor"]


def test_no_false_match_legacy_two_starts_after_one_end(fl):
    recs = [rec("SessionEnd", "A", 0), rec("SessionStart", "B", 0.5),
            rec("SessionStart", "C", 1.0)]
    assert fl._lineage_rebuild(recs).get("successor", {}) == {}


def test_rebuild_links_legacy_clears(fl):
    recs = [rec("SessionStart", "A", 0), rec("SessionEnd", "A", 100),
            rec("SessionStart", "B", 100.2), rec("SessionEnd", "B", 200),
            rec("SessionStart", "C", 200.1)]
    st = fl._lineage_rebuild(recs)
    assert fl._follow("A", st["successor"]) == ["A", "B", "C"]


def test_late_session_end_still_links(fl):
    st = {}
    fl._lineage_step(st, rec("SessionStart", "B", 0.2, source="clear", pid=7))
    assert fl._lineage_step(st, rec("SessionEnd", "A", 0, reason="clear", pid=7)) == [("A", "B")]
    assert st["proc"]["pid:7"]["sid"] == "B"


def test_resume_makes_an_id_live_again(fl):
    st = {}
    clear(st, "A", "B", 0, pid=7)
    fl._lineage_step(st, rec("SessionStart", "A", 500, source="resume", pid=11))
    assert "A" not in st["successor"]
    assert fl._follow("A", st["successor"]) == ["A"]


def test_compact_keeping_the_id_is_not_a_link(fl):
    st = {}
    fl._lineage_step(st, rec("SessionEnd", "A", 0, reason="other", pid=7))
    assert fl._lineage_step(st, rec("SessionStart", "A", 0.1, source="compact", pid=7)) == []


def test_follow_is_loop_safe(fl):
    succ = {"A": {"new": "B"}, "B": {"new": "A"}}
    assert fl._follow("A", succ) == ["A", "B"]


def test_origin_reads_hook_env(fl, monkeypatch):
    monkeypatch.setenv("CLAUDE_PID", "4242")
    monkeypatch.setenv("TMUX_PANE", "%3")
    monkeypatch.setenv("TMUX", "/private/tmp/tmux-501/default,1234,0")
    assert fl._origin({"source": "clear"}) == {
        "pid": 4242, "pane": "%3", "tmux": "/private/tmp/tmux-501/default,1234",
        "source": "clear"}


# ------------------------------------------------------- carry-over + tools

def test_persona_carries_over_on_clear(fl):
    fl.PERSONAS.write_text(json.dumps({"A": {"name": "operator", "pane": "%1", "cwd": "/p"}}))
    hook(fl, rec("SessionStart", "A", 0, source="startup", pid=7, pane="%1", tmux="s,1"))
    hook(fl, rec("SessionEnd", "A", 100, reason="clear", pid=7, pane="%1", tmux="s,1"))
    hook(fl, rec("SessionStart", "B", 100.2, source="clear", pid=7, pane="%1", tmux="s,1"))
    reg = fl._personas()
    assert list(reg) == ["B"]
    assert reg["B"]["name"] == "operator" and reg["B"]["pane"] == "%1"
    assert reg["B"]["replaces"] == "A"
    assert fl._resolve("operator") == "B"


def test_stale_persona_two_hops_back_is_rekeyed(fl):
    """The real operator case: registry still on A while the pane went A->B->C."""
    fl.PERSONAS.write_text(json.dumps({"A": {"name": "operator", "pane": "%1"}}))
    log(fl, rec("SessionStart", "A", 0), rec("SessionEnd", "A", 100),
        rec("SessionStart", "B", 100.2), rec("SessionEnd", "B", 200),
        rec("SessionStart", "C", 200.1))
    fl.cmd_lineage(["rebuild"])
    assert list(fl._personas()) == ["C"]


def test_route_by_name_follows_unrekeyed_registry(fl):
    fl.PERSONAS.write_text(json.dumps({"A": {"name": "mabelbot", "pane": "%3"}}))
    fl.LINEAGE.write_text(json.dumps({"successor": {"A": {"new": "B"}, "B": {"new": "C"}}}))
    sid, redirect = fl._route("mabelbot")
    assert sid == "C" and redirect["old_session_id"] == "A" and redirect["chain"] == ["A", "B", "C"]
    assert fl._route("C") == ("C", None)
    assert fl._persona_for("C")["name"] == "mabelbot"
    assert "mabelbot" in fl._names_for("C")


def test_operator_sid_follows(fl):
    fl.PERSONAS.write_text(json.dumps({"A": {"name": "operator", "pane": "%1"}}))
    fl.LINEAGE.write_text(json.dumps({"successor": {"A": {"new": "B"}}}))
    assert fl._operator_sid() == "B"
    assert fl._operator_alive("B")


def test_wake_old_id_types_into_successor_pane(fl, monkeypatch):
    fl.PERSONAS.write_text(json.dumps({"A": {"name": "mabelbot", "pane": "%3", "cwd": "/w/bakery"}}))
    fl.LINEAGE.write_text(json.dumps({"successor": {"A": {"new": "B"}}}))
    monkeypatch.setattr(fl, "_tmux_panes", lambda: {"%3": {"pid": 30, "session": "bakery",
                                                           "path": "/w/bakery", "server": "1"}})
    typed = []
    monkeypatch.setattr("subprocess.run", lambda args, **kw: typed.append(args))
    monkeypatch.setattr(fl, "_type_into_pane",
                        lambda pane, text, sid="", **kw: typed.append([pane, sid]) or {"state": "delivered"})
    out = fl._wake("A", "hello", "operator")
    assert out["mode"] == "tmux" and out["pane"] == "%3"
    assert out["redirected"]["session_id"] == "B"
    assert ["%3", "B"] in typed


def test_wake_truly_closed_unregistered_keeps_inbox_path(fl, monkeypatch):
    monkeypatch.setattr("subprocess.run", lambda *a, **kw: None)
    out = fl._wake("Z", "hello", "operator")
    assert out["mode"] == "inbox" and "redirected" not in out


def test_mute_grant_inbox_carry_over(fl):
    fl.NAG_MUTES.write_text(json.dumps({"A": "forever"}))
    fl.POLICY.write_text(json.dumps({"grants": [{"from": "A", "to": "atlasbot"},
                                                {"from": "operator", "to": "A"}]}))
    fl.INBOX_DIR.mkdir()
    (fl.INBOX_DIR / "A.jsonl").write_text(json.dumps({"from": "x", "text": "queued"}) + "\n")
    hook(fl, rec("SessionEnd", "A", 0, reason="clear", pid=7))
    hook(fl, rec("SessionStart", "B", 0.2, source="clear", pid=7))
    assert json.loads(fl.NAG_MUTES.read_text()) == {"B": "forever"}
    assert fl._muted("B")
    assert fl._policy() == [{"from": "B", "to": "atlasbot"}, {"from": "operator", "to": "B"}]
    assert not (fl.INBOX_DIR / "A.jsonl").exists()
    assert "queued" in (fl.INBOX_DIR / "B.jsonl").read_text()


def test_read_recent_follows(fl, tmp_path):
    tp = tmp_path / "b.jsonl"
    tp.write_text(json.dumps({"type": "user", "message": {"role": "user", "content": "hi"}}) + "\n")
    log(fl, rec("SessionEnd", "A", 0), dict(rec("SessionStart", "B", 0.2), transcript_path=str(tp)))
    fl.LINEAGE.write_text(json.dumps({"successor": {"A": {"new": "B"}}}))
    out = fl._read_recent("A", 5)
    assert out["redirected"]["session_id"] == "B" and isinstance(out["messages"], list)
    assert isinstance(fl._read_recent("B", 5), list)
    assert "error" in fl._read_recent("nope", 5)


def test_list_hides_replaced_rows_and_never_reports_dead_persona_live(fl, monkeypatch):
    monkeypatch.setattr(fl, "_transcript_model", lambda p: "")
    now = time.time()
    log(fl, {"event": "SessionStart", "session_id": "A", "ts": now - 60, "cwd": "/p"},
        {"event": "SessionEnd", "session_id": "A", "ts": now - 30, "cwd": "/p"},
        {"event": "SessionStart", "session_id": "B", "ts": now - 29.8, "cwd": "/p"},
        {"event": "UserPromptSubmit", "session_id": "B", "ts": now - 20, "cwd": "/p"},
        {"event": "SessionStart", "session_id": "D", "ts": now - 50, "cwd": "/q"},
        {"event": "SessionEnd", "session_id": "D", "ts": now - 40, "cwd": "/q"})
    fl.LINEAGE.write_text(json.dumps({"successor": {"A": {"new": "B", "ts": now}}}))
    fl.PERSONAS.write_text(json.dumps({"A": {"name": "mabelbot", "pane": "%3", "cwd": "/p"},
                                       "D": {"name": "gone", "pane": "%2", "cwd": "/q"}}))
    dump = fl._local_dump(1)
    ids = [r["session_id"] for r in dump["sessions"]]
    assert "A" not in ids and "B" in ids
    b = next(r for r in dump["sessions"] if r["session_id"] == "B")
    assert b["replaces"] == ["A"] and b["wake"] == "instant"
    p = {x["name"]: x for x in dump["personas"]}
    assert p["mabelbot"]["session_id"] == "B" and p["mabelbot"]["live"] is True
    assert p["mabelbot"]["registered_as"] == "A"
    assert p["gone"]["live"] is False  # pane alive, but its session is closed


def test_hook_log_never_breaks_on_lineage_error(fl, monkeypatch, capsys):
    import io
    monkeypatch.setattr(fl, "_lineage_record", lambda r: 1 / 0)
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(
        {"hook_event_name": "SessionStart", "session_id": "A", "cwd": "/p", "source": "clear"})))
    fl.cmd_log()
    assert json.loads(fl.STATUS_LOG.read_text())["source"] == "clear"
