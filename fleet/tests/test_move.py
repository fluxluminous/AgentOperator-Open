"""move.py: the pure parts of moving a session to another Mac (path re-encoding, launch line
mapping, text scans, refusal rules, plan building, the two known start-up dialogs). Nothing
here reaches another Mac."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import move as M  # noqa: E402

SID = "11111111-2222-3333-4444-555555555555"


# ------------------------------------------------------------------ paths
def test_encode_project_matches_claude():
    assert M.encode_project("/Users/sam/code/Sketch-to-CNC") == "-Users-sam-code-Sketch-to-CNC"
    assert M.encode_project("/Users/alex/code/ProChat/") == "-Users-alex-code-ProChat"
    # seen live: a dot and a slash both become "-", so "501/-Users" is "501--Users"
    assert M.encode_project("/private/tmp/claude-501/-Users-x/a.b") == "-private-tmp-claude-501--Users-x-a-b"


def test_encode_project_refuses_long_paths():
    assert M.encode_project("/a" * 150) is None
    assert M.encode_project("") is None


def test_map_home():
    assert M.map_home("/Users/sam/code/X", "/Users/sam", "/Users/alex") == "/Users/alex/code/X"
    assert M.map_home("/Users/sam", "/Users/sam", "/Users/alex") == "/Users/alex"
    assert M.map_home("/Users/sample/code", "/Users/sam", "/Users/alex") is None
    assert M.map_home("/opt/x", "/Users/sam", "/Users/alex") is None


def test_map_line_and_path_dirs():
    line = ("PATH=$HOME/Applications/bots-bin:/Applications/CamCad/CamCad.app/Contents/MacOS:$PATH "
            "claude --remote-control V --settings /Users/sam/.agentoperator/fleet/rc-on.json -c")
    out = M.map_line(line, "/Users/sam", "/Users/alex")
    assert "/Users/alex/.agentoperator/fleet/rc-on.json" in out and "redmac" not in out
    assert M.path_dirs(line) == ["$HOME/Applications/bots-bin", "/Applications/CamCad/CamCad.app/Contents/MacOS"]
    assert M.path_dirs("claude -c") == []


def test_scan_text():
    t = ("cd /Users/sam/code/x && secureShare get FABCO_TOKEN; eval $(secureShare env OPENAI_KEY K)\n"
         "url: https://redmac.tail-example.ts.net:8445")
    r = M.scan_text(t, "/Users/sam", "redmac")
    assert r == {"home": True, "tailnet": True, "secrets": ["FABCO_TOKEN", "OPENAI_KEY"]}
    assert M.scan_text("bluemac.tail-example.ts.net", "/Users/sam", "redmac")["tailnet"] is False


def test_scan_folder_finds_signing_venv_and_mcp(tmp_path):
    (tmp_path / "ios" / "App.xcodeproj").mkdir(parents=True)
    (tmp_path / "ios" / "App.xcodeproj" / "project.pbxproj").write_text("DEVELOPMENT_TEAM = ABC;")
    (tmp_path / ".venv").mkdir()
    (tmp_path / ".venv" / "pyvenv.cfg").write_text("home = /Users/sam/x")
    (tmp_path / "node_modules" / "a").mkdir(parents=True)
    (tmp_path / "node_modules" / "a" / "x.json").write_text("/Users/sam/")  # skipped
    (tmp_path / ".mcp.json").write_text(json.dumps({"mcpServers": {"v": {"command": "node"}}}))
    (tmp_path / "run.sh").write_text("secureShare get TOK")
    r = M.scan_folder(str(tmp_path), "/Users/sam", "redmac")
    assert r["ios_signing"] == ["ios/App.xcodeproj"] and r["venv"] and r["mcp"] == {"v": "node"}
    assert r["secrets"] == ["TOK"] and r["home_paths"] == []


def test_outside_worktrees_and_launchd(tmp_path):
    folder = tmp_path / "Repo"
    (folder / ".git" / "worktrees" / "a").mkdir(parents=True)
    (folder / ".git" / "worktrees" / "a" / "gitdir").write_text(str(tmp_path / "repo-wt") + "/.git\n")
    (folder / ".git" / "worktrees" / "b").mkdir()
    (folder / ".git" / "worktrees" / "b" / "gitdir").write_text(str(folder / ".worktrees" / "b") + "/.git\n")
    assert M.outside_worktrees(str(folder)) == [str(tmp_path / "repo-wt")]
    la = tmp_path / "LA"
    la.mkdir()
    (la / "com.x.relay.plist").write_text(f"<string>{folder}/relay/server.js</string>")
    (la / "com.y.plist").write_text("<string>/elsewhere</string>")
    (la / "com.z.plist").write_text(f"<string>{folder}</string>")
    assert M.launchd_refs(str(folder), la) == ["com.x.relay", "com.z"]


def test_transcript_signals(tmp_path):
    home = "/Users/sam"
    rows = [{"type": "session-owner", "organizationUuid": "529f75be-0000"},
            {"message": {"content": [{"type": "tool_use", "name": "Write",
                                      "input": {"file_path": "/Users/sam/code/Other/a.txt"}}]}},
            {"message": {"content": [{"type": "tool_use", "name": "Edit",
                                      "input": {"file_path": "/Users/sam/code/Me/b.txt"}}]}},
            {"message": {"content": [{"type": "tool_use", "id": "toolu_1", "name": "mcp__claude-in-chrome__navigate"}]}}]
    p = tmp_path / "t.jsonl"
    p.write_text("\n".join(json.dumps(r, separators=(",", ":")) for r in rows))
    s = M.transcript_signals(str(p), "/Users/sam/code/Me", home)
    assert s == {"chrome": True, "written_outside": ["/Users/sam/code/Other"], "owner_org": "529f75be-0000"}
    # a tool list naming Chrome tools is not a use of them
    p.write_text(json.dumps({"attachment": "mcp__claude-in-chrome__navigate"}))
    assert M.transcript_signals(str(p), "/Users/sam/code/Me", home)["chrome"] is False
    assert M.uses_chrome(str(tmp_path)) is False
    (tmp_path / "s" / "subagents").mkdir(parents=True)
    (tmp_path / "s" / "subagents" / "a.jsonl").write_text(
        '{"type":"tool_use","id":"toolu_9","name":"mcp__claude-in-chrome__computer"}')
    assert M.uses_chrome(str(tmp_path)) is True


# ------------------------------------------------------------------ refusal rules
def test_quiesce_refusal():
    ok = {"running": True, "prompt": "empty", "busy": False, "held": ""}
    assert M.quiesce_refusal(ok) == ""
    assert M.quiesce_refusal({"running": False}) == ""
    assert "unsent text" in M.quiesce_refusal({**ok, "prompt": "typed"})
    assert "menu" in M.quiesce_refusal({**ok, "prompt": "none"})
    assert "middle of a turn" in M.quiesce_refusal({**ok, "busy": True})
    assert "could not check" in M.quiesce_refusal({**ok, "busy": None})
    held = {**ok, "held": "a background shell is running"}
    assert "--stop-background" in M.quiesce_refusal(held)
    assert M.quiesce_refusal(held, stop_background=True) == ""


# ------------------------------------------------------------------ plan
def _src(**kw):
    s = {"sid": SID, "name": "Demo", "machine": "redmac", "home": "/Users/sam",
         "cwd": "/Users/sam/code/Demo", "dst_cwd": "/Users/alex/code/Demo",
         "project": "-Users-sam-code-Demo", "dst_project": "-Users-alex-code-Demo",
         "kind": "persona", "permission": "bypassPermissions", "has_conversation": True,
         "size_kb": 1024, "files": 10, "state": {"running": True, "prompt": "empty", "busy": False, "held": ""}}
    s.update(kw)
    return s


def _dst(**kw):
    d = {"host": "bluemac", "cwd": "/Users/alex/code/Demo", "folder_exists": False, "folder_ours": False,
         "conversation_exists": False, "name_taken": False, "tmux_up": True, "claude": True,
         "free_kb": 10 ** 9, "path_missing": [], "mcp_missing": []}
    d.update(kw)
    return d


def codes(plan):
    return sorted(b["code"] for b in plan["blockers"])


def test_plan_clean():
    p = M.build_plan(_src(), _dst())
    assert p["can"] and p["blockers"] == [] and len(p["steps"]) == 9
    assert p["to_cwd"] == "/Users/alex/code/Demo"


def test_plan_never_overwrites_a_target_folder():
    assert codes(M.build_plan(_src(), _dst(folder_exists=True))) == ["target_folder"]
    # our own stale copy (a move back) is fine
    assert M.build_plan(_src(), _dst(folder_exists=True, folder_ours=True))["can"]
    assert codes(M.build_plan(_src(), _dst(conversation_exists=True))) == ["target_conversation"]


def test_plan_blockers_from_the_two_real_sessions():
    src = _src(launchd=["com.x.relay"], tailnet=["relay/server.js"], ios_signing=["ios/App.xcodeproj"],
               chrome=True, helpers=["1165 node relay/server.js"], readers=["FitBot"],
               worktrees=["/Users/sam/code/wt"], source_launcher=["yaml (s2cnc)"],
               state={"running": True, "prompt": "empty", "busy": True})
    p = M.build_plan(src, _dst(path_missing=["$HOME/Applications/bots-bin"], mcp_missing=["v"],
                               secrets_missing=["TOK"], tmux_up=False))
    assert codes(p) == sorted(["launchd", "tailnet", "ios_signing", "chrome", "helpers", "readers", "worktrees",
                               "source_launcher", "busy", "path_missing", "mcp_missing", "secrets", "tmux"])
    assert not p["can"]


def test_plan_accept_turns_named_blockers_into_warnings():
    src = _src(launchd=["com.x.relay"], tailnet=["a.js"])
    p = M.build_plan(src, _dst(), accept=["launchd", "tailnet"])
    assert p["can"] and {w["code"] for w in p["warnings"]} >= {"launchd", "tailnet"}
    # busy and a taken target folder can never be accepted
    p = M.build_plan(_src(state={"running": True, "prompt": "typed"}), _dst(folder_exists=True),
                     accept=["busy", "target_folder"])
    assert codes(p) == ["busy", "target_folder"]


def test_plan_other_blockers():
    assert codes(M.build_plan(_src(dst_cwd=None), _dst())) == ["path"]
    assert codes(M.build_plan(_src(has_conversation=False), _dst())) == ["conversation"]
    assert codes(M.build_plan(_src(), _dst(name_taken=True))) == ["name"]
    assert codes(M.build_plan(_src(size_kb=10 ** 9), _dst(free_kb=10 ** 9))) == ["disk"]
    assert codes(M.build_plan(_src(), _dst(error="ssh failed"))) == ["target"]
    assert codes(M.build_plan(_src(sid="", why="no such"), _dst())) == ["session"]


def test_plan_warnings():
    p = M.build_plan(_src(kind="recorded", venv=True, owner_org="529f75be-1", secrets=["A"]),
                     _dst(org="11111111-x", secrets_missing=None))
    assert p["can"]
    assert {w["code"] for w in p["warnings"]} == {"no_revive", "venv", "account", "secrets"}


# ------------------------------------------------------------------ dialogs and checks
def test_known_dialog():
    keep = "Autocompact\n  1. Switch to 200K\n❯ 2. Keep 1M\n"
    assert M.known_dialog(keep) == ("keep_1m", "2")
    acct = "This session belongs to another account\n❯ 1. Copy to Casey's org and continue\n  2. Cancel\n"
    assert M.known_dialog(acct) == ("copy_continue", "1")
    assert M.known_dialog("Background work is running\n❯ 1. Exit and stop tasks\n") is None
    assert M.known_dialog("") is None
    coloured = "\x1b[2mAutocompact\x1b[0m\n\x1b[36m❯ 2. Keep 1M\x1b[0m\n"
    assert M.known_dialog(coloured) == ("keep_1m", "2")


def test_changed_lines():
    out = ".d..t.... ./\n.d..t.... sub/\n>fc.t.... a.txt\ncd+++++++ new/\n"
    assert M.changed_lines(out) == [">fc.t.... a.txt", "cd+++++++ new/"]
    assert M.changed_lines("") == []


def test_marker_text():
    t = M.marker_text("Demo", SID, "redmac", "bluemac", "/Users/alex/code/Demo", "Dec 4")
    assert "bluemac:/Users/alex/code/Demo" in t and "fleet.py move Demo redmac" in t and "—" not in t


def test_skip_is_explicit_and_visible(tmp_path):
    (tmp_path / ".venv" / "lib").mkdir(parents=True)
    (tmp_path / ".venv" / "lib" / "x.py").write_text("x")
    (tmp_path / "src").mkdir()
    (tmp_path / "src" / "a.py").write_text("a")
    assert M.skip_paths(str(tmp_path), [".venv/"]) == ([".venv"], "")
    for bad in ("../other", "/etc", ".", "nope"):
        rels, why = M.skip_paths(str(tmp_path), [bad])
        assert rels == [] and why
    assert M.count_files(str(tmp_path)) == 5
    assert M.count_files(str(tmp_path), [".venv"]) == 2  # src and src/a.py
    p = M.build_plan(_src(skip=[{"path": ".venv", "kb": 1048576}]), _dst())
    assert p["can"] and any(s.startswith("NOT copied, as asked (--skip): .venv (1.00 GB)") for s in p["steps"])
    assert p["inventory"]["skip"] == [{"path": ".venv", "kb": 1048576}]
    assert codes(M.build_plan(_src(skip_why="--skip 'x': no such path"), _dst())) == ["skip"]
    assert codes(M.build_plan(_src(skip_why="bad"), _dst(), accept=["skip"])) == ["skip"]
    t = M.marker_text("Demo", SID, "redmac", "bluemac", "/Users/alex/code/Demo", "Dec 4", [".venv"])
    assert "Not copied (--skip), still only here: .venv" in t


def test_snippets_compile():
    for c in (M._PROBE, M._REGISTER, M._VERIFY, M._ACCOUNT):
        compile(c, "snippet", "exec")


def test_no_plain_run_shell_anywhere_in_the_move():
    import pytest
    import re
    ops = M.Ops("bluemac", "nobody@nowhere")
    with pytest.raises(ValueError):
        ops.tmux("tmux", "run-shell", "true")
    assert "_tmux_job_output" in M._ACCOUNT
    src = (Path(M.__file__).parent / "fleet.py").read_text()
    body = src[src.index("def _move_session("):src.index("def cmd_move(")]
    assert "run-shell" not in body and "run-shell" not in M._PROBE + M._REGISTER + M._VERIFY
    assert not re.search(r'"run-shell"(?!, "-b")', src)  # every real call in fleet.py is -b


# ------------------------------------------------------------------ messages follow a moved session
def test_moved_machine_follows_by_name(monkeypatch, tmp_path):
    import fleet as F
    moved = tmp_path / "moved.json"
    moved.write_text(json.dumps({SID: {"name": "Demo", "to": "bluemac"},
                                 "22222222-2222-3333-4444-555555555555": {"name": "Back", "to": "bluemac",
                                                                          "returned": 1}}))
    monkeypatch.setattr(F, "MOVED", moved)
    monkeypatch.setattr(F, "_hosts", lambda: {"bluemac": {"ssh": "bluemac@bluemac"}})
    monkeypatch.setattr(F, "_local_session", lambda ref: "")
    assert F._moved_machine("demo") == "bluemac"
    assert F._moved_machine(SID) == "bluemac"
    assert F._moved_machine("Back") == ""      # it came back
    assert F._moved_machine("Other") == ""
    monkeypatch.setattr(F, "_local_session", lambda ref: SID)  # only a closed status-log row here:
    assert F._moved_machine("Demo") == "bluemac"                  # the move still wins (Dec 8)
    monkeypatch.setattr(F, "_personas", lambda: {SID: {"name": "Demo"}})  # its persona here again: local wins
    assert F._moved_machine("Demo") == ""
    monkeypatch.setattr(F, "_local_session", lambda ref: "")
    monkeypatch.setattr(F, "_hosts", lambda: {})  # a Mac no longer in hosts.json
    assert F._moved_machine("Demo") == ""


def test_plan_warns_about_the_folder_trust_dialog():
    p = M.build_plan(_src(), _dst(trusted=False))
    assert p["can"] and "trust" in [w["code"] for w in p["warnings"]]
    assert "trust" not in [w["code"] for w in M.build_plan(_src(), _dst(trusted=True))["warnings"]]


def test_move_holds_the_persona_before_stopping_it():
    src = (Path(M.__file__).parent / "fleet.py").read_text()
    body = src[src.index("def _move_session("):src.index("def cmd_move(")]
    assert body.index("r.pop(sid, None)") < body.index("rs.graceful_exit(")
    assert "hand_back_here()" in body[body.index("def start_here"):body.index('note("copying")')]
