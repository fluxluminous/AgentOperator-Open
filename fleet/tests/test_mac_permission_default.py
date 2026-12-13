"""This Mac's default permission mode (Casey, 2026-12-10: [the owner's words, omitted]
). Asked once at setup, kept in
fleet/config.json "permission_mode", followed by every agent the fleet starts or restarts on the
Mac unless the agent has its own mode. Never answered: no flag, exactly as before. Nothing here
starts a session (the `fl` fixture fakes subprocess), and no real config or Claude file is read
or written.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_mac_permission_default.py -q
"""
import json
from pathlib import Path

import pytest

import paneprompt as pp
import restart as rs
from test_secret_argv import fl  # noqa: F401  (fixture)

NEW = ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"]
BYPASS_SCREEN = (Path(__file__).parent / "fixtures" / "panes" / "prompt_bypass_mode.txt").read_text()


@pytest.fixture()
def mac(fl, monkeypatch, tmp_path):  # noqa: F811
    monkeypatch.setattr(fl, "_permission_modes", lambda binary="": list(NEW))
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "sid-new")
    monkeypatch.setattr(fl, "_this_machine", lambda: "graymac")
    monkeypatch.setattr(fl, "FLEET_CONFIG", tmp_path / "config.json")
    return fl


def setmode(fl, argv, capsys):  # noqa: F811
    fl.cmd_permission_default(argv)
    return json.loads(capsys.readouterr().out)


def launch(fl, entry, resume="sid"):  # noqa: F811
    return fl._claude_launch("probe", "/opt/bin/claude", resume=resume, entry=entry)[0]


# ---- never answered: exactly as before (Casey's Macs, every older install)

def test_unanswered_passes_no_flag_and_says_it_is_not_chosen(mac, capsys):
    assert mac._mac_permission_mode() == ""
    assert "permission" not in launch(mac, {"name": "probe"})
    out = setmode(mac, [], capsys)
    assert out["chosen"] is False and out["mode"] == "" and "Not chosen yet" in out["note"]
    assert "Ask me before each action" in out["question"] and "bypass permissions" in out["question"]
    assert not mac.FLEET_CONFIG.exists()  # reading writes nothing


# ---- answered: every fleet start follows it

@pytest.mark.parametrize("answer,stored,flag", [
    ("bypass", "bypassPermissions", " --dangerously-skip-permissions"),
    ("2", "bypassPermissions", " --dangerously-skip-permissions"),
    ("ask", "manual", " --permission-mode manual"),
    ("1", "manual", " --permission-mode manual"),
    ("acceptEdits", "acceptEdits", " --permission-mode acceptEdits")])
def test_the_answer_is_kept_per_mac_and_every_start_follows_it(mac, capsys, answer, stored, flag):
    mac.FLEET_CONFIG.write_text(json.dumps({"owner_name": "Greta"}))
    out = setmode(mac, ["set", answer], capsys)
    assert out["set"] is True and out["mode"] == stored
    cfg = json.loads(mac.FLEET_CONFIG.read_text())
    assert cfg == {"owner_name": "Greta", "permission_mode": stored}  # other keys kept
    assert flag in launch(mac, {"name": "probe"})                      # revive and restart
    assert flag in launch(mac, None, resume="")                        # a fresh create
    res = mac._create_persona("fresh", "/tmp", "")
    assert res["created"] == "fresh"
    (entry,) = json.loads(mac.PERSONAS.read_text()).values()
    assert "permission_mode" not in entry  # it follows the Mac, so a later change reaches it
    assert mac._suggested_permission_mode()["source"] == "mac_setting"
    assert mac._launcher_default_mode() == stored


def test_an_agents_own_mode_and_an_adopted_session_keep_theirs(mac, capsys):
    setmode(mac, ["set", "bypass"], capsys)
    assert " --permission-mode plan" in launch(mac, {"name": "probe", "permission_mode": "plan"})
    adopted = launch(mac, {"name": "probe", "adopted": True})
    assert "permission" not in adopted  # no mode on record: Claude's own default, as before
    assert " --permission-mode manual" in launch(mac, {"name": "p", "adopted": True, "permission_mode": "manual"})


def test_bad_answers_change_nothing(mac, capsys):
    for bad in ("yolo", "plan; rm -rf ~", "--dangerously-skip-permissions"):
        with pytest.raises(SystemExit):
            mac.cmd_permission_default(["set", bad])
    assert not mac.FLEET_CONFIG.exists()


def test_unset_goes_back_to_claudes_own_default(mac, capsys):
    setmode(mac, ["set", "bypass"], capsys)
    out = setmode(mac, ["unset"], capsys)
    assert out["chosen"] is False and "permission_mode" not in json.loads(mac.FLEET_CONFIG.read_text())
    assert "permission" not in launch(mac, {"name": "probe"})


def test_apply_makes_recorded_agents_follow_the_mac_but_not_adopted_ones(mac, capsys):
    mac._save_personas({
        "s1": {"name": "Op", "permission_mode": "manual"},
        "s2": {"name": "Old", "skip_permissions": True},
        "s3": {"name": "Plain"},
        "s4": {"name": "Mine", "adopted": True, "permission_mode": "manual"},
        "s5": {"name": "Ext", "external": True, "permission_mode": "manual"}})
    out = setmode(mac, ["set", "bypass", "--apply"], capsys)
    assert sorted(out["now_follow_the_mac"]) == ["Old", "Op"]
    reg = json.loads(mac.PERSONAS.read_text())
    assert mac._entry_mode(reg["s1"]) == "" and mac._entry_mode(reg["s2"]) == ""
    assert reg["s4"]["permission_mode"] == "manual" and reg["s5"]["permission_mode"] == "manual"
    assert "restart" in out["running_agents"]


def test_ask_needs_a_terminal(mac, monkeypatch):
    monkeypatch.setattr("sys.stdin.isatty", lambda: False)
    with pytest.raises(SystemExit) as e:
        mac.cmd_permission_default(["ask"])
    assert "Ask me before each action" in str(e.value)
    assert not mac.FLEET_CONFIG.exists()


# ---- Claude's one-time bypass warning: detected and explained, never answered

def test_the_one_time_warning_is_reported_until_the_person_accepts_it(mac, capsys):
    out = setmode(mac, ["set", "bypass"], capsys)
    assert out["bypass_accepted"] is False and "Yes, I accept" in out["note"] and "never answers" in out["note"]
    mac.CLAUDE_SETTINGS.write_text(json.dumps({"skipDangerousModePermissionPrompt": True}))
    out = setmode(mac, [], capsys)
    assert out["bypass_accepted"] is True and "note" not in out
    mac.CLAUDE_SETTINGS.write_text(json.dumps({"permissions": {"disableBypassPermissionsMode": "disable"}}))
    assert "forbid bypass" in setmode(mac, [], capsys)["note"]


def test_a_create_stopped_at_the_warning_says_what_to_do_and_presses_nothing(mac, monkeypatch, capsys):
    setmode(mac, ["set", "bypass"], capsys)
    monkeypatch.setattr(mac, "_wait_session_start", lambda *a, **k: "")
    monkeypatch.setattr(mac, "_pane_tail", lambda t: "\n".join(pp.clean(x) for x in BYPASS_SCREEN.splitlines()))
    res = mac._create_persona("fresh", "/tmp", "")
    assert res["needs"] == "bypass_accept" and "Yes, I accept" in res["error"]
    assert not any("send-keys" in c["argv"] for c in mac._rec.calls)


def test_the_warning_reads_as_a_gate_only_a_person_answers():
    v = pp.read(BYPASS_SCREEN)
    assert v["gate"] is True and v["about"]["kind"] == "bypass_mode"
    assert "once on this Mac" in v["about"]["what"]
    assert [o["label"] for o in v["options"]] == ["No, exit", "Yes, I accept"]


# ---- restart: an agent with no mode of its own comes back in the Mac's choice

def test_restart_plan_follows_the_mac_for_agents_without_their_own_mode():
    seen = {}

    def build(sid, e):
        seen["entry"] = e
        mode = e.get("permission_mode") or ""
        return "claude --resume x" + (" --dangerously-skip-permissions" if mode == "bypassPermissions"
                                      else f" --permission-mode {mode}" if mode else "")
    build.mac_mode = lambda: "bypassPermissions"

    base = {"name": "Op", "tmux": "so-Op"}
    # the live process ran with no flag ("none"): the Mac's choice wins
    p = rs._persona_plan(dict(base), "sid", {"name": "Op"}, {}, None, [], build)
    assert p["can"] and p["permission"] == "bypassPermissions"
    # its own recorded mode wins over the Mac
    p = rs._persona_plan(dict(base), "sid", {"name": "Op", "permission_mode": "plan"}, {}, None, [], build)
    assert seen["entry"]["permission_mode"] == "plan"
    # an adopted session keeps what it ran in
    p = rs._persona_plan(dict(base), "sid", {"name": "Op", "adopted": True}, {}, None, [], build)
    assert "permission_mode" not in seen["entry"]
    # no choice made on the Mac: as before
    build.mac_mode = lambda: ""
    p = rs._persona_plan(dict(base), "sid", {"name": "Op"}, {}, None, [], build)
    assert "permission_mode" not in seen["entry"]


# ---- ported from the public repo (04f57a6): --restart, the setup question, the restart roll

def stock(fl, monkeypatch):  # noqa: F811
    """A stock install: no owner OPERATOR.md anywhere (the conftest gives every test one)."""
    monkeypatch.setattr(fl, "OWNER_OPERATOR_DOC", fl.OWNER_OVERLAY / "absent-OPERATOR.md")
    assert fl._stock_operator()


def test_restart_flag_starts_the_background_roll(mac, capsys, monkeypatch):
    started = []
    monkeypatch.setattr(mac, "_start_restart_all", lambda: started.append(1) or {"restarting": True})
    out = setmode(mac, ["set", "ask", "--apply", "--restart"], capsys)
    assert started == [1] and out["restart"] == {"restarting": True} and "running_agents" not in out


def test_stock_install_raises_the_question_to_the_operator_once(mac, monkeypatch):
    stock(mac, monkeypatch)
    told = []
    monkeypatch.setattr(mac, "_operator_sid", lambda: "op1")
    monkeypatch.setattr(mac, "_operator_workspace", lambda: str(mac.OWNER_OVERLAY))
    monkeypatch.setattr(mac, "_ensure_standard_rules", lambda folder: {})
    monkeypatch.setattr(mac, "_tell_operator", lambda text: told.append(text) or True)
    mac._permission_question_tick()
    mac._permission_question_tick()
    assert len(told) == 1
    assert "[setup question]" in told[0] and "Never ask anyone to type" in told[0]
    assert "permission-default set" in told[0] and "Yes, I accept" in told[0]
    assert mac.PERMISSION_QUESTION_STATE.exists()


def test_question_waits_for_an_operator_and_skips_a_chosen_mac(mac, monkeypatch, capsys):
    stock(mac, monkeypatch)
    told = []
    monkeypatch.setattr(mac, "_operator_sid", lambda: "")
    monkeypatch.setattr(mac, "_tell_operator", lambda text: told.append(text) or True)
    mac._permission_question_tick()  # no operator here yet: try again next beat
    assert told == [] and not mac.PERMISSION_QUESTION_STATE.exists()
    setmode(mac, ["set", "ask"], capsys)
    monkeypatch.setattr(mac, "_operator_sid", lambda: "op1")
    mac._permission_question_tick()  # a chosen Mac is never asked
    assert told == [] and not mac.PERMISSION_QUESTION_STATE.exists()


def test_owner_fleet_is_never_asked_unless_the_key_says_so(mac, monkeypatch):
    """GATE: an operator with the owner's own OPERATOR.md (the conftest's) and no
    permission_mode set: no setup question, no state file, nothing told. The config key
    permission_question turns it on; false keeps a stock install quiet too."""
    told = []
    monkeypatch.setattr(mac, "_operator_sid", lambda: "op1")
    monkeypatch.setattr(mac, "_tell_operator", lambda text: told.append(text) or True)
    monkeypatch.setattr(mac, "_operator_workspace", lambda: pytest.fail("owner's CLAUDE.md rewritten"))
    assert not mac._stock_operator() and not mac._permission_question_on()
    mac._permission_question_tick()
    assert told == [] and not mac.PERMISSION_QUESTION_STATE.exists()
    mac.FLEET_CONFIG.write_text(json.dumps({"permission_question": True}))
    assert mac._permission_question_on()
    mac._permission_question_tick()
    assert len(told) == 1  # on by the key; the owner's CLAUDE.md was not rewritten
    stock(mac, monkeypatch)
    mac.FLEET_CONFIG.write_text(json.dumps({"permission_question": False}))
    assert not mac._permission_question_on()


def test_restart_order_visible_first_operator_then_hidden(mac):
    mac._save_personas({
        "s1": {"name": "operator"},
        "s2": {"name": "support", "hidden": True},
        "s3": {"name": "taxes"},
        "s4": {"name": "own", "permission_mode": "plan"},
        "s5": {"name": "adopted", "adopted": True},
        "s6": {"name": "garden"}})
    assert [e["name"] for _, e in mac._restart_order()] == ["garden", "taxes", "operator", "support"]


def test_roll_waits_for_busy_agents_and_reports_to_the_operator(mac, monkeypatch, capsys):
    setmode(mac, ["set", "ask"], capsys)
    mac._save_personas({"s1": {"name": "operator"}, "s3": {"name": "taxes"}, "s9": {"name": "off"}})
    answers = {"s3": [{"state": "busy"}, {"state": "restarted"}], "s1": [{"state": "restarted"}]}

    def restart(sid, mode="now", plan_only=False, **k):
        if plan_only:
            return {"running": sid != "s9"}
        return answers[sid].pop(0)
    told, slept = [], []
    monkeypatch.setattr(mac, "_restart_session", restart)
    monkeypatch.setattr(mac, "_ensure_standard_rules", lambda folder: {})
    monkeypatch.setattr(mac, "_tell_operator", lambda t: told.append(t) or True)
    out = mac._restart_all_to_mac_mode(sleep=slept.append)
    assert out["done"] == ["taxes", "operator"] and out["left"] == [] and out["state"] == "finished"
    assert slept == [15] and "2 restarted" in told[0]
    assert json.loads(mac.PERMISSION_RESTART_STATUS.read_text())["state"] == "finished"


def test_roll_stops_at_the_warning_and_never_answers_it(mac, monkeypatch, capsys):
    setmode(mac, ["set", "bypass"], capsys)
    mac._save_personas({"s3": {"name": "taxes"}, "s2": {"name": "support", "hidden": True}})
    clock = iter(range(0, 100000, 600))
    alerts = []
    monkeypatch.setattr(mac, "_restart_session", lambda sid, mode="now", plan_only=False, **k:
                        {"running": True} if plan_only else {"state": "unconfirmed", "pane": "%1"})
    monkeypatch.setattr(mac, "_pane_tail", lambda t, lines=30: "\n".join(pp.clean(x) for x in BYPASS_SCREEN.splitlines()))
    monkeypatch.setattr(mac, "_alert_owner", lambda msg, *a, **k: alerts.append(msg))
    monkeypatch.setattr(mac, "_ensure_standard_rules", lambda folder: {})
    monkeypatch.setattr(mac, "_tell_operator", lambda t: True)
    out = mac._restart_all_to_mac_mode(sleep=lambda s: None, now=lambda: next(clock))
    assert out["state"] == "stopped" and out["done"] == []
    assert alerts and "Yes, I accept" in alerts[0] and "fleet.py" not in alerts[0]
    assert not any("send-keys" in c["argv"] for c in mac._rec.calls)
