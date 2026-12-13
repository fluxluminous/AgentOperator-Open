"""Owner events from headless reporters (Dec 12, 2026). DeskBot: [the owner's words, omitted]
A program with no
session reports through `fleet.py owner-event report --reporter <name>` only as a reporter that
agent's own session (or the operator session) registered on that Mac: same user, inside the
registered folder, one of the registered event types. Casey: [the owner's words, omitted]
Every clock is pinned; nothing reaches a session, a phone or another Mac."""
import json
import os
import pwd
import sqlite3
import stat

import pytest

import fleet
import ownereventsrun as R
from test_owner_events_1212 import F, REPORTER, SETTLED, T  # noqa: F401 (F is the fixture)

ME = pwd.getpwuid(os.getuid()).pw_name
TASKMASTER = {"trust": "verified", "session_id": "t1", "name": "Taskmaster", "machine": "redmac"}
REAL_ARRIVING = fleet._arriving_sender
NOBODY = {"trust": "unverified", "claimed": "", "machine": "redmac"}


def run(monkeypatch, capsys, argv, who=NOBODY, operator=False):
    monkeypatch.setattr(fleet, "_arriving_sender", lambda label, carried="": dict(who))
    monkeypatch.setattr(fleet, "_sender_is_operator", lambda s, mode="local": operator)
    fleet.cmd_owner_event(list(argv))
    return json.loads(capsys.readouterr().out.strip().splitlines()[-1])


def report_argv(fields=SETTLED, reporter="quick_pass"):
    a = ["report", "--reporter", reporter] if reporter else ["report"]
    for k, v in fields.items():
        a += [f"--{k}", v]
    return a


@pytest.fixture
def desk(F, tmp_path, monkeypatch):
    d = tmp_path / "DeskBot"
    (d / "tools").mkdir(parents=True)
    monkeypatch.delenv("SSH_CONNECTION", raising=False)
    F.desk = d
    return F


def register(monkeypatch, capsys, desk, **kw):
    argv = ["reporter", "add", "quick_pass", "--folder", str(desk.desk)] + kw.get("extra", [])
    return run(monkeypatch, capsys, argv, who=kw.get("who", REPORTER), operator=kw.get("operator", False))


def stored(desk):
    if not (desk.tmp / R.DB_NAME).exists():
        return []
    con = sqlite3.connect(str(desk.tmp / R.DB_NAME))
    con.row_factory = sqlite3.Row
    try:
        return [dict(r) for r in con.execute("SELECT * FROM events")]
    finally:
        con.close()


def test_a_registered_reporter_is_accepted_as_its_agent(desk, monkeypatch, capsys):
    r = register(monkeypatch, capsys, desk)
    assert r["ok"] and r["agent"] == "DeskBot" and r["user"] == ME
    assert r["types"] == ["received", "settled_by_owner"]
    p = desk.tmp / R.REPORTERS_NAME
    assert stat.S_IMODE(p.stat().st_mode) == 0o600
    monkeypatch.chdir(desk.desk / "tools")   # inside the registered folder
    out = run(monkeypatch, capsys, report_argv())
    assert out["ok"] and out["id"] == "E-1" and out["reporter_kind"] == "headless"
    assert set(out["held"]) >= {"redmac:Taskmaster/L-39"}
    row = stored(desk)[0]
    assert (row["reporter"], row["reporter_kind"], row["reporter_label"]) == ("DeskBot", "headless",
                                                                              "quick_pass")
    tm = next(t for t in desk.told if t["agent"] == "Taskmaster")
    assert "reported by DeskBot" in tm["text"]
    assert "DeskBot" not in [t["agent"] for t in desk.told]   # its own loops are left out
    kinds = [x["event"] for x in desk.log()]
    assert "reporter-added" in kinds and "event-reported" in kinds
    # the same event again, headless or from DeskBot's own session: one event
    again = run(monkeypatch, capsys, report_argv())
    assert again["ok"] and again["duplicate"] and again["id"] == "E-1"
    flushed = fleet._owner_event_report_local(REPORTER, dict(SETTLED), T)
    assert flushed["duplicate"] and flushed["id"] == "E-1"
    assert len(stored(desk)) == 1


def test_unregistered_wrong_folder_and_wrong_type_are_refused(desk, monkeypatch, capsys):
    monkeypatch.chdir(desk.desk)
    out = run(monkeypatch, capsys, report_argv())
    assert not out["ok"] and out["refused"] == "no_session"
    assert "no headless reporter named quick_pass" in out["reporter_refused"]
    register(monkeypatch, capsys, desk, extra=["--types", "received"])
    other = desk.tmp / "elsewhere"
    other.mkdir()
    monkeypatch.chdir(other)
    out = run(monkeypatch, capsys, report_argv())
    assert not out["ok"] and "runs only from inside" in out["reporter_refused"]
    monkeypatch.chdir(desk.desk)
    out = run(monkeypatch, capsys, report_argv())   # settled_by_owner, registered for received only
    assert not out["ok"] and "may report only received" in out["reporter_refused"]
    rec = dict(SETTLED, type="received")
    rec.pop("about", None)
    assert run(monkeypatch, capsys, report_argv(rec))["ok"]
    # a wrong user is refused too (checked directly: tests run as one user)
    assert not R.reporter_check(fleet._oe_io(), "quick_pass", "someoneelse", str(desk.desk), "received")["ok"]
    refusals = [x for x in desk.log() if x["event"] == "headless-report-refused"]
    assert len(refusals) == 4 and all(x["why"] for x in refusals)
    assert len(stored(desk)) == 1                    # nothing refused was stored


def test_no_reporter_and_no_session_is_still_refused(desk, monkeypatch, capsys):
    monkeypatch.chdir(desk.desk)
    register(monkeypatch, capsys, desk)
    out = run(monkeypatch, capsys, report_argv(reporter=""))
    assert not out["ok"] and out["refused"] == "no_session" and not stored(desk)


def test_registering_needs_the_owning_session_or_the_operator(desk, monkeypatch, capsys):
    monkeypatch.chdir(desk.desk)
    r = register(monkeypatch, capsys, desk, who=NOBODY, extra=["--agent", "DeskBot"])
    assert not r["ok"] and r["refused"] == "not_allowed"
    r = register(monkeypatch, capsys, desk, who=TASKMASTER, extra=["--agent", "DeskBot"])
    assert not r["ok"] and "only DeskBot's own session" in r["why"]
    carried = dict(REPORTER, trust="remote", over_ssh=True)   # over ssh: never
    assert not register(monkeypatch, capsys, desk, who=carried)["ok"]
    assert not (desk.tmp / R.REPORTERS_NAME).exists()
    r = register(monkeypatch, capsys, desk, who=TASKMASTER, operator=True, extra=["--agent", "DeskBot"])
    assert r["ok"] and r["agent"] == "DeskBot"
    # too broad a folder, an unknown type
    home = run(monkeypatch, capsys, ["reporter", "add", "x", "--folder", "/"], who=REPORTER)
    assert not home["ok"] and "too broad" in home["why"]
    bad = register(monkeypatch, capsys, desk, extra=["--types", "close_loop"])
    assert not bad["ok"]
    # removal: the same rule
    assert not run(monkeypatch, capsys, ["reporter", "remove", "quick_pass"], who=TASKMASTER)["ok"]
    assert run(monkeypatch, capsys, ["reporter", "remove", "quick_pass"], who=REPORTER)["ok"]
    kinds = [x["event"] for x in desk.log()]
    assert kinds.count("reporter-add-refused") == 5 and "reporter-removed" in kinds


def test_from_another_mac_it_is_carried_and_checked_there(desk, monkeypatch, capsys):
    register(monkeypatch, capsys, desk)
    monkeypatch.chdir(desk.desk)
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: False)
    monkeypatch.setattr(fleet, "_hosts", lambda: {"redmac": {"ssh": "redmac"}})
    sent = []
    monkeypatch.setattr(fleet, "_remote", lambda e, args, t=30, **k: sent.append(args) or {"ok": True, "id": "E-9"})
    assert run(monkeypatch, capsys, report_argv())["ok"]
    carried = json.loads(sent[0][sent[0].index("--from-json") + 1])
    assert carried == {"trust": "headless", "name": "DeskBot", "reporter": "quick_pass",
                       "machine": "redmac"}
    # arriving on the operator's Mac: accepted only from a registered Mac's address
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    monkeypatch.setattr(fleet, "_arriving_sender", REAL_ARRIVING)
    for came_from, ok in ((False, False), (True, True)):
        monkeypatch.setenv("SSH_CONNECTION", "10.0.0.5 5000 10.0.0.1 22")
        monkeypatch.setattr(fleet, "_session_of_process", lambda: None)
        monkeypatch.setattr(fleet, "_ssh_came_from", lambda h, ip, v=came_from: v)
        fleet.cmd_owner_event(sent[0][1:])
        out = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
        assert bool(out["ok"]) is ok
    assert stored(desk)[0]["reporter_kind"] == "headless"


def test_a_headless_reporter_reaches_nothing_but_the_report(desk, monkeypatch, capsys):
    """Only `owner-event report` reads --reporter: list and pass stay as they were."""
    register(monkeypatch, capsys, desk)
    monkeypatch.chdir(desk.desk)
    src = open(fleet.__file__).read()
    assert src.count('_pop_opt(argv, "--reporter")') == 1
