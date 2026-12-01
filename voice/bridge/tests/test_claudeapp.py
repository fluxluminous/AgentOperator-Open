"""Is a session in the Claude app (app/claudeapp.py): the fleet's "not in the Claude app" note
carried onto the bridge's roster rows, for this Mac and for the other Macs (remote probe)."""

import ast
import json
from pathlib import Path

from app import claudeapp
from app import remote as remote_mod
from test_relay import FakeTmux, make_mgr
from test_remote import PROBE_OUT

FLEET_PY = Path(__file__).resolve().parents[3] / "fleet" / "fleet.py"
TOKEN_REASON = ("Not in the Claude app: this persona is set to the long-lived token (auth: token), "
                "which cannot open Remote Control.")


def row(sid="s-1", pid=101, persona="writer", machine="here", **kw):
    return {"session_id": sid, "pid": pid, "persona": persona, "machine": machine, "live": True,
            "owner": "terminal", "pane": kw.pop("pane", "%1"), **kw}


def test_default_note_is_the_fleets_own_sentence():
    tree = ast.parse(FLEET_PY.read_text())
    fn = next(n for n in ast.walk(tree) if isinstance(n, ast.FunctionDef) and n.name == "_persona_claude_status")
    texts = [n.value for n in ast.walk(fn) if isinstance(n, ast.Constant) and isinstance(n.value, str)]
    assert claudeapp.DEFAULT_NOTE in texts


def test_annotate_notes_only_personas_without_remote_control():
    reg = {"s-1": {"name": "writer", "pane": "%1", "launch": {"auth": "token", "reason": TOKEN_REASON}},
           "s-2": {"name": "trailbot", "pane": "%2", "launch": {"auth": "login", "reason": ""}},
           "s-3": {"name": "catalogue", "pane": "%3"},
           "s-4": {"name": "coder", "pane": "%4", "harness": "codex"}}
    rows = [row("s-1", 101), row("s-2", 102, "trailbot", pane="%2"), row("s-3", 103, "catalogue", pane="%3"),
            row("s-4", 104, "coder", pane="%4"), row("s-5", 105, "ghost", pane="%5")]
    rc = {101: {"sid": "s-1", "rc": False}, 102: {"sid": "s-2", "rc": True},
          103: {"sid": "s-3", "rc": False}, 104: {"sid": "s-4", "rc": False}, 105: {"sid": "s-5", "rc": False}}
    claudeapp.annotate(rows, reg, rc)
    by = {r["session_id"]: r for r in rows}
    assert by["s-1"]["in_claude_app"] is False and by["s-1"]["remote_control_note"] == TOKEN_REASON
    assert by["s-2"]["in_claude_app"] is True and "remote_control_note" not in by["s-2"]
    assert by["s-3"]["remote_control_note"] == claudeapp.DEFAULT_NOTE  # no launch reason saved
    assert "in_claude_app" not in by["s-4"]  # not a Claude session: the fleet says nothing either
    assert "in_claude_app" not in by["s-5"]  # not in the registry


def test_annotate_leaves_rows_it_cannot_tell_about():
    reg = {"s-1": {"name": "writer", "pane": "%1"}}
    a, b = row("s-1", 101), row("s-1", 101)
    claudeapp.annotate([a], reg, {})  # no process record
    claudeapp.annotate([b], reg, {101: {"sid": "other", "rc": False}})  # a reused pid
    assert "in_claude_app" not in a and "in_claude_app" not in b
    # matched by persona name after /clear gave the session a new id (pane moved too)
    c = row("s-new", 107, "Writer", pane="%9")
    claudeapp.annotate([c], reg, {107: {"sid": "s-new", "rc": False}})
    assert c["remote_control_note"] == claudeapp.DEFAULT_NOTE


def test_candidates_are_live_terminal_personas_on_that_mac():
    rows = [row(), row("x", machine="other"), row("y", live=False), row("z", persona=None),
            row("w", owner="bridge"), row("v", pid=None)]
    assert [r["session_id"] for r in claudeapp.candidates(rows, "here")] == ["s-1"]


def test_remote_control_by_pid_reads_claudes_records(tmp_path):
    (tmp_path / "101.json").write_text(json.dumps({"pid": 101, "sessionId": "s-1", "bridgeSessionId": "b-1"}))
    (tmp_path / "102.json").write_text(json.dumps({"pid": 102, "sessionId": "s-2", "bridgeSessionId": None}))
    (tmp_path / "103.json").write_text("{not json")
    got = claudeapp.remote_control_by_pid(tmp_path, [101, 102, 103, 104])
    assert got == {101: {"sid": "s-1", "rc": True}, 102: {"sid": "s-2", "rc": False}}
    assert claudeapp.remote_control_by_pid(tmp_path) == {}


def test_manager_annotates_local_rows(tmp_path):
    m = make_mgr(tmp_path, FakeTmux(tmp_path / "x.jsonl", lambda p: []))
    m.personas_path = tmp_path / "personas.json"
    m.personas_path.write_text(json.dumps({"s-1": {"name": "writer", "pane": "%1",
                                                   "launch": {"reason": TOKEN_REASON}}}))
    m.claude_sessions_dir = tmp_path / "sessions"
    m.claude_sessions_dir.mkdir()
    (m.claude_sessions_dir / "101.json").write_text(json.dumps({"sessionId": "s-1"}))
    rows = [row("s-1", 101, machine=m.machine), row("s-2", 102, "trailbot", machine=m.machine, live=False)]
    m._annotate_claude_app(rows)
    assert rows[0]["remote_control_note"] == TOKEN_REASON and "in_claude_app" not in rows[1]


def test_probe_rc_section():
    out = PROBE_OUT + "\n" + "\n".join([
        "@@RC",
        "/Users/jo/.claude/sessions/1830.json:0",
        "/Users/jo/.claude/sessions/2429.json:1",
        "/dev/null:0",
        "garbage"])
    d = remote_mod.parse_probe("kitchenmac", out)
    assert d["rc"] == {1830: False, 2429: True}
    assert d["registry"]["r-home"]["name"] == "homebot"
    assert remote_mod.parse_probe("kitchenmac", PROBE_OUT)["rc"] == {}  # an older probe: nothing known
    assert "@@RC" in remote_mod.PROBE


async def test_remote_persona_row_gets_the_note(tmp_path):
    m = make_mgr(tmp_path, FakeTmux(tmp_path / "x.jsonl", lambda p: []))
    m.hosts_loader = lambda: {"kitchenmac": "kitchenmac"}
    probe = PROBE_OUT.replace('"cwd": "/Users/jo/code/HomeBot"}}',
                              '"cwd": "/Users/jo/code/HomeBot", "launch": {"reason": "%s"}}}' % TOKEN_REASON)
    probe += "\n@@RC\n/Users/jo/.claude/sessions/1830.json:0\n"

    async def prober(machine, target):
        return remote_mod.parse_probe(machine, probe)
    m.prober = prober
    by = {r["session_id"]: r for r in await m.roster()}
    assert by["r-home"]["persona"] and by["r-home"]["in_claude_app"] is False
    assert by["r-home"]["remote_control_note"] == TOKEN_REASON
    assert "in_claude_app" not in by["r-tide"]  # not a persona
