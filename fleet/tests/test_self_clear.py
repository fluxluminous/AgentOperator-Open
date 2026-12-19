"""Self clear: a session asks the fleet to clear its own context (request_clear), with Casey's
permission (a standing allowance only he can grant, or one approval card), and the fleet types
the native /clear into that session's own pane once it is idle.

Everything runs in temp folders with fake panes; no real session, pane or agent is touched.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_self_clear.py -q
"""
import asyncio
import json
import os
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import handoff  # noqa: E402
import selfclear  # noqa: E402

SID, OTHER, OP = "11111111-1111-1111-1111-111111111111", "22222222-2222-2222-2222-222222222222", \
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
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")  # the owner's name comes from settings
    folder = tmp_path / "Bot"
    folder.mkdir()
    reg = {SID: {"name": "Bot", "pane": "%5", "cwd": str(folder)},
           OTHER: {"name": "Other", "pane": "%6", "cwd": str(tmp_path)},
           OP: {"name": "operator", "pane": "%1", "cwd": str(tmp_path)}}
    fleet.PERSONAS.write_text(json.dumps(reg))
    fleet.OPERATOR.write_text(json.dumps({"machine": "testmac", "persona": "operator"}))
    s = {"folder": folder, "spawned": [], "typed": [], "woken": [], "alerts": [],
         "succ": {}, "record": {"status": "idle", "startedAt": 0}, "pane": "ready",
         "held": ([], []), "pane_ok": ("%5", ""), "tokens": 250_000}
    monkeypatch.setattr(fleet, "_spawn_self_clear", lambda n, op="run": s["spawned"].append((op, n)))
    monkeypatch.setattr(fleet, "_spawn_autowake", lambda sid, watch=False: s["woken"].append(sid))
    monkeypatch.setattr(fleet, "_ensure_autowake_watch", lambda sid: True)
    monkeypatch.setattr(fleet, "_verified_pane", lambda sid, e, *a, **k: s["pane_ok"] if (e or {}).get("name") == "Bot"
                        else ("", "not its pane"))
    monkeypatch.setattr(fleet, "_wake_target", lambda sid: {"pane": "%5"} if sid == SID else {"why": "x"})
    monkeypatch.setattr(fleet, "_pane_wake_state", lambda pane, confirm_idle=False: (s["pane"], ""))
    monkeypatch.setattr(fleet, "_claude_record", lambda sid: dict(s["record"]))
    monkeypatch.setattr(fleet, "_self_clear_held_tasks", lambda sid, now: s["held"])
    monkeypatch.setattr(fleet, "_follow", lambda sid: [sid] + ([s["succ"][sid]] if sid in s["succ"] else []))
    monkeypatch.setattr(fleet, "_alert_owner", lambda *a, **k: s["alerts"].append(a))
    monkeypatch.setattr(fleet, "_self_clear_context_tokens", lambda sid: s["tokens"])
    monkeypatch.setattr(selfclear, "CONFIRM_S", 0.0)

    def typed(pane, text, sid="", **k):
        s["typed"].append((pane, text, sid))
        if s.get("clear_works", True):
            s["succ"][sid] = "NEW-" + sid[:4]
        return {"state": "delivered"}
    monkeypatch.setattr(fleet, "_type_into_pane", typed)
    fleet._s = s
    return fleet


def me(sid=SID):
    return {"trust": "verified", "session_id": sid, "name": "Bot", "machine": "testmac"}


def write_handoff(fl, status="PENDING", start="NOW", age_s=0, nxt="Run the tests."):
    p = fl._s["folder"] / "HANDOFF.md"
    # Written today: a fixed date became "over 7 days ago" (stale, no kick) on 2026-12-06.
    written = time.strftime("%Y-%m-%d %I:%M %p")
    p.write_text(f"# Handoff\nStatus: {status}\nStart: {start}\nWritten: {written}\n"
                 f"## In flight\nx\n## Next action\n{nxt}\n## Do not\n")
    t = time.time() - age_s
    os.utime(p, (t, t))
    return p


def stop(fl, sid=SID, ts=None):
    with fl.STATUS_LOG.open("a") as f:
        f.write(json.dumps({"ts": ts or time.time() + 1, "event": "Stop", "session_id": sid}) + "\n")


def log(fl):
    p = fl.SELF_CLEAR_LOG
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def inbox(fl, sid=SID):
    p = fl.INBOX_DIR / f"{sid}.jsonl"
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


def allow(fl, name="Bot"):
    fl.SELF_CLEAR_ALLOW.write_text(json.dumps({"personas": {name: {"set": 1, "by": "Casey"}}}))


# ---------------------------------------------------------------- refusal table

@pytest.mark.parametrize("change,needle", [
    (lambda f: f.update(trust="unverified"), "could not establish"),
    (lambda f: f.update(persona=None), "only a fleet persona"),
    (lambda f: f["persona"].update(harness="codex"), "codex"),
    (lambda f: f.update(pane="", pane_why="pane %5 belongs to X"), "belongs to X"),
    (lambda f: f.update(handoff=None), "no HANDOFF.md"),
    (lambda f: f["handoff"].update(status="TAKEN"), "Status: TAKEN"),
    (lambda f: f["handoff"].update(status=""), "Status: unreadable"),
    (lambda f: f.update(mtime=1000 - 16 * 60), "16 minutes ago"),
    (lambda f: f.update(kicked_hash="abc"), "already took this exact handoff"),
    (lambda f: f.update(pending={"state": "asking"}), "already pending"),
    (lambda f: f.update(tasks=["FABCO watch, every 2 hours"]), "FABCO watch"),
])
def test_refusal_table(change, needle):
    f = {"trust": "verified", "sid": SID, "persona": {"name": "Bot"}, "pane": "%5",
         "handoff": {"status": "PENDING"}, "mtime": 1000 - 60, "digest": "abc",
         "kicked_hash": None, "pending": None, "tasks": []}
    assert selfclear.request_refusal(f, 1000) == ""
    change(f)
    assert needle in selfclear.request_refusal(f, 1000)


def test_glue_refusals_are_logged_and_queue_nothing(fl):
    r = fl._self_clear_request(me())  # no HANDOFF.md yet
    assert r["ok"] is False and "no HANDOFF.md" in r["why"]
    write_handoff(fl, age_s=20 * 60)
    assert "minutes ago" in fl._self_clear_request(me())["why"]
    write_handoff(fl, status="NONE")
    assert "Status: NONE" in fl._self_clear_request(me())["why"]
    assert "only a fleet persona" in fl._self_clear_request(me("44444444-4444-4444-4444-444444444444"))["why"]
    assert "could not establish" in fl._self_clear_request({"trust": "unverified"})["why"]
    write_handoff(fl)
    fl._s["held"] = (["FABCO watch, every 2 hours"], [])
    assert "FABCO watch" in fl._self_clear_request(me())["why"]
    assert not fl.SELF_CLEAR.exists() or fl._json_file(fl.SELF_CLEAR) == {}
    assert {r["event"] for r in log(fl)} == {"refused"} and fl._s["spawned"] == []


def test_a_handoff_the_kick_already_used_is_refused(fl):
    text = write_handoff(fl).read_text()
    fl.HANDOFF_KICKS.write_text(json.dumps({"Bot": {"hash": handoff.digest(text)}}))
    assert "already took" in fl._self_clear_request(me())["why"]


# ---------------------------------------------------------------- only the caller itself

def test_request_clear_takes_no_session_argument():
    """The tool takes reason and owner_quote (his words, Dec 8): nothing names another session."""
    import ast
    tree = ast.parse((Path(fleet.__file__)).read_text())
    fn = next(n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name == "request_clear")
    assert [a.arg for a in fn.args.args] == ["reason", "owner_quote"] and not fn.args.kwonlyargs
    assert "LAST act of your turn" in ast.get_docstring(fn)
    if not __import__("importlib").util.find_spec("mcp.server.fastmcp"):
        return
    try:
        tools = asyncio.run(fleet.build_mcp().list_tools())
    except ModuleNotFoundError:  # mcp 2 has no FastMCP: the source check above stands
        return
    rc = next(t for t in tools if t.name == "request_clear")
    assert set((rc.inputSchema or {}).get("properties") or {}) == {"reason", "owner_quote"}


def test_request_is_keyed_to_the_caller_and_types_only_into_its_pane(fl):
    write_handoff(fl)
    allow(fl)
    r = fl._self_clear_request(me(), "context is huge")
    assert r["ok"] and r["state"] == "approved" and "will clear when idle" in r["message"]
    req = fl._json_file(fl.SELF_CLEAR)["Bot"]
    assert req["sid"] == SID and req["next"] == "Run the tests." and req["permission"] == "standing"
    stop(fl)
    out = fl._self_clear_try("Bot")
    assert out["state"] == "cleared" and out["new_sid"] == "NEW-1111"
    assert fl._s["typed"] == [("%5", "/clear", SID)]
    assert fl._json_file(fl.SELF_CLEAR) == {}
    assert [r["event"] for r in log(fl)] == ["requested", "cleared"]


def test_one_pending_request_per_agent(fl):
    write_handoff(fl)
    assert fl._self_clear_request(me())["state"] == "asking"
    assert fl._s["spawned"] == [("ask", "Bot")]
    r = fl._self_clear_request(me())
    assert r["ok"] is False and "already pending" in r["why"]
    assert fl._s["spawned"] == [("ask", "Bot")]


# ---------------------------------------------------------------- self grant impossible

def test_grant_gate(fl, monkeypatch):
    monkeypatch.setattr(fl, "_operator_sid", lambda: OP)
    human = {"v": "human"}
    monkeypatch.setattr(fl, "_turn_origin", lambda sid: human["v"])
    op = {"trust": "verified", "session_id": OP, "name": "operator", "machine": "testmac"}
    # an agent (any session but the operator) can never grant, itself or anyone
    assert fl._self_clear_grant("Bot", True, me())["ok"] is False
    assert fl._self_clear_grant("Other", True, me())["ok"] is False
    # the operator only in a turn Casey started
    human["v"] = "fleet"
    assert fl._self_clear_grant("Bot", True, op)["ok"] is False
    human["v"] = "human"
    assert "never grant itself" in fl._self_clear_grant("operator", True, op)["why"]
    assert fl._self_clear_grant("Bot", True, op)["ok"] is True
    assert fl._self_clear_allowed("bot") is not None
    assert fl._self_clear_grant("Bot", False, op)["ok"] is True
    assert fl._self_clear_allowed("Bot") is None
    # Casey at this Mac's terminal; never a bare caller over ssh, never an unknown persona
    term = {"trust": "unverified", "machine": "testmac"}
    assert fl._self_clear_grant("Bot", True, term)["ok"] is True
    assert fl._self_clear_grant("Nobody", True, term)["ok"] is False
    assert fl._self_clear_grant("Bot", True, dict(term, over_ssh=True, from_host="bluemac"))["ok"] is False
    # carried from another Mac: only its operator, and only with that turn's origin human
    monkeypatch.setattr(fl, "_sender_is_operator", lambda s, mode="local": mode == "fleet" and s.get("operator"))
    remote = {"trust": "remote", "session_id": "X", "name": "operator", "operator": True}
    assert fl._self_clear_grant("Bot", True, remote, driven="fleet")["ok"] is False
    assert fl._self_clear_grant("Bot", True, remote, driven="human")["ok"] is True
    ev = [r["event"] for r in log(fl)]
    assert ev.count("grant_refused") == 5


def test_request_clear_never_grants(fl):
    write_handoff(fl)
    fl._self_clear_request(me())
    assert not fl.SELF_CLEAR_ALLOW.exists()


# ---------------------------------------------------------------- the idle gate

@pytest.mark.parametrize("change,needle", [
    (dict(same_session=False), "replaced"),
    (dict(handoff="TAKEN"), "no longer PENDING"),
    (dict(ended=False), "turn has not ended"),
    (dict(record="busy"), "reports it busy"),
    (dict(record="shell", background=["Wait for run, task id b1"]), "TaskStop"),
    (dict(record=""), "not running here"),
    (dict(background=["general-purpose"]), "background work"),
    (dict(inbox=2), "2 unread"),
    (dict(pane_state="typed"), "unsent text"),
    (dict(pane_state="menu"), "menu"),
    (dict(pane_state="busy"), "mid-turn"),
    (dict(pane_state="unreadable"), "could not be read"),
])
def test_idle_table(change, needle):
    f = {"same_session": True, "handoff": "PENDING", "ended": True, "record": "idle",
         "background": [], "inbox": 0, "pane_state": "ready"}
    assert selfclear.idle_why(f) == ""
    assert needle in selfclear.idle_why(dict(f, **change))


def test_a_leftover_shell_alone_does_not_hold_a_clear():
    """Claude's record says "shell" while any background shell of the process lives, also one
    an earlier conversation left behind (a native /clear does not stop it). With no
    unfinished work of this conversation the session is idle (Sketch2CNC, 2026-12-01)."""
    f = {"same_session": True, "handoff": "PENDING", "ended": True, "record": "shell",
         "background": [], "inbox": 0, "pane_state": "ready"}
    assert selfclear.idle_why(f) == ""
    assert "reports it busy" in selfclear.idle_why(dict(f, record="busy"))


def approved(fl, ago=0):
    write_handoff(fl)
    allow(fl)
    fl._self_clear_request(me(), now=time.time() - ago)
    fl._self_clear_edit(lambda d: d["Bot"].update(approved=time.time() - ago,
                                                  requested=time.time() - ago - 1))


@pytest.mark.parametrize("setup,needle", [
    (lambda s: s["record"].update(status="busy"), "busy"),
    (lambda s: s.update(held=([], ["a background agent"])), "background"),
    (lambda s: (s["record"].update(status="shell"),
                s.update(held=([], ["Wait for router run 1, task id bojmnsbv1"]))), "bojmnsbv1"),
    (lambda s: s.update(pane="typed"), "unsent text"),
])
def test_waits_while_not_idle_and_types_nothing(fl, setup, needle):
    approved(fl)
    stop(fl)
    setup(fl._s)
    out = fl._self_clear_try("Bot")
    assert out["state"] == "waiting" and needle in out["why"] and fl._s["typed"] == []
    assert fl._json_file(fl.SELF_CLEAR)["Bot"]["last_why"] == out["why"]


def test_never_mid_turn_or_before_the_turn_ended(fl):
    approved(fl)
    assert "not ended" in fl._self_clear_try("Bot")["why"]  # no Stop since the request
    stop(fl)
    with fl.STATUS_LOG.open("a") as f:
        f.write(json.dumps({"ts": time.time() + 2, "event": "UserPromptSubmit", "session_id": SID}) + "\n")
    assert "not ended" in fl._self_clear_try("Bot")["why"] and fl._s["typed"] == []


def test_unread_inbox_waits(fl):
    approved(fl)
    stop(fl)
    fl.INBOX_DIR.mkdir(parents=True, exist_ok=True)
    (fl.INBOX_DIR / f"{SID}.jsonl").write_text(json.dumps(fl._inbox_row("x", "hi")) + "\n")
    assert "unread" in fl._self_clear_try("Bot")["why"] and fl._s["typed"] == []


def test_handoff_rechecked_right_before_typing(fl):
    approved(fl)
    stop(fl)
    write_handoff(fl, status="TAKEN 2026-11-28 8:00 PM")
    out = fl._self_clear_try("Bot")
    assert out["state"] == "cancelled" and fl._s["typed"] == []
    assert "no longer PENDING" in inbox(fl)[-1]["text"] and fl._s["woken"] == [SID]


def test_a_replaced_session_is_never_cleared(fl):
    approved(fl)
    stop(fl)
    fl._s["succ"][SID] = "SOMEONE-ELSE"
    assert fl._self_clear_try("Bot")["state"] == "cancelled" and fl._s["typed"] == []


def test_not_idle_within_20_minutes_cancels_and_tells(fl):
    approved(fl, ago=21 * 60)
    stop(fl)
    fl._s["record"]["status"] = "busy"
    out = fl._self_clear_try("Bot")
    assert out["state"] == "timed_out" and fl._s["typed"] == []
    assert "not idle within 20 minutes" in inbox(fl)[-1]["text"]
    assert fl._json_file(fl.SELF_CLEAR) == {} and [r["event"] for r in log(fl)][-2:] == [
        "timed_out", "owner_told"]
    assert "Bot is still finishing its reply" in log(fl)[-1]["line"]


def test_shell_record_with_no_work_of_its_own_clears(fl):
    approved(fl)
    stop(fl)
    fl._s["record"]["status"] = "shell"
    assert fl._self_clear_try("Bot")["state"] == "cleared" and fl._s["typed"]


def test_shell_timeout_names_the_work_holding_it(fl):
    # A job held it, so the wait runs to the job wait (60 minutes), not 20 (2026-12-07).
    approved(fl, ago=61 * 60)
    stop(fl)
    fl._s["record"]["status"] = "shell"
    fl._s["held"] = ([], ["Wait for router run 1, task id bojmnsbv1"])
    out = fl._self_clear_try("Bot")
    text = inbox(fl)[-1]["text"]
    assert out["state"] == "timed_out" and fl._s["typed"] == []
    assert "bojmnsbv1" in text and "TaskStop" in text and "reports it shell" not in text


def test_unreadable_history_counts_as_unfinished_work(monkeypatch, tmp_path):
    import fleet as fleet_mod, holds
    monkeypatch.setattr(fleet_mod, "_claude_record", lambda sid: {})
    monkeypatch.setattr(holds, "check", lambda sid, now, since: {
        "tasks": [], "background": [{"id": "b9", "kind": "command", "name": "Poll"}], "unreadable": []})
    monkeypatch.setattr(holds, "transcripts", lambda sid: [])
    tasks, bg = fleet_mod._self_clear_held_tasks(SID, time.time())
    assert tasks == [] and bg[0]["id"] == "b9" and bg[0]["class"] == "job"
    assert "could not be read" in bg[1]  # a plain string: counted as a job


def test_typed_but_not_confirmed_is_reported(fl):
    approved(fl)
    stop(fl)
    fl._s["clear_works"] = False
    out = fl._self_clear_try("Bot")
    assert out["state"] == "not_confirmed" and "did not take" in inbox(fl)[-1]["text"]
    assert "Nothing else was done; tell Casey if you still need a clear." in inbox(fl)[-1]["text"]


# ---------------------------------------------------------------- approval path

def test_approval_allow_then_clear(fl, monkeypatch):
    write_handoff(fl)
    fl._self_clear_request(me(), "big context")
    stop(fl)
    asked = {}

    def ask(q, timeout=None, kind="", title="", requested_by="", all_macs=False, screen_dialog=True,
            external=None):
        asked.update(q=q, timeout=timeout, kind=kind, title=title, by=requested_by, dialog=screen_dialog)
        return {"outcome": "allow", "via": "app", "device": {"name": "iPhone"}}
    monkeypatch.setattr(fl, "_ask_approval", ask)
    out = fl._self_clear_ask("Bot")
    assert out["state"] == "cleared" and fl._s["typed"] == [("%5", "/clear", SID)]
    assert asked["timeout"] == 30 * 60 and asked["dialog"] is False and asked["by"] == "Bot"
    assert "Bot" in asked["q"] and "big context" in asked["q"] and "Run the tests." in asked["q"]
    assert "about 250K tokens" in asked["q"]
    assert [r["event"] for r in log(fl)] == ["requested", "operator_told", "approved", "cleared"]


@pytest.mark.parametrize("outcome,event,words", [
    ("deny", "denied", "not carried out: Casey denied it. Nothing"),
    ("no_answer", "no_answer", "not carried out: Casey did not answer within 30 minutes. Nothing"),
    ("error", "not_asked", "could not be asked"),
])
def test_denied_or_unanswered_does_nothing_and_tells(fl, monkeypatch, outcome, event, words):
    write_handoff(fl)
    fl._self_clear_request(me())
    monkeypatch.setattr(fl, "_ask_approval", lambda *a, **k: {"outcome": outcome, "detail": "d"})
    out = fl._self_clear_ask("Bot")
    assert out["state"] == event and fl._s["typed"] == []
    assert words in inbox(fl)[-1]["text"] and fl._s["woken"] == [OP, SID]
    assert fl._json_file(fl.SELF_CLEAR) == {}


def test_app_only_approval_never_opens_a_dialog(fl, monkeypatch):
    import subprocess
    monkeypatch.setattr(fl, "_approvals_url", lambda: "")
    monkeypatch.setattr(subprocess, "Popen", lambda *a, **k: (_ for _ in ()).throw(AssertionError("dialog")))
    r = fl._ask_approval("q", 60, screen_dialog=False)
    assert r["outcome"] == "error" and "could not be reached" in r["detail"]


# ---------------------------------------------------------------- triggers and once only

def test_stop_hook_spawns_only_for_its_own_approved_request(fl):
    approved(fl)
    fl._self_clear_on_stop(OTHER)
    assert fl._s["spawned"] == []
    fl._self_clear_on_stop(SID)
    assert fl._s["spawned"] == [("run", "Bot")]


def test_heartbeat_retries_approved_and_closes_a_dead_ask(fl):
    approved(fl)
    fl._self_clear_sweep()
    assert fl._s["spawned"] == [("run", "Bot")]
    fl._self_clear_edit(lambda d: d["Bot"].update(state="asking", requested=time.time() - 3600,
                                                  asker=999999))
    fl._self_clear_sweep()
    assert fl._json_file(fl.SELF_CLEAR) == {} and log(fl)[-1]["event"] == "no_answer"


def test_clear_then_kick_fires_once(fl, monkeypatch):
    """The clear writes nothing to handoff-kicks.json, so the SessionStart kick still fires
    exactly once on this handoff; a second request on the same handoff is refused."""
    approved(fl)
    stop(fl)
    assert fl._self_clear_try("Bot")["state"] == "cleared"
    assert not fl.HANDOFF_KICKS.exists()
    new = "NEW-1111"
    reg = json.loads(fl.PERSONAS.read_text())
    reg[new] = reg.pop(SID)
    fl.PERSONAS.write_text(json.dumps(reg))
    monkeypatch.setattr(fl, "_tmux_panes", lambda: {})
    rec = {"event": "SessionStart", "session_id": new, "cwd": str(fl._s["folder"]), "source": "clear"}
    assert fl._handoff_kick(rec)["action"] == "kick"
    assert fl._handoff_kick(dict(rec, source="resume"))["action"] == "skip"
    r = fl._self_clear_request(me(new))
    assert r["ok"] is False and "already took" in r["why"]


def test_view_lists_allowances_and_pending(fl):
    approved(fl)
    v = fl._self_clear_view()
    assert v["standing_allowed"][0]["agent"] == "Bot" and v["pending"][0]["state"] == "approved"


# ---------------------------------------------------------------- 2026-11-30: size, voice answers

def opr(fl, monkeypatch, origin="human"):
    """The operator session, in a turn of the given origin."""
    monkeypatch.setattr(fl, "_turn_origin", lambda sid: origin)
    return {"trust": "verified", "session_id": OP, "name": "operator", "machine": "testmac"}


def test_a_small_context_is_refused_with_its_size(fl):
    f = {"trust": "verified", "sid": SID, "persona": {"name": "Bot"}, "pane": "%5",
         "handoff": {"status": "PENDING"}, "mtime": 1000 - 60, "tokens": 108_000}
    assert "about 108K tokens, under 120K" in selfclear.request_refusal(f, 1000)
    f["tokens"] = None  # not measurable: not refused for size
    assert selfclear.request_refusal(f, 1000) == ""
    write_handoff(fl)
    fl._s["tokens"] = 108_000
    r = fl._self_clear_request(me(), "context is full")
    assert r["ok"] is False and "108K" in r["why"] and fl._s["spawned"] == []
    assert log(fl)[-1]["event"] == "refused" and log(fl)[-1]["tokens"] == 108_000
    fl._s["tokens"] = 251_000
    r = fl._self_clear_request(me())
    assert r["ok"] and r["context_tokens"] == 251_000
    assert fl._json_file(fl.SELF_CLEAR)["Bot"]["tokens"] == 251_000


def test_the_operator_gets_a_quiet_note_per_card(fl, monkeypatch):
    write_handoff(fl)
    rid = fl._self_clear_request(me(), "big context")["id"]
    monkeypatch.setattr(fl, "_ask_approval", lambda *a, **k: {"outcome": "no_answer"})
    fl._self_clear_ask("Bot")
    note = inbox(fl, OP)[0]
    assert note["priority"] == 1 and not note.get("quiet")
    for want in ("Bot", "big context", "about 250K tokens", rid, "self_clear_answer"):
        assert want in note["text"]
    assert OP in fl._s["woken"], "woken like other operator mail (held while Casey talks with it)"


def test_the_operators_own_request_note_never_holds_its_clear(fl, monkeypatch):
    req = {"id": "abc", "name": "operator", "sid": OP, "machine": "testmac", "tokens": 300_000}
    out = fl._self_clear_tell_operator(req)
    assert out["sent"] and out["quiet"] is True
    assert inbox(fl, OP)[0]["quiet"] is True and fl._s["woken"] == []


def _deliver_op(fl, capsys, monkeypatch):
    monkeypatch.setattr(fl, "_predecessors", lambda sid, succ=None: [])
    fl._deliver_inbox(OP)
    out = capsys.readouterr().out.strip()
    return json.loads(out)["hookSpecificOutput"]["additionalContext"] if out else ""


def test_a_held_note_for_an_approved_clear_is_dropped_at_delivery(fl, monkeypatch, capsys):
    """The ask ledger (2026-12-02): a note about a clear the owner already approved on the
    card must not reach the operator afterwards as a question for him."""
    write_handoff(fl)
    rid = fl._self_clear_request(me(), "big context")["id"]
    out = fl._self_clear_tell_operator(fl._json_file(fl.SELF_CLEAR)["Bot"])
    assert out["sent"]
    note = inbox(fl, OP)[0]
    assert note["ref"]["self_clear"] == rid and note["ask_ids"]
    ledger = fl._json_file(fl.FLEET_DIR / "asks.json")["asks"]
    assert ledger[note["ask_ids"][0]]["kind"] == "approval"  # mirrored in the ledger
    fl._self_clear_edit(lambda d: d["Bot"].update(state="approved", approved=time.time()))
    ctx = _deliver_op(fl, capsys, monkeypatch)
    assert "big context" not in ctx and "dropped" in ctx and "already approved" in ctx


def test_a_held_note_for_a_clear_still_asking_is_delivered(fl, monkeypatch, capsys):
    write_handoff(fl)
    fl._self_clear_request(me(), "big context")
    fl._self_clear_tell_operator(fl._json_file(fl.SELF_CLEAR)["Bot"])
    ctx = _deliver_op(fl, capsys, monkeypatch)
    assert "big context" in ctx and "dropped" not in ctx


def test_a_held_note_for_a_finished_clear_is_dropped(fl, monkeypatch, capsys):
    write_handoff(fl)
    rid = fl._self_clear_request(me(), "big context")["id"]
    fl._self_clear_tell_operator(fl._json_file(fl.SELF_CLEAR)["Bot"])
    fl._self_clear_end("Bot", "denied", "Casey denied it", rid=rid)
    ctx = _deliver_op(fl, capsys, monkeypatch)
    assert "big context" not in ctx and "already denied" in ctx
    fl._asks_pass({}, set())  # the heartbeat closes the ledger's mirror of it too
    rec = next(iter(fl._json_file(fl.FLEET_DIR / "asks.json")["asks"].values()))
    assert rec["state"] == "answered" and "already denied" in rec["why"]


def test_only_the_operator_in_owners_turn_can_answer(fl, monkeypatch):
    write_handoff(fl)
    rid = fl._self_clear_request(me())["id"]
    assert fl._self_clear_answer(rid, "", True, me())["ok"] is False  # the agent itself
    assert fl._self_clear_answer(rid, "", True, {"trust": "unverified"})["ok"] is False  # a terminal
    assert fl._self_clear_answer(rid, "", True, opr(fl, monkeypatch, "fleet"))["ok"] is False
    assert "voice" not in fl._json_file(fl.SELF_CLEAR)["Bot"]
    assert [r["event"] for r in log(fl)].count("answer_refused") == 3
    monkeypatch.setattr(fl, "_sender_is_operator", lambda s, mode="local": mode == "fleet" and s.get("operator"))
    remote = {"trust": "remote", "session_id": "X", "name": "operator", "operator": True}
    assert fl._self_clear_answer(rid, "", True, remote, driven="fleet")["ok"] is False
    assert fl._self_clear_answer(rid, "", True, remote, driven="human")["ok"] is True


def test_a_voice_yes_settles_the_card_and_clears(fl, monkeypatch):
    write_handoff(fl)
    rid = fl._self_clear_request(me())["id"]
    stop(fl)
    fl._self_clear_edit(lambda d: d["Bot"].update(asker=os.getpid()))  # the asker is alive
    out = fl._self_clear_answer(rid, "", True, opr(fl, monkeypatch))
    assert out["ok"] and out["decision"] == "allow" and fl._s["typed"] == []  # the asker acts

    def ask(q, timeout=None, external=None, **k):
        v = external()
        return {"outcome": v["decision"], "via": "voice", "device": None}
    monkeypatch.setattr(fl, "_ask_approval", ask)
    assert fl._self_clear_ask("Bot")["state"] == "cleared"
    rows = log(fl)
    assert [r["event"] for r in rows] == ["requested", "answered", "operator_told", "approved", "cleared"]
    ans = rows[1]
    assert ans["via"] == "voice" and "Casey by voice, relayed by the operator" in ans["by"]
    assert rows[3]["via"] == "voice" and rows[3]["permission"] == "voice"


def test_a_voice_no_with_no_asker_alive_is_carried_out_and_told(fl, monkeypatch):
    write_handoff(fl)
    r = fl._self_clear_request(me())
    assert r["message"].startswith("queued, waiting for permission: Casey gets an approval card in the app "
                                   "and the operator may ask him by voice (30 minutes; no answer means no). ")
    # (Dec 17, F-054) the card answer tells the agent to call again with his whole yes, no second ask
    assert "owner_quote" in r["message"] and "Never ask him again" in r["message"]
    assert r["message"].endswith("Otherwise end your turn now.")
    rid = r["id"]
    fl._self_clear_edit(lambda d: d["Bot"].update(asker=999999))
    out = fl._self_clear_answer(rid, "", False, opr(fl, monkeypatch))
    assert out["ok"] and fl._json_file(fl.SELF_CLEAR) == {}
    assert log(fl)[-1]["event"] == "denied" and log(fl)[-1]["via"] == "voice"
    assert "not carried out: Casey denied it by voice. Nothing was cleared." in inbox(fl)[-1]["text"]
    assert fl._s["typed"] == [] and log(fl)[-1]["why"] == "Casey denied it by voice"


def test_the_heartbeat_applies_a_voice_answer_whose_asker_died(fl, monkeypatch):
    write_handoff(fl)
    fl._self_clear_request(me())
    stop(fl)
    fl._self_clear_edit(lambda d: d["Bot"].update(asker=999999, voice={"decision": "allow", "by": "B"}))
    fl._self_clear_sweep()
    assert fl._s["typed"] == [("%5", "/clear", SID)] and log(fl)[-1]["event"] == "cleared"


def test_only_a_waiting_request_can_be_answered(fl, monkeypatch):
    op = opr(fl, monkeypatch)
    approved(fl)  # a standing permission already approved it
    rid = fl._json_file(fl.SELF_CLEAR)["Bot"]["id"]
    r = fl._self_clear_answer(rid, "", True, op)
    assert r["ok"] is False and "not waiting" in r["why"]
    r = fl._self_clear_answer("nosuchid", "", True, op)
    assert r["ok"] is False and r["found"] is False
    fl._self_clear_edit(lambda d: d["Bot"].update(state="asking", asker=os.getpid()))
    assert fl._self_clear_answer("", "bot", False, op)["ok"] is True  # by agent: its open request
    assert "already answered" in fl._self_clear_answer(rid, "", True, op)["why"]


def test_a_voice_preapproval_covers_one_next_request_for_an_hour(fl, monkeypatch):
    op = opr(fl, monkeypatch)
    out = fl._self_clear_answer("", "bot", True, op)
    assert out["ok"] and out["agent"] == "Bot" and "one use" in out["message"]
    assert not fl.SELF_CLEAR_ALLOW.exists(), "never a standing allowance"
    write_handoff(fl)
    r = fl._self_clear_request(me())
    assert r["state"] == "approved" and r["message"].startswith(
        "queued, will clear when idle (Casey approved it by voice beforehand, for this one request). "
        "End your turn now.")
    assert fl._json_file(fl.SELF_CLEAR)["Bot"]["permission"] == "voice_preapproved"
    assert fl._s["spawned"] == [] and fl._json_file(fl.SELF_CLEAR_ONCE) == {}
    assert [r["event"] for r in log(fl)][-2:] == ["requested", "preapproval_used"]
    # used up: the next request asks again
    fl._self_clear_end("Bot", "cleared")
    write_handoff(fl, nxt="Something else.")
    assert fl._self_clear_request(me())["state"] == "asking"


def test_a_preapproval_expires_and_can_be_withdrawn(fl, monkeypatch):
    op = opr(fl, monkeypatch)
    assert fl._self_clear_answer("", "Bot", True, op, now=time.time() - 61 * 60)["ok"]
    write_handoff(fl)
    assert fl._self_clear_request(me())["state"] == "asking"  # an hour and a minute later
    fl._self_clear_end("Bot", "cancelled")
    fl._self_clear_answer("", "Bot", True, op)
    assert fl._self_clear_view()["preapproved"][0]["agent"] == "Bot"
    assert fl._self_clear_answer("", "Bot", False, op)["message"] == "pre-approval withdrawn"
    assert fl._self_clear_view()["preapproved"] == []
    assert fl._self_clear_answer("", "Nobody", True, op)["found"] is False


def test_self_clear_answer_tool_shape():
    import ast
    tree = ast.parse((Path(fleet.__file__)).read_text())
    fn = next(n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name == "self_clear_answer")
    assert [a.arg for a in fn.args.args] == ["request_id", "allow", "agent", "machine"]
    doc = ast.get_docstring(fn)
    assert "operator only" in doc and "one-use" in doc and "Never a standing allowance" in doc
