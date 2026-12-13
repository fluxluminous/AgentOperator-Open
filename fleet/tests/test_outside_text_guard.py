"""The outside-text guard (design .agent/handoff/outside-text-permissions-design-2026-12-12.md,
steps 1 and 2). With the fleet setting off, every launch line is byte for byte what it was
before the guard existed (launch_lines_before_guard.json, captured from the code before this
change). With it on, an agent that reads outside text starts in Claude's auto mode with one
guard settings file. The hook asks only before the short list. Nothing here starts a session
or reads a real file under ~/.claude or ~/.agentoperator.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_outside_text_guard.py -q
"""
import json
import shlex
import sys
from pathlib import Path

import pytest

from test_secret_argv import fl  # noqa: F401  (fixture)
from guard_matrix import lines

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import guardhook  # noqa: E402
import restart as rs  # noqa: E402

GOLDEN = json.loads((HERE / "launch_lines_before_guard.json").read_text())


def setting(fl, monkeypatch, on):
    monkeypatch.setattr(fl, "_fleet_config", lambda: {"outside_text_guard": True} if on else {})


# ---- off: nothing changes

def test_with_the_setting_off_every_launch_is_byte_for_byte_as_before(fl, monkeypatch):  # noqa: F811
    setting(fl, monkeypatch, False)
    assert lines(fl, monkeypatch) == GOLDEN
    assert not fl.GUARD_SETTINGS.exists() and not fl.GUARD_SETTINGS_RC.exists()


@pytest.mark.parametrize("value", [None, False, "true", 1, "on"])
def test_only_a_real_true_turns_it_on(fl, monkeypatch, value):  # noqa: F811
    cfg = {} if value is None else {"outside_text_guard": value}
    monkeypatch.setattr(fl, "_fleet_config", lambda: cfg)
    assert lines(fl, monkeypatch) == GOLDEN


# ---- on: readers start in auto under the guard file

def test_with_it_on_readers_start_in_auto_with_the_guard_file(fl, monkeypatch):  # noqa: F811
    setting(fl, monkeypatch, True)
    out = lines(fl, monkeypatch)
    for key, line in out.items():
        entry_key = key.split("|")[0]
        argv = shlex.split(line)
        if entry_key in ("not_reader", "external"):
            assert line == GOLDEN[key], key  # not a reader, or not launched by the fleet: as before
            continue
        assert "--dangerously-skip-permissions" not in argv, key
        assert argv[argv.index("--permission-mode") + 1] == "auto", key
        assert argv.count("--settings") == 1, key  # never two settings files
        f = argv[argv.index("--settings") + 1]
        assert rs.permission_mode(line) == "auto"
        if key.endswith("|token|new") or key.endswith("|token|resume"):
            assert f.endswith("guard-settings-rc.json"), key  # Remote Control at start kept
        else:
            assert f.endswith("guard-settings.json") and "--remote-control" in argv, key
        # everything else on the line is unchanged
        before = GOLDEN[key].replace(" --settings <FLEET>/rc-on.json", "")
        for flag in (" --dangerously-skip-permissions", " --permission-mode plan", " --permission-mode auto",
                     " --permission-mode default", " --permission-mode manual",
                     " --permission-mode bypassPermissions"):
            before = before.replace(flag, "")
        now = line.replace(" --permission-mode auto", "").replace(f" --settings {f}", "")
        assert now == before, key


def test_the_guard_file_holds_only_claudes_own_keys(fl, monkeypatch):  # noqa: F811
    setting(fl, monkeypatch, True)
    fl._claude_launch("Reader", "/opt/bin/claude", entry={"name": "Reader"})
    s = json.loads(fl.GUARD_SETTINGS.read_text())
    assert set(s) == {"permissions", "hooks"}
    assert s["permissions"]["disableBypassPermissionsMode"] == "disable"
    assert all(r.startswith("Edit(~/") for r in s["permissions"]["deny"])
    assert "Edit(~/.claude/settings.json)" in s["permissions"]["deny"]
    assert "Edit(~/.agentoperator/fleet/**)" in s["permissions"]["deny"]
    (group,) = s["hooks"]["PreToolUse"]
    assert group["matcher"] == "Bash|Edit|Write|NotebookEdit"
    cmd = group["hooks"][0]["command"]
    assert group["hooks"][0]["type"] == "command" and "guardhook.py" in cmd and "python3 -I -S" in cmd
    rc = json.loads(fl.GUARD_SETTINGS_RC.read_text()) if fl.GUARD_SETTINGS_RC.exists() else \
        fl._guard_settings(remote_control=True)
    assert rc["remoteControlAtStartup"] is True and rc["permissions"] == s["permissions"]


def test_a_cli_without_auto_falls_back_to_asking_never_bypass(fl, monkeypatch):  # noqa: F811
    setting(fl, monkeypatch, True)
    monkeypatch.setattr(fl, "_permission_modes", lambda binary="": ["acceptEdits", "bypassPermissions", "default", "plan"])
    assert fl._launch_mode({"name": "R", "permission_mode": "bypassPermissions"}) == "default"
    monkeypatch.setattr(fl, "_permission_modes", lambda binary="": [])
    assert fl._launch_mode({"name": "R"}) == "auto"


def test_restart_brings_a_guarded_agent_back_in_auto(fl, monkeypatch):  # noqa: F811
    """A reader running in bypass today comes back in auto, not refused as a mode change."""
    monkeypatch.setattr(fl, "_permission_modes",
                        lambda binary="": ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"])
    monkeypatch.setattr(fl, "_launch_auth", lambda *a, **k: {"prefix": "", "auth": "login"})
    monkeypatch.setattr(fl, "_has_user_title", lambda sid: False)
    monkeypatch.setattr(fl, "_mac_permission_mode", lambda: "")
    entry = {"name": "Reader", "skip_permissions": True}
    out = {"name": "Reader", "tmux": "so-Reader"}
    rec = {"so-Reader": {"session_id": "s1", "name": "Reader", "permission": "bypassPermissions"}}
    setting(fl, monkeypatch, False)
    p = rs._persona_plan(dict(out), "s1", entry, rec, None, [], fl._persona_resume_line)
    assert p["can"] and p["permission"] == "bypassPermissions" and "--dangerously-skip-permissions" in p["line"]
    setting(fl, monkeypatch, True)
    p = rs._persona_plan(dict(out), "s1", entry, rec, None, [], fl._persona_resume_line)
    assert p["can"] and p["permission"] == "auto" and "--permission-mode auto" in p["line"]
    assert "guard-settings.json" in p["line"]
    p = rs._persona_plan(dict(out), "s1", dict(entry, outside_text=False), rec, None, [], fl._persona_resume_line)
    assert p["can"] and p["permission"] == "bypassPermissions"


def test_the_cli_turns_it_on_and_off_and_lists_agents(fl, monkeypatch, tmp_path, capsys):  # noqa: F811
    cfg = tmp_path / "config.json"
    cfg.write_text(json.dumps({"permission_mode": "bypassPermissions"}))
    monkeypatch.setattr(fl, "FLEET_CONFIG", cfg)
    monkeypatch.setattr(fl, "_this_machine", lambda: "redmac")
    fl.PERSONAS.write_text(json.dumps({"a": {"name": "Reader"}, "b": {"name": "Quiet", "outside_text": False},
                                       "c": {"name": "Ext", "external": True}}))
    fl.cmd_outside_text_guard([])
    info = json.loads(capsys.readouterr().out)
    assert info["on"] is False and [a["name"] for a in info["agents"]] == ["Reader", "Quiet"]
    assert not any(a["guarded_at_next_start"] for a in info["agents"])
    fl.cmd_outside_text_guard(["on"])
    info = json.loads(capsys.readouterr().out)
    assert info["on"] and {a["name"]: a["guarded_at_next_start"] for a in info["agents"]} == {"Reader": True, "Quiet": False}
    assert json.loads(cfg.read_text()) == {"permission_mode": "bypassPermissions", "outside_text_guard": True}
    fl.cmd_outside_text_guard(["off"])
    capsys.readouterr()
    assert json.loads(cfg.read_text()) == {"permission_mode": "bypassPermissions"}


# ---- the hook

ASKS = {
    "ssh bluemac uptime": "remote",
    "cd ~/x && ssh -o BatchMode=yes greenmac 'tmux ls'": "remote",
    "/usr/bin/ssh host": "remote",
    "nice -n 19 scp a.txt goldmac:/tmp/": "remote",
    "timeout 10 ssh bluemac true": "remote",
    "env FOO=1 ssh bluemac": "remote",
    "for h in a b; do ssh $h uptime; done": "remote",
    "echo $(ssh bluemac hostname)": "remote",
    "bash -c 'ssh bluemac ls'": "remote",
    "printf 'a\\nb' | xargs -I{} ssh {} uptime": "remote",
    "rsync -av ./dist/ bluemac:/srv/dist/": "remote",
    "rsync -a user@host:/x ./y": "remote",
    "sftp bluemac": "remote",
    "security find-generic-password -s foo -w": "secret",
    "security dump-keychain": "secret",
    "secureShare get API_KEY > /tmp/k": "secret",
    "eval \"$(secureShare env TOKEN MY_TOKEN)\"": "secret",
    "fleet-helper acquire --who DeskBot": "screen",
    "~/.local/bin/fleet-helper click 10 20": "screen",
    "fleet-helper key cmd+shift+a": "screen",
    "osascript -e 'tell app \"Messages\" to quit'": "osascript",
    "cd /tmp; osascript send.scpt": "osascript",
}
RUNS = [
    "git push origin main", "git -C /x push", "ls -la ~/.ssh", "grep -r ssh fleet/",
    "python3 fleet/fleet.py loops", "rsync -a ./a/ ./b/", "security list-keychains",
    "secureShare list", "fleet-helper screenshot --out /tmp/s.png", "fleet-helper windows",
    "fleet-helper release --who X", "scripts/deploy_all.sh", "echo done",
    "GIT_SSH_COMMAND='ssh -i k' git fetch", "npm test", "",
]


@pytest.mark.parametrize("cmd,kind", sorted(ASKS.items()))
def test_hook_asks_before_the_short_list(cmd, kind, tmp_path):
    assert guardhook.classify(cmd) == kind
    out = guardhook.decide({"tool_name": "Bash", "tool_input": {"command": cmd}, "session_id": "s", "cwd": "/x"},
                           str(tmp_path / "none.json"))
    hso = out["hookSpecificOutput"]
    assert hso == {"hookEventName": "PreToolUse", "permissionDecision": "ask",
                   "permissionDecisionReason": guardhook.REASONS[kind]}
    for word in ("Terminal", "tmux", "hook", "bypass", "PreToolUse"):
        assert word not in hso["permissionDecisionReason"]


@pytest.mark.parametrize("cmd", RUNS)
def test_hook_lets_everything_else_run(cmd, tmp_path):
    assert guardhook.classify(cmd) == ""
    assert guardhook.decide({"tool_name": "Bash", "tool_input": {"command": cmd}}, str(tmp_path / "n.json")) == {}


def test_an_agents_own_allowed_script_is_not_asked(tmp_path):
    reg = tmp_path / "personas.json"
    reg.write_text(json.dumps({"sid-c": {"name": "DeskBot", "cwd": "/c",
                                         "guard_allow": ["osascript /c/send.scpt", "ssh bluemac fleet.py"]},
                               "sid-o": {"name": "Other", "cwd": "/o"}}))
    ev = lambda sid, cwd, cmd: {"tool_name": "Bash", "session_id": sid, "cwd": cwd, "tool_input": {"command": cmd}}  # noqa: E731
    assert guardhook.decide(ev("sid-c", "/c", "osascript /c/send.scpt 'hi'"), str(reg)) == {}
    assert guardhook.decide(ev("", "/c", "nice -n 5 osascript /c/send.scpt"), str(reg)) == {}  # found by folder
    assert guardhook.decide(ev("sid-c", "/c", "ssh bluemac fleet.py loops"), str(reg)) == {}
    # one allowed part does not cover another risky part
    assert guardhook.decide(ev("sid-c", "/c", "osascript /c/send.scpt && ssh greenmac ls"), str(reg))
    assert guardhook.decide(ev("sid-c", "/c", "osascript /tmp/other.scpt"), str(reg))
    assert guardhook.decide(ev("sid-o", "/o", "osascript /c/send.scpt"), str(reg))  # not its allow


def test_hook_denies_another_projects_env_file_only(monkeypatch, tmp_path):
    monkeypatch.setattr(guardhook, "PERSONAS", str(tmp_path / "personas.json"))
    ev = lambda path: {"tool_name": "Write", "cwd": "/Users/x/code/mine", "tool_input": {"file_path": path}}  # noqa: E731
    d = guardhook.decide(ev("/Users/x/code/theirs/.env"))
    assert d["hookSpecificOutput"]["permissionDecision"] == "deny"
    assert guardhook.decide(ev("/Users/x/code/mine/.env.local")) == {}
    assert guardhook.decide(ev("/Users/x/code/theirs/notes.md")) == {}
    assert guardhook.decide({"tool_name": "Read", "tool_input": {"file_path": "/a/.env"}}) == {}


def test_hook_never_crashes_a_tool_call(monkeypatch, capsys, tmp_path):
    import io
    monkeypatch.setattr(guardhook, "PERSONAS", str(tmp_path / "personas.json"))
    monkeypatch.setattr(guardhook, "LOG", str(tmp_path / "guard-log.jsonl"))  # never the real log
    for mode in ([], ["post"], ["denied"]):
        for raw in ("", "not json", "[]", '{"tool_name": "Bash", "tool_input": "x"}'):
            monkeypatch.setattr(sys, "stdin", io.StringIO(raw))
            assert guardhook.main(mode) == 0
    assert capsys.readouterr().out == ""
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps({"tool_name": "Bash", "tool_input": {"command": "ssh x"}})))
    assert guardhook.main([]) == 0
    assert json.loads(capsys.readouterr().out)["hookSpecificOutput"]["permissionDecision"] == "ask"
