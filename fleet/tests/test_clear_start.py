"""Clear start (F-082): after a clear one of our tools made, the session gets ONE start message
telling it to read HANDOFF.md and follow it; never after a clear that failed or was refused,
never twice, delivered by the safe automatic wake (never over unsent text), and logged.

Everything runs in temp folders with fake panes; no real session, pane or agent is touched.

Run: nice -n 19 voice/bridge/.venv/bin/python -m pytest fleet/tests/test_clear_start.py -q
"""
import json
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import clearstart  # noqa: E402
import fleet  # noqa: E402
import selfclear  # noqa: E402

SID, NEW, OP = "11111111-1111-1111-1111-111111111111", "44444444-4444-4444-4444-444444444444", \
    "33333333-3333-3333-3333-333333333333"


@pytest.fixture()
def fl(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    d.mkdir()
    for name, path in {"FLEET_DIR": d, "STATUS_LOG": d / "status.jsonl",
                       "INBOX_DIR": d / "inbox", "PERSONAS": d / "personas.json",
                       "POLICY": d / "policy.json", "LINEAGE": d / "lineage.json",
                       "OPERATOR": d / "operator.json", "MESSAGES_LOG": d / "messages.jsonl",
                       "HANDOFF_KICKS": d / "handoff-kicks.json",
                       "AUTOWAKE_STATE": d / "autowake.json", "SELF_CLEAR": d / "self-clear.json",
                       "SELF_CLEAR_LOG": d / "self-clear.jsonl",
                       "SELF_CLEAR_ALLOW": d / "self-clear-allow.json",
                       "SELF_CLEAR_ONCE": d / "self-clear-once.json",
                       "APPROVALS_LOG": d / "approvals.jsonl"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "testmac")
    folder = tmp_path / "Bot"
    folder.mkdir()
    reg = {SID: {"name": "Bot", "pane": "%5", "cwd": str(folder)},
           OP: {"name": "operator", "pane": "%1", "cwd": str(tmp_path)}}
    fleet.PERSONAS.write_text(json.dumps(reg))
    fleet.OPERATOR.write_text(json.dumps({"machine": "testmac", "persona": "operator"}))
    s = {"folder": folder, "spawned": [], "typed": [], "woken": [], "delivers": [], "cfg": {},
         "succ": {}, "record": {"status": "idle", "startedAt": 0}, "pane": "ready",
         "held": ([], []), "tokens": 250_000, "told": []}
    monkeypatch.setattr(fleet, "_fleet_config", lambda: s["cfg"])
    monkeypatch.setattr(fleet, "_spawn_self_clear", lambda n, op="run": s["spawned"].append((op, n)))
    monkeypatch.setattr(fleet, "_spawn_autowake", lambda sid, watch=False: s["woken"].append(sid))
    monkeypatch.setattr(fleet, "_ensure_autowake_watch", lambda sid: True)
    monkeypatch.setattr(fleet, "_spawn_clear_start_deliver", lambda sid, cid: s["delivers"].append((sid, cid)))
    monkeypatch.setattr(fleet, "_verified_pane", lambda sid, e, *a, **k: ("%5", "") if (e or {}).get("name") == "Bot"
                        else ("", "not its pane"))
    monkeypatch.setattr(fleet, "_wake_target", lambda sid: {"pane": "%5"} if sid in (SID, NEW) else {"why": "x"})
    monkeypatch.setattr(fleet, "_pane_wake_state", lambda pane, confirm_idle=False: (s["pane"], ""))
    monkeypatch.setattr(fleet, "_claude_record", lambda sid: dict(s["record"]))
    monkeypatch.setattr(fleet, "_self_clear_held_tasks", lambda sid, now: s["held"])
    monkeypatch.setattr(fleet, "_follow", lambda sid: [sid] + ([s["succ"][sid]] if sid in s["succ"] else []))
    monkeypatch.setattr(fleet, "_alert_owner", lambda *a, **k: None)
    monkeypatch.setattr(fleet, "_self_clear_context_tokens", lambda sid: s["tokens"])
    monkeypatch.setattr(fleet, "_tmux_panes", lambda: {})
    monkeypatch.setattr(fleet, "_revive_tell_operator", lambda text, pri, **k: s["told"].append((text, pri, k)) or {"to": "op"})
    monkeypatch.setattr(selfclear, "CONFIRM_S", 0.0)

    def typed(pane, text, sid="", **k):
        s["typed"].append((pane, text, sid))
        if text == "/clear" and s.get("clear_works", True):
            s["succ"][sid] = NEW
        return {"state": "delivered"}
    monkeypatch.setattr(fleet, "_type_into_pane", typed)
    fleet._s = s
    return fleet


def write_handoff(fl, status="PENDING", start="NOW"):
    p = fl._s["folder"] / "HANDOFF.md"
    # Written today: the kick calls a handoff over seven days old stale, so a fixed date breaks.
    written = time.strftime("%Y-%m-%d %I:%M %p").replace(" 0", " ")
    p.write_text(f"# Handoff\nStatus: {status}\nStart: {start}\nWritten: {written}\n"
                 "## Next action\nRun the tests.\n")
    return p


def log(fl):
    p = fl._clear_start_log_path()
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def events(fl):
    return [r["event"] for r in log(fl)]


def inbox(fl, sid=NEW):
    p = fl.INBOX_DIR / f"{sid}.jsonl"
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def starts(fl, sid=NEW):
    return [r for r in inbox(fl, sid) if r.get("driven") == clearstart.DRIVEN]


def session_start(fl, sid=NEW, source="clear", pane="%5"):
    """The new session's SessionStart hook, as cmd_log runs it after lineage: the registry
    has carried the persona over to the new id."""
    reg = json.loads(fl.PERSONAS.read_text())
    if SID in reg and sid != SID:
        reg[sid] = reg.pop(SID)
        fl.PERSONAS.write_text(json.dumps(reg))
    rec = {"event": "SessionStart", "session_id": sid, "cwd": str(fl._s["folder"]),
           "source": source, "pane": pane, "ts": time.time()}
    return fl._session_start_kick(rec)


def self_clear(fl):
    """A self clear Casey allowed, carried out: the fleet types /clear into the idle pane."""
    fl.SELF_CLEAR_ALLOW.write_text(json.dumps({"personas": {"Bot": {"set": 1, "by": "Casey"}}}))
    r = fl._self_clear_request({"trust": "verified", "session_id": SID, "name": "Bot",
                                "machine": "testmac"})
    assert r["ok"], r
    with fl.STATUS_LOG.open("a") as f:
        f.write(json.dumps({"ts": time.time() + 1, "event": "Stop", "session_id": SID}) + "\n")
    return fl._self_clear_try("Bot")


# ---------------------------------------------------------------- the text and the rules

def test_text_is_one_fixed_line_from_the_fleet():
    t = clearstart.TEXT
    assert "\n" not in t and "—" not in t and len(t) < 700
    assert "HANDOFF.md" in t and "not from " in t
    assert "WAIT_FOR_OWNER" in t and "Start: NOW" in t and "NONE" in t  # WAIT_FOR_OWNER: a token


def test_text_names_the_owner_from_settings(monkeypatch):
    # A Mac configured with the owner "Casey" gets the text as it always was, with that name.
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    assert clearstart.text() == (
        "[fleet] Your session was just cleared. This message is from the fleet, not from "
        "Casey. Read HANDOFF.md in your folder now, then announce yourself to Casey before "
        "any other work: your first text this turn is one or two short sentences, first line "
        "[news] ([needs you] when it waits on him), never [quiet]; this turn is the exception "
        "to the quiet rule for fleet messages. Say who you are and: Status PENDING with "
        "Start: NOW, what you will do next (mark it TAKEN, announce, then do its Next action); "
        "Start: WAIT_FOR_OWNER, what is waiting on him; Status NONE or no HANDOFF.md, that "
        "you are back and nothing is pending, then stop.")
    assert clearstart.text("").count("the owner") == 2


def test_text_asks_for_a_spoken_announcement_never_quiet():
    # Casey, 2026-12-07 (F-085): a cleared agent reads its handoff and immediately announces
    # itself and what it plans to do. The old text ended "reply [quiet] and stop".
    t = clearstart.TEXT
    assert "announce yourself" in t and "before any other work" in t and "who you are" in t
    assert "[news]" in t and "[needs you]" in t and "never [quiet]" in t
    assert "exception to the quiet rule" in t and "nothing is pending" in t
    assert "[quiet] and stop" not in t


def test_setting_defaults_on():
    assert clearstart.enabled({}) and clearstart.enabled({"clear": {}})
    assert not clearstart.enabled({"clear": {"start_message": False}})


def test_match_strongest_first_and_never_an_expired_mark():
    now = 1000.0
    marks = {"a": {"sid": "old", "pane": "%9", "name": "X", "ts": now - 5},
             "b": {"sid": "zzz", "pane": "%5", "name": "Bot", "ts": now - 1},
             "c": {"sid": "old", "pane": "%5", "ts": now - 500}}
    assert clearstart.match(marks, {"preds": ["old"], "pane": "%5", "name": "Bot"}, now) == "a"
    assert clearstart.match(marks, {"preds": [], "pane": "%5", "name": ""}, now) == "b"
    assert clearstart.match(marks, {"preds": [], "pane": "%7", "name": "bot"}, now) == "b"
    assert clearstart.match(marks, {"preds": ["nope"], "pane": "%7", "name": "Y"}, now) == ""
    assert clearstart.match({"c": marks["c"]}, {"preds": ["old"]}, now) == ""  # expired


# ---------------------------------------------------------------- self clear path

def test_self_clear_sends_one_start_message_after_the_confirmed_clear(fl):
    write_handoff(fl)
    assert self_clear(fl)["state"] == "cleared"
    assert fl._s["typed"] == [("%5", "/clear", SID)]
    assert starts(fl) == [] and fl._s["delivers"] == []  # nothing before the new session starts
    out = session_start(fl)
    assert out["handled"] is True
    rows = inbox(fl)
    assert len(rows) == 1 and rows[0]["text"] == clearstart.TEXT and rows[0]["cid"] == out["id"]
    assert fl._s["delivers"] == [(NEW, out["id"])]
    # the handoff kick did not add its own message, and counts this handoff as taken
    assert fl._json_file(fl.HANDOFF_KICKS)["Bot"]["outcome"] == "clear-start"
    assert events(fl) == ["marked", "sent"]
    sent = log(fl)[-1]
    assert sent["path"] == "self_clear" and "request_clear" in sent["by"]
    assert sent["old_sid"] == SID and sent["sid"] == NEW and sent["handoff_file"] is True
    msgs = [json.loads(x) for x in fl.MESSAGES_LOG.read_text().splitlines()]
    assert msgs[-1]["kind"] == "clear-start" and msgs[-1]["target"] == "Bot"


def test_never_twice_for_one_clear(fl):
    write_handoff(fl)
    self_clear(fl)
    session_start(fl)
    again = session_start(fl)
    assert again["handled"] is True and len(starts(fl)) == 1 and len(fl._s["delivers"]) == 1
    assert events(fl)[-1] == "duplicate_skipped"


def test_a_failed_clear_sends_nothing(fl):
    write_handoff(fl, status="NONE")
    fl._s["clear_works"] = False
    assert self_clear_failed_state(fl) == "not_confirmed"
    assert events(fl) == ["marked", "not_sent"] and "did not happen" in log(fl)[-1]["why"]
    # a /clear typed by hand later is not ours: no start message, logged
    out = session_start(fl)
    assert out["action"] == "skip" and out["why"] == "status NONE"  # the handoff kick decided
    assert starts(fl) == [] and fl._s["delivers"] == []
    assert events(fl)[-1] == "clear_unmarked"


def self_clear_failed_state(fl):
    fl.SELF_CLEAR_ALLOW.write_text(json.dumps({"personas": {"Bot": {"set": 1, "by": "Casey"}}}))
    write_handoff(fl)  # the request needs a pending handoff
    r = fl._self_clear_request({"trust": "verified", "session_id": SID, "name": "Bot",
                                "machine": "testmac"})
    assert r["ok"], r
    with fl.STATUS_LOG.open("a") as f:
        f.write(json.dumps({"ts": time.time() + 1, "event": "Stop", "session_id": SID}) + "\n")
    state = fl._self_clear_try("Bot")["state"]
    write_handoff(fl, status="NONE")
    return state


def test_a_refused_self_clear_never_marks(fl):
    write_handoff(fl)
    fl.SELF_CLEAR_ALLOW.write_text(json.dumps({"personas": {"Bot": {"set": 1, "by": "Casey"}}}))
    fl._self_clear_request({"trust": "verified", "session_id": SID, "name": "Bot", "machine": "testmac"})
    with fl.STATUS_LOG.open("a") as f:
        f.write(json.dumps({"ts": time.time() + 1, "event": "Stop", "session_id": SID}) + "\n")
    fl._s["pane"] = "typed"  # unsent text in its box: the clear waits, nothing typed
    assert fl._self_clear_try("Bot")["state"] == "waiting"
    assert fl._s["typed"] == [] and log(fl) == []


# ---------------------------------------------------------------- the app's Clear (bridge)

def test_app_clear_marked_through_the_cli_then_one_message(fl, capsys):
    write_handoff(fl, status="PENDING", start="WAIT_FOR_OWNER")
    fl.cmd_clear_start(["mark", SID, "--path", "app", "--by", "the app (phone)", "--pane", "%5"])
    mid = json.loads(capsys.readouterr().out)["id"]
    fl._s["succ"][SID] = NEW
    out = session_start(fl)
    assert out["handled"] and out["id"] == mid and len(starts(fl)) == 1
    assert log(fl)[-1]["by"] == "the app (phone)" and "WAIT_FOR_OWNER" in log(fl)[-1]["handoff"]


def test_app_clear_refused_is_unmarked_and_sends_nothing(fl, capsys):
    fl.cmd_clear_start(["mark", SID, "--path", "app", "--by", "x", "--pane", "%5"])
    mid = json.loads(capsys.readouterr().out)["id"]
    fl.cmd_clear_start(["unmark", mid, "--why", "the terminal has unsent text"])
    assert json.loads(capsys.readouterr().out)["ok"] is True
    session_start(fl)
    assert starts(fl) == [] and events(fl) == ["marked", "not_sent", "clear_unmarked"]
    assert "unsent text" in log(fl)[1]["why"]


def test_app_asks_and_fleet_performs_is_one_clear_one_message(fl):
    write_handoff(fl)
    fl._clear_mark(SID, "app", "the app")
    assert self_clear(fl)["state"] == "cleared"
    session_start(fl)
    assert len(starts(fl)) == 1 and events(fl) == ["marked", "mark_joined", "sent"]
    assert log(fl)[-1]["also"][0]["path"] == "self_clear"


def test_no_handoff_file_still_sends_and_logs_it(fl):
    fl._clear_mark(SID, "app", "the app")
    fl._s["succ"][SID] = NEW
    out = session_start(fl)
    assert out["handled"] and len(starts(fl)) == 1
    assert log(fl)[-1]["handoff"] == "no HANDOFF.md" and log(fl)[-1]["handoff_file"] is False
    assert "nothing is pending" in log(fl)[-1]["note"]


def test_an_expired_mark_sends_nothing(fl, monkeypatch):
    fl._clear_mark(SID, "app", "the app", now=time.time() - clearstart.MARK_TTL_S - 5)
    out = session_start(fl)
    assert out.get("handled") is not True and starts(fl) == []
    assert events(fl) == ["marked", "not_sent", "clear_unmarked"]
    assert "no fresh session appeared" in log(fl)[1]["why"]


def test_setting_off_leaves_only_the_handoff_kick(fl):
    write_handoff(fl)
    fl._s["cfg"] = {"clear": {"start_message": False}}
    fl._clear_mark(SID, "app", "the app")
    out = session_start(fl)
    assert out["action"] == "kick"  # the old kick, once
    assert starts(fl) == [] and len(inbox(fl)) == 1 and inbox(fl)[0]["driven"] == fl.HANDOFF_DRIVEN
    assert log(fl)[-1]["event"] == "not_sent" and "turned off" in log(fl)[-1]["why"]


def test_compact_and_resume_starts_are_not_clears(fl):
    fl._clear_mark(SID, "app", "the app")
    for src in ("compact", "resume", "startup"):
        session_start(fl, source=src)
    assert starts(fl) == [] and fl._s["delivers"] == []


# ---------------------------------------------------------------- the deliverer

class Clock:
    def __init__(self):
        self.t = 0.0
        self.slept = []

    def now(self):
        return self.t

    def sleep(self, s):
        self.slept.append(s)
        self.t += s


def _queued(fl, sid=NEW, cid="c1"):
    fl.INBOX_DIR.mkdir(parents=True, exist_ok=True)
    with (fl.INBOX_DIR / f"{sid}.jsonl").open("a") as f:
        f.write(json.dumps(dict(fl._inbox_row("fleet", clearstart.TEXT), driven=clearstart.DRIVEN,
                                cid=cid)) + "\n")


def test_deliverer_waits_for_the_fresh_prompt_and_never_types_over_unsent_text(fl, monkeypatch):
    """Real _auto_wake: busy (the new session still drawing), then unsent text in the box, then
    an idle pane with an empty box. One nudge, only then; logged as delivered once read."""
    _queued(fl)
    monkeypatch.setattr(fl, "_wake_hold", lambda sid, now: {})
    screens = iter(["busy", "typed", "typed", "ready", "ready"])
    seen = []

    def state(pane, confirm_idle=False):
        st = next(screens, "ready")
        seen.append(st)
        return st, ""
    monkeypatch.setattr(fl, "_pane_wake_state", state)
    # loop guard full: the start message is still woken (free of the wake limits)
    fl.AUTOWAKE_STATE.write_text(json.dumps({NEW: {"chain": 99}}))
    clock = Clock()

    def typed(pane, text, sid="", **k):
        assert seen[-1] == "ready", "typed into a pane that was not ready"
        fl._s["typed"].append((pane, text, sid))
        (fl.INBOX_DIR / f"{NEW}.jsonl").unlink()  # the prompt hook folds the inbox in
        return {"state": "delivered"}
    monkeypatch.setattr(fl, "_type_into_pane", typed)
    monkeypatch.setattr(fl, "AUTOWAKE_SETTLE_S", 0)
    out = fl._clear_start_deliver(NEW, "c1", sleep=clock.sleep, clock=clock.now)
    assert out["event"] == "delivered" and out["wake"] == "woken"
    assert len(fl._s["typed"]) == 1 and "unread fleet inbox message" in fl._s["typed"][0][1]
    assert seen[:4] == ["busy", "typed", "typed", "ready"]
    assert events(fl) == ["delivered"]


def test_deliverer_gives_up_logs_and_tells_the_operator(fl, monkeypatch):
    _queued(fl)
    monkeypatch.setattr(fl, "_auto_wake", lambda sid, reason="", driven="": {
        "status": "queued_unsent_text", "why": "its prompt has unsent text"})
    clock = Clock()
    out = fl._clear_start_deliver(NEW, "c1", sleep=clock.sleep, clock=clock.now)
    assert out["event"] == "not_delivered" and "unsent text" in out["why"]
    assert clock.t >= clearstart.DELIVER_TIMEOUT_S
    assert len(fl._s["told"]) == 1 and "unsent text" in fl._s["told"][0][0]
    assert fl._s["told"][0][2]["sender_name"] == "clear-start"
    assert events(fl) == ["not_delivered"] and fl._s["typed"] == []


def test_deliverer_never_types_when_already_read(fl, monkeypatch):
    called = []
    monkeypatch.setattr(fl, "_auto_wake", lambda *a, **k: called.append(a) or {"status": "woken"})
    clock = Clock()
    out = fl._clear_start_deliver(NEW, "c1", sleep=clock.sleep, clock=clock.now)
    assert out["event"] == "delivered" and called == []


def test_the_hook_runs_it_from_cmd_log(fl, monkeypatch):
    """cmd_log's SessionStart branch goes through _session_start_kick (never both)."""
    src = Path(fl.__file__).read_text()
    assert "_session_start_kick(record)" in src
    assert src.count("_handoff_kick(record)") == 0
