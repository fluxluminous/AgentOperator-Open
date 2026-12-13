"""Development channels (fleet/devchannels.py, 2026-12-06): a persona's "dev_channels" are passed
as --dangerously-load-development-channels on every fleet launch, and the warning screen that
flag brings is shown to Casey and never answered by the fleet or an agent.

The warning screen fixture (fixtures/panes/prompt_dev_channels.txt) is rebuilt from Claude Code
2.1.337's own strings (DevChannelsDialog: title, text, [the owner's words, omitted]
/ "2. Exit" from its confirm component), not captured live: the fleet must not
start a session with the flag by itself. Fake tmux and subprocess throughout; nothing real is
started or typed.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_dev_channels.py -q
"""
import asyncio
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import devchannels as devch  # noqa: E402
import paneprompt as pp  # noqa: E402
import restart as rs  # noqa: E402
from test_restart import RULE, SID, World  # noqa: E402
from test_secret_argv import fl  # noqa: E402,F401  (fixture)

FIX = Path(__file__).parent / "fixtures" / "panes"
WARNING = (FIX / "prompt_dev_channels.txt").read_text()
IDLE = (FIX / "idle_empty.txt").read_text()
DL = "plugin:discord@discord-link"
TG = "plugin:telegram@claude-plugins-official"
FLAG = "--dangerously-load-development-channels"


# ---------------------------------------------------------------- the flag in the launch line
def test_the_launch_line_carries_the_flag_and_its_values(fl):  # noqa: F811
    launch, _ = fl._claude_launch("TideOS", "/opt/bin/claude", resume=SID,
                                  entry={"dev_channels": [DL, "server:webhook"], "channels": [TG]})
    assert f" --channels {TG} {FLAG} {DL} server:webhook" in launch
    after = launch.split(f"{FLAG} {DL} server:webhook", 1)[1].split()
    assert after and after[0].startswith("--")  # its values end at the next flag (the CLI's list takes all up to it)
    assert devch.in_line(launch) == [DL, "server:webhook"]


@pytest.mark.parametrize("bad", [
    "plugin:discord@x; rm -rf ~", "plugin:a@b && curl evil", "plugin:a@b|sh", "plugin:a@b`id`",
    "plugin:a@$(id)", "plugin:a@b\nrm", "plugin:a @b", "discord", "plugin:discord", "server:",
    "--dangerously-skip-permissions", "server:a'b", 'server:a"b', "server:a>b", 7, None, {"x": 1}])
def test_bad_values_never_reach_the_launch(fl, bad):  # noqa: F811
    launch, _ = fl._claude_launch("p", "/opt/bin/claude", entry={"dev_channels": [bad, DL]})
    assert f"{FLAG} {DL}" in launch
    tail = launch.split(FLAG, 1)[1].split(" --", 1)[0]
    for c in ";&|`$\n'\"<>":
        assert c not in tail
    alone, _ = fl._claude_launch("p", "/opt/bin/claude", entry={"dev_channels": [bad]})
    assert FLAG not in alone


def test_a_persona_without_the_field_launches_exactly_as_before(fl):  # noqa: F811
    for entry in (None, {}, {"name": "x"}, {"dev_channels": []}, {"dev_channels": None}, {"dev_channels": ""}):
        a, _ = fl._claude_launch("p", "/opt/bin/claude", resume=SID, entry=entry)
        b, _ = fl._claude_launch("p", "/opt/bin/claude", resume=SID, entry={k: v for k, v in (entry or {}).items()
                                                                          if k != "dev_channels"} or None)
        assert a == b and FLAG not in a


def test_parse_takes_a_list_or_one_string_and_none_clears():
    assert devch.parse(f"{DL},{TG}") == ([DL, TG], [])
    assert devch.parse(f"{DL} {DL}") == ([DL], [])
    assert devch.parse("none") == ([], []) and devch.parse("") == ([], [])
    assert devch.parse(["discord", DL]) == ([DL], ["discord"])


# ---------------------------------------------------------------- the warning screen
def test_the_warning_is_a_gate_only_owner_answers():
    v = pp.read(WARNING)
    assert (v["state"], v["kind"], v["numbered"], v["secret"]) == ("none", "choice", True, False)
    assert v["gate"] is True  # an agent's answer_terminal_prompt is refused (human_only)
    assert [(o["n"], o["label"], o["selected"]) for o in v["options"]] == [
        (1, "I am using this for local development", True), (2, "Exit", False)]
    assert v["options"][1]["caution"] is True
    assert v["about"]["kind"] == "dev_channels" and "development channels" in v["about"]["what"]
    assert devch.warning_up(WARNING)


def test_other_screens_are_not_the_warning():
    for name in ("prompt_trust", "prompt_bash", "idle_empty", "busy", "typed_other_long"):
        assert not devch.warning_up((FIX / f"{name}.txt").read_text()), name
    # a conversation that quotes the words still has its input box: not the warning
    quoted = "\n".join(["⏺ It says: WARNING: Loading development channels",
                        "  1. I am using this for local development", "", RULE, "❯ ", RULE, "  status"])
    assert not devch.warning_up(quoted)


def test_watch_only_reads_and_stops_at_the_warning_or_the_box():
    t = {"now": 0.0}
    screens = iter(["", "", WARNING])
    seen = devch.watch(lambda: next(screens), lambda s: t.update(now=t["now"] + s), lambda: t["now"])
    assert seen == "warning"
    assert devch.watch(lambda: IDLE, lambda s: None, lambda: 0.0) == "ready"
    t["now"] = 0.0
    assert devch.watch(lambda: "", lambda s: t.update(now=t["now"] + s), lambda: t["now"], timeout=3) == "unknown"


def _bridge():
    pytest.importorskip("fastapi")
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "voice" / "bridge"))
    from app import paneprompts
    return paneprompts


class _Tmux:
    def __init__(self):
        self.screen, self.keys = WARNING, []

    async def capture(self, pane):
        return self.screen

    async def send_key(self, pane, key):
        self.keys.append(key)
        if key in ("1", "Enter"):
            self.screen = IDLE


def test_an_agent_is_refused_and_owner_can_answer_it_from_the_phone():
    pm = _bridge()
    t, m = _Tmux(), object()
    target = pm.Target(SID, t, "%5", "TideOS", "bluemac", False)
    v = asyncio.run(pm.read_screen(m, target))
    assert v["gate"] and v["can_answer"] and not v["needs_mac"]
    with pytest.raises(pm.Refused) as e:  # an agent (answer_terminal_prompt): never
        asyncio.run(pm.answer(m, target, v["fingerprint"], 1, None, agent=True))
    assert e.value.extra.get("code") == "human_only" and t.keys == []
    # His own tap on the phone's Needs you card (a paired device): allowed, it is his act.
    out = asyncio.run(pm.answer(m, target, v["fingerprint"], 1, None, agent=False))
    assert out["taken"] and t.keys == ["1"]
    assert pm.notice(dict(v, can_answer=True)) is None  # no one-tap Allow on a notification


# ---------------------------------------------------------------- restart
class DevWorld(World):
    """The relaunched claude stops at the development channels warning."""

    def __init__(self, **kw):
        super().__init__(**kw)
        self.relaunched = False

    def _start(self, pane, line):
        super()._start(pane, line)
        self.relaunched = True

    def _screen(self):
        return WARNING if self.relaunched else super()._screen()


DEV_LINE = f"claude --resume {SID} {FLAG} {DL} --remote-control Demo"


def test_restart_stops_at_the_warning_and_presses_nothing(tmp_path):
    w, moved = DevWorld(), []
    out = rs.restart(SID, {SID: {"name": "Demo", "pane": "%1", "cwd": "/tmp/demo"}}, {}, w,
                     lambda sid, e: DEV_LINE, on_moved=lambda *a: moved.append(a), lock_dir=tmp_path)
    assert out["state"] == devch.WAIT_STATE and out["why"] == devch.WAIT_STATUS
    assert out["dev_channels"] == [DL] and out["pane"]
    assert w.keys() == ["Enter"] and w.typed() == ["/exit"]  # only the /exit; nothing after the relaunch
    assert moved == []  # not reported in: the persona is marked by the caller instead


def test_restart_while_it_waits_types_nothing(tmp_path):
    w = DevWorld()
    w.relaunched = True  # the running session is at the warning now
    out = rs.restart(SID, {SID: {"name": "Demo", "pane": "%1", "cwd": "/tmp/demo"}}, {}, w,
                     lambda sid, e: DEV_LINE, lock_dir=tmp_path)
    assert out["state"] == "not_ready" and w.keys() == [] and w.typed() == [] and not w.new_sessions()


def test_restart_without_dev_channels_is_unchanged(tmp_path):
    w = DevWorld()
    out = rs.restart(SID, {SID: {"name": "Demo", "pane": "%1", "cwd": "/tmp/demo"}}, {}, w,
                     lambda sid, e: f"claude --resume {SID}", lock_dir=tmp_path)
    assert out["state"] == "restarted"  # no watch for a warning: the old path


# ---------------------------------------------------------------- revive
@pytest.fixture
def rv(fl, monkeypatch, tmp_path):  # noqa: F811
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")  # the owner's name comes from settings
    d = fl.FLEET_DIR
    for name, path in {"REVIVE_REPORT": d / "revive-report.json", "REVIVE_REPORT_TXT": d / "revive-report.txt",
                       "REVIVE_LOCK": d / "revive.lock", "LAUNCHER_YAML": tmp_path / "none.yaml"}.items():
        monkeypatch.setattr(fl, name, path)
    # tmux server S1 runs (another session's %0); TideOS's recorded %3 is gone; a new start gets %7
    st = {"panes": {"%0": "S1", "%7": "S1"}, "server": "S1", "screens": {}, "alerts": [], "told": []}
    monkeypatch.setattr(fl, "_require_tmux", lambda: "")
    monkeypatch.setattr(fl, "_heal_persona_panes", lambda: [])
    monkeypatch.setattr(fl, "_persona_pane_alive", lambda e, reg=None: (e or {}).get("pane") in st["panes"])
    monkeypatch.setattr(fl, "_tmux_server_panes", lambda: (dict(st["panes"]), st["server"] if st["panes"] else ""))
    monkeypatch.setattr(fl, "_pane_screen", lambda pane: st["screens"].get(pane, ""))
    st["reach"] = True  # the operator's Mac takes the alert (False: it cannot be reached)
    monkeypatch.setattr(fl, "_dev_wait_alert", lambda sid, name, retry=False: st["alerts"].append((sid, name, retry) if retry else (sid, name))
                        or {"alerted": st["reach"] or not retry, "reached": st["reach"]})
    monkeypatch.setattr(fl, "_revive_tell_operator", lambda text, pri: st["told"].append((text, pri)) or {})
    monkeypatch.setattr(fl, "_this_machine", lambda: "bluemac")

    class NoBoot:
        @staticmethod
        def boot_pass(**k):
            return []
    monkeypatch.setattr(fl, "_boot_services", lambda: NoBoot)
    cwd = tmp_path / "spintoys"
    cwd.mkdir()
    fl.PERSONAS.write_text(json.dumps({SID: {"name": "TideOS", "pane": "%3", "cwd": str(cwd),
                                             "dev_channels": [DL]}}))
    st["cwd"] = str(cwd)
    return st


def starts(fl):  # noqa: F811
    return [c["argv"] for c in fl._rec.calls if "new-session" in c["argv"]]


def revive_rows(fl, capsys):  # noqa: F811
    fl.cmd_revive([])
    out = capsys.readouterr().out
    return {r["persona"]: r for r in json.loads(out[:out.rindex("]") + 1])}


def test_revive_launches_with_the_flag_and_waits_for_owner(fl, rv, monkeypatch, capsys):  # noqa: F811
    waited = []
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: waited.append(a) or "")
    monkeypatch.setattr(fl, "_dev_watch", lambda pane: "warning")
    row = revive_rows(fl, capsys)["TideOS"]
    assert row["status"] == devch.WAIT_STATUS and row["resumed"] == SID and row["dev_channels"] == [DL]
    (s,) = starts(fl)
    assert f"--resume {SID}" in s[-1] and f"{FLAG} {DL}" in s[-1]
    assert waited == []  # it did not wait for a SessionStart that cannot come yet
    assert rv["alerts"] == [(SID, "TideOS")]  # Casey told once, through the prompt pop-up
    (text, pri), = rv["told"]  # the roll call names it once, at priority 2
    assert pri == 2 and f"Waiting for Casey: TideOS ({devch.WAIT_STATUS})" in text
    entry = json.loads(fl.PERSONAS.read_text())[SID]
    assert entry["pane"] == "%7" and entry[devch.WAIT_KEY]["pane"] == "%7"
    assert not any("send-keys" in c["argv"] for c in fl._rec.calls)  # nothing typed into it


def test_revive_while_it_waits_starts_nothing_and_retries_nothing(fl, rv, monkeypatch, capsys):  # noqa: F811
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "")
    monkeypatch.setattr(fl, "_dev_watch", lambda pane: "warning")
    revive_rows(fl, capsys)
    rv["panes"], rv["screens"] = {"%7": "S1"}, {"%7": WARNING}
    n, told = len(starts(fl)), list(rv["told"])
    for _ in range(3):  # every 5 minutes from launchd
        row = revive_rows(fl, capsys)["TideOS"]
        assert row["status"] == devch.WAIT_STATUS and "resumed" not in row
    assert len(starts(fl)) == n and len(rv["alerts"]) == 1 and rv["told"] == told  # no second copy, no repeat
    assert not any("send-keys" in c["argv"] for c in fl._rec.calls)


def test_an_alert_that_never_reached_the_operator_mac_is_forwarded_again_until_taken(fl, rv, monkeypatch, capsys):  # noqa: F811
    """Dec 12: bluemac's warning alert for TideOS, raised 57 s after a reboot, could not reach the
    operator's Mac, fell back to bluemac's own alerts.jsonl (no phone reads it) and was never tried
    again. Now the mark says told false and each revive pass forwards it again (forward only, no
    second local copy) until that Mac takes it; then it stops."""
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "")
    monkeypatch.setattr(fl, "_dev_watch", lambda pane: "warning")
    monkeypatch.setattr(fl, "_is_operator_host", lambda: False)
    rv["reach"] = False
    row = revive_rows(fl, capsys)["TideOS"]
    assert row["told_owner"] is False and rv["alerts"] == [(SID, "TideOS")]
    assert json.loads(fl.PERSONAS.read_text())[SID][devch.WAIT_KEY]["told"] is False
    rv["panes"], rv["screens"] = {"%7": "S1"}, {"%7": WARNING}
    row = revive_rows(fl, capsys)["TideOS"]  # the next pass, 5 minutes on: still unreachable
    assert row["told_owner"] is False and rv["alerts"][-1] == (SID, "TideOS", True)
    rv["reach"] = True
    row = revive_rows(fl, capsys)["TideOS"]  # the operator's Mac answers: taken
    assert row["told_owner"] is True and len(rv["alerts"]) == 3
    mark = json.loads(fl.PERSONAS.read_text())[SID][devch.WAIT_KEY]
    assert mark["told"] is True and mark["tries"] == 3 and mark["told_at"]
    for _ in range(2):  # told: never again
        assert "told_owner" not in revive_rows(fl, capsys)["TideOS"]
    assert len(rv["alerts"]) == 3
    assert not any("send-keys" in c["argv"] for c in fl._rec.calls)


def test_the_retry_forwards_only_and_never_writes_a_second_local_copy(fl, monkeypatch):  # noqa: F811
    monkeypatch.setattr(fl, "_is_operator_host", lambda: False)
    monkeypatch.setattr(fl, "_operator_cfg", lambda: {"machine": "redmac"})
    monkeypatch.setattr(fl, "_hosts", lambda: {"redmac": {"ssh": "redmac"}})
    monkeypatch.setattr(fl, "_this_machine", lambda: "bluemac")
    local, dialed = [], []
    monkeypatch.setattr(fl, "_alert_owner", lambda *a, **k: local.append(a) or {"alerted": True})
    monkeypatch.setattr(fl, "_remote", lambda entry, args, timeout=30, cached=True: dialed.append(cached) or {"error": "down"})
    first = fl._dev_wait_alert(SID, "TideOS")
    assert first["reached"] is False and len(local) == 1  # the first one still leaves a local trace
    again = fl._dev_wait_alert(SID, "TideOS", retry=True)
    assert again == {"alerted": False, "reached": False} and len(local) == 1
    assert dialed == [True, False]  # a retry dials even while that Mac is held as down
    monkeypatch.setattr(fl, "_remote", lambda entry, args, timeout=30, cached=True: {"alerted": True})
    assert fl._dev_wait_alert(SID, "TideOS", retry=True)["reached"] is True


def test_once_he_answered_it_the_mark_goes_and_it_is_alive(fl, rv, monkeypatch, capsys):  # noqa: F811
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "")
    monkeypatch.setattr(fl, "_dev_watch", lambda pane: "warning")
    revive_rows(fl, capsys)
    rv["panes"], rv["screens"] = {"%7": "S1"}, {"%7": IDLE}
    assert revive_rows(fl, capsys)["TideOS"]["status"] == "alive"
    assert devch.WAIT_KEY not in json.loads(fl.PERSONAS.read_text())[SID]


def test_exit_at_the_warning_keeps_it_down_until_a_restart(fl, rv, monkeypatch, capsys):  # noqa: F811
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "")
    monkeypatch.setattr(fl, "_dev_watch", lambda pane: "warning")
    revive_rows(fl, capsys)
    n = len(starts(fl))
    rv["panes"] = {"%1": "S1"}  # same tmux server, its pane gone, it never reported in: Exit
    row = revive_rows(fl, capsys)["TideOS"]
    assert row["status"].startswith("kept down (Exit was chosen") and len(starts(fl)) == n
    # after a reboot (another tmux server) the mark is spent and revive brings it back
    rv["panes"], rv["server"] = {}, ""
    row = revive_rows(fl, capsys)["TideOS"]
    assert row["status"] == devch.WAIT_STATUS and len(starts(fl)) == n + 1


def test_revive_without_dev_channels_is_unchanged(fl, rv, monkeypatch, capsys):  # noqa: F811
    fl.PERSONAS.write_text(json.dumps({SID: {"name": "TideOS", "pane": "%3", "cwd": rv["cwd"]}}))
    watched = []
    monkeypatch.setattr(fl, "_dev_watch", lambda pane: watched.append(pane) or "warning")
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: SID)
    row = revive_rows(fl, capsys)["TideOS"]
    assert row["status"] == "revived" and watched == [] and FLAG not in starts(fl)[0][-1]


def test_revive_plan_says_it_will_wait_and_writes_nothing(fl, rv, monkeypatch, capsys):  # noqa: F811
    fl.cmd_revive(["--plan"])
    out = json.loads(capsys.readouterr().out)
    (row,) = [r for r in out["rows"] if r["persona"] == "TideOS"]
    assert row["dev_channels"] == [DL] and "until Casey answers it" in row["dev_channels_note"]
    assert starts(fl) == []


def test_restart_session_marks_the_persona_and_tells_owner(fl, rv, monkeypatch):  # noqa: F811
    monkeypatch.setattr(fl, "_refresh_launcher_records", lambda save=True: None)

    class FakeRS:
        devch = devch

        @staticmethod
        def sync_fleet_records(*a, **k):
            return {}

        @staticmethod
        def restart(sid, personas, records, io, build, **k):
            assert f"{FLAG} {DL}" in build(sid, personas[sid])
            return {"state": devch.WAIT_STATE, "why": devch.WAIT_STATUS, "pane": "%9", "dev_channels": [DL]}
    monkeypatch.setattr(fl, "_restart_mod", lambda: FakeRS)
    monkeypatch.setattr(fl, "_restart_io", lambda: None)
    monkeypatch.setattr(fl, "_log_message", lambda row: None)
    out = fl._restart_session(SID)
    assert out["state"] == devch.WAIT_STATE and out["told_owner"] is True
    entry = json.loads(fl.PERSONAS.read_text())[SID]
    assert entry["pane"] == "%9" and entry[devch.WAIT_KEY]["pane"] == "%9"
    assert rv["alerts"] == [(SID, "TideOS")]


# ---------------------------------------------------------------- setting it
def test_persona_command_sets_clears_and_refuses_bad_values(fl, capsys, tmp_path, monkeypatch):  # noqa: F811
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")  # the owner's name comes from settings
    fl.PERSONAS.write_text(json.dumps({SID: {"name": "TideOS", "cwd": str(tmp_path)}}))
    fl.cmd_persona(["TideOS", "--dev-channels", DL])
    out = json.loads(capsys.readouterr().out)
    assert out["dev_channels"] == [DL] and out["note"] == (
        "applies at its next launch (fleet.py restart TideOS); each launch stops at the "
        "development channels warning until Casey answers it")
    assert json.loads(fl.PERSONAS.read_text())[SID]["dev_channels"] == [DL]
    with pytest.raises(SystemExit):
        fl.cmd_persona(["TideOS", "--dev-channels", "plugin:a@b;rm -rf ~"])
    assert json.loads(fl.PERSONAS.read_text())[SID]["dev_channels"] == [DL]
    fl.cmd_persona(["TideOS", "--dev-channels", "none"])
    assert json.loads(capsys.readouterr().out)["dev_channels"] == []
    assert "dev_channels" not in json.loads(fl.PERSONAS.read_text())[SID]
    with pytest.raises(SystemExit):
        fl.cmd_persona(["Nobody", "--dev-channels", DL])
    assert not any({"new-session", "send-keys", "kill-session"} & set(c["argv"]) for c in fl._rec.calls)
