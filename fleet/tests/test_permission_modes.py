"""Permission mode for a new agent: the list is the Claude CLI's own, the default is
"the same as the last agent", the launcher passes the chosen mode and refuses one this
Mac's CLI does not have. Nothing here starts a session: subprocess is faked (the `fl`
fixture) and no real file under ~/.agentoperator or ~/.claude is read or written.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests -q
"""
import json
import subprocess

import pytest

from test_secret_argv import fl  # noqa: F401  (fixture)

HELP_NEW = '''  --model <model>                       Model for the current session.
  --permission-mode <mode>              Permission mode to use for the session
                                        (choices: "acceptEdits", "auto",
                                        "bypassPermissions", "manual",
                                        "dontAsk", "plan")
  --permission-prompts <target>         Who answers permission prompts with
                                        --print: "host" (the SDK host or
                                        --permission-prompt-tool) or "none"
                                        (choices: "host", "none", default:
                                        "host")
'''
HELP_OLD = ('  --permission-mode <mode>  Permission mode to use for the session (choices: '
            '"acceptEdits", "bypassPermissions", "default", "plan")\n')
NEW = ["acceptEdits", "auto", "bypassPermissions", "manual", "dontAsk", "plan"]


@pytest.fixture()
def modes(fl, monkeypatch):  # noqa: F811
    """This Mac's CLI lists the 2.1.3xx modes; no claude --help is run."""
    monkeypatch.setattr(fl, "_permission_modes", lambda binary="": list(NEW))
    monkeypatch.setattr(fl, "_wait_session_start", lambda *a, **k: "sid-new")
    monkeypatch.setattr(fl, "_this_machine", lambda: "studiomac")
    return fl


def launch_of(fl):  # noqa: F811
    return next(c["argv"][-1] for c in fl._rec.calls if "new-session" in c["argv"])


# ---- the list comes from the CLI

def test_modes_are_parsed_from_the_cli_help(fl):  # noqa: F811
    assert fl._parse_permission_modes(HELP_NEW) == NEW  # and not "host"/"none" from the next flag
    assert fl._parse_permission_modes(HELP_OLD) == ["acceptEdits", "bypassPermissions", "default", "plan"]
    for junk in ("", None, "no such flag here", "--permission-mode <mode> something else"):
        assert fl._parse_permission_modes(junk) == []


def test_the_list_is_read_once_per_cli_build(fl, monkeypatch, tmp_path):  # noqa: F811
    binary = tmp_path / "claude"
    binary.write_text("#!/bin/sh\n")
    calls = []

    def run(args, **kw):
        calls.append(list(args))
        return subprocess.CompletedProcess(args, 0, stdout=HELP_NEW, stderr="")
    monkeypatch.setattr(subprocess, "run", run)
    assert fl._permission_modes(str(binary)) == NEW
    assert fl._permission_modes(str(binary)) == NEW
    assert calls == [[str(binary), "--help"]]  # the second answer came from the cache
    binary.write_text("#!/bin/sh\n# a newer build\n")  # an updated CLI is read again
    monkeypatch.setattr(subprocess, "run", lambda a, **k: subprocess.CompletedProcess(a, 0, stdout=HELP_OLD, stderr=""))
    assert fl._permission_modes(str(binary)) == ["acceptEdits", "bypassPermissions", "default", "plan"]


def test_no_cli_or_unreadable_help_offers_nothing(fl, monkeypatch):  # noqa: F811
    assert fl._permission_modes("/opt/bin/claude") == []  # the fake run prints no help
    monkeypatch.setattr(fl, "_find_bin", lambda name: "")
    assert fl._permission_modes() == []
    info = fl._permission_modes_info()
    assert info["modes"] == [] and info["default"] == "" and info["suggested"]["mode"] == ""


# ---- the default: the same as the last one

def test_launcher_default_is_claudes_own_default_else_asking(modes):
    assert modes._launcher_default_mode() == "manual"
    modes.CLAUDE_SETTINGS.write_text(json.dumps({"permissions": {"defaultMode": "acceptEdits"}}))
    assert modes._launcher_default_mode() == "acceptEdits"
    modes.CLAUDE_SETTINGS.write_text(json.dumps({"permissions": {"defaultMode": "default"}}))
    assert modes._launcher_default_mode() == "manual"  # the same mode under this CLI's name
    modes.CLAUDE_SETTINGS.write_text(json.dumps({"permissions": {"defaultMode": "yolo"}}))
    assert modes._launcher_default_mode() == "manual"
    modes.CLAUDE_SETTINGS.write_text("not json")
    assert modes._launcher_default_mode() == "manual"
    assert modes._launcher_default_mode(["acceptEdits", "default"]) == "default"  # an older CLI


def test_suggestion_order_last_created_then_last_started_then_default(modes):
    fl = modes  # noqa: F811
    assert fl._suggested_permission_mode() == {"mode": "manual", "source": "launcher_default"}
    # 2. the fleet session started most recently, when its mode is on record
    fl._save_personas({
        "s-old": {"name": "Old", "started": 100, "permission_mode": "plan"},
        "s-new": {"name": "Newer", "started": 300, "permission_mode": "acceptEdits"},
        "s-legacy": {"name": "Bot", "launch": {"at": 200}, "skip_permissions": True},
        "s-ext": {"name": "Ext", "external": True, "started": 900, "permission_mode": "plan"},
        "codex-x": {"name": "x-codex", "harness": "codex", "started": 950},
    })
    got = fl._suggested_permission_mode()
    assert (got["mode"], got["source"], got["name"]) == ("acceptEdits", "last_started", "Newer")
    # an older entry (before modes were kept) is dated by its launch and read by its old key
    fl._edit_personas(lambda r: r["s-legacy"]["launch"].update(at=400))
    got = fl._suggested_permission_mode()
    assert (got["mode"], got["name"]) == ("bypassPermissions", "Bot")
    # the most recent start has no mode on record: fleet does not know, so the default
    fl._edit_personas(lambda r: r.__setitem__("s-plain", {"name": "Plain", "started": 500}))
    assert fl._suggested_permission_mode()["source"] == "launcher_default"
    # 1. the last agent made through the New agent flow wins over both
    fl._record_created_mode("Shelves", "dontAsk", "workmac", "app")
    got = fl._suggested_permission_mode()
    assert (got["mode"], got["source"], got["name"], got["machine"]) == ("dontAsk", "last_created", "Shelves", "workmac")
    # ... unless this Mac's CLI does not have that mode
    fl._record_created_mode("Shelves", "futureMode", "workmac", "app")
    assert fl._suggested_permission_mode()["source"] == "launcher_default"
    fl._record_created_mode("Shelves", "default", "workmac", "app")  # made on a Mac with the older name
    assert fl._suggested_permission_mode()["mode"] == "manual"
    fl._record_created_mode("Shelves", "", "workmac", "app")  # no mode: nothing recorded
    assert json.loads(fl.NEWAGENT_LAST.read_text())["mode"] == "default"


def test_permission_modes_command_prints_the_three_things(modes, capsys):
    modes.cmd_permission_modes([])
    out = json.loads(capsys.readouterr().out)
    assert out == {"machine": "studiomac", "modes": NEW, "default": "manual",
                   "suggested": {"mode": "manual", "source": "launcher_default"}}
    assert modes._rec.calls == []  # read only: nothing was run


# ---- the launcher passes the mode through, and refuses what the CLI does not have

@pytest.mark.parametrize("mode,flag", [
    ("manual", " --permission-mode manual"), ("acceptEdits", " --permission-mode acceptEdits"),
    ("plan", " --permission-mode plan"), ("auto", " --permission-mode auto"),
    ("dontAsk", " --permission-mode dontAsk"), ("bypassPermissions", " --dangerously-skip-permissions")])
def test_create_starts_claude_in_the_chosen_mode(modes, tmp_path, capsys, mode, flag):
    modes.cmd_create(["probe", str(tmp_path), "", "--permission-mode", mode])
    out = json.loads(capsys.readouterr().out)
    assert out["created"] == "probe" and out["permission_mode"] == mode
    launch = launch_of(modes)
    assert flag in launch and launch.count("permission") == 1
    (entry,) = json.loads(modes.PERSONAS.read_text()).values()
    assert entry["permission_mode"] == mode and isinstance(entry["started"], int)
    assert entry.get("skip_permissions", False) is (mode == "bypassPermissions")
    # kept with the persona: a revive (and a restart) starts it the same way
    again, _ = modes._claude_launch("probe", "/opt/bin/claude", resume="sid-new", entry=entry)
    assert flag in again
    modes._rec.assert_clean()


def test_create_with_no_choice_passes_no_mode_flag(modes, tmp_path):
    res = modes._create_persona("probe", str(tmp_path), "")
    assert res["created"] == "probe" and "permission_mode" not in res
    assert "permission" not in launch_of(modes)
    (entry,) = json.loads(modes.PERSONAS.read_text()).values()
    assert "permission_mode" not in entry and "skip_permissions" not in entry


@pytest.mark.parametrize("bad", ["yolo", "default", "Manual", "manual --dangerously-skip-permissions",
                                 "plan; rm -rf ~", "--dangerously-skip-permissions"])
def test_a_mode_the_cli_does_not_have_is_refused_before_anything_starts(modes, tmp_path, bad):
    res = modes._create_persona("probe", str(tmp_path), "", permission_mode=bad)
    assert "unknown permission mode" in res["error"] and "manual" in res["error"]
    assert modes._rec.calls == [] and not modes.PERSONAS.exists()


def test_a_mode_is_refused_when_the_list_cannot_be_read_and_for_codex(fl, monkeypatch, tmp_path):  # noqa: F811
    monkeypatch.setattr(fl, "_permission_modes", lambda binary="": [])
    res = fl._create_persona("probe", str(tmp_path), "", permission_mode="manual")
    assert "unknown permission mode" in res["error"]
    monkeypatch.setattr(fl, "_permission_modes", lambda binary="": list(NEW))
    res = fl._create_persona("probe", str(tmp_path), "", harness="codex", permission_mode="manual")
    assert "claude agent" in res["error"]
    assert not any("new-session" in c["argv"] for c in fl._rec.calls)


def test_a_renamed_mode_still_launches_on_revive(modes, monkeypatch):
    entry = {"name": "probe", "permission_mode": "default"}  # created before the CLI renamed it
    launch, _ = modes._claude_launch("probe", "/opt/bin/claude", resume="sid", entry=entry)
    assert " --permission-mode manual" in launch
    gone, _ = modes._claude_launch("probe", "/opt/bin/claude", resume="sid",
                                   entry={"name": "probe", "permission_mode": "retiredMode"})
    assert "permission" not in gone  # left off rather than stop the launch
    monkeypatch.setattr(modes, "_permission_modes", lambda binary="": [])  # list unreadable: as recorded
    kept, _ = modes._claude_launch("probe", "/opt/bin/claude", resume="sid", entry=entry)
    assert " --permission-mode default" in kept


def test_launch_line_dry_run_shows_the_mode_and_starts_nothing(modes, capsys):
    modes.cmd_launch_line(["ZZDry", "/tmp", "--permission-mode", "acceptEdits"])
    out = json.loads(capsys.readouterr().out)
    assert out["dry_run"] is True and " --permission-mode acceptEdits" in out["launch"]
    assert not any("new-session" in c["argv"] for c in modes._rec.calls)
    with pytest.raises(SystemExit):
        modes.cmd_launch_line(["ZZDry", "/tmp", "--permission-mode", "yolo"])


# ---- the create_persona tool: the same argument, the same default, the approval names the mode

@pytest.fixture()
def tool(modes, monkeypatch):
    asked, made = [], []

    def ask(question, *a, **k):
        asked.append(question)
        return {"outcome": tool.outcome, "machine": "studiomac", "timeout": 300, "detail": ""}

    def create(name, cwd, prompt="", **k):
        made.append({"name": name, **k})
        return {"created": name, "session_id": "sid-1", **({"permission_mode": k["permission_mode"]} if k.get("permission_mode") else {})}
    monkeypatch.setattr(modes, "_ask_approval", ask)
    monkeypatch.setattr(modes, "_create_persona", create)
    hosts = {"workmac": {"ssh": "workmac@workmac"}}

    def tool(**kw):
        entry_of = lambda m: (hosts.get(m), None) if not m or m in hosts else (None, {"error": "unknown machine"})  # noqa: E731
        args = {"name": "Shelves", "cwd": "/x", "prompt": "", "sender": "operator", "machine": "", "permission_mode": ""}
        return modes._mcp_create_persona(remote_entry=entry_of, **{**args, **kw})
    tool.outcome, tool.asked, tool.made, tool.fl = "allow", asked, made, modes
    return tool


def test_tool_defaults_to_the_last_agents_mode_and_says_it_in_the_approval(tool):
    out = tool()
    assert out["permission_mode"] == "manual" and tool.made[-1]["permission_mode"] == "manual"
    assert "asking before risky actions (permission mode manual)" in tool.asked[-1]
    # the tool's own create is now "the last agent": the next one follows a chosen mode
    out = tool(name="Two", permission_mode="bypassPermissions")
    assert tool.made[-1]["permission_mode"] == "bypassPermissions"
    assert "WORKING WITHOUT ASKING (permission mode bypassPermissions)" in tool.asked[-1]
    rec = json.loads(tool.fl.NEWAGENT_LAST.read_text())
    assert (rec["mode"], rec["name"], rec["via"]) == ("bypassPermissions", "Two", "agent:operator")
    tool(name="Three")
    assert tool.made[-1]["permission_mode"] == "bypassPermissions"
    assert "permission mode bypassPermissions" in tool.asked[-1]  # the owner is told before the owner allows it


def test_tool_refuses_an_unknown_mode_without_asking(tool):
    out = tool(permission_mode="yolo")
    assert "unknown permission mode" in out["error"] and "acceptEdits" in out["error"]
    assert tool.asked == [] and tool.made == []


def test_tool_records_nothing_when_he_does_not_allow_it(tool):
    tool.outcome = "deny"
    out = tool(permission_mode="bypassPermissions")
    assert out["outcome"] == "deny" and tool.made == [] and not tool.fl.NEWAGENT_LAST.exists()


def test_tool_on_another_mac_uses_that_macs_list(tool, monkeypatch):
    sent = []
    there = {"machine": "workmac", "modes": ["acceptEdits", "default", "plan"], "default": "default",
             "suggested": {"mode": "plan", "source": "last_started", "name": "B", "at": 5}}

    def remote(entry, args, timeout=30):
        sent.append(list(args))
        return there if args[0] == "permission-modes" else {"created": args[1], "session_id": "sid-r"}
    monkeypatch.setattr(tool.fl, "_remote", remote)
    tool(machine="workmac")
    assert sent[-1] == ["create", "Shelves", "/x", "", "--permission-mode", "plan"]  # that Mac's last
    out = tool(machine="workmac", permission_mode="auto")  # this Mac has it, that Mac does not
    assert "unknown permission mode" in out["error"] and "workmac" in out["error"]
    # this Mac's record of the flow wins over that Mac's most recent start, in that Mac's spelling
    tool.fl._record_created_mode("Mine", "manual", "studiomac", "app")
    tool(machine="workmac", name="Next")
    assert sent[-1] == ["create", "Next", "/x", "", "--permission-mode", "default"]
    # a Mac whose fleet cannot list modes yet: no flag, and a chosen mode is refused
    there = {"error": "non-JSON reply: usage"}
    monkeypatch.setattr(tool.fl, "_remote", lambda e, a, timeout=30: sent.append(list(a)) or (
        there if a[0] == "permission-modes" else {"created": a[1], "session_id": "sid-r"}))
    tool(machine="workmac", name="Plain")
    assert sent[-1] == ["create", "Plain", "/x", ""]
    assert "could not list" in tool(machine="workmac", permission_mode="plan")["error"]


def test_the_mcp_tool_takes_the_mode(monkeypatch):
    pytest.importorskip("mcp.server.fastmcp")
    import fleet
    monkeypatch.delenv("FLEET_MCP_ONLY", raising=False)
    tools = {t.name: t for t in fleet.build_mcp()._tool_manager.list_tools()}
    props = tools["create_persona"].parameters["properties"]
    assert props["permission_mode"]["default"] == "" and "permission_mode" not in tools["create_persona"].parameters.get("required", [])
    assert "same as the last agent" in tools["create_persona"].description
