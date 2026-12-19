"""App parity MCP tools (fleet/apptools.py) against the real bridge code over HTTP: a
SessionManager with fake `claude agents`, a fake tmux pane and fake SDK calls. No real
session, terminal, dialog or bridge is touched."""

import json
import re
import os
import sys
import threading
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import apptools  # noqa: E402
import fleet  # noqa: E402
from test_ble import _free_port  # noqa: E402

SID = "22222222-2222-4222-8222-222222222222"
RULE = "\x1b[38;5;244m" + "─" * 60 + "\x1b[39m"
EMPTY = "\n".join(["hello", "", RULE, "\x1b[39m❯ \x1b[2mTry something\x1b[0m", RULE, "  status"])


class Pane:
    def __init__(self):
        self.box, self.log, self.name, self.status = "", [], "SproutBot", "idle"

    async def list_panes(self):
        return {100: "%9"}

    async def windows(self):
        return {}

    async def alive(self, pane):
        return True

    async def capture(self, pane):
        return "\n".join(["", RULE, "❯ " + self.box, RULE]) if self.box else EMPTY

    async def send_text(self, pane, text):
        self.log.append(text)
        self.box += text

    async def send_key(self, pane, key):
        if key == "Enter" and self.box:
            cmd, self.box = self.box, ""
            if cmd.startswith("/rename "):
                self.name = cmd[8:]


@pytest.fixture
def app(tmp_path, monkeypatch):
    pytest.importorskip("fastapi")
    pytest.importorskip("mcp.server.fastmcp")
    uvicorn = pytest.importorskip("uvicorn")
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    monkeypatch.setenv("AO_PANE_LOCK_DIR", str(tmp_path / "locks"))
    sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "voice" / "bridge"))
    from app import main, relay, remote, sessions
    try:  # the bridge side of rename and remove (voice/bridge/app/rename.py) may not be merged yet
        from app import rename
    except ImportError:
        rename = None
    from app.policy import Policy
    from app.voices import VoiceStore
    monkeypatch.setattr(relay, "PANE_LOCK_DIR", tmp_path / "locks")
    monkeypatch.setattr(remote, "load_hosts", lambda *a, **k: {})
    monkeypatch.setattr(sessions, "personas", lambda *a, **k: [])
    if rename:
        monkeypatch.setattr(rename, "CONFIRM_POLL", 0.05)
        monkeypatch.setattr(rename, "CONFIRM_SECONDS", 2.0)
    pane = Pane()

    async def agents():
        return [{"pid": os.getpid(), "cwd": str(tmp_path / "SproutBot"), "kind": "interactive", "startedAt": 1,
                 "sessionId": SID, "name": pane.name, "status": pane.status, "nameSource": "user"}]

    async def panes(agents_list, own):
        return {SID: "%9"}

    m = sessions.SessionManager(VoiceStore(tmp_path / "v.json"), tmp_path / "cfg", scratch_root=tmp_path / "scratch",
                                agents_fetcher=agents, sdk_lister=lambda: [],
                                policy=Policy(protected=[], orchestrator_yaml=None), tmux=pane, pane_finder=panes)
    m.relay_file_finder = lambda sid, cwd: None
    m.hosts_loader = lambda: {}
    m.status_log, m.attn_cache = tmp_path / "status.jsonl", tmp_path / "attn.json"
    m.pane = pane
    m.has_rename = rename is not None
    main.app.state.mgr = m
    port = _free_port()
    server = uvicorn.Server(uvicorn.Config(main.app, host="127.0.0.1", port=port, log_level="error", lifespan="off"))
    th = threading.Thread(target=server.run, daemon=True)
    th.start()
    end = time.time() + 20
    while not server.started and time.time() < end:
        time.sleep(0.02)
    monkeypatch.setenv("FLEET_BLE_URL", f"http://127.0.0.1:{port}")
    yield m
    server.should_exit = True
    th.join(5)
    del main.app.state.mgr


@pytest.fixture
def tools(tmp_path, monkeypatch):
    fastmcp = pytest.importorskip("mcp.server.fastmcp")
    mcp = fastmcp.FastMCP("t")
    checked = []

    def owner_check(sender, quote):  # the fleet's owner-quote check, faked: OWNER_YES is his
        checked.append((sender, quote))
        return ({"status": "confirmed", "quote": quote} if quote == OWNER_YES else
                {"status": "found_in_transcript", "quote": quote,
                 "why_text": "found in your session's transcript as typed at the Mac, but the "
                             "voice app has no record of sending it, so it is not confirmed"}
                if quote == TYPED_YES else
                {"status": "not_found", "quote": quote, "why": "not_found"})
    apptools.register(mcp, fleet._ble, lambda: "testmac", tmp_path / "app-actions.jsonl",
                      owner_check=owner_check, is_operator=lambda sender: sender == "operator")
    out = {t.name: t.fn for t in mcp._tool_manager.list_tools()}
    out["_checked"] = checked
    return out


OWNER_YES = "yes, make a session called that"
TYPED_YES = "go ahead and make it"


def acts(tmp_path):
    try:
        return [json.loads(x) for x in (tmp_path / "app-actions.jsonl").read_text().splitlines()]
    except FileNotFoundError:
        return []


def call(tools, tool, **kw):
    return json.loads(tools[tool](**kw))


# ---------------------------------------------------------------------------
def test_the_fleet_server_registers_the_tools(monkeypatch):
    fastmcp = pytest.importorskip("mcp.server.fastmcp")
    monkeypatch.delenv("FLEET_MCP_ONLY", raising=False)
    names = {t.name for t in fleet.build_mcp()._tool_manager.list_tools()}
    assert {"app_sessions", "rename_session", "remove_empty_session", "create_scratch_session",
            "set_session_nicknames", "pin_session", "set_pin_order", "set_session_voice",
            "switch_app_session", "open_needs_you", "app_voices", "save_voice_blend"} <= names
    assert {"message_session", "app_devices", "ble_status"} <= names  # the old ones are still there


def test_clean_name_and_pick():
    assert apptools.clean_name("  Hire   Nora ") == ("Hire Nora", None)
    for bad in ["", "a\nb", "/exit", "!x", "n" * 61, "esc\x1b[0m"]:
        assert apptools.clean_name(bad)[0] is None, bad
    rows = [{"session_id": "aaaaaaaa-1", "name": "SproutBot", "machine": "redmac", "live": True, "nicknames": ["Growth"]},
            {"session_id": "bbbbbbbb-2", "name": "GrayMac", "machine": "graymac", "live": True, "persona": "graymac"},
            {"session_id": "cccccccc-3", "name": "GrayMac", "machine": "redmac", "live": True}]
    assert apptools.pick(rows, "sprout bot")[0]["session_id"] == "aaaaaaaa-1"
    assert apptools.pick(rows, "Growth")[0]["session_id"] == "aaaaaaaa-1"  # by nickname
    assert apptools.pick(rows, "bbbbbbbb")[0]["session_id"] == "bbbbbbbb-2"  # by the start of the id
    assert apptools.pick(rows, "GrayMac")[1]["code"] == "ambiguous"
    assert apptools.pick(rows, "GrayMac", "graymac")[0]["session_id"] == "bbbbbbbb-2"
    assert apptools.pick(rows, "nobody")[1]["code"] == "unknown_session"


def test_sender_is_required_and_names_are_validated(tools, tmp_path):
    for name, kw in [("rename_session", {"session": "x", "name": "y"}), ("remove_empty_session", {"session": "x"}),
                     ("create_scratch_session", {"name": "y"}), ("set_session_nicknames", {"session": "x"}),
                     ("pin_session", {"session": "x"}), ("set_pin_order", {"sessions": []}),
                     ("set_session_voice", {"session": "x"})]:
        assert call(tools, name, sender="", **kw)["code"] == "bad_args", name
    assert call(tools, "rename_session", session="x", name="/exit", sender="op")["code"] == "bad_name"
    assert call(tools, "create_scratch_session", owner_quote=OWNER_YES, name="a\nb", sender="op")["code"] == "bad_name"
    assert acts(tmp_path) == []


def test_bridge_down_and_old_bridge_are_said_plainly(tools, monkeypatch):
    monkeypatch.setenv("FLEET_BLE_URL", f"http://127.0.0.1:{_free_port()}")
    assert call(tools, "rename_session", session="x", name="y", sender="op")["code"] == "bridge_down"
    assert call(tools, "app_sessions")["code"] == "bridge_down"


def test_list_rename_live_and_refusal(app, tools, tmp_path):
    rows = call(tools, "app_sessions")["sessions"]
    (g,) = [r for r in rows if r["session_id"] == SID]
    assert g["name"] == "SproutBot" and g["name_source"] == "claude" and g["live"] and g["pinned"] == 0
    if not app.has_rename:  # a bridge from before rename: said plainly, nothing typed
        out = call(tools, "rename_session", session="sproutbot", name="Sprout Bot", sender="operator")
        assert out["ok"] is False and out["code"] == "bridge_needs_update" and app.pane.log == []
        return
    out = call(tools, "rename_session", session="sproutbot", name="Sprout Bot", sender="operator")
    assert out["ok"] and out["renamed"] and out["route"] == "typed" and out["old"] == "SproutBot"
    assert app.pane.log == ["/rename Sprout Bot"]
    b = [json.loads(x) for x in (app.config_dir / "session_actions.jsonl").read_text().splitlines()][-1]
    assert b["by"] == "agent:operator" and b["old"] == "SproutBot" and b["new"] == "Sprout Bot"
    a = acts(tmp_path)[-1]
    assert (a["tool"], a["sender"], a["outcome"], a["old"], a["new"]) == \
        ("rename_session", "operator", "renamed", "SproutBot", "Sprout Bot")
    # busy: refused in plain words, nothing typed, the queue is offered
    app.pane.status = "busy"
    out = call(tools, "rename_session", session=SID[:8], name="Third", sender="operator")
    assert out["ok"] is False and out["code"] == "busy" and "it is working" in out["message"]
    assert "when_idle" in out["hint"] and app.pane.log == ["/rename Sprout Bot"]
    out = call(tools, "rename_session", session=SID[:8], name="Third", sender="operator", when_idle=True)
    assert out["ok"] and out["queued"] and out["reason"] == "it is working"
    (g,) = [r for r in call(tools, "app_sessions")["sessions"] if r["session_id"] == SID]
    assert g["rename_pending"]["name"] == "Third" and g["rename_pending"]["by"] == "agent:operator"
    assert [a["outcome"] for a in acts(tmp_path)] == ["renamed", "refused", "queued"]


def test_visible_session_needs_his_confirmed_spoken_yes(app, tools, tmp_path):
    """ No quote, a
    quote the fleet cannot find, or one only typed at the Mac: refused, nothing created."""
    before = set(app.meta)
    for quote, grade in (("", "none"), ("I never said this", "not_found"),
                         (TYPED_YES, "found_in_transcript")):
        out = call(tools, "create_scratch_session", name="Helper", sender="operator",
                   owner_quote=quote)
        assert out["ok"] is False and out["code"] == "needs_owner_yes" and out["grade"] == grade
        assert "explicit spoken yes" in out["message"] and "sub-agent" in out["message"]
    assert "not confirmed" in out["message"]
    assert set(app.meta) == before
    assert [(a["outcome"], a["why"]) for a in acts(tmp_path)] == [("refused", "needs_owner_yes")] * 3
    made = call(tools, "create_scratch_session", name="Helper", sender="operator",
                owner_quote=OWNER_YES)
    assert made["ok"] and made["session_id"] in app.meta
    assert tools["_checked"][-1] == ("operator", OWNER_YES)
    assert acts(tmp_path)[-1]["owner_quote"] == OWNER_YES


def test_without_an_owner_check_creating_is_refused(app, tmp_path):
    fastmcp = pytest.importorskip("mcp.server.fastmcp")
    mcp = fastmcp.FastMCP("t")
    apptools.register(mcp, fleet._ble, lambda: "testmac", tmp_path / "app-actions.jsonl")
    fn = {t.name: t.fn for t in mcp._tool_manager.list_tools()}["create_scratch_session"]
    out = json.loads(fn(name="Helper", sender="operator", owner_quote=OWNER_YES))
    assert out["code"] == "needs_owner_yes" and "cannot check owner quotes" in out["message"]


def test_create_then_remove_empty_and_refuse_one_with_turns(app, tools, tmp_path):
    made = call(tools, "create_scratch_session", owner_quote=OWNER_YES, name="Higher NORA", sender="operator")
    assert made["ok"] and made["name"] == "Higher NORA" and os.path.isdir(made["cwd"])
    again = call(tools, "create_scratch_session", owner_quote=OWNER_YES, name="higher nora", sender="operator")
    assert again["ok"] and "already answers to this name" in again["warnings"][0]
    assert call(tools, "remove_empty_session", session="Higher NORA", sender="operator")["code"] == "ambiguous"
    if not app.has_rename:  # a bridge from before remove: said plainly, nothing removed
        out = call(tools, "remove_empty_session", session=made["session_id"][:8], sender="operator")
        assert out["ok"] is False and out["code"] == "bridge_needs_update" and made["session_id"] in app.meta
        return
    out = call(tools, "remove_empty_session", session=made["session_id"][:8], sender="operator")
    assert out["ok"] and out["removed"] and out["turns"] == 0 and not os.path.exists(made["cwd"])
    assert made["session_id"] not in app.meta and again["session_id"] in app.meta
    # one with a conversation is never removed
    tx = tmp_path / "t.jsonl"
    tx.write_text('{"type":"user"}\n{"type":"assistant"}\n')
    app.relay_file_finder = lambda sid, cwd: tx if sid == again["session_id"] else None
    out = call(tools, "remove_empty_session", session=again["session_id"], sender="operator")
    assert out["ok"] is False and out["code"] == "has_turns" and "not removed" in out["message"]
    assert again["session_id"] in app.meta and tx.exists()
    # and a session that is not a scratch session is refused
    out = call(tools, "remove_empty_session", session=SID, sender="operator")
    assert out["ok"] is False and out["code"] in ("not_scratch", "open_in_terminal")
    assert [(a["tool"], a["outcome"]) for a in acts(tmp_path)] == [
        ("create_scratch_session", "created"), ("create_scratch_session", "created"),
        ("remove_empty_session", "refused"), ("remove_empty_session", "removed"),
        ("remove_empty_session", "refused"), ("remove_empty_session", "refused")]


def test_nicknames_pins_and_voice(app, tools, tmp_path):
    out = call(tools, "set_session_nicknames", session="SproutBot", sender="operator", add="Growth")
    assert out["ok"] and out["nicknames"] == ["Growth"]
    out = call(tools, "set_session_nicknames", session="Growth", sender="operator", add="Grow Bot")
    assert out["nicknames"] == ["Growth", "Grow Bot"]
    out = call(tools, "set_session_nicknames", session="SproutBot", sender="operator", remove="growth")
    assert out["nicknames"] == ["Grow Bot"]
    assert call(tools, "set_session_nicknames", session="SproutBot", sender="operator")["nicknames"] == ["Grow Bot"]
    assert call(tools, "set_session_nicknames", session="SproutBot", sender="operator", nicknames=[])["nicknames"] == []
    assert call(tools, "set_session_nicknames", session="SproutBot", sender="operator",
                nicknames=list("abcdef"))["code"] == "too_many"

    a = call(tools, "create_scratch_session", owner_quote=OWNER_YES, name="Alpha", sender="operator")
    assert call(tools, "pin_session", session="SproutBot", sender="operator")["pins"] == ["SproutBot"]
    assert call(tools, "pin_session", session="Alpha", sender="operator")["pins"] == ["SproutBot", "Alpha"]
    assert call(tools, "pin_session", session="Alpha", sender="operator")["note"] == "Already pinned there."
    assert call(tools, "pin_session", session="Alpha", sender="operator", position=1)["pins"] == ["Alpha", "SproutBot"]
    rows = {r["name"]: r["pinned"] for r in call(tools, "app_sessions")["sessions"]}
    assert rows["Alpha"] == 1 and rows["SproutBot"] == 2
    assert call(tools, "set_pin_order", sessions=["SproutBot"], sender="operator")["pins"] == ["SproutBot", "Alpha"]
    assert call(tools, "set_pin_order", sessions=["nobody"], sender="operator")["ok"] is False
    assert call(tools, "pin_session", session=a["session_id"], sender="operator", pinned=False)["pins"] == ["SproutBot"]
    assert app.pins.get()["pins"][0]["dir"].endswith("/SproutBot")

    assert call(tools, "set_session_voice", session="SproutBot", sender="operator", speed=9)["code"] == "bad_speed"
    out = call(tools, "set_session_voice", session="SproutBot", sender="operator", speed=1.25)
    assert out["ok"] and out["speed"] == 1.25
    assert app.voices.get(SID, None)["speed"] == 1.25
    out = call(tools, "set_session_voice", session="SproutBot", sender="operator", speed=4)  # up to 4x (2026-11-12)
    assert out["ok"] and out["speed"] == 4.0
    out = call(tools, "set_session_voice", session="SproutBot", sender="operator", speed=1.25)
    logged = acts(tmp_path)
    assert all(a["sender"] == "operator" for a in logged)
    assert {a["tool"] for a in logged} == {"set_session_nicknames", "create_scratch_session", "pin_session",
                                           "set_pin_order", "set_session_voice"}
    assert app.pane.log == []  # none of these type into a terminal


PARITY_TOOLS = {"set_default_voice", "archive_session", "unarchive_session", "app_machines", "set_machine_name",
                "app_updates", "session_receipts", "update_now"}


def test_parity_leftovers_are_registered_and_need_a_sender(tools, tmp_path, monkeypatch):
    assert PARITY_TOOLS <= set(tools)
    monkeypatch.delenv("FLEET_MCP_ONLY", raising=False)
    assert PARITY_TOOLS <= {t.name for t in fleet.build_mcp()._tool_manager.list_tools()}
    for name, kw in [("set_default_voice", {}), ("archive_session", {"session": "x"}),
                     ("unarchive_session", {"session": "x"}), ("set_machine_name", {"machine": "x", "display": "y"})]:
        assert call(tools, name, sender="", **kw)["code"] == "bad_args", name
    assert acts(tmp_path) == []


def test_greeting_and_default_voice(app, tools, tmp_path):
    out = call(tools, "set_session_voice", session="SproutBot", sender="operator", greeting="  Yes, {name}?  ")
    assert out["ok"] and out["greeting"] == "Yes, {name}?" and app.voices.get(SID, None)["greeting"] == "Yes, {name}?"
    assert call(tools, "set_session_voice", session="SproutBot", sender="operator")["greeting"] == "Yes, {name}?"
    assert call(tools, "set_session_voice", session="SproutBot", sender="operator", greeting="a\x07b")["code"] == "bad_greeting"
    assert call(tools, "set_session_voice", session="SproutBot", sender="operator", greeting="x" * 201)["code"] == "bad_greeting"
    out = call(tools, "set_session_voice", session="SproutBot", sender="operator", greeting="")
    assert out["ok"] and not out.get("greeting") and "greeting" not in app.voices.get(SID, None)

    before = call(tools, "set_default_voice", sender="operator")
    assert before["ok"] and before["voice"] == app.voices.defaults["voice"]
    assert call(tools, "set_default_voice", sender="operator", speed=4.5)["code"] == "bad_speed"
    out = call(tools, "set_default_voice", sender="operator", speed=1.3)
    assert out["ok"] and out["speed"] == 1.3 and app.voices.defaults["speed"] == 1.3
    a = acts(tmp_path)[-1]
    assert (a["tool"], a["sender"], a["outcome"], a["new"]) == ("set_default_voice", "operator", "saved", {"speed": 1.3})


def test_archive_unarchive_and_an_empty_one_is_removed(app, tools, tmp_path):
    keep = call(tools, "create_scratch_session", owner_quote=OWNER_YES, name="Keeper", sender="operator")
    empty = call(tools, "create_scratch_session", owner_quote=OWNER_YES, name="Nothing Yet", sender="operator")
    if not app.has_rename:
        assert call(tools, "archive_session", session="Keeper", sender="operator")["code"] == "bridge_needs_update"
        return
    tx = tmp_path / "keeper.jsonl"
    tx.write_text('{"type":"user"}\n{"type":"assistant"}\n')
    app.relay_file_finder = lambda sid, cwd: tx if sid == keep["session_id"] else None
    out = call(tools, "archive_session", session="Keeper", sender="operator")
    assert out["ok"] and out["archived"] and not out["removed"] and tx.exists()
    names = [r["name"] for r in call(tools, "app_sessions", include_closed=True)["sessions"]]
    assert "Keeper" not in names and app.meta[keep["session_id"]]["hidden"] is True
    assert call(tools, "unarchive_session", session="Nothing Yet", sender="operator")["code"] == "unknown_session"
    out = call(tools, "unarchive_session", session="keeper", sender="operator")
    assert out["ok"] and out["archived"] is False and "hidden" not in app.meta[keep["session_id"]]
    assert "Keeper" in [r["name"] for r in call(tools, "app_sessions", include_closed=True)["sessions"]]
    out = call(tools, "archive_session", session="Nothing Yet", sender="operator")
    assert out["ok"] and out["removed"] is True and empty["session_id"] not in app.meta
    out = call(tools, "archive_session", session=SID, sender="operator")  # a terminal session: refused
    assert out["ok"] is False and out["code"] in ("not_scratch", "open_in_terminal")
    b = [json.loads(x) for x in (app.config_dir / "session_actions.jsonl").read_text().splitlines()]
    assert {"agent:operator"} == {x["by"] for x in b if x["action"] in ("archive", "unarchive")}
    assert [(a["tool"], a["outcome"]) for a in acts(tmp_path) if a["tool"] != "create_scratch_session"] == [
        ("archive_session", "archived"), ("unarchive_session", "refused"), ("unarchive_session", "restored"),
        ("archive_session", "removed"), ("archive_session", "refused")]


def test_machines_updates_and_receipts(app, tools, tmp_path, monkeypatch):
    from app import remote
    here = app.machine
    got = call(tools, "app_machines")
    assert got["ok"] and got["local"] == here and got["machines"][0]["machine"] == here
    # where each Mac is (macplaces.py, Dec 10): a plain word, never an address or a hash
    assert got["machines"][0].get("place") in ("shop", "home", "place", "unknown")
    assert got["owner"]["place"] and "fp" not in json.dumps(got) and "gw" not in json.dumps(got)
    assert call(tools, "set_machine_name", machine="nowhere", sender="operator", display="X")["code"] == "unknown_machine"
    assert call(tools, "set_machine_name", machine=here, sender="operator")["code"] == "bad_args"
    assert call(tools, "set_machine_name", machine=here, sender="operator", display="x" * 41)["code"] == "bad_name"
    out = call(tools, "set_machine_name", machine=here.upper(), sender="operator", display="Desk  Mac", emoji="🖥️")
    assert out["ok"] and out["display"] == "Desk Mac" and out["emoji"] == "🖥️"
    assert json.loads((app.config_dir / "machines.json").read_text())["display"][here] == "Desk Mac"
    out = call(tools, "set_machine_name", machine=here, sender="operator", reset=True)
    assert out["ok"] and out["display"] == here

    monkeypatch.setattr(remote, "local_update_status", lambda *a, **k: {"commit": "abc1234", "behind": 0})
    from app import main
    main._updates_cache.update(at=0.0, data=None)
    up = call(tools, "app_updates")
    assert up["ok"] and up["machines"][0]["machine"] == here and up["machines"][0]["commit"] == "abc1234"

    app.receipts.on_event(SID, {"type": "sentence", "turn_id": "t1", "index": 0, "text": "Done."})
    app.receipts.on_event(SID, {"type": "sentence", "turn_id": "t1", "index": 1, "text": "Shipped it."})
    app.receipts.report(SID, "t1", heard=[0], seen=False)
    # Off by default (shareSeenStateWithAgents): no seen or heard state reaches the agent.
    off = call(tools, "session_receipts", session="SproutBot")
    assert off == {"ok": False, "code": "off", "message": off["message"]} and "replies" not in off
    from app.settings import SettingsStore
    SettingsStore(app.config_dir / "settings.json").put("global", {"shareSeenStateWithAgents": True}, "test")
    r = call(tools, "session_receipts", session="SproutBot")
    (t,) = r["replies"]
    # Only playback facts (A19, 2026-12-06): "seen" was a guess that proved unreliable.
    assert r["ok"] and t["sentences"] == 2 and t["heard"] == 1 and "seen" not in t
    assert t["first_unheard"] == "Shipped it." and re.search(r"\d:\d\d [AP]M$", t["when"]) and "texts" not in t
    assert {a["tool"] for a in acts(tmp_path)} == {"set_machine_name"}  # reads are not logged


def _post(path, body):
    import urllib.request
    req = urllib.request.Request(os.environ["FLEET_BLE_URL"] + path, data=json.dumps(body).encode(), method="POST",
                                 headers={"Content-Type": "application/json"})
    urllib.request.urlopen(req, timeout=5).read()


def test_settings_tools_round_trip(app, tools, tmp_path):
    from app import main
    main._wire_ble(main.app)  # the device book (app_devices); lifespan is off in this fixture
    assert {"app_settings", "set_app_setting"} <= set(tools)
    assert call(tools, "set_app_setting", key="rosterSort", value="name", sender="")["code"] == "bad_args"
    got = call(tools, "app_settings")
    assert got["ok"] and [s["key"] for s in got["settings"]] == ["developerMode"] and got["schema"]["sttMode"]["scope"] == "device"  # the Developer mode migration row (Dec 8)
    # global
    out = call(tools, "set_app_setting", key="rosterSort", value="machine", sender="operator")
    assert out["ok"] and out["scope"] == "global" and out["value"] == "machine" and out["changed"]
    out = call(tools, "set_app_setting", key="wakeEndPhrases", value="Over and out, send it", sender="operator")
    assert out["value"] == ["over and out", "send it"]
    assert call(tools, "set_app_setting", key="showTest", value="true", sender="operator")["value"] is True
    # per device: the one he is using now, or by name
    (app.config_dir / "active_device.json").unlink(missing_ok=True)
    main.app.state.active_device = None
    assert call(tools, "set_app_setting", key="pauseSec", value=3, sender="operator")["code"] == "no_device"
    _post("/api/device/active", {"device_id": "dev-phone1", "name": "iPhone"})
    _post("/api/device/hello", {"device_id": "dev-phone1", "name": "iPhone", "shell": "ios"})
    out = call(tools, "set_app_setting", key="pauseSec", value="3", sender="operator")
    assert out["ok"] and out["scope"] == "device:dev-phone1" and out["value"] == 3 and out["for"] == "iPhone"
    out = call(tools, "set_app_setting", key="sttMode", value="parakeet", sender="operator", device="iphone")
    assert out["ok"] and out["scope"] == "device:dev-phone1"
    assert call(tools, "set_app_setting", key="sttMode", value="mac", sender="operator", device="nobody")["code"] == "unknown_device"
    # per session
    assert call(tools, "set_app_setting", key="readAll", value=False, sender="operator")["code"] == "bad_args"
    out = call(tools, "set_app_setting", key="readAll", value=False, sender="operator", session="SproutBot")
    assert out["ok"] and out["scope"] == f"session:{SID}" and out["for"] == "SproutBot"
    # refusals: a bad value, an unknown key, safety gates, voice lives elsewhere
    assert call(tools, "set_app_setting", key="rosterSort", value="chaos", sender="operator")["code"] == "bad_value"
    assert call(tools, "set_app_setting", key="nope", value=1, sender="operator")["code"] == "unknown_key"
    for k in ("bleAllow", "permissionMode", "pairing", "approvals"):
        out = call(tools, "set_app_setting", key=k, value=True, sender="operator")
        assert out["ok"] is False and out["code"] == "safety", k
    assert "set_default_voice" in call(tools, "set_app_setting", key="voice", value="af_heart", sender="operator")["message"]
    # read back, then reset
    got = call(tools, "app_settings")
    by_key = {(s["key"], s["scope"]): s for s in got["settings"]}
    assert by_key[("rosterSort", "global")]["value"] == "machine" and by_key[("rosterSort", "global")]["by"] == "agent:operator"
    assert re.search(r"\d:\d\d [AP]M$", by_key[("rosterSort", "global")]["when"])
    assert by_key[("pauseSec", "device:dev-phone1")]["device_name"] == "iPhone"
    assert {s["scope"] for s in call(tools, "app_settings", device="iPhone")["settings"]} == {"global", "device:dev-phone1"}
    out = call(tools, "set_app_setting", key="rosterSort", sender="operator", reset=True)
    assert out["ok"] and out["value"] is None
    assert ("rosterSort", "global") not in {(s["key"], s["scope"]) for s in call(tools, "app_settings")["settings"]}
    # logged on both sides: who, what, when
    bridge_log = [json.loads(x) for x in (app.config_dir / "settings_log.jsonl").read_text().splitlines()
                  if not str(json.loads(x).get("by") or "").startswith("migration:")]  # Developer mode (Dec 8)
    assert len(bridge_log) == 7 and {x["by"] for x in bridge_log} == {"agent:operator"} and all(x["ts"] for x in bridge_log)
    mine = [a for a in acts(tmp_path) if a["tool"] == "set_app_setting"]
    assert [a["outcome"] for a in mine].count("saved") == 6 and mine[-1]["outcome"] == "reset"
    assert {a["key"] for a in mine if a["outcome"] == "refused"} >= {"bleAllow", "permissionMode", "rosterSort", "nope"}


def test_phone_shell_settings_through_the_tools(app, tools, tmp_path):
    """The iPhone shell's Connection settings (linkEnabled, linkMode, read-only linkStatus) and
    keepAwake: the phone reports them, an agent's change is pending until the phone applies it,
    an unsafe route change is refused, and the paired Macs stay read only."""
    import urllib.request
    from app import main
    main._wire_ble(main.app)

    def put(path, body):
        req = urllib.request.Request(os.environ["FLEET_BLE_URL"] + path, data=json.dumps(body).encode(), method="PUT",
                                     headers={"Content-Type": "application/json"})
        return json.loads(urllib.request.urlopen(req, timeout=5).read())

    _post("/api/device/hello", {"device_id": "dev-phone1", "name": "iPhone", "shell": "ios"})
    up = {"switch": True, "enabled": True, "mode": "auto", "state": "direct", "tailscale": True,
          "macs": [{"id": "m1", "name": "Mac"}], "keepAwake": True}
    out = call(tools, "set_app_setting", key="linkMode", value="link", sender="operator", device="iPhone")
    assert out["ok"] is False and out["code"] == "unsafe"  # nothing reported yet
    put("/api/settings/native", {"device": "dev-phone1", "status": up})
    got = call(tools, "app_settings", device="iPhone")
    keys = {s["key"]: s for s in got["settings"] if s["scope"] == "device:dev-phone1"}
    assert keys["linkMode"]["value"] == "auto" and keys["linkStatus"]["value"]["macs"][0]["name"] == "Mac"
    assert got["schema"]["linkStatus"]["readonly"] is True and got["schema"]["linkMode"]["native"] == "link"
    out = call(tools, "set_app_setting", key="linkMode", value="link", sender="operator", device="iPhone")
    assert out["ok"] and out["pending"] is True and "next time" in out["note"]
    keys = {s["key"]: s for s in call(tools, "app_settings", device="iPhone")["settings"]}
    assert keys["linkMode"]["pending"] is True and keys["linkMode"]["by"] == "agent:operator"
    put("/api/settings/native", {"device": "dev-phone1", "status": {**up, "mode": "link"}})
    keys = {s["key"]: s for s in call(tools, "app_settings", device="iPhone")["settings"]}
    assert "pending" not in keys["linkMode"] and re.search(r"[AP]M$", keys["linkMode"]["applied"])
    out = call(tools, "set_app_setting", key="linkStatus", value={"macs": []}, sender="operator", device="iPhone")
    assert out["ok"] is False and out["code"] == "read_only"
    put("/api/settings/native", {"device": "dev-phone1", "status": {**up, "mode": "link", "tailscale": False}})
    out = call(tools, "set_app_setting", key="linkEnabled", value=False, sender="operator", device="iPhone")
    assert out["ok"] is False and out["code"] == "unsafe" and "Tailscale" in out["message"]
    mine = [a for a in acts(tmp_path) if a["tool"] == "set_app_setting"]
    assert [a["outcome"] for a in mine] == ["refused", "saved", "refused", "refused"]
    assert mine[1]["old"] == "auto" and mine[1]["new"] == "link"


def test_button_tools_read_and_set_through_the_bridge(app, tools, tmp_path):
    """app_buttons / set_button_action: the phone's button map (the per-device setting buttonMap,
    checked by the bridge against voice/web/buttonactions.js). Device choice stays his."""
    import urllib.request
    from app import main
    main._wire_ble(main.app)
    main.app.state.settings = None  # the settings store of this test's config folder, not an earlier test's
    assert {"app_buttons", "set_button_action"} <= set(tools)
    _post("/api/device/active", {"device_id": "dev-phone1", "name": "iPhone"})
    _post("/api/device/hello", {"device_id": "dev-phone1", "name": "iPhone", "shell": "ios"})
    got = call(tools, "app_buttons")
    assert got["ok"] and got["buttons"] == [] and "Use as my button" in got["message"]
    ids = {c["id"]: c for c in got["choices"]}
    assert ids["talk"]["hold"] and not ids["talk"]["press"] and "locked_note" in ids["handsfree"] and "locked_note" not in ids["cancel"]
    assert call(tools, "set_button_action", button="ch_up", slot="press", action="stop", sender="operator")["code"] == "no_button"
    # The phone pushed its map (the defaults for the SMART), as the page does after .
    bid = "00000000-0000-0000-0000-0000000B0771"
    pmap = {"target": "screen", "gapMs": 400, "devices": {bid: {"name": "PTT-M1A2B", "buttons": {
        "ptt": {"press": None, "hold": "talk"}, "ch_up": {"press": "cancel", "hold": None}, "ch_down": {"press": "sendQuiet", "hold": None}}}}}
    body = {"scope": "device:dev-phone1", "values": {"buttonMap": pmap}, "device": "dev-phone1"}
    urllib.request.urlopen(urllib.request.Request(os.environ["FLEET_BLE_URL"] + "/api/settings", data=json.dumps(body).encode(),
                                                  method="PUT", headers={"Content-Type": "application/json"}), timeout=5).read()
    got = call(tools, "app_buttons")
    by = {b["button"]: b for b in got["buttons"]}
    assert by["ptt"]["hold"]["label"] == "Hold to talk" and "lock screen talk" in by["ptt"]["hold"]["locked_note"]
    assert by["ch_up"]["press"]["id"] == "cancel" and by["ch_down"]["press"]["label"] == "Send silently (reply waits)"
    assert got["talk_goes_to"] == "the session on screen"
    # He asks by voice: channel down hold = talk to the operator; by words, not ids.
    out = call(tools, "set_button_action", button="channel down", slot="hold", action="Talk to the operator", sender="operator")
    assert out["ok"] and out["button"] == "ch_down" and out["action"]["id"] == "operator" and out["was"]["id"] is None and out["changed"]
    out = call(tools, "set_button_action", button="ptt", slot="hold", action="Tap to start, tap to send", sender="operator")
    assert out["code"] == "wrong_slot" and "press" in out["message"]
    assert call(tools, "set_button_action", button="ch_up", slot="press", action="fly", sender="operator")["code"] == "unknown_action"
    assert call(tools, "set_button_action", button="volume", slot="press", action="stop", sender="operator")["code"] == "unknown_button"
    assert call(tools, "set_button_action", button="ch_up", slot="both", action="stop", sender="operator")["code"] == "bad_args"
    assert call(tools, "set_button_action", button="ch_up", slot="press", action="stop", sender="")["code"] == "bad_args"
    out = call(tools, "set_button_action", button="ch_up", slot="press", action="nothing", sender="operator")
    assert out["ok"] and out["action"]["id"] is None and out["was"]["id"] == "cancel"
    by = {b["button"]: b for b in call(tools, "app_buttons")["buttons"]}
    assert by["ch_down"]["hold"]["id"] == "operator" and by["ch_up"]["press"]["id"] is None
    log = [a for a in acts(tmp_path) if a["tool"] == "set_button_action"]
    assert [a["outcome"] for a in log].count("saved") == 2 and all(a["sender"] == "operator" for a in log)
    bridge_log = [json.loads(x) for x in (app.config_dir / "settings_log.jsonl").read_text().splitlines()]
    assert [x["by"] for x in bridge_log if x["key"] == "buttonMap"] == ["dev-phone1", "agent:operator", "agent:operator"]
    # Press counts on the talk button (2026-11-19): this map was saved before the press defaults
    # changed (no pv), so its double press stays swap to the previous agent (written out).
    by = {b["button"]: b for b in call(tools, "app_buttons")["buttons"]}
    assert by["ptt"]["presses"]["Double press"]["id"] == "swap" and by["ptt"]["presses"]["Triple press"]["id"] == "pin2"
    assert by["ch_up"]["presses"]["Double press"]["id"] is None  # a side button's counts: nothing by default
    out = call(tools, "set_button_action", button="big button", slot="double", action="Talk to pinned agent 1", sender="operator")
    assert out["ok"] and out["slot"] == "double press" and out["action"]["id"] == "pin1" and out["was"]["id"] == "swap"
    out = call(tools, "set_button_action", button="ptt", slot="4 presses", action=f"agent:{SID}", sender="operator")
    assert out["ok"] and out["action"]["id"] == f"agent:{SID}"
    out = call(tools, "set_button_action", button="ptt", slot="triple", action="Hold to talk", sender="operator")
    assert out["code"] == "wrong_slot"
    out = call(tools, "set_button_action", button="ch_up", slot="double", action="stop", sender="operator")
    assert out["ok"] and out["action"]["id"] == "stop" and out["was"]["id"] is None  # side keys count presses too (2026-11-19)
    assert call(tools, "set_button_action", button="ptt", slot="1", action="stop", sender="operator")["code"] == "bad_args"
    by = {b["button"]: b for b in call(tools, "app_buttons")["buttons"]}
    assert by["ptt"]["presses"]["Double press"]["id"] == "pin1" and by["ptt"]["presses"]["4 presses"]["session_id"] == SID


def test_terminal_prompt_read_and_answered_by_an_agent(app, tools, tmp_path, monkeypatch):
    """What a human can do on the app's Needs you card, an agent can do here: read the menu,
    pick an option, type into its free-text option, cancel. Same fingerprint guard; never a
    permission prompt (human_only); only with the bridge's agent key from this Mac."""
    from app import paneprompts as ppm
    key = tmp_path / "bridge-agent.key"
    monkeypatch.setattr(ppm, "AGENT_KEY", key)
    monkeypatch.setattr(apptools, "AGENT_KEY", key)
    monkeypatch.setattr(ppm, "ACTION_LOG", tmp_path / "approvals.jsonl")
    monkeypatch.setattr(ppm, "SETTLE_S", 0.5)
    monkeypatch.setattr(ppm, "STEP_S", 0.01)
    panes = Path(__file__).resolve().parent / "fixtures" / "panes"
    screen = {"name": "prompt_question_live"}
    moves = {("prompt_question_live", "4"): "prompt_question_typing", ("prompt_question_live", "2"): "idle_empty",
             ("prompt_question_typed", "Enter"): "idle_empty", ("prompt_question_live", "Escape"): "idle_empty",
             ("prompt_bash", "1"): "idle_empty"}
    keys, texts = [], []

    async def capture(pane):
        return (panes / f"{screen['name']}.txt").read_text()

    async def send_key(pane, k):
        keys.append(k)
        screen["name"] = moves.get((screen["name"], k), screen["name"])

    async def send_text(pane, text):
        texts.append(text)
        if screen["name"] == "prompt_question_typing" and text == "Rabbit":
            screen["name"] = "prompt_question_typed"
    app.pane.capture, app.pane.send_key, app.pane.send_text = capture, send_key, send_text

    out = call(tools, "terminal_prompt", session="SproutBot", sender="OperatorLab")
    assert out["code"] == "no_agent_key"
    ppm.agent_key()
    assert call(tools, "terminal_prompt", session="SproutBot", sender="")["code"] == "bad_args"
    v = call(tools, "terminal_prompt", session="SproutBot", sender="OperatorLab")
    assert v["ok"] and v["kind"] == "choice" and v["question"] == "Which pet would you get?" and v["cancel"] is True
    assert [(o["choice"], o["label"], o.get("takes_text", False)) for o in v["options"]][3] == (4, "Type something.", True)
    assert "human_only" not in v and keys == []

    stale = call(tools, "answer_terminal_prompt", session="SproutBot", sender="OperatorLab", fingerprint="0" * 20, choice=2)
    assert stale["ok"] is False and stale["code"] == "changed" and keys == []
    out = call(tools, "answer_terminal_prompt", session="SproutBot", sender="OperatorLab",
               fingerprint=v["fingerprint"], choice=4, text="Rabbit")
    assert out["ok"] and out["taken"] is True and keys == ["4", "Enter"] and texts == ["Rabbit"], out
    assert acts(tmp_path)[-1]["tool"] == "answer_terminal_prompt" and acts(tmp_path)[-1]["outcome"] == "taken"

    screen["name"] = "prompt_question_live"
    v = call(tools, "terminal_prompt", session="SproutBot", sender="OperatorLab")
    out = call(tools, "answer_terminal_prompt", session="SproutBot", sender="OperatorLab", fingerprint=v["fingerprint"], cancel=True)
    assert out["ok"] and out["taken"] and keys[-1] == "Escape"

    screen["name"] = "prompt_bash"  # a permission prompt: Casey's call
    v = call(tools, "terminal_prompt", session="SproutBot", sender="OperatorLab")
    assert v["human_only"] is True
    n = len(keys)
    out = call(tools, "answer_terminal_prompt", session="SproutBot", sender="OperatorLab", fingerprint=v["fingerprint"], choice=1)
    assert out["ok"] is False and out["code"] == "human_only" and len(keys) == n


def test_stop_agent_task_through_the_bridge(app, tools, tmp_path, monkeypatch):
    """The Stop button's parity tool: one Escape while it works, refused at a question,
    nothing while idle; every call logged with who asked."""
    from app import stoptask
    monkeypatch.setattr(stoptask, "CONFIRM_S", 0.5)
    monkeypatch.setattr(stoptask, "STEP_S", 0.02)
    monkeypatch.setattr(stoptask, "_last_escape", {})
    panes = Path(__file__).resolve().parent / "fixtures" / "panes"
    screen = {"name": "stop_busy_tool"}
    keys = []

    async def capture(pane):
        return (panes / f"{screen['name']}.txt").read_text()

    async def send_key(pane, key):
        keys.append(key)
        if key == "Escape" and screen["name"] == "stop_busy_tool":
            screen["name"] = "stop_interrupted"
    app.pane.capture, app.pane.send_key = capture, send_key
    assert call(tools, "stop_agent_task", session="SproutBot", sender="")["code"] == "bad_args"

    app.pane.status = "busy"
    out = call(tools, "stop_agent_task", session="SproutBot", sender="OperatorLab")
    assert out["ok"] is True and out["outcome"] == "stopped" and keys == ["Escape"], out
    assert acts(tmp_path)[-1]["tool"] == "stop_agent_task" and acts(tmp_path)[-1]["outcome"] == "stopped"

    screen["name"] = "prompt_bash"  # a permission prompt: Escape would answer it
    monkeypatch.setattr(stoptask, "_last_escape", {})
    out = call(tools, "stop_agent_task", session="SproutBot", sender="OperatorLab")
    assert out["ok"] is False and out["code"] == "question" and "not working" in out["message"] and keys == ["Escape"]

    screen["name"], app.pane.status = "idle_empty", "idle"
    out = call(tools, "stop_agent_task", session="SproutBot", sender="OperatorLab")
    assert out["outcome"] == "not_running" and keys == ["Escape"]


def test_places_tools_round_trip(app, tools, tmp_path, monkeypatch):
    """places, set_place, remove_place, subscribe_place: refused until Casey allows the agent
    (Settings > Places), then through the bridge, logged with the sender, and never a
    coordinate in an answer or the actions log. No tool can change who is allowed."""
    from app.places import PlacesStore
    casey = PlacesStore(app.config_dir)  # what his switch in the app writes (the bridge's /api/places/access)
    assert {"places", "set_place", "remove_place", "subscribe_place"} <= set(tools)
    assert call(tools, "places", sender="")["code"] == "bad_args"
    assert call(tools, "set_place", name="shop", lat=40.5, lon=-105.25, sender="")["code"] == "bad_args"
    # nobody is allowed by default, the operator included
    for out in (call(tools, "places", sender="operator"),
                call(tools, "set_place", name="Shop", lat=40.1, lon=-105.6, sender="operator"),
                call(tools, "remove_place", name="shop", sender="operator"),
                call(tools, "subscribe_place", place="*", kind="enter", session="SproutBot", sender="operator")):
        assert out["ok"] is False and out["code"] == "not_allowed" and "Settings > Places" in out["message"], out
    # an agent cannot allow itself: no tool for it, and the settings tool refuses such a key
    assert not [t for t in tools if "access" in t or ("allow" in t and "place" in t)]
    assert call(tools, "set_app_setting", key="placesAllow", value=["operator"], sender="operator")["ok"] is False
    casey.set_access({"name": "operator", "persona": "operator"}, True, by="iPhone (dev-1)")
    out = call(tools, "set_place", name="Shop", lat=40.123456, lon=-105.654321, sender="operator")
    assert out == {"ok": True, "name": "shop", "radius_m": 150}
    assert call(tools, "set_place", name="shop", radius_m=300, sender="operator")["radius_m"] == 300
    assert call(tools, "set_place", name="nowhere", radius_m=300, sender="operator")["code"] == "unknown_place"
    assert call(tools, "set_place", name="x", lat=1, lon=1, radius_m=5, sender="operator")["ok"] is False
    assert call(tools, "set_place", name="x", lat=1, sender="operator")["code"] == "bad_args"
    # here=true with no app open: said plainly
    assert call(tools, "set_place", name="home", here=True, sender="operator")["code"] == "no_app"
    got = call(tools, "places", sender="operator")
    assert got["ok"] and [p["name"] for p in got["places"]] == ["shop"] and got["places"][0]["radius_m"] == 300
    assert got["allowed"] == ["operator"]
    assert got["subscriptions"]["shop"] == {"enter": ["operator"], "exit": []} and got["here"] == []  # departures: nobody
    assert call(tools, "subscribe_place", place="*", kind="enter", session="SproutBot",
                sender="OKRbot")["code"] == "not_allowed"
    out = call(tools, "subscribe_place", place="*", kind="enter", session="SproutBot", sender="operator")
    assert out["ok"] and out["session"] == SID and out["name"] == "SproutBot"
    assert out["dormant"] is True and "Settings > Places" in out["message"]  # SproutBot itself is not allowed
    assert call(tools, "subscribe_place", place="shop", kind="dwell", session="SproutBot", sender="operator")["code"] == "bad_kind"
    assert call(tools, "subscribe_place", place="shop", kind="enter", session="Nobody", sender="operator")["code"] == "unknown_session"
    got = call(tools, "places", sender="operator")
    here = f"{SID}@{app.machine}"  # the row's Mac (the bridge's own: delivered there without ssh)
    assert got["subscriptions"]["shop"]["enter"] == ["operator"] and got["dormant"][0]["session"] == here
    casey.set_access({"name": "SproutBot", "session_id": SID, "machine": app.machine}, True, by="iPhone (dev-1)")
    got = call(tools, "places", sender="SproutBot")  # allowed by its name too
    assert got["subscriptions"]["shop"]["enter"] == [here, "operator"] and got["subscriptions"]["*"]["enter"] == [here]
    assert got["dormant"] == []
    out = call(tools, "remove_place", name="shop", sender="operator")
    assert out["ok"] and call(tools, "places", sender="operator")["places"] == []
    assert call(tools, "remove_place", name="shop", sender="operator")["ok"] is False
    blob = json.dumps(got) + (tmp_path / "app-actions.jsonl").read_text()
    assert "40.12" not in blob and "105.65" not in blob
    assert [a["tool"] for a in acts(tmp_path)].count("set_place") >= 3


def test_places_all_agents_is_his_choice_only(app, tools, tmp_path):
    """Casey's "All agents" (Settings > Places): no tool turns it on; once he has, any agent may
    read places, allowed shows "*" first, and the per-agent list is reported as it is."""
    from app.places import PlacesStore
    casey = PlacesStore(app.config_dir)
    for key in ("placesAllowAll", "placesAllAgents", "all_agents", "allAgents"):
        assert call(tools, "set_app_setting", key=key, value=True, sender="operator")["ok"] is False, key
    assert not [t for t in tools if "access" in t or "all_agents" in t or ("allow" in t and "place" in t)]
    assert call(tools, "places", sender="SproutBot")["code"] == "not_allowed"
    casey.set_access({"name": "operator", "persona": "operator"}, True, by="iPhone (dev-1)")
    got = call(tools, "places", sender="operator")
    assert got["allowed"] == ["operator"] and got["all_agents"] is False
    # GTD pass 1b: where he is as the Context tags that fit, never a place name in it
    assert set(got["contexts"]) <= {"voice", "screen", "desk", "shop"} and got["contexts"]
    assert got["contexts_why"] in ("driving", "location-unknown", "known")
    # contextFilter is an ordinary setting an agent may switch (no UI); off, then back on
    assert call(tools, "set_app_setting", key="contextFilter", value=False, sender="operator")["ok"] is True
    assert call(tools, "set_app_setting", key="contextFilter", reset=True, sender="operator")["ok"] is True
    casey.set_all_agents(True, by="iPhone (dev-1)")
    got = call(tools, "places", sender="SproutBot")
    assert got["ok"] and got["allowed"] == ["*", "operator"] and got["all_agents"] is True
    casey.set_all_agents(False, by="iPhone (dev-1)")
    assert call(tools, "places", sender="SproutBot")["code"] == "not_allowed"
    assert call(tools, "places", sender="operator")["allowed"] == ["operator"]


def test_places_notes_are_shown_but_never_set_by_an_agent(app, tools, tmp_path):
    """Each place carries Casey's note ("What agents should know here"); here_notes gives the
    note of where he is now; no tool can set or change a note, and set_place keeps it."""
    import inspect
    from app.places import PlacesStore
    casey = PlacesStore(app.config_dir)
    casey.set_access({"name": "operator", "persona": "operator"}, True, by="iPhone (dev-1)")
    assert "note" not in inspect.signature(tools["set_place"]).parameters
    # the one tool that writes a note is save_place_note, and only on his own words
    assert [t for t in tools if "note" in t] == ["save_place_note"]
    for kw in ({}, {"owner_words": "please save the home note"}):  # none, or not confirmed (the fake grades not_found)
        out = call(tools, "save_place_note", place="home", note="agent words", sender="operator", **kw)
        assert out["ok"] is False and out["code"] in ("no_words", "not_confirmed"), out
    assert call(tools, "set_place", name="home", lat=40.123456, lon=-105.654321, sender="operator")["ok"]
    assert call(tools, "set_place", name="shop", lat=40.2, lon=-105.2, sender="operator")["ok"]
    casey.set_note("home", "No access to installations. Gray Mac reachable, not preferable.", by="iPhone (dev-1)")
    assert call(tools, "set_place", name="home", radius_m=300, sender="operator")["ok"]  # an agent resizes: kept
    casey.event({"device": "dev-1", "place": "home", "kind": "enter", "accuracy_m": 20})
    got = call(tools, "places", sender="operator")
    notes = {p["name"]: p["note"] for p in got["places"]}
    assert notes == {"home": "No access to installations. Gray Mac reachable, not preferable.", "shop": ""}
    assert got["here"] == ["home"] and got["here_notes"] == {"home": notes["home"]}
    # each place's contexts: by its name until he says otherwise (save_place_note)
    ctx = {p["name"]: (p["contexts"], p["contexts_said"]) for p in got["places"]}
    assert ctx == {"home": (["desk"], False), "shop": (["desk", "shop"], False)}
    casey.set_contexts("home", ["desk", "shop"], by="agent:x (his words)")
    got = call(tools, "places", sender="operator")
    assert {p["name"]: (p["contexts"], p["contexts_said"]) for p in got["places"]}["home"] == (["desk", "shop"], True)


def test_switch_app_session_puts_him_on_the_line(app, tools, tmp_path):
    """An agent switches the session his app shows: resolved by name, sent to the device he is
    using (or a named one), logged; an unknown session is refused and nothing is queued."""
    from app import appswitch, main
    main._wire_ble(main.app)  # the device book (app_devices); lifespan is off in this fixture
    sent = []

    def page(ev):  # a fake page that claims each command, as the real one does
        sent.append(ev)
        threading.Thread(target=lambda: (time.sleep(0.05), _post(f"/api/switch/claim/{ev['id']}",
                                                                 {"device": ev["device"]})), daemon=True).start()
        return 1
    book = appswitch.wire(main.app, broadcast=page,
                          active_device=lambda: getattr(main.app.state, "active_device", None) or {})
    woke = []

    async def fake_exec(target, machine, args, timeout):  # the arrival note's wake, never a real fleet.py
        woke.append(args)
        return 0, '{"mode": "tmux"}'
    main.app.state.fleet_exec = fake_exec
    assert call(tools, "switch_app_session", session="SproutBot", sender="")["code"] == "bad_args"
    out = call(tools, "switch_app_session", session="Nobody", sender="operator")
    assert out["code"] == "unknown_session" and sent == []
    assert acts(tmp_path)[-1]["tool"] == "switch_app_session" and acts(tmp_path)[-1]["outcome"] == "refused"
    main.app.state.active_device = None
    (app.config_dir / "active_device.json").unlink(missing_ok=True)
    assert call(tools, "switch_app_session", session="SproutBot", sender="operator")["code"] == "no_device"
    _post("/api/device/active", {"device_id": "dev-phone1", "name": "iPhone"})
    _post("/api/device/hello", {"device_id": "dev-phone1", "name": "iPhone", "shell": "ios"})
    out = call(tools, "switch_app_session", session="sproutbot", sender="operator")
    assert out["ok"] and out["applied"] is True and out["session_id"] == SID and out["name"] == "SproutBot", out
    ev = sent[-1]
    assert ev["type"] == "switch_session" and ev["session_id"] == SID and ev["device"] == "dev-phone1"
    assert ev["by"] == "agent:operator"
    row = acts(tmp_path)[-1]
    assert row["outcome"] == "applied" and row["target"] == SID and row["sender"] == "operator"
    # he landed: SproutBot was told at once (Casey, 2026-12-10)
    assert out["told"] == "told" and row["told"] == "told"
    assert woke[-1][:2] == ["wake", SID] and woke[-1][2].startswith("[live handoff] ")
    # a named device, no page open: queued for a page that wakes within the minute
    book.broadcast = lambda ev: (sent.append(ev), 0)[1]
    book.wait = 0.2
    out = call(tools, "switch_app_session", session=SID, sender="operator", device="iPhone", topic="the ad budget")
    assert out["ok"] and out["applied"] is False and out["pages"] == 0 and "60 seconds" in out["note"]
    assert out["told"] == "on_arrival" and "the moment he lands" in out["told_note"]
    assert book.pending_for("dev-phone1")["session_id"] == SID
    assert acts(tmp_path)[-1]["outcome"] == "queued" and acts(tmp_path)[-1]["topic"] == "the ad budget"
    assert call(tools, "switch_app_session", session="SproutBot", sender="operator", device="nobody")["code"] == "unknown_device"
    del main.app.state.fleet_exec


def test_switch_app_session_says_when_the_target_was_not_reached(app, tools, tmp_path):
    """The target could not be woken when he landed: the mover's answer says so plainly, so it
    tells him instead of leaving him on a silent session."""
    from app import appswitch, main
    main._wire_ble(main.app)

    def page(ev):
        threading.Thread(target=lambda: (time.sleep(0.05), _post(f"/api/switch/claim/{ev['id']}",
                                                                 {"device": ev["device"]})), daemon=True).start()
        return 1
    book = appswitch.wire(main.app, broadcast=page,
                          active_device=lambda: getattr(main.app.state, "active_device", None) or {})
    book.told.clear()

    async def fake_exec(target, machine, args, timeout):
        return 0, '{"wake": {"status": "inbox"}}'
    main.app.state.fleet_exec = fake_exec
    _post("/api/device/active", {"device_id": "dev-phone1", "name": "iPhone"})
    out = call(tools, "switch_app_session", session="SproutBot", sender="operator")
    del main.app.state.fleet_exec
    assert out["applied"] is True and out["told"] == "not_reached" and out["told_why"] == "inbox"
    assert "SproutBot could not be woken" in out["say_to_owner"]


def test_open_needs_you_opens_the_card_on_his_phone(app, tools, tmp_path):
    """A18 (F-048; Casey, Dec 5): when the operator tells him an agent needs him, its
    Needs you card opens on his phone: the switch command with open "needs", logged."""
    from app import appswitch, main
    main._wire_ble(main.app)
    sent = []

    def page(ev):
        sent.append(ev)
        threading.Thread(target=lambda: (time.sleep(0.05), _post(f"/api/switch/claim/{ev['id']}",
                                                                 {"device": ev["device"]})), daemon=True).start()
        return 1
    appswitch.wire(main.app, broadcast=page, active_device=lambda: getattr(main.app.state, "active_device", None) or {})
    _post("/api/device/active", {"device_id": "dev-phone1", "name": "iPhone"})
    _post("/api/device/hello", {"device_id": "dev-phone1", "name": "iPhone", "shell": "ios"})
    assert call(tools, "open_needs_you", session="SproutBot", sender="")["code"] == "bad_args"
    assert call(tools, "open_needs_you", session="sproutbot", sender="sproutbot")["code"] == "operator_only"
    assert sent == [] and acts(tmp_path)[-1]["why"] == "operator_only"
    assert call(tools, "open_needs_you", session="Nobody", sender="operator")["code"] == "unknown_session" and sent == []
    out = call(tools, "open_needs_you", session="sproutbot", sender="operator")
    assert out["ok"] and out["applied"] is True and out["session_id"] == SID, out
    assert sent[-1]["open"] == "needs" and sent[-1]["session_id"] == SID and sent[-1]["type"] == "switch_session"
    row = acts(tmp_path)[-1]
    assert row["tool"] == "open_needs_you" and row["outcome"] == "applied" and row["sender"] == "operator"


def _fake_voice_service(tmp_path, monkeypatch):
    """Kokoro packs for a few voices and a voice service that answers /v1/audio/voices and
    records what /v1/audio/speech is asked (voice/bridge/tests/test_blend.py's fakes)."""
    import struct
    from array import array
    from app import proxy
    vdir = tmp_path / "kvoices"
    vdir.mkdir()
    for name, vals in (("af_heart", [1.0, 2.0]), ("bm_george", [3.0, 2.0]), ("am_michael", [0.0, 1.0])):
        body = array("f", vals).tobytes()
        hdr = json.dumps({"voice": {"dtype": "F32", "shape": [len(vals), 1, 1], "data_offsets": [0, len(body)]}}).encode()
        hdr += b" " * (-len(hdr) % 8)
        (vdir / f"{name}.safetensors").write_bytes(struct.pack("<Q", len(hdr)) + hdr + body)
    monkeypatch.setenv("FLEETVOICE_KOKORO_VOICES", str(vdir))

    class Resp:
        status_code, content, text = 200, b"ID3fake-mp3", ""

        def json(self):
            return {"data": [{"id": v, "name": v} for v in ("af_heart", "bm_george", "am_michael", "zf_xiaobei")]}

    class Client:
        posts = []

        async def post(self, url, json=None, **kw):
            self.posts.append(json)
            return Resp()

        async def get(self, url, **kw):
            return Resp()

    fake = Client()
    monkeypatch.setattr(proxy, "client", lambda: fake)
    proxy._tts_cache.clear()
    return fake


def test_voices_listed_blended_set_and_spoken(app, tools, tmp_path, monkeypatch):
    """Casey, 2026-11-28: agents can describe a voice, make it themselves and speak in it."""
    fake = _fake_voice_service(tmp_path, monkeypatch)
    v = call(tools, "app_voices")
    eng = {e["id"]: e for e in v["english"]}
    assert v["ok"] and v["default_voice"] == "af_heart"
    assert eng["af_heart"]["grade"] == "A" and eng["af_heart"]["accent"] == "American"
    assert eng["bm_george"]["gender"] == "male" and eng["bm_george"]["accent"] == "British"
    assert eng["af_heart"]["used_by"] == ["SproutBot"] and "af_heart" not in v["free"] and "bm_george" in v["free"]
    assert v["other_languages"] == [{"id": "zf_xiaobei", "gender": "female", "language": "Mandarin Chinese"}]
    assert v["blends"] == []

    assert call(tools, "save_voice_blend", name="x", sender="", parts="af_heart=1")["code"] == "bad_args"
    for bad in ("", "my:warm=1", "af_heart=-1", "af_heart=x", "af_heart,bm_george,am_michael,af_sky"):
        assert call(tools, "save_voice_blend", name="Warm", sender="op", parts=bad)["code"] == "bad_parts", bad
    assert call(tools, "save_voice_blend", name="Warm", sender="op", parts="af_nope=1")["code"] == "unknown_voice"
    assert call(tools, "save_voice_blend", name="!!", sender="op", parts="af_heart=1")["code"] == "bad_name"

    out = call(tools, "save_voice_blend", name="Warm Narrator", sender="op", parts="af_heart=2, bm_george=1")
    assert out["ok"] and out["id"] == "my:warm-narrator" and "set_session_voice" in out["next"]
    assert app.voices.blend("warm-narrator")["parts"] == [["af_heart", 0.6667], ["bm_george", 0.3333]]
    again = call(tools, "save_voice_blend", name="warm narrator", sender="op", parts="am_michael=1")
    assert again["code"] == "exists" and again["parts"][0]["voice"] == "af_heart"
    out = call(tools, "save_voice_blend", name="Warm Narrator", sender="op", replace=True,
               parts=[{"voice": "af_heart", "weight": 1}, ["am_michael", 1]])
    assert out["ok"] and out["replaced"] and app.voices.blend("warm-narrator")["parts"] == [["af_heart", 0.5], ["am_michael", 0.5]]

    # set on a session: the tool accepts the blend and the bridge keeps it
    assert call(tools, "set_session_voice", session="SproutBot", sender="op", voice="my:nope")["code"] == "unknown_voice"
    out = call(tools, "set_session_voice", session="SproutBot", sender="op", voice="my:warm-narrator")
    assert out["ok"] and out["voice"] == "my:warm-narrator" and "warning" not in out
    assert app.voices.get(SID, None)["voice"] == "my:warm-narrator"
    # ...and the session speaks through it: what the clients do (the row's voice, then /api/tts)
    from fastapi.testclient import TestClient
    from app import main
    c = TestClient(main.app)
    row = next(r for r in c.get("/api/sessions").json() if r["session_id"] == SID)
    assert row["voice"] == "my:warm-narrator"
    assert c.post("/api/tts", json={"text": "Hello there.", "voice": row["voice"]}).status_code == 200
    sent = fake.posts[-1]
    assert sent["voice"].endswith(".safetensors") and "blend-cache" in sent["voice"] and sent["lang_code"] == "a"

    v = call(tools, "app_voices")
    assert v["blends"][0]["id"] == "my:warm-narrator" and v["blends"][0]["used_by"] == ["SproutBot"]
    assert "af_heart" in v["free"]

    # sharing a voice is warned about, never refused
    call(tools, "create_scratch_session", owner_quote=OWNER_YES, name="Alpha", sender="op")
    out = call(tools, "set_session_voice", session="Alpha", sender="op", voice="my:warm-narrator")
    assert out["ok"] and "SproutBot" in out["warning"]

    # a blend in use is not deleted; once nobody speaks in it, it is
    gone = call(tools, "save_voice_blend", name="Warm Narrator", sender="op", delete=True)
    assert gone["code"] == "in_use" and set(gone["used_by"]) == {"SproutBot", "Alpha"}
    for s in ("SproutBot", "Alpha"):
        call(tools, "set_session_voice", session=s, sender="op", voice="bm_george")
    assert call(tools, "save_voice_blend", name="Warm Narrator", sender="op", delete=True) == {"ok": True, "deleted": "my:warm-narrator"}
    assert call(tools, "save_voice_blend", name="Warm Narrator", sender="op", delete=True)["code"] == "unknown_voice"
    assert app.voices.blends() == []
    logged = [(a["tool"], a["outcome"]) for a in acts(tmp_path) if a["tool"] == "save_voice_blend"]
    assert logged == [("save_voice_blend", "saved"), ("save_voice_blend", "replaced"),
                      ("save_voice_blend", "refused"), ("save_voice_blend", "deleted")]


def test_voice_notes_cover_every_voice_honestly():
    notes = apptools.voice_notes()
    eng, other = notes["english"], notes["other"]
    assert len(eng) == 28 and len(other) == 26
    for vid, e in eng.items():
        assert e["gender"] == apptools.GENDER[vid[1]] and e["accent"] == apptools.ACCENT[vid[0]], vid
        assert re.fullmatch(r"[A-F][+-]?", e["grade"]), vid
    for vid, o in other.items():
        assert set(o) == {"gender", "language"}, vid  # no invented character for other languages


# ---------------------------------------------------------------- save_place_note (his word)

class Clock:
    def __init__(self):
        self.t = 1_800_000_000.0

    def __call__(self):
        return self.t


@pytest.fixture
def said(app, tmp_path, monkeypatch):
    """save_place_note against the real bridge: the fleet's owner-words check faked (HIS maps a
    quote to the whole message it is part of and when the app sent it; anything else is not
    confirmed), the bridge's store and the tool on one pinned clock, the app's delivery record
    holding what HIS says was sent, and an open iPhone app that answers places_here."""
    fastmcp = pytest.importorskip("mcp.server.fastmcp")
    from app import main
    from app.places import PlacesStore
    clock = Clock()
    main.app.state.places = PlacesStore(app.config_dir, now=clock)
    his, typed = {}, set()

    def check(sender, quote):
        if quote in his:
            whole, at = his[quote]
            return {"status": "confirmed", "quote": quote, "said_at": at, "whole_text": whole, "session_id": SID}
        if quote in typed:
            return {"status": "found_in_transcript", "quote": quote,
                    "why_text": "found in your session's transcript as typed at the Mac, but the voice app has no "
                                "record of sending it, so it is not confirmed"}
        return {"status": "not_found", "quote": quote, "why_text": "those words are not in any owner turn of this session"}

    def sent(quote, whole=None, ago=0.0):
        whole = whole or quote
        e = app.delivery.add(SID, f"t{len(app.delivery.items)}", whole, f"m{len(app.delivery.items)}")
        e["created"] = clock.t - ago
        his[quote] = (whole, clock.t - ago)
    fix = {"on": True}

    def broadcast(e):
        if e.get("type") == "places_here" and fix["on"]:
            import asyncio
            waits = main.app.state.places_here
            f = {"req": e["req"], "device": "dev-1", "lat": 40.123456, "lon": -105.654321, "accuracy_m": 12}
            asyncio.get_running_loop().call_later(0.02, lambda: waits[e["req"]].set_result(f))
        return 1 if fix["on"] else 0
    monkeypatch.setattr(app, "broadcast_all", broadcast)
    mcp = fastmcp.FastMCP("t")
    apptools.register(mcp, fleet._ble, lambda: "testmac", tmp_path / "app-actions.jsonl",
                      owner_words_check=check, clock=clock)
    t = {x.name: x.fn for x in mcp._tool_manager.list_tools()}
    yield {"t": t, "clock": clock, "sent": sent, "typed": typed, "fix": fix, "owner": PlacesStore(app.config_dir)}
    del main.app.state.places


def save(s, **kw):
    return json.loads(s["t"]["save_place_note"](**{"sender": "SproutBot", **kw}))


def test_save_place_note_on_his_confirmed_word(app, said, tmp_path):
    """
    SproutBot is not on his Places list: it may still save on his word, and learns nothing else."""
    ask = "I'm at the garage. Please save this context: no soldering iron, laptop only."
    said["sent"]("I'm at the garage. Please save this context", ask, ago=40)
    out = save(said, place="Garage", note="No soldering iron; laptop only.",
               owner_words="I'm at the garage. Please save this context")
    assert out.pop("message") == (
        "Saved a new place where his iPhone is now, with this note. Read the saved note back to him in one "
        "sentence. Then ask him one short question, in your own words, about what he can do there: light computer "
        "work, and hands-on work with tools or installations. Call again with his answer as owner_words and "
        "contexts: desk for computer work, shop for hands-on work, both, or an empty list for neither (the note "
        "may be left empty).")
    assert out == {"ok": True, "place": "garage", "note": "No soldering iron; laptop only.", "created": True,
                   "ask_contexts": True}
    assert [p["name"] for p in said["owner"].places()] == ["garage"]
    assert call(said["t"], "places", sender="SproutBot")["code"] == "not_allowed"  # the list is still his
    # a second note: never a silent overwrite
    out = save(said, place="garage", note="Bench is free.", owner_words="I'm at the garage. Please save this context")
    assert out["code"] == "conflict" and out["existing_note"] == "No soldering iron; laptop only."
    assert "read it to him in one sentence" in out["message"] and "replace it, add to it, or leave it" in out["message"]
    assert set(out) == {"ok", "code", "place", "existing_note", "message"}
    # replace with the old words: not his answer to that question
    out = save(said, place="garage", note="Bench is free.", mode="replace",
               owner_words="I'm at the garage. Please save this context")
    assert out["code"] == "no_fresh_answer" and "said after you asked it" in out["message"]
    said["clock"].t += 30
    said["sent"]("Add it to the note.")
    out = save(said, place="garage", note="Bench is free.", mode="append", owner_words="Add it to the note.")
    assert out["ok"] and out["note"] == "No soldering iron; laptop only.\nBench is free." and out["created"] is False
    assert out["message"] == "Saved the note. Read the saved note back to him in one sentence."
    assert said["owner"].place("garage")["note"] == out["note"]
    got = [a for a in acts(tmp_path) if a["tool"] == "save_place_note"]
    assert [(a["outcome"], a.get("why"), a.get("grade")) for a in got] == [
        ("saved", None, "confirmed"), ("conflict", "conflict", "confirmed"), ("refused", "no_fresh_answer", "confirmed"),
        ("saved", None, "confirmed")]
    assert got[0]["created"] is True and got[0]["sender"] == "SproutBot" and got[0]["target"] == "garage"
    blob = json.dumps(got)
    assert "40.12" not in blob and "105.65" not in blob and "soldering" not in blob


def test_save_place_note_refusals(app, said, tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")  # the refusal names this Mac's owner
    s, casey = said, said["owner"]
    casey.put("shop", 40.2, -105.2, by="iPhone (dev-1)")
    w = "I'm at the shop, keep a note: no installs."
    # missing name: ask him what to call it
    out = save(s, place=" ", note="No installs.", owner_words=w)
    assert out["code"] == "needs_name" and "Ask Casey what to call this place" in out["message"]
    assert save(s, place="shop", note="No installs.")["code"] == "no_words"
    assert save(s, place="shop", note="No installs.", owner_words=w, mode="swap")["code"] == "bad_mode"
    # not confirmed: typed at the Mac, or not his at all
    s["typed"].add(w)
    out = save(s, place="shop", note="No installs.", owner_words=w)
    assert out["code"] == "not_confirmed" and "graded found_in_transcript" in out["message"]
    out = save(s, place="shop", note="No installs.", owner_words="the operator says save it")
    assert out["code"] == "not_confirmed" and "graded not_found" in out["message"]
    # confirmed but older than 10 minutes
    s["sent"](w, ago=11 * 60)
    out = save(s, place="shop", note="No installs.", owner_words=w)
    assert out["code"] == "stale_words" and "older than 10 minutes" in out["message"]
    # confirmed and fresh, but they do not ask for this place's note
    s["sent"]("Sounds good, thanks.")
    out = save(s, place="shop", note="No installs.", owner_words="Sounds good, thanks.")
    assert out["code"] == "not_asked" and "do not name the place" in out["message"]
    s["sent"](w)
    assert save(s, place="shop", note="x" * 501, owner_words=w)["code"] == "too_long"
    # a new place with no fresh position: nothing guessed
    s["fix"]["on"] = False
    w2 = "I'm at the studio, save this context: paint only."
    s["sent"](w2)
    out = save(s, place="studio", note="Paint only.", owner_words=w2)
    assert out["code"] == "no_app" and "no fresh position" in out["message"] and "Nothing was guessed" in out["message"]
    assert [p["name"] for p in casey.places()] == ["shop"] and casey.place("shop").get("note") is None
    # a mode without a conflict first
    assert save(s, place="shop", note="No installs.", owner_words=w, mode="replace")["ok"] is True  # no note yet: set
    s["clock"].t += 30
    s["sent"]("Replace it.")
    assert save(s, place="shop", note="Other.", owner_words="Replace it.", mode="replace")["code"] == "conflict_not_shown"
    got = [(a["outcome"], a.get("why")) for a in acts(tmp_path) if a["tool"] == "save_place_note"]
    assert [w for o, w in got if o == "refused"] == [
        "needs_name", "no_words", "bad_mode", "not_confirmed", "not_confirmed", "stale_words", "not_asked",
        "too_long", "no_app", "conflict_not_shown"]
    assert casey.place("shop")["note"] == "No installs."


def test_save_place_note_without_a_check_is_refused(app, tmp_path):
    fastmcp = pytest.importorskip("mcp.server.fastmcp")
    mcp = fastmcp.FastMCP("t")
    apptools.register(mcp, fleet._ble, lambda: "testmac", tmp_path / "app-actions.jsonl")
    t = {x.name: x.fn for x in mcp._tool_manager.list_tools()}
    out = json.loads(t["save_place_note"](place="shop", note="x y", sender="SproutBot", owner_words="save the shop"))
    assert out["code"] == "not_confirmed" and "cannot check" in out["message"]


def test_save_place_note_contexts_on_his_word(app, said, tmp_path):
    """
    A new place without contexts tells
    the agent to ask; his answer sets them; different ones kept are a conflict like the note."""
    s, casey = said, said["owner"]
    ask = "I'm at the garage. Please save this context: laptop only."
    s["sent"]("I'm at the garage. Please save this context", ask)
    out = save(s, place="garage", note="Laptop only.", owner_words="I'm at the garage. Please save this context")
    assert out["ask_contexts"] is True and "what he can do there" in out["message"]
    # bad contexts never reach the bridge
    assert save(s, place="garage", note="", contexts=["voice"], owner_words="x")["code"] == "bad_contexts"
    # his answer, said after the question
    s["clock"].t += 20
    s["sent"]("Both.")
    out = save(s, place="garage", note="", contexts=["shop", "desk"], owner_words="Both.")
    assert out["ok"] and out["contexts"] == ["desk", "shop"] and "ask_contexts" not in out
    assert out["note"] == "Laptop only." and "light computer work (desk) and hands-on work (shop)" in out["message"]
    assert casey.place("garage")["contexts"] == ["desk", "shop"]
    # unconfirmed or stale words: nothing
    s["typed"].add("At the garage, desk only.")
    assert save(s, place="garage", note="", contexts=["desk"], owner_words="At the garage, desk only.")["code"] == \
        "not_confirmed"
    s["sent"]("At the garage, computer work only.", ago=11 * 60)
    assert save(s, place="garage", note="", contexts=["desk"],
                owner_words="At the garage, computer work only.")["code"] == "stale_words"
    # words that do not say it
    s["sent"]("Sounds good.")
    out = save(s, place="garage", note="", contexts=["desk"], owner_words="Sounds good.")
    assert out["code"] == "not_asked_contexts" and "Ask him" in out["message"]
    # different contexts: a conflict, then his fresh answer
    s["clock"].t += 20
    w = "At the garage I can only do computer work now."
    s["sent"](w)
    out = save(s, place="garage", note="", contexts=["desk"], owner_words=w)
    assert out["code"] == "conflict" and out["existing_contexts"] == ["desk", "shop"] and "existing_note" not in out
    assert "replace it, add to it, or leave it" in out["message"] and "hands-on work (shop)" in out["message"]
    s["clock"].t += 20
    s["sent"]("Replace it.")
    out = save(s, place="garage", note="", contexts=["desk"], mode="replace", owner_words="Replace it.")
    assert out["ok"] and out["contexts"] == ["desk"]
    # an explicit empty list: neither
    s["clock"].t += 20
    w = "At the garage, neither computer nor tools."
    s["sent"](w)
    assert save(s, place="garage", note="", contexts=[], owner_words=w)["code"] == "conflict"
    s["clock"].t += 20
    s["sent"]("Yes, replace.")
    out = save(s, place="garage", note="", contexts=[], mode="replace", owner_words="Yes, replace.")
    assert out["ok"] and out["contexts"] == [] and "none of his kinds of work" in out["message"]
    got = [a for a in acts(tmp_path) if a["tool"] == "save_place_note"]
    assert [a.get("contexts") for a in got if a["outcome"] == "saved"] == [None, ["desk", "shop"], ["desk"], []]
    assert [a.get("parts") for a in got if a["outcome"] == "conflict"] == ["contexts", "contexts"]
    blob = json.dumps(got)
    assert "40.12" not in blob and "Replace it" not in blob


def test_update_now_releases_a_waiting_deploy_only_on_his_word(app, tools, tmp_path, monkeypatch):
    """ An agent
    told "update now" in words releases the deploy's quiet wait the way his press does; only with
    his confirmed words and the bridge agent key; nothing waiting is said plainly."""
    import asyncio
    from app import paneprompts as ppm
    key = tmp_path / "bridge-agent.key"
    monkeypatch.setattr(ppm, "AGENT_KEY", key)
    monkeypatch.setattr(apptools, "AGENT_KEY", key)
    assert "update_now" in tools
    ppm.agent_key()
    out = call(tools, "update_now", sender="operator", owner_quote="")
    assert out["code"] == "needs_owner_yes"
    assert call(tools, "update_now", sender="operator", owner_quote=TYPED_YES)["code"] == "needs_owner_yes"
    assert call(tools, "update_now", sender="operator", owner_quote=OWNER_YES)["code"] == "nothing_waiting"
    app.note_activity("phone", True)
    box = {}
    th = threading.Thread(target=lambda: box.update(out=asyncio.run(app.drain(
        timeout=0.3, quiet=120, quiet_timeout=900, commit="abc1234", reason="auto-update abc1234"))), daemon=True)
    th.start()
    for _ in range(100):
        if app.deploy_wait:
            break
        time.sleep(0.02)
    out = call(tools, "update_now", sender="operator", owner_quote="nope")
    assert out["code"] == "needs_owner_yes" and app.deploy_wait and not app._deploy_release
    app.note_activity("phone", False)
    out = call(tools, "update_now", sender="operator", owner_quote=OWNER_YES)
    assert out["ok"] and out["released"] and out["commit"] == "abc1234", out
    th.join(5)
    assert box["out"]["released"]["by"] == "agent:operator", box
    app.undrain()
    got = [a for a in acts(tmp_path) if a["tool"] == "update_now"]
    assert [a["outcome"] for a in got] == ["refused", "refused", "nothing_waiting", "refused", "released"]
    assert got[-1]["owner_quote"] == OWNER_YES


def test_update_now_tool_without_the_mcp_package(tmp_path, monkeypatch):
    """The same rule with a fake MCP and a fake bridge (runs where the mcp package is missing)."""
    class FakeMCP:
        def __init__(self):
            self.fns = {}

        def tool(self, *a, **k):
            return lambda fn: self.fns.setdefault(fn.__name__, fn)
    sent = []
    state = {"waiting": True}

    def http(method, path, body=None, timeout=30, headers=None):
        sent.append((method, path, body, headers))
        if path == "/api/deploy/release":
            return {"released": True, "by": body["by"], "commit": "abc1234", "waited_s": 41.0, "recording": False} \
                if state["waiting"] else {"released": False, "waiting": False}
        return {"ok": False, "code": "http_404", "message": "Not Found"}
    key = tmp_path / "bridge-agent.key"
    key.write_text("k3y")
    monkeypatch.setattr(apptools, "AGENT_KEY", key)
    mcp = FakeMCP()
    apptools.register(mcp, http, lambda: "testmac", tmp_path / "app-actions.jsonl",
                      owner_check=lambda s, q: {"status": "confirmed" if q == OWNER_YES else "not_found"})
    fn = mcp.fns["update_now"]
    assert json.loads(fn(sender="", owner_quote=OWNER_YES))["code"] == "bad_args"
    assert json.loads(fn(sender="operator", owner_quote="no"))["code"] == "needs_owner_yes"
    assert not [s for s in sent if s[1] == "/api/deploy/release"], "nothing sent without his word"
    out = json.loads(fn(sender="operator", owner_quote=OWNER_YES))
    assert out["ok"] and out["released"] and out["commit"] == "abc1234" and "reload" in out["message"]
    assert sent[-1] == ("POST", "/api/deploy/release", {"by": "agent:operator", "why": OWNER_YES},
                        {"Authorization": "Agent k3y"})
    state["waiting"] = False
    assert json.loads(fn(sender="operator", owner_quote=OWNER_YES))["code"] == "nothing_waiting"
    got = [a for a in acts(tmp_path) if a["tool"] == "update_now"]
    assert [a["outcome"] for a in got] == ["refused", "released", "nothing_waiting"]


def test_app_machines_carries_each_macs_place_without_the_bridge():
    """Where each Mac is (Dec 10, Casey)
    the tool passes the bridge's place words and nothing else."""
    class Collect:
        def __init__(self):
            self.fns = {}

        def tool(self, *a, **k):
            def deco(fn):
                self.fns[fn.__name__] = fn
                return fn
            return deco
    answer = {"local": "redmac", "owner": {"place": "home", "known": True, "extra": "x"},
              "machines": [{"machine": "bluemac", "display": "Big", "emoji": "", "place": "home", "place_name": "home",
                            "with_him": True, "checked_s_ago": 4},
                           {"machine": "greenmac", "display": "greenmac", "emoji": ""}]}
    m = Collect()
    apptools.register(m, lambda *a, **k: answer)
    got = json.loads(m.fns["app_machines"]())
    assert got["owner"] == {"place": "home", "known": True}
    assert got["machines"][0] == {"machine": "bluemac", "display": "Big", "emoji": "", "place": "home",
                                  "with_him": True, "checked_s_ago": 4}
    assert got["machines"][1] == {"machine": "greenmac", "display": "greenmac", "emoji": ""}  # an older bridge


def test_self_rename_to_another_sessions_name_is_caught():
    """Dec 17, 2026: "change your session name to DELTA_CORE" reached CoinBot, which renamed
    itself while he meant bluemac's "DELTA"."""
    me = {"session_id": "d709", "name": "CoinBot", "trust": "verified"}
    pb = {"session_id": "d709", "name": "CoinBot", "machine": "goldmac"}
    y = {"session_id": "b1", "name": "DELTA", "machine": "bluemac"}
    rows = [pb, y, {"session_id": "c1", "name": "Ok", "machine": "goldmac"}]
    assert apptools.self_rename_clash(pb, rows, "DELTA_CORE", me) is y
    assert apptools.self_rename_clash(pb, rows, "DELTA", me) is y
    assert apptools.self_rename_clash(pb, rows, "CoinBot DELTA", me) == {}   # keeps its own name
    assert apptools.self_rename_clash(pb, rows, "Ledger", me) == {}           # no other session like it
    assert apptools.self_rename_clash(pb, rows, "Okay", me) == {}             # names under 3 letters ignored
    assert apptools.self_rename_clash(y, rows, "DELTA_CORE", me) == {}         # renaming another session
    assert apptools.self_rename_clash(pb, rows, "DELTA_CORE", {}) == {}        # caller unknown: no guess


def test_rename_session_has_a_confirm_for_a_self_rename():
    src = (Path(apptools.__file__)).read_text()
    assert "confirm: bool = False" in src and "maybe_other_session" in src


def test_arrange_sessions_list(app, tools, tmp_path):
    """Agent parity for arranging the Sessions list (Dec 17): section order, a row's place, collapse."""
    assert call(tools, "arrange_sessions_list", sender="")["code"] == "bad_args"
    now = call(tools, "arrange_sessions_list", sender="operator")
    assert now["ok"] and now["sections"] == ["codebase", "project", "specialist", "service", "other"] and now["collapsed"] == []
    out = call(tools, "arrange_sessions_list", sender="operator", sections=["Projects", "services"],
               order=["SproutBot"], collapse=["specialists", "SproutBot"])
    assert out["ok"] and out["sections"] == ["project", "service", "codebase", "specialist", "other"]
    assert len(out["order"]) == 1 and out["order"][0].startswith("sproutbot@")
    assert out["collapsed"][0] == "section:specialist" and out["collapsed"][1].startswith("sproutbot@")
    out = call(tools, "arrange_sessions_list", sender="operator", expand=["Specialists", "SproutBot"])
    assert out["collapsed"] == [] and out["sections"][0] == "project"
    assert call(tools, "arrange_sessions_list", sender="operator", sections=["nope"])["code"] == "bad_args"
    assert call(tools, "arrange_sessions_list", sender="operator", order=["nobody"])["ok"] is False
    assert "arrange_sessions_list" in {a["tool"] for a in acts(tmp_path)}


def test_arrange_sessions_list_grouped_and_sort(app, tools):
    """Grouped on or off and the sort (Dec 17): defaults flat and Recent; recent and manual round trip;
    an order also sets the flat list's hand order; a bad sort is refused."""
    now = call(tools, "arrange_sessions_list", sender="operator")
    assert now["grouped"] is False and now["sort"] == "recent"
    out = call(tools, "arrange_sessions_list", sender="operator", grouped=True, sort="Manual")
    assert out["ok"] and out["grouped"] is True and out["sort"] == "manual"
    out = call(tools, "arrange_sessions_list", sender="operator", order=["SproutBot"])
    assert out["grouped"] is True and out["sort"] == "manual" and out["flat_order"][0].startswith("sproutbot@")
    out = call(tools, "arrange_sessions_list", sender="operator", grouped=False, sort="recent")
    assert out["grouped"] is False and out["sort"] == "recent" and out["order"][0].startswith("sproutbot@")
    assert call(tools, "arrange_sessions_list", sender="operator", sort="activity")["sort"] == "activity"
    assert call(tools, "arrange_sessions_list", sender="operator", sort="sideways")["code"] == "bad_args"


def test_ble_resume_only_on_his_confirmed_words_and_logged(tmp_path):
    """Dec 18 (B-069): an agent turns Bluetooth for agents back on only with his own words."""
    class FakeMCP:
        def __init__(self):
            self.fns = {}

        def tool(self, *a, **k):
            return lambda fn: self.fns.setdefault(fn.__name__, fn)
    sent = []

    def http(method, path, body=None, timeout=30, headers=None):
        sent.append((method, path, body))
        return {"ok": True, "data": {"stopped": False}}
    mcp = FakeMCP()
    apptools.register(mcp, http, lambda: "testmac", tmp_path / "app-actions.jsonl",
                      owner_check=lambda s, q: {"status": "confirmed" if q == OWNER_YES else "not_found"})
    fn = mcp.fns["ble_resume"]
    assert json.loads(fn(owner_quote=OWNER_YES, sender=""))["code"] == "bad_args"
    assert json.loads(fn(owner_quote="", sender="FitBot"))["code"] == "needs_owner_yes"
    assert json.loads(fn(owner_quote="made up words here", sender="FitBot"))["code"] == "needs_owner_yes"
    assert not sent, "nothing reaches the phone without his word"
    out = json.loads(fn(owner_quote=OWNER_YES, sender="FitBot"))
    assert out == {"ok": True, "data": {"stopped": False}}
    assert sent == [("POST", "/api/ble/resume", {"agent": "FitBot", "quote": OWNER_YES})]
    got = [a for a in acts(tmp_path) if a["tool"] == "ble_resume"]
    assert [a["outcome"] for a in got] == ["refused", "refused", "resumed"]
    assert got[-1]["owner_quote"] == OWNER_YES and got[-1]["sender"] == "FitBot"

    mcp2 = FakeMCP()
    apptools.register(mcp2, http, lambda: "testmac", tmp_path / "b.jsonl")
    assert json.loads(mcp2.fns["ble_resume"](owner_quote=OWNER_YES, sender="x"))["code"] == "needs_owner_yes"
