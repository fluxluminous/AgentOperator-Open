"""Revive brings back the sessions the old launcher started (The Orchestrator's
launch-orchestrator.yaml): its record is imported with env and channels, the session comes back
under the launcher's tmux name with its env, on its own conversation (--resume), at nice -n 5,
staggered, and a pass that started anything ends with the roll call to the operator.

A fake tmux, ps and session list (test_restart.World); no real pane, process or tmux server
is touched, and every fleet file is the test's own.
"""
import json
import os
import re
import sys
import types
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))
import channels as ch  # noqa: E402
import fleet  # noqa: E402
import restart as rs  # noqa: E402
from test_restart import World  # noqa: E402

KYNK = "c0534d48-0000-c712-f727-e078bf431bb3"
OKR = "63315d4b-0000-c209-96ae-679324149628"
OP = "5125cef1-0000-4000-8000-000000000000"
DC = "plugin:discord@claude-plugins-official"
TG = "plugin:telegram@claude-plugins-official"
ROOT = "/Users/x/.claude/plugins/cache/claude-plugins-official"

YAML = """# The Orchestrator
sessions:
  - tabName: InkBot
    tmuxName: kynk
    cwd: {kynk}
    env:
      DISCORD_STATE_DIR: ~/.claude/channels/discord-inkbot
    command: PATH=$HOME/Applications/bots-bin:$PATH claude --channels {dc} --remote-control InkBot --dangerously-skip-permissions -c

  - tabName: OKRbot
    tmuxName: okr
    cwd: {okr}
    env:
      TELEGRAM_STATE_DIR: "~/.claude/channels/telegram-okrbot"
    # a note between the env block and the command
    command: PATH=$HOME/Applications/bots-bin:$PATH TELEGRAM_STATE_DIR=$HOME/.claude/channels/telegram-okrbot claude --channels {tg} --remote-control OKRbot --dangerously-skip-permissions -c

  - tabName: ZestFX
    tmuxName: zestfx
    cwd: {zest}
    command: PATH=$HOME/Applications/bots-bin:$PATH claude --channels {dc} --remote-control ZestFX --dangerously-skip-permissions -c
"""


def server(name):
    return f"bun run --cwd {ROOT}/{name}/0.0.6 --shell=bun --silent start"


class Box(World):
    """No panes at all (after a reboot). A new tmux session gets its own pane and shell; a
    claude typed into it resumes the id in its line and starts the plugin servers in
    `comes_up` as its children."""

    def __init__(self, comes_up=("discord", "telegram"), status="idle"):
        super().__init__(running=False)
        self.panes_, self.ps_, self.agents_ = {}, {}, []
        self.envs = {}
        self.comes_up = set(comes_up)
        self.status = status

    def _start(self, pane, line):
        m = re.search(r"--resume (\S+)", line)
        self.new_sid = m.group(1) if m else self.new_sid
        super()._start(pane, line)
        pid = self.next_pid - 1
        self.agents_[-1]["status"] = self.status
        for n in sorted(self.comes_up & ch.named(line)):
            self.ps_[self.next_pid] = (pid, server(n))
            self.next_pid += 1

    def tmux(self, *a):
        if a[0] == "new-session":
            self.calls.append(a)
            name = a[a.index("-s") + 1]
            pane, pid = f"%{40 + len(self.panes_)}", 900 + len(self.panes_)
            self.ps_[pid] = (1, "-zsh")
            self.panes_[pane] = {"pid": pid, "session": name, "command": "zsh"}
            self.envs[name] = dict(a[i + 1].split("=", 1) for i, x in enumerate(a) if x == "-e")
            return 0, ""
        return super().tmux(*a)

    def claude_lines(self):
        return [c for _, c in self.ps_.values() if c.startswith("claude")]


@pytest.fixture
def fx(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    d.mkdir()
    code = tmp_path / "code"
    for n in ("InkBot", "OKRbot", "ZestFX", "Op"):
        (code / n).mkdir(parents=True)
    y = tmp_path / "launch-orchestrator.yaml"
    y.write_text(YAML.format(kynk=code / "InkBot", okr=code / "OKRbot", zest=code / "ZestFX", dc=DC, tg=TG))
    for name, path in {"FLEET_DIR": d, "INBOX_DIR": d / "inbox", "PERSONAS": d / "personas.json",
                       "OPERATOR": d / "operator.json", "LINEAGE": d / "lineage.json",
                       "STATUS_LOG": d / "status.jsonl", "LAUNCHER_YAML": y,
                       "REVIVE_REPORT": d / "revive-report.json", "REVIVE_REPORT_TXT": d / "revive-report.txt",
                       "REVIVE_LOCK": d / "revive.lock"}.items():
        monkeypatch.setattr(fleet, name, path)
    box = Box()
    monkeypatch.setattr(fleet, "_restart_io", lambda: box)
    monkeypatch.setattr(fleet, "_require_tmux", lambda: "")
    monkeypatch.setattr(fleet, "_heal_persona_panes", lambda: [])
    monkeypatch.setattr(fleet, "_persona_pane_alive", lambda e, reg=None: False)
    monkeypatch.setattr(fleet, "_launcher_login_run", lambda: "")
    monkeypatch.setattr(fleet, "_login_probe", lambda *a, **k: {"usable": True})
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")

    class NoBoot:
        @staticmethod
        def boot_pass(**k):
            return []
    monkeypatch.setattr(fleet, "_boot_services", lambda: NoBoot)
    monkeypatch.setattr(ch, "CACHE", tmp_path / "mcp-needs-auth-cache.json")
    monkeypatch.setattr(ch, "_is_server_plugin", lambda root: True)
    monkeypatch.setattr(fleet, "_log_message", lambda row: None)
    s = types.SimpleNamespace(reconnect_works=True, type_state="delivered")
    sleeps = []
    monkeypatch.setattr(fleet.time, "sleep", sleeps.append)
    told = []
    monkeypatch.setattr(fleet, "_revive_tell_operator", lambda text, pri: told.append((text, pri)) or {"to": OP})
    typed = []

    def type_into(pane, text, sid="", ready_wait=6.0, lock_wait=20.0):
        typed.append((pane, text, sid))
        m = re.match(r"/mcp reconnect plugin:(\w+):\w+$", text)
        if m and s.reconnect_works and s.type_state == "delivered":
            claude = next(p for p, (pp, c) in box.ps_.items()
                          if c.startswith("claude") and box.panes_[pane]["pid"] == pp)
            box.ps_[box.next_pid] = (claude, server(m.group(1)))
            box.next_pid += 1
        return {"state": s.type_state}
    monkeypatch.setattr(fleet, "_type_into_pane", type_into)
    fleet.PERSONAS.write_text(json.dumps({
        KYNK: {"name": "inkbot", "cwd": str(code / "InkBot"), "external": True},
        OKR: {"name": "okrbot", "pane": "%11", "cwd": str(code / "OKRbot"), "external": True},
    }))
    s.box, s.sleeps, s.told, s.typed, s.code = box, sleeps, told, typed, code
    return s


def revive(capsys, *argv):
    fleet.cmd_revive(list(argv))
    return json.loads(capsys.readouterr().out)


def rows_by_name(rows):
    return {r["persona"]: r for r in rows}


# -- the launcher's file, imported ---------------------------------------------------------
def test_import_keeps_env_and_channels_and_is_idempotent(fx, tmp_path):
    recs = rs.import_records(fleet.LAUNCHER_YAML, fleet.LAUNCH_RECORDS, now=1.0)
    k = recs["kynk"]
    assert k["env"] == {"DISCORD_STATE_DIR": str(Path.home() / ".claude/channels/discord-inkbot")}
    assert recs["okr"]["env"] == {"TELEGRAM_STATE_DIR": str(Path.home() / ".claude/channels/telegram-okrbot")}
    assert k["channels"] == [DC] and recs["okr"]["channels"] == [TG] and "env" not in recs["zestfx"]
    assert k["command"].endswith("--dangerously-skip-permissions -c")
    saved = fleet.LAUNCH_RECORDS.read_text()
    # again: nothing changed, nothing written, the imported time kept
    fleet.LAUNCH_RECORDS.write_text(saved)
    again = rs.import_records(fleet.LAUNCHER_YAML, fleet.LAUNCH_RECORDS, now=99.0)
    assert again == json.loads(saved) and again["kynk"]["imported"] == 1.0
    # a flag set by hand survives, a fleet record is untouched, a dropped session goes
    d = json.loads(saved)
    d["kynk"]["revive"] = False
    d["so-Op"] = {"kind": "fleet", "name": "operator", "tmux": "so-Op", "command": "claude"}
    fleet.LAUNCH_RECORDS.write_text(json.dumps(d))
    fleet.LAUNCHER_YAML.write_text(fleet.LAUNCHER_YAML.read_text().split("  - tabName: ZestFX")[0])
    third = rs.import_records(fleet.LAUNCHER_YAML, fleet.LAUNCH_RECORDS, now=200.0)
    assert third["kynk"]["revive"] is False and third["so-Op"] == d["so-Op"] and "zestfx" not in third


def test_refresh_reimports_only_when_the_file_changed(fx):
    assert rs.refresh_imported(fleet.LAUNCHER_YAML, fleet.LAUNCH_RECORDS) is not None
    assert rs.refresh_imported(fleet.LAUNCHER_YAML, fleet.LAUNCH_RECORDS) is None
    import os
    st = fleet.LAUNCHER_YAML.stat()
    os.utime(fleet.LAUNCHER_YAML, (st.st_atime, st.st_mtime + 10))
    assert rs.refresh_imported(fleet.LAUNCHER_YAML, fleet.LAUNCH_RECORDS) is not None


def test_channels_are_read_from_a_command_line():
    line = f"PATH=x claude --channels {DC} {TG} plugin:bad --remote-control X -c"
    assert ch.values(line) == [DC, TG]
    assert ch.values(f"claude --channels={DC},server:hook -c") == [DC, "server:hook"]
    assert ch.values("claude --channels 'plugin:a@b;rm' -c") == [] and ch.values("claude -c") == []
    assert ch.server_key("discord") == "plugin:discord:discord"


def test_nice_goes_after_the_env_words_and_never_twice():
    assert rs.niced("PATH=$HOME/b:$PATH X='a b' claude -c") == "PATH=$HOME/b:$PATH X='a b' nice -n 5 claude -c"
    assert rs.niced("nice -n 5 claude -c") == "nice -n 5 claude -c"
    assert rs.niced("claude -c", 0) == "claude -c"


# -- revive -----------------------------------------------------------------------------------
def test_a_dead_launcher_session_comes_back_once_with_env_resume_nice_and_channels(fx, capsys):
    rows = rows_by_name(revive(capsys))
    k, a = rows["inkbot"], rows["okrbot"]
    assert k["status"] == "revived" and k["started_by"] == "launcher record" and k["tmux"] == "kynk"
    assert k["resumed"] == KYNK and k["session_id"] == KYNK and k["remote_control"] is True
    assert k["channels"]["up"] == ["discord"] and k["channels"]["missing"] == []
    assert a["status"] == "revived" and a["channels"]["up"] == ["telegram"]
    envs = {k: {n: v for n, v in e.items() if n != "PATH"} for k, e in fx.box.envs.items()}
    assert envs["kynk"] == {"DISCORD_STATE_DIR": str(Path.home() / ".claude/channels/discord-inkbot")}
    assert envs["okr"] == {"TELEGRAM_STATE_DIR": str(Path.home() / ".claude/channels/telegram-okrbot")}
    assert fx.box.envs["kynk"]["PATH"].startswith("/opt/homebrew/bin:")  # the normal PATH (F-032, Dec 16)
    typed = [t for t in fx.box.typed() if "claude" in t]
    assert typed == [
        f"PATH=$HOME/Applications/bots-bin:$PATH nice -n 5 claude --channels {DC} --remote-control InkBot "
        f"--dangerously-skip-permissions --resume {KYNK}",
        f"PATH=$HOME/Applications/bots-bin:$PATH TELEGRAM_STATE_DIR=$HOME/.claude/channels/telegram-okrbot "
        f"nice -n 5 claude --channels {TG} --remote-control OKRbot --dangerously-skip-permissions --resume {OKR}"]
    assert len(fx.box.new_sessions()) == 2 and fx.typed == []  # all channels up: nothing reconnected
    reg = json.loads(fleet.PERSONAS.read_text())
    assert reg[KYNK]["pane"] in fx.box.panes_ and reg[OKR]["pane"] in fx.box.panes_
    # the next run (every 5 minutes) finds them running and starts nothing more
    fx.box.calls.clear()
    rows = rows_by_name(revive(capsys))
    assert rows["inkbot"]["status"].startswith("already running") and not fx.box.new_sessions()


def test_starts_are_staggered(fx, capsys):
    revive(capsys)
    assert fx.sleeps.count(fleet.REVIVE_STAGGER_S) == 1  # two starts, one gap between them


@pytest.mark.parametrize("case", ["live", "tmux_name_taken", "no_record", "opted_out_persona",
                                  "opted_out_record", "unreadable", "ps_failed", "launcher_login_run",
                                  "hand_started_in_its_folder"])
def test_not_started_unless_every_condition_holds(fx, capsys, monkeypatch, case):
    reg = json.loads(fleet.PERSONAS.read_text())
    reg.pop(OKR)
    if case == "live":
        fx.box.ps_[77] = (1, f"claude --resume {KYNK}")
    elif case == "tmux_name_taken":
        fx.box.ps_[88] = (1, "-zsh")
        fx.box.panes_["%3"] = {"pid": 88, "session": "kynk", "command": "zsh"}
    elif case == "no_record":
        reg[KYNK]["cwd"] = str(fx.code / "Op")
    elif case == "opted_out_persona":
        reg[KYNK]["revive"] = False
    elif case == "opted_out_record":
        recs = rs.import_records(fleet.LAUNCHER_YAML, fleet.LAUNCH_RECORDS)
        recs["kynk"]["revive"] = False
        fleet.LAUNCH_RECORDS.write_text(json.dumps(recs))
    elif case == "unreadable":
        fx.box.agents_ok = False
    elif case == "ps_failed":  # ps timed out under boot load: an empty list is not "nothing runs"
        fx.box.ps_[77] = (1, f"claude --resume {KYNK}")
        fx.box.ps_fails = True
    elif case == "launcher_login_run":
        monkeypatch.setattr(fleet, "_launcher_login_run", lambda: "its login job has not run yet")
    elif case == "hand_started_in_its_folder":  # a fresh `claude` in iTerm, another conversation
        fx.box.ps_[79] = (1, "claude")
        fx.box.agents_.append({"pid": 79, "sessionId": "99999999-0000-4000-8000-000000000000",
                               "kind": "interactive", "cwd": str(fx.code / "InkBot"), "status": "idle"})
    fleet.PERSONAS.write_text(json.dumps(reg))
    row = rows_by_name(revive(capsys))["inkbot"]
    assert not fx.box.new_sessions() and not fx.box.typed() and not fx.told
    assert row["status"] != "revived" and "resumed" not in row
    want = {"live": "already running", "tmux_name_taken": "its launcher's tmux session kynk exists",
            "no_record": "external, no launcher record", "opted_out_persona": "kept down",
            "opted_out_record": "kept down", "unreadable": "could not check",
            "ps_failed": "could not check", "launcher_login_run": "left to its launcher",
            "hand_started_in_its_folder": "not started: another Claude session runs in its folder"}[case]
    assert row["status"].startswith(want)


def test_the_operator_line_is_never_niced(fx):
    recs = {"op": {"name": "operator", "tmux": "op", "cwd": str(fx.code / "Op"), "command": "claude -c"}}
    personas = {OP: {"name": "operator", "cwd": str(fx.code / "Op"), "external": True}}
    p = rs.plan(OP, personas, recs, fx.box)
    assert p["can"] and p["line"] == f"claude --resume {OP}"


def test_plan_starts_nothing_and_says_so(fx, capsys):
    out = revive(capsys, "--plan")
    rows = rows_by_name(out["rows"])
    assert out["summary"] == "would start 2: inkbot, okrbot"
    assert rows["inkbot"]["status"] == "would start" and rows["inkbot"]["channels"] == [DC]
    assert "nice -n 5 claude" in rows["inkbot"]["line"] and rows["inkbot"]["env"]
    assert fx.box.calls == [] or not fx.box.new_sessions()
    assert not fleet.LAUNCH_RECORDS.exists() and not fx.told and not fleet.REVIVE_REPORT.exists()
    # everything up: nothing to start
    fx.box.ps_[77] = (1, f"claude --resume {KYNK}")
    fx.box.ps_[78] = (1, f"claude --resume {OKR}")
    assert revive(capsys, "--plan")["summary"] == "nothing to start"


def test_a_launcher_record_with_no_persona_is_reported_not_started(fx, capsys):
    row = rows_by_name(revive(capsys))["ZestFX"]
    assert row["status"].startswith("down; not registered") and "--external" in row["register"]
    assert "zestfx" not in fx.box.envs
    fx.box.ps_[66] = (1, "-zsh")
    fx.box.panes_["%66"] = {"pid": 66, "session": "zestfx", "command": "zsh"}
    assert rows_by_name(revive(capsys))["ZestFX"]["status"].startswith("running under its launcher")


def test_register_external_makes_it_revivable(fx, capsys, monkeypatch):
    fleet.cmd_register(["64d92d74-0000-c532-9f48-299536895a6d", "ZestFX", "--cwd",
                        str(fx.code / "ZestFX"), "--external"])
    capsys.readouterr()
    reg = json.loads(fleet.PERSONAS.read_text())
    assert reg["64d92d74-0000-c532-9f48-299536895a6d"]["external"] is True
    rows = rows_by_name(revive(capsys))
    assert rows["ZestFX"]["status"] == "revived" and "zestfx" in fx.box.envs


def test_restart_brings_back_a_launcher_session_whose_pane_is_gone(fx, monkeypatch):
    monkeypatch.setattr(fleet, "_follow", lambda sid: [sid])
    monkeypatch.setattr(fleet, "_resolve", lambda ref: KYNK if ref == "inkbot" else ref)
    out = fleet._restart_session("inkbot")
    assert out["state"] == "started" and out["kind"] == "recorded" and out["tmux"] == "kynk"
    assert fx.box.envs["kynk"] and any("nice -n 5 claude" in t and f"--resume {KYNK}" in t
                                       for t in fx.box.typed())


# -- channels that do not come up -------------------------------------------------------------
def test_a_failed_channel_gets_one_reconnect_once_idle(fx, capsys):
    fx.box.comes_up = {"telegram"}  # discord fails at boot
    k = rows_by_name(revive(capsys))["inkbot"]
    assert [t[1] for t in fx.typed] == ["/mcp reconnect plugin:discord:discord"]
    assert fx.typed[0][0] == json.loads(fleet.PERSONAS.read_text())[KYNK]["pane"]
    assert k["channels"]["reconnect"] == {"discord": "typed"}
    assert k["channels"]["missing"] == [] and k["channels"]["up"] == ["discord"]
    assert k["channels_note"].startswith("All channels connected")


def test_a_reconnect_that_does_not_help_says_what_to_run(fx, capsys):
    fx.box.comes_up = {"telegram"}
    fx.reconnect_works = False
    k = rows_by_name(revive(capsys))["inkbot"]
    assert len(fx.typed) == 1 and k["channels"]["missing"] == ["discord"]
    assert "/mcp reconnect plugin:discord:discord" in k["channels_note"]
    text, pri = fx.told[0]
    assert pri == 2 and "Check channels" in text and "inkbot" in text


@pytest.mark.parametrize("state", ["not_ready", "stuck"])
def test_never_typed_over_text_or_a_menu(fx, capsys, state):
    fx.box.comes_up = set()
    fx.type_state = state
    k = rows_by_name(revive(capsys))["inkbot"]
    assert len([t for t in fx.typed if t[2] == KYNK]) == 1  # one try, then nothing more
    assert k["channels"]["reconnect"]["discord"].startswith("not typed")
    assert k["channels"]["missing"] == ["discord"]


def test_no_reconnect_while_busy_or_when_turned_off(fx, capsys, monkeypatch):
    fx.box.comes_up = set()
    fx.box.status = "busy"
    k = rows_by_name(revive(capsys))["inkbot"]
    assert fx.typed == [] and k["channels"]["reconnect"] == {"discord": "not typed (the session was not idle)"}
    fleet.PERSONAS.write_text(json.dumps({KYNK: {"name": "inkbot", "cwd": str(fx.code / "InkBot"),
                                                 "external": True}}))
    fx.box.panes_.clear()
    fx.box.agents_.clear()
    fx.box.ps_ = {}
    fx.box.status = "idle"
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"revive_reconnect_channels": False})
    k = rows_by_name(revive(capsys))["inkbot"]
    assert fx.typed == [] and "not tried" in k["channels"]["reconnect"]["discord"]


# -- the roll call ----------------------------------------------------------------------------
def test_roll_call_is_written_and_sent_to_the_operator(fx, capsys):
    revive(capsys)
    rep = json.loads(fleet.REVIVE_REPORT.read_text())
    assert {s["persona"] for s in rep["started"]} == {"inkbot", "okrbot"}
    k = next(s for s in rep["started"] if s["persona"] == "inkbot")
    assert k["resumed"] == KYNK and k["remote_control"] is True and k["channels"]["up"] == ["discord"]
    # ZestFX, a launcher record no persona matches, is logged once, not in the roll call (F-162)
    assert "inkbot" in rep["up"] and rep["not_up"] == []
    text, pri = fx.told[0]
    assert len(fx.told) == 1 and text == fleet.REVIVE_REPORT_TXT.read_text().strip()
    assert text.startswith("[revive roll call] redmac") and "started 2" in text
    assert "inkbot (resumed c0534d48; Remote Control yes; channels up: Discord)" in text
    assert "ZestFX" not in text and pri == 1


def test_a_start_that_failed_is_in_the_roll_call_as_not_up(fx, capsys, monkeypatch):
    real = fx.box.tmux

    def tmux(*a):
        if a[0] == "new-session" and "okr" in a:
            fx.box.calls.append(a)
            return 1, ""
        return real(*a)
    monkeypatch.setattr(fx.box, "tmux", tmux)
    revive(capsys)
    rep = json.loads(fleet.REVIVE_REPORT.read_text())
    assert [s["persona"] for s in rep["started"]] == ["inkbot"]
    assert {"persona": "okrbot", "why": "not started: tmux could not open a terminal"} in rep["not_up"]
    text, pri = fx.told[0]
    assert "started 1: inkbot" in text and "okrbot (not started: tmux could not open a terminal)" in text
    assert pri == 2


def test_no_roll_call_when_nothing_was_started(fx, capsys):
    fx.box.ps_[77] = (1, f"claude --resume {KYNK}")
    fx.box.ps_[78] = (1, f"claude --resume {OKR}")
    revive(capsys)
    assert fx.told == [] and not fleet.REVIVE_REPORT.exists()


def test_the_roll_call_lands_in_the_operator_inbox(tmp_path, monkeypatch):
    """The real _revive_tell_operator (the load alarm's path), with only the wake faked."""
    for name, path in {"INBOX_DIR": tmp_path / "inbox", "PERSONAS": tmp_path / "p.json",
                       "OPERATOR": tmp_path / "operator.json"}.items():
        monkeypatch.setattr(fleet, name, path)
    fleet.PERSONAS.write_text(json.dumps({OP: {"name": "operator", "pane": "%0"}}))
    monkeypatch.setattr(fleet, "_follow", lambda sid: [sid])
    woke = []
    monkeypatch.setattr(fleet, "_message_wake", lambda sid, sender, wake=None, driven="": woke.append(sid) or {"status": "woken"})
    monkeypatch.setattr(fleet, "_log_message", lambda row: None)
    out = fleet._revive_tell_operator("[revive roll call] x", 1)
    row = json.loads((fleet.INBOX_DIR / f"{OP}.jsonl").read_text())
    assert out == {"to": OP, "wake": "woken"} and woke == [OP]
    assert row["text"] == "[revive roll call] x" and row["from"].startswith("revive") and row["priority"] == 1


def test_a_second_revive_waits_for_the_first(fx, capsys):
    held = fleet._revive_lock()
    try:
        fleet.cmd_revive([])
        assert "another revive is running" in capsys.readouterr().out and not fx.box.new_sessions()
    finally:
        held.close()


def test_the_coerced_c_locale_is_replaced_for_children(monkeypatch):
    monkeypatch.delenv("LANG", raising=False)
    monkeypatch.delenv("LC_ALL", raising=False)
    monkeypatch.setenv("LC_CTYPE", "C.UTF-8")
    fleet._uncoerce_locale()
    import os
    assert os.environ["LANG"] == "en_US.UTF-8" and "LC_CTYPE" not in os.environ
    monkeypatch.setenv("LC_CTYPE", "en_GB.UTF-8")  # a choice someone made is left alone
    fleet._uncoerce_locale()
    assert os.environ["LC_CTYPE"] == "en_GB.UTF-8"


def test_the_launch_agents_set_lang():
    text = (Path(__file__).resolve().parents[1] / "install.sh").read_text()
    assert "<key>LANG</key><string>en_US.UTF-8</string>" in text


# -- review fixes (2026-12-05): the dangerous conditions ----------------------------------------
def test_a_reused_pane_id_never_gets_the_line_typed_in(fx, capsys):
    """After a reboot inkbot's recorded %5 is a shell in another session (not a so- one, so
    _persona_pane_alive is no help there): revive makes the launcher's own session instead."""
    fx.box.ps_[55] = (1, "-zsh")
    fx.box.panes_["%5"] = {"pid": 55, "session": "messages-app", "command": "zsh"}
    reg = json.loads(fleet.PERSONAS.read_text())
    reg[KYNK]["pane"] = "%5"
    fleet.PERSONAS.write_text(json.dumps(reg))
    k = rows_by_name(revive(capsys))["inkbot"]
    assert k["status"] == "revived" and k["pane"] != "%5"
    assert not [c for c in fx.box.calls if "%5" in c]
    assert "kynk" in fx.box.envs


def test_a_pane_this_pass_made_never_makes_another_persona_look_alive(fx, capsys, monkeypatch):
    """tmux numbers panes from the start again after a reboot: the pane revive makes for
    inkbot (%40 here) can carry okrbot's stale recorded id. Who is alive is judged before
    anything starts, so okrbot still comes back."""
    monkeypatch.setattr(fleet, "_persona_pane_alive", lambda e, reg=None: (e or {}).get("pane") in fx.box.panes_)
    reg = json.loads(fleet.PERSONAS.read_text())
    reg[OKR]["pane"] = "%40"
    fleet.PERSONAS.write_text(json.dumps(reg))
    rows = rows_by_name(revive(capsys))
    assert rows["inkbot"]["status"] == "revived" and rows["okrbot"]["status"] == "revived"
    assert {"kynk", "okr"} <= set(fx.box.envs)


def test_an_error_on_one_launcher_session_does_not_stop_the_others(fx, capsys, monkeypatch):
    real = fleet._revive_launcher_session

    def boom(sid, *a, **k):
        if sid == KYNK:
            raise KeyError("tmux")
        return real(sid, *a, **k)
    monkeypatch.setattr(fleet, "_revive_launcher_session", boom)
    rows = rows_by_name(revive(capsys))
    assert rows["inkbot"]["status"].startswith("revive hit an error") and rows["okrbot"]["status"] == "revived"


def test_the_same_roll_call_is_not_sent_again_soon(fx, capsys, monkeypatch):
    """A session that fails to start every 5 minutes must not message the operator every 5 minutes."""
    real = fx.box.tmux

    def tmux(*a):
        if a[0] == "new-session":
            fx.box.calls.append(a)
            return 1, ""
        return real(*a)
    monkeypatch.setattr(fx.box, "tmux", tmux)
    revive(capsys)
    revive(capsys)
    assert len(fx.told) == 1
    rep = json.loads(fleet.REVIVE_REPORT.read_text())
    rep["sent_ts"] -= fleet.REVIVE_REPEAT_S + 1  # hours later: said again
    fleet.REVIVE_REPORT.write_text(json.dumps(rep))
    st = json.loads(fleet.REVIVE_GUARD_STATE.read_text())  # and its backoff is over (F-160)
    for r in st["personas"].values():
        r["next_try"] = 0
    fleet.REVIVE_GUARD_STATE.write_text(json.dumps(st))
    revive(capsys)
    assert len(fx.told) == 2


def test_a_fleet_persona_resumed_by_hand_during_the_stagger_wait_is_not_started(fx, capsys, monkeypatch):
    """The 15 s stagger sits between the "is it running?" check and the start: it is checked again."""
    import subprocess
    demo = "77777777-0000-4000-8000-000000000000"
    reg = json.loads(fleet.PERSONAS.read_text())
    reg.pop(OKR)
    reg[demo] = {"name": "Demo", "cwd": str(fx.code / "Op")}
    fleet.PERSONAS.write_text(json.dumps(reg))
    monkeypatch.setattr(fleet.time, "sleep", lambda s: fx.box.ps_.__setitem__(70, (1, f"claude --resume {demo}")))
    real_run = subprocess.run

    def no_real_tmux(args, *a, **k):
        assert "tmux" not in str(args[0]), f"real tmux reached: {args}"
        return real_run(args, *a, **k)
    monkeypatch.setattr(subprocess, "run", no_real_tmux)
    rows = rows_by_name(revive(capsys))
    assert rows["inkbot"]["status"] == "revived"
    assert rows["Demo"]["status"].startswith("already running (process 70)")


class _Run:
    def __init__(self, out, rc=0):
        self.stdout, self.returncode = out, rc


def _launchctl(state, runs, plist):
    return (f"gui/501/x = {{\n\tpath = {plist}\n\tstate = {state}\n\n\truns = {runs}\n"
            "\tlast exit code = 0\n}\n")


@pytest.mark.parametrize("state,runs,at_load,tabs_age,want", [
    ("running", 1, True, None, "its login job is running"),
    ("not running", 0, True, None, "its login job has not run yet"),
    ("not running", 0, False, None, ""),     # never runs at login: nothing to wait for
    ("not running", 1, True, None, ""),      # ran and finished: revive takes over
    ("not running", 1, True, 30, "it opened its tabs moments ago"),
    ("not running", 1, True, 600, ""),
    (None, None, None, None, ""),            # not installed
])
def test_the_launchers_own_login_run_is_left_alone(tmp_path, monkeypatch, state, runs, at_load, tabs_age, want):
    import plistlib
    import subprocess
    plist = tmp_path / "job.plist"
    plist.write_bytes(plistlib.dumps({"Label": "x", "RunAtLoad": at_load} if at_load is not None else {"Label": "x"}))
    out = _Run(_launchctl(state, runs, plist)) if state else _Run("", 113)
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: out)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    tabs = tmp_path / "tabs"
    tabs.mkdir()
    if tabs_age is not None:
        f = tabs / "kynk.sh"
        f.write_text("x")
        os.utime(f, (fleet.time.time() - tabs_age,) * 2)
    monkeypatch.setattr(fleet, "LAUNCHER_TABS", tabs)
    assert fleet._launcher_login_run() == want
