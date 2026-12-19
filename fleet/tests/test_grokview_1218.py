"""Grok's read-only fleet view (F-183, Dec 18, 2026): exactly four read tools, the private list,
redaction, the two off switches and the call log. Fake settings and fleet data; nothing reads the
real fleet, the bridge or the network.
    cd fleet && python -m pytest tests/test_grokview_1218.py -q
"""
import importlib.util
import io
import json
from pathlib import Path

import pytest

_spec = importlib.util.spec_from_file_location("grokview", Path(__file__).resolve().parents[1] / "grokview.py")
G = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(G)

ON = {"grokEnabled": True, "grokFleetView": True, "grokPrivateAgents": "DiaryBot"}

FLEET = {
    "agents": [
        {"name": "fitbot", "machine": "bluemac", "state": "working", "age_m": 3, "waiting_on_owner": False,
         "summary": "Logging meals; mail sam@example.com or call 0155 123 4567", "shown": "Fit Bot"},
        {"name": "DiaryBot", "machine": "deskmac", "state": "blocked", "age_m": 40, "waiting_on_owner": True,
         "summary": "Draft entry about the contract with Alice", "shown": "Diary"},
        {"name": "coder", "machine": "redmac", "state": "idle", "age_m": 90, "waiting_on_owner": False,
         "summary": "Set key sk-ant-FAKE-0000 in /Users/sample/code/x/.env", "shown": "coder"},
        {"name": "gone", "machine": "redmac", "state": "closed", "age_m": 900, "summary": "x", "shown": "gone"},
    ],
    "waiting": [
        {"name": "DiaryBot", "machine": "deskmac", "ask": "Save the entry about Alice?", "since": "9:10 AM",
         "waiting": "40 min"},
        {"name": "fitbot", "machine": "bluemac", "ask": "Use token ghp_ABCdef1234567890abcdef12? ok",
         "since": "9:40 AM", "waiting": "10 min"},
    ],
    "kinds": [{"agent": "fitbot", "machine": "bluemac", "kind": "specialist", "project": "Health", "names": []},
              {"agent": "coder", "machine": "redmac", "kind": "codebase", "project": "", "names": ["Codey"]}],
    "machines_down": [],
}


@pytest.fixture()
def home(tmp_path, monkeypatch):
    monkeypatch.setenv("GROKVIEW_HOME", str(tmp_path))
    return tmp_path


def view(settings=None, fleet=None):
    reads = []

    def fleet_fn():
        reads.append(1)
        return json.loads(json.dumps(FLEET if fleet is None else fleet))
    v = G.View(settings_fn=lambda: dict(ON if settings is None else settings), fleet_fn=fleet_fn)
    v.reads = reads
    return v


def call(v, tool, **args):
    reply = G.handle(v, {"jsonrpc": "2.0", "id": 1, "method": "tools/call",
                         "params": {"name": tool, "arguments": args}})
    r = reply["result"]
    return json.loads(r["content"][0]["text"]), r["isError"]


def test_exactly_four_read_tools(home):
    got = G.handle(view(), {"jsonrpc": "2.0", "id": 1, "method": "tools/list"})["result"]["tools"]
    names = sorted(t["name"] for t in got)
    # A fifth tool must be a deliberate decision: change this list only with his yes.
    assert names == ["about", "agent_status", "agents", "waiting_on_owner"]
    assert all(t["annotations"]["readOnlyHint"] is True for t in got)
    assert all(t["annotations"]["destructiveHint"] is False for t in got)


def test_no_tool_name_suggests_an_action():
    for t in G.TOOLS:
        assert not any(w in t["name"] for w in ("send", "answer", "message", "set", "write", "delete",
                                                 "move", "restart", "transcript", "read_", "approve"))


def test_unknown_tool_refused(home):
    res, err = call(view(), "message_session", name="fitbot", text="hi")
    assert err and "No tool" in res["error"]


@pytest.mark.parametrize("settings", [{}, {"grokEnabled": True}, {"grokFleetView": True},
                                      {"grokEnabled": False, "grokFleetView": True},
                                      {"grokEnabled": True, "grokFleetView": "true"}])
def test_off_switches_refuse_everything_and_read_nothing(home, settings):
    v = view(settings=settings)
    for tool in ("agents", "waiting_on_owner", "about"):
        res, err = call(v, tool)
        assert err and res == {"error": G.OFF_MSG}
    res, err = call(v, "agent_status", name="fitbot")
    assert err and res == {"error": G.OFF_MSG}
    assert v.reads == []


def test_bridge_down_counts_as_off(home, monkeypatch):
    monkeypatch.setenv("FLEET_BLE_URL", "http://127.0.0.1:9")
    assert G.read_settings() == {}
    assert not G.switches_on(G.read_settings())


def test_agents_list(home):
    res, err = call(view(), "agents")
    assert not err
    rows = {r["name"]: r for r in res["agents"]}
    assert "gone" not in rows  # closed sessions are not agents
    assert rows["fitbot"] == {"name": "fitbot", "state": "working", "shown_name": "Fit Bot", "kind": "specialist",
                              "project": "Health", "mac": "bluemac", "minutes_since_activity": 3}
    assert rows["coder"]["state"] == "idle"
    assert res["agents"][0]["name"] == "DiaryBot"  # waiting first
    assert "summary" not in json.dumps(res)


def test_private_agents_name_and_state_only(home):
    v = view()
    res, _ = call(v, "agents")
    diary = [r for r in res["agents"] if r["name"] == "DiaryBot"][0]
    assert diary == {"name": "DiaryBot", "state": "waiting"}
    res, _ = call(v, "waiting_on_owner")
    w = [r for r in res["waiting"] if r["name"] == "DiaryBot"][0]
    assert "ask" not in w and "Alice" not in json.dumps(res)
    res, _ = call(v, "agent_status", name="diary bot")
    assert res == {"name": "DiaryBot", "state": "waiting"}


def test_private_list_is_a_setting(home):
    s = dict(ON, grokPrivateAgents="fitbot")
    res, _ = call(view(settings=s), "agent_status", name="fitbot")
    assert res == {"name": "fitbot", "state": "working"}
    res, _ = call(view(settings=s), "waiting_on_owner")
    assert "Alice" in json.dumps(res)  # DiaryBot is no longer on the list


def test_private_by_other_name(home):
    s = dict(ON, grokPrivateAgents="Codey")
    res, _ = call(view(settings=s), "agent_status", name="coder")
    assert res == {"name": "coder", "state": "idle"}


def _no_extension(monkeypatch, value=None):
    import sys
    sys.path.insert(0, str(Path(G.__file__).resolve().parent))
    import extensions
    monkeypatch.setattr(extensions, "data", lambda key, default=None: value if key == "grokview.private_default" else default)


def test_default_without_setting_or_extension_is_every_agent_private(home, monkeypatch):
    _no_extension(monkeypatch)
    got = G.private_names({})
    assert got == {G.ALL} and G.is_private({"anyone"}, got)
    s = {"grokEnabled": True, "grokFleetView": True}  # no grokPrivateAgents setting at all
    res, _ = call(view(settings=s), "agents")
    assert all(set(r) == {"name", "state"} for r in res["agents"])
    res, _ = call(view(settings=s), "waiting_on_owner")
    assert "Alice" not in json.dumps(res) and all("ask" not in w for w in res["waiting"])
    res, _ = call(view(settings=s), "agent_status", name="fitbot")
    assert res == {"name": "fitbot", "state": "working"}


def test_default_comes_from_an_extension(monkeypatch):
    _no_extension(monkeypatch, "DiaryBot, Fit Bot")
    assert G.private_names({}) == {"diarybot", "fitbot"}
    _no_extension(monkeypatch, "  ")
    assert G.private_names({}) == {G.ALL}  # an empty extension value stays safe


def test_star_in_the_setting_means_every_agent():
    assert G.ALL in G.private_names({"grokPrivateAgents": "fitbot, *"})
    assert G.private_names({"grokPrivateAgents": ""}) == set()  # set empty on purpose: nobody private


def test_redaction_in_results(home):
    v = view()
    res, _ = call(v, "agent_status", name="Fit Bot")
    assert "sam@example.com" not in res["summary"] and "[email]" in res["summary"]
    assert "0155" not in res["summary"] and "[phone]" in res["summary"]
    res, _ = call(v, "agent_status", name="codey")
    assert "sk-ant" not in res["summary"] and "/Users" not in res["summary"]
    res, _ = call(v, "waiting_on_owner")
    assert "ghp_" not in json.dumps(res)


@pytest.mark.parametrize("raw,gone", [
    ("mail a.b+c@example.org now", "a.b+c@example.org"),
    ("call 0155 123 4567", "0155 123 4567"),
    ("xai-AbCdEfGh12345678ijklmnop", "xai-AbCd"),
    ("AKIAFAKEFAKEFAKE", "AKIAFAKE"),
    ("Bearer abc.def.ghi", "abc.def.ghi"),
    ("password: miles2", "miles2"),
    ("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.sig", "eyJhbGci"),
    ("token aB3dE6gH9jK2mN5pQ8sT1vW4yZ7", "aB3dE6gH9jK2mN5pQ8sT1vW4yZ7"),
    ("see https://example.com/x?key=1", "example.com"),
    ("session 01a287ab-0000-4000-8000-00000000c0de", "01a287ab"),
    ("-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----", "MIIabc"),
])
def test_redact(raw, gone):
    assert gone not in G.redact(raw)


def test_redact_keeps_plain_words_and_dates():
    s = "Shipped on 2026-12-18 at 9:48 AM, 3 tests, test_grok_fleet_view_1218 passed"
    assert G.redact(s) == s


def test_about_is_fixed_and_impersonal(home):
    res, err = call(view(), "about")
    assert not err and res["about"] == G.ABOUT
    assert "Casey" not in G.ABOUT and "@" not in G.ABOUT


def test_every_call_logged_without_text(home):
    v = view()
    call(v, "agents")
    call(view(settings={}), "about")
    rows = [json.loads(x) for x in (home / "fleet-view.jsonl").read_text().splitlines()]
    assert [r["tool"] for r in rows] == ["agents", "about"]
    assert rows[0]["result"] == "ok" and rows[0]["bytes"] > 0 and rows[1]["result"] == "off"
    assert "fitbot" not in (home / "fleet-view.jsonl").read_text()


def test_rate_limit(home, monkeypatch):
    monkeypatch.setattr(G, "RATE_PER_MIN", 2)
    v = view()
    assert not call(v, "about")[1] and not call(v, "about")[1]
    res, err = call(v, "about")
    assert err and "Too many" in res["error"]


def test_unknown_agent(home):
    res, err = call(view(), "agent_status", name="nobody")
    assert err and "No agent" in res["error"]


def test_stdio_round_trip(home):
    lines = [{"jsonrpc": "2.0", "id": 1, "method": "initialize", "params": {"protocolVersion": "2025-06-18"}},
             {"jsonrpc": "2.0", "method": "notifications/initialized"},
             {"jsonrpc": "2.0", "id": 2, "method": "tools/list"},
             {"jsonrpc": "2.0", "id": 3, "method": "resources/list"}]
    out = io.StringIO()
    G.serve(io.StringIO("\n".join(json.dumps(x) for x in lines) + "\n"), out, view())
    got = [json.loads(x) for x in out.getvalue().splitlines()]
    assert [g["id"] for g in got] == [1, 2, 3]
    assert got[0]["result"]["capabilities"] == {"tools": {"listChanged": False}}
    assert len(got[1]["result"]["tools"]) == 4
    assert got[2]["error"]["code"] == -32601


def test_no_write_path_in_the_server():
    src = (Path(G.__file__)).read_text()
    for bad in ("message_session", "_cmd_msg", "panesend", "send_keys", "answer_menu", "_ble(\"POST",
                "set_app_setting", "_transcript_tail", "_read_recent"):
        assert bad not in src
