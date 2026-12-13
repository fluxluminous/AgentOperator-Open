"""A bare name reaches its agent on whichever Mac it runs (Dec 8, the goldmac move).

CoinBot on goldmac sent message_session to "operator" and to "OperatorLab" by name and got
"no such session on goldmac": names were looked up on the sender's Mac only. Now: this Mac
first, "operator" goes to operator.json's Mac, any other name to the one Mac whose roster has it
(cached, read in parallel, never a hang); two Macs with the name is refused; a moved agent's old
closed session never wins over its live one on the new Mac."""
import json
import time

import pytest

import fleet

ME = "goldmac"


@pytest.fixture()
def fx(tmp_path, monkeypatch):
    fastmcp = pytest.importorskip("mcp.server.fastmcp")
    d = tmp_path / "fleet"
    d.mkdir()
    for attr, name in (("POLICY", "policy.json"), ("MESSAGES_LOG", "messages.jsonl"),
                       ("OPERATOR", "operator.json"), ("MOVED", "moved.json"),
                       ("HOST_HEALTH", "host-health.json"), ("ALERTS_LOG", "alerts.jsonl")):
        monkeypatch.setattr(fleet, attr, d / name)
    monkeypatch.setattr(fleet, "FLEET_DIR", d)
    monkeypatch.setattr(fleet, "INBOX_DIR", d / "inbox")
    (d / "operator.json").write_text(json.dumps({"machine": "redmac", "persona": "operator"}))
    st = {"me": ME, "remote": [], "rosters": {
        "redmac": [{"name": "operator", "session_id": "sid-op"},
                      {"name": "OperatorLab", "session_id": "sid-dev"}],
        "bluemac": [{"name": "ZestFX", "session_id": "sid-fx1"}],
        "greenmac": []},
        "personas": {"sid-profit": {"name": "CoinBot"}},
        "sessions": {"sid-profit": {"state": "idle"}},
        "hosts": {"redmac": {"ssh": "redmac@redmac"}, "bluemac": {"ssh": "bluemac@bluemac"},
                  "greenmac": {"ssh": "greenmac@greenmac"}}}
    monkeypatch.setattr(fleet, "_this_machine", lambda: st["me"])
    monkeypatch.setattr(fleet, "_hosts", lambda: st["hosts"])
    monkeypatch.setattr(fleet, "_personas", lambda: st["personas"])
    monkeypatch.setattr(fleet, "_load_sessions", lambda: st["sessions"])
    monkeypatch.setattr(fleet, "_hosted_sessions", lambda: {})
    monkeypatch.setattr(fleet, "_successors", lambda: {})
    monkeypatch.setattr(fleet, "_predecessors", lambda sid, succ=None: [])
    monkeypatch.setattr(fleet, "_session_of_process", lambda *a, **k: (
        {"session_id": "sid-profit", "pid": 1, "via": "claude", "title": ""}))
    monkeypatch.setattr(fleet, "_turn_origin", lambda sid: "fleet")

    def fake_remote(entry, args, timeout=30, cached=True):
        host = entry["ssh"].split("@")[-1]
        st["remote"].append((host, list(args)))
        if host in st.get("slow", ()):
            time.sleep(30)
        if host in st.get("down", ()):
            return {"error": f"could not reach {host}", "offline": True}
        if args[0] == "names-here":
            return {"machine": host, "names": st["rosters"].get(host, [])}
        if args[0] in ("msg", "wake"):
            return {"delivered": "on next turn", "to": args[1], "wake": {"status": "woken"}}
        if args[0] == "alert":
            return {"alerted": True, "priority": int(args[args.index("--priority") + 1])}
        return {"error": "unknown"}
    monkeypatch.setattr(fleet, "_remote", fake_remote)
    monkeypatch.setattr(fastmcp.FastMCP, "run", lambda self, *a, **k: None)
    monkeypatch.delenv("FLEET_MCP_ONLY", raising=False)
    monkeypatch.delenv("SSH_CONNECTION", raising=False)
    st["t"] = {t.name: t.fn for t in fleet.build_mcp()._tool_manager.list_tools()}
    st["d"] = d
    return st


def _sent(fx, kind="msg"):
    return [(h, a) for h, a in fx["remote"] if a[0] == kind]


def test_operator_by_name_from_another_mac_goes_to_the_operator_host(fx):
    out = json.loads(fx["t"]["message_session"](session_id="operator", message="hi"))
    assert "error" not in out
    (host, args), = _sent(fx)
    assert host == "redmac" and args[1] == "operator"
    carried = json.loads(args[args.index("--from-json") + 1])
    assert carried == {"trust": "verified", "session_id": "sid-profit", "name": "CoinBot",
                       "machine": ME}  # the receiver marks it remote: established on goldmac
    assert not [a for _, a in fx["remote"] if a[0] == "names-here"]  # operator.json, no scan


def test_name_found_only_on_one_other_mac(fx):
    out = json.loads(fx["t"]["message_session"](session_id="OperatorLab", message="test"))
    assert "error" not in out
    assert [h for h, _ in _sent(fx)] == ["redmac"]
    out = json.loads(fx["t"]["wake_session"](session_id="operatorlab", message="now"))
    assert "error" not in out and _sent(fx, "wake")[0][0] == "redmac"
    reads = [h for h, a in fx["remote"] if a[0] == "names-here"]
    assert sorted(reads) == ["bluemac", "greenmac", "redmac"]  # once: the second used the cache


def test_name_on_two_macs_is_refused_with_the_macs(fx):
    fx["rosters"]["greenmac"] = [{"name": "ZestFX", "session_id": "sid-fx2"}]
    out = json.loads(fx["t"]["message_session"](session_id="ZestFX", message="x"))
    assert out["machines"] == ["bluemac", "greenmac"] and "pass machine" in out["error"]
    assert _sent(fx) == []
    out = json.loads(fx["t"]["message_session"](session_id="ZestFX", message="x", machine="bluemac"))
    assert "error" not in out and _sent(fx)[0][0] == "bluemac"


def test_this_mac_wins_over_a_same_name_elsewhere(fx):
    fx["rosters"]["redmac"].append({"name": "CoinBot", "session_id": "sid-old"})
    out = json.loads(fx["t"]["message_session"](session_id="CoinBot", message="self note",
                                                wake=False))
    assert "error" not in out and _sent(fx) == []


def test_moved_agent_closed_old_session_never_wins(fx):
    """From redmac: PromoBot moved to goldmac. Its old id is still a closed row in
    redmac's status log, and moved.json keeps the record; the live session is on goldmac."""
    fx["me"] = "redmac"
    fx["hosts"] = {"goldmac": {"ssh": "goldmac@goldmac"}, "bluemac": {"ssh": "bluemac@bluemac"}}
    fx["personas"] = {"sid-op": {"name": "operator"}}
    fx["sessions"] = {"sid-op": {"state": "idle"}, "sid-mkt-old": {"state": "closed"}}
    fx["rosters"]["goldmac"] = [{"name": "PromoBot", "session_id": "sid-mkt-new"}]
    fx["rosters"]["bluemac"] = []
    (fx["d"] / "moved.json").write_text(json.dumps({"sid-mkt-old": {
        "name": "PromoBot", "to": "goldmac", "phase": "waiting"}}))
    assert fleet._where("PromoBot") == ("goldmac", None)
    assert fleet._where("sid-mkt-old") == ("goldmac", None)  # its old id too: never here
    out = json.loads(fx["t"]["message_session"](session_id="PromoBot", message="x"))
    assert "error" not in out and _sent(fx)[0][0] == "goldmac"


def test_roster_beats_a_stale_moved_record(fx):
    """2DBot: redmac's moved.json says bluemac, but it went on from bluemac to goldmac."""
    fx["me"] = "redmac"
    fx["hosts"] = {"goldmac": {"ssh": "goldmac@goldmac"}, "bluemac": {"ssh": "bluemac@bluemac"}}
    fx["personas"] = {}
    fx["rosters"]["goldmac"] = [{"name": "2DBot", "session_id": "sid-3d"}]
    fx["rosters"]["bluemac"] = []
    (fx["d"] / "moved.json").write_text(json.dumps({"sid-3d": {"name": "2DBot", "to": "bluemac",
                                                               "phase": "done"}}))
    assert fleet._where("2DBot") == ("goldmac", None)


def test_offline_mac_fails_fast_with_a_clear_answer(fx):
    fx["down"] = {"redmac", "bluemac", "greenmac"}
    t0 = time.monotonic()
    out = json.loads(fx["t"]["message_session"](session_id="Nobody", message="x"))
    assert time.monotonic() - t0 < 2
    assert out["unreachable"] == ["bluemac", "greenmac", "redmac"]
    assert "did not answer" in out["error"] and _sent(fx) == []
    n = len(fx["remote"])
    json.loads(fx["t"]["message_session"](session_id="Nobody", message="x"))
    assert len(fx["remote"]) == n  # a failed read is remembered briefly: no redial each call


def test_a_hung_mac_never_holds_a_lookup_past_the_deadline(fx, monkeypatch):
    monkeypatch.setattr(fleet, "NAMES_DEADLINE_S", 0.5)
    fx["slow"] = {"greenmac"}
    t0 = time.monotonic()
    assert fleet._where("OperatorLab") == ("redmac", None)
    assert time.monotonic() - t0 < 2


def test_moved_record_is_the_fallback_when_its_mac_is_down(fx):
    fx["me"] = "redmac"
    fx["hosts"] = {"goldmac": {"ssh": "goldmac@goldmac"}}
    fx["personas"] = {}
    fx["down"] = {"goldmac"}
    (fx["d"] / "moved.json").write_text(json.dumps({"sid-k": {"name": "InkBot", "to": "goldmac",
                                                              "phase": "done"}}))
    assert fleet._where("InkBot") == ("goldmac", None)


def test_cli_msg_forwards_a_name_on_another_mac(fx, capsys):
    fleet.cmd_msg(["OperatorLab", "test from the cli", "CoinBot"])
    out = json.loads(capsys.readouterr().out)
    assert out["machine"] == "redmac" and "error" not in out
    (host, args), = _sent(fx)
    assert args[:3] == ["msg", "OperatorLab", "test from the cli"] and "--from-json" in args


def test_cli_msg_from_an_agent_pane_made_over_ssh_still_forwards(fx, capsys, monkeypatch):
    """Panes the fleet opens over ssh carry SSH_CONNECTION (seen on goldmac, Dec 8)."""
    monkeypatch.setenv("SSH_CONNECTION", "100.1.2.3 5000 100.1.2.4 22")
    fleet.cmd_msg(["OperatorLab", "x", "CoinBot"])
    out = json.loads(capsys.readouterr().out)
    assert out["machine"] == "redmac" and "error" not in out


def test_cli_msg_carried_from_another_mac_never_forwards(fx, capsys, monkeypatch):
    monkeypatch.setenv("SSH_CONNECTION", "100.1.2.3 5000 100.1.2.4 22")
    monkeypatch.setattr(fleet, "_session_of_process", lambda *a, **k: {})  # sshd, no session
    fleet.cmd_msg(["OperatorLab", "x", "someone"])
    out = json.loads(capsys.readouterr().out)
    assert "no such session" in out["error"] and fx["remote"] == []


def test_clock_and_gate_notes_follow_the_agent(fx):
    t = fleet._loops_tell("OperatorLab", ME, "loop note", wake=False)
    t.join(5)
    (host, args), = _sent(fx)
    assert host == "redmac" and args[1] == "OperatorLab"


def test_attention_alert_from_another_mac_reaches_the_operator_host(fx, monkeypatch):
    import subprocess
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: None)  # no real Mac notification
    monkeypatch.setattr(subprocess, "Popen", lambda *a, **k: None)
    out = fleet._alert_owner("CoinBot needs a sign-in", priority=2)
    assert out.get("forwarded_to") == "redmac"
    out = fleet._alert_owner("quiet line", priority=1)
    assert "forwarded_to" not in out


def test_names_here_lists_personas_and_hosted(fx, monkeypatch):
    monkeypatch.setattr(fleet, "_hosted_sessions", lambda: {"sid-h": {"name": "Hire Nora"}})
    r = fleet._names_here()
    assert r["machine"] == ME
    assert {"name": "CoinBot", "session_id": "sid-profit"} in r["names"]
    assert {"name": "Hire Nora", "session_id": "sid-h", "hosted": True} in r["names"]
