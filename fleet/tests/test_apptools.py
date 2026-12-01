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
        self.box, self.log, self.name, self.status = "", [], "WriterBot", "idle"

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
        return [{"pid": os.getpid(), "cwd": str(tmp_path / "WriterBot"), "kind": "interactive", "startedAt": 1,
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
    apptools.register(mcp, fleet._ble, lambda: "testmac", tmp_path / "app-actions.jsonl")
    return {t.name: t.fn for t in mcp._tool_manager.list_tools()}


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
            "switch_app_session", "app_voices", "save_voice_blend"} <= names
    assert {"message_session", "app_devices", "ble_status"} <= names  # the old ones are still there


def test_clean_name_and_pick():
    assert apptools.clean_name("  Shelf   Labels ") == ("Shelf Labels", None)
    for bad in ["", "a\nb", "/exit", "!x", "n" * 61, "esc\x1b[0m"]:
        assert apptools.clean_name(bad)[0] is None, bad
    rows = [{"session_id": "aaaaaaaa-1", "name": "WriterBot", "machine": "studiomac", "live": True, "nicknames": ["Quill"]},
            {"session_id": "bbbbbbbb-2", "name": "Kitchenmac", "machine": "kitchenmac", "live": True, "persona": "kitchenmac"},
            {"session_id": "cccccccc-3", "name": "Kitchenmac", "machine": "studiomac", "live": True}]
    assert apptools.pick(rows, "writer bot")[0]["session_id"] == "aaaaaaaa-1"
    assert apptools.pick(rows, "Quill")[0]["session_id"] == "aaaaaaaa-1"  # by nickname
    assert apptools.pick(rows, "bbbbbbbb")[0]["session_id"] == "bbbbbbbb-2"  # by the start of the id
    assert apptools.pick(rows, "Kitchenmac")[1]["code"] == "ambiguous"
    assert apptools.pick(rows, "Kitchenmac", "kitchenmac")[0]["session_id"] == "bbbbbbbb-2"
    assert apptools.pick(rows, "nobody")[1]["code"] == "unknown_session"


def test_sender_is_required_and_names_are_validated(tools, tmp_path):
    for name, kw in [("rename_session", {"session": "x", "name": "y"}), ("remove_empty_session", {"session": "x"}),
                     ("create_scratch_session", {"name": "y"}), ("set_session_nicknames", {"session": "x"}),
                     ("pin_session", {"session": "x"}), ("set_pin_order", {"sessions": []}),
                     ("set_session_voice", {"session": "x"})]:
        assert call(tools, name, sender="", **kw)["code"] == "bad_args", name
    assert call(tools, "rename_session", session="x", name="/exit", sender="op")["code"] == "bad_name"
    assert call(tools, "create_scratch_session", name="a\nb", sender="op")["code"] == "bad_name"
    assert acts(tmp_path) == []


def test_bridge_down_and_old_bridge_are_said_plainly(tools, monkeypatch):
    monkeypatch.setenv("FLEET_BLE_URL", f"http://127.0.0.1:{_free_port()}")
    assert call(tools, "rename_session", session="x", name="y", sender="op")["code"] == "bridge_down"
    assert call(tools, "app_sessions")["code"] == "bridge_down"


def test_list_rename_live_and_refusal(app, tools, tmp_path):
    rows = call(tools, "app_sessions")["sessions"]
    (g,) = [r for r in rows if r["session_id"] == SID]
    assert g["name"] == "WriterBot" and g["name_source"] == "claude" and g["live"] and g["pinned"] == 0
    if not app.has_rename:  # a bridge from before rename: said plainly, nothing typed
        out = call(tools, "rename_session", session="writerbot", name="Writer Bot", sender="operator")
        assert out["ok"] is False and out["code"] == "bridge_needs_update" and app.pane.log == []
        return
    out = call(tools, "rename_session", session="writerbot", name="Writer Bot", sender="operator")
    assert out["ok"] and out["renamed"] and out["route"] == "typed" and out["old"] == "WriterBot"
    assert app.pane.log == ["/rename Writer Bot"]
    b = [json.loads(x) for x in (app.config_dir / "session_actions.jsonl").read_text().splitlines()][-1]
    assert b["by"] == "agent:operator" and b["old"] == "WriterBot" and b["new"] == "Writer Bot"
    a = acts(tmp_path)[-1]
    assert (a["tool"], a["sender"], a["outcome"], a["old"], a["new"]) == \
        ("rename_session", "operator", "renamed", "WriterBot", "Writer Bot")
    # busy: refused in plain words, nothing typed, the queue is offered
    app.pane.status = "busy"
    out = call(tools, "rename_session", session=SID[:8], name="Third", sender="operator")
    assert out["ok"] is False and out["code"] == "busy" and "it is working" in out["message"]
    assert "when_idle" in out["hint"] and app.pane.log == ["/rename Writer Bot"]
    out = call(tools, "rename_session", session=SID[:8], name="Third", sender="operator", when_idle=True)
    assert out["ok"] and out["queued"] and out["reason"] == "it is working"
    (g,) = [r for r in call(tools, "app_sessions")["sessions"] if r["session_id"] == SID]
    assert g["rename_pending"]["name"] == "Third" and g["rename_pending"]["by"] == "agent:operator"
    assert [a["outcome"] for a in acts(tmp_path)] == ["renamed", "refused", "queued"]


def test_create_then_remove_empty_and_refuse_one_with_turns(app, tools, tmp_path):
    made = call(tools, "create_scratch_session", name="Shelf Labels", sender="operator")
    assert made["ok"] and made["name"] == "Shelf Labels" and os.path.isdir(made["cwd"])
    again = call(tools, "create_scratch_session", name="shelf labels", sender="operator")
    assert again["ok"] and "already answers to this name" in again["warnings"][0]
    assert call(tools, "remove_empty_session", session="Shelf Labels", sender="operator")["code"] == "ambiguous"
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
    out = call(tools, "set_session_nicknames", session="WriterBot", sender="operator", add="Quill")
    assert out["ok"] and out["nicknames"] == ["Quill"]
    out = call(tools, "set_session_nicknames", session="Quill", sender="operator", add="Quill Bot")
    assert out["nicknames"] == ["Quill", "Quill Bot"]
    out = call(tools, "set_session_nicknames", session="WriterBot", sender="operator", remove="quill")
    assert out["nicknames"] == ["Quill Bot"]
    assert call(tools, "set_session_nicknames", session="WriterBot", sender="operator")["nicknames"] == ["Quill Bot"]
    assert call(tools, "set_session_nicknames", session="WriterBot", sender="operator", nicknames=[])["nicknames"] == []
    assert call(tools, "set_session_nicknames", session="WriterBot", sender="operator",
                nicknames=list("abcdef"))["code"] == "too_many"

    a = call(tools, "create_scratch_session", name="Alpha", sender="operator")
    assert call(tools, "pin_session", session="WriterBot", sender="operator")["pins"] == ["WriterBot"]
    assert call(tools, "pin_session", session="Alpha", sender="operator")["pins"] == ["WriterBot", "Alpha"]
    assert call(tools, "pin_session", session="Alpha", sender="operator")["note"] == "Already pinned there."
    assert call(tools, "pin_session", session="Alpha", sender="operator", position=1)["pins"] == ["Alpha", "WriterBot"]
    rows = {r["name"]: r["pinned"] for r in call(tools, "app_sessions")["sessions"]}
    assert rows["Alpha"] == 1 and rows["WriterBot"] == 2
    assert call(tools, "set_pin_order", sessions=["WriterBot"], sender="operator")["pins"] == ["WriterBot", "Alpha"]
    assert call(tools, "set_pin_order", sessions=["nobody"], sender="operator")["ok"] is False
    assert call(tools, "pin_session", session=a["session_id"], sender="operator", pinned=False)["pins"] == ["WriterBot"]
    assert app.pins.get()["pins"][0]["dir"].endswith("/WriterBot")

    assert call(tools, "set_session_voice", session="WriterBot", sender="operator", speed=9)["code"] == "bad_speed"
    out = call(tools, "set_session_voice", session="WriterBot", sender="operator", speed=1.25)
    assert out["ok"] and out["speed"] == 1.25
    assert app.voices.get(SID, None)["speed"] == 1.25
    out = call(tools, "set_session_voice", session="WriterBot", sender="operator", speed=4)  # up to 4x
    assert out["ok"] and out["speed"] == 4.0
    out = call(tools, "set_session_voice", session="WriterBot", sender="operator", speed=1.25)
    logged = acts(tmp_path)
    assert all(a["sender"] == "operator" for a in logged)
    assert {a["tool"] for a in logged} == {"set_session_nicknames", "create_scratch_session", "pin_session",
                                           "set_pin_order", "set_session_voice"}
    assert app.pane.log == []  # none of these type into a terminal


PARITY_TOOLS = {"set_default_voice", "archive_session", "unarchive_session", "app_machines", "set_machine_name",
                "app_updates", "session_receipts"}


def test_parity_leftovers_are_registered_and_need_a_sender(tools, tmp_path, monkeypatch):
    assert PARITY_TOOLS <= set(tools)
    monkeypatch.delenv("FLEET_MCP_ONLY", raising=False)
    assert PARITY_TOOLS <= {t.name for t in fleet.build_mcp()._tool_manager.list_tools()}
    for name, kw in [("set_default_voice", {}), ("archive_session", {"session": "x"}),
                     ("unarchive_session", {"session": "x"}), ("set_machine_name", {"machine": "x", "display": "y"})]:
        assert call(tools, name, sender="", **kw)["code"] == "bad_args", name
    assert acts(tmp_path) == []


def test_greeting_and_default_voice(app, tools, tmp_path):
    out = call(tools, "set_session_voice", session="WriterBot", sender="operator", greeting="  Yes, {name}?  ")
    assert out["ok"] and out["greeting"] == "Yes, {name}?" and app.voices.get(SID, None)["greeting"] == "Yes, {name}?"
    assert call(tools, "set_session_voice", session="WriterBot", sender="operator")["greeting"] == "Yes, {name}?"
    assert call(tools, "set_session_voice", session="WriterBot", sender="operator", greeting="a\x07b")["code"] == "bad_greeting"
    assert call(tools, "set_session_voice", session="WriterBot", sender="operator", greeting="x" * 201)["code"] == "bad_greeting"
    out = call(tools, "set_session_voice", session="WriterBot", sender="operator", greeting="")
    assert out["ok"] and not out.get("greeting") and "greeting" not in app.voices.get(SID, None)

    before = call(tools, "set_default_voice", sender="operator")
    assert before["ok"] and before["voice"] == app.voices.defaults["voice"]
    assert call(tools, "set_default_voice", sender="operator", speed=4.5)["code"] == "bad_speed"
    out = call(tools, "set_default_voice", sender="operator", speed=1.3)
    assert out["ok"] and out["speed"] == 1.3 and app.voices.defaults["speed"] == 1.3
    a = acts(tmp_path)[-1]
    assert (a["tool"], a["sender"], a["outcome"], a["new"]) == ("set_default_voice", "operator", "saved", {"speed": 1.3})


def test_archive_unarchive_and_an_empty_one_is_removed(app, tools, tmp_path):
    keep = call(tools, "create_scratch_session", name="Keeper", sender="operator")
    empty = call(tools, "create_scratch_session", name="Nothing Yet", sender="operator")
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
    off = call(tools, "session_receipts", session="WriterBot")
    assert off == {"ok": False, "code": "off", "message": off["message"]} and "replies" not in off
    from app.settings import SettingsStore
    SettingsStore(app.config_dir / "settings.json").put("global", {"shareSeenStateWithAgents": True}, "test")
    r = call(tools, "session_receipts", session="WriterBot")
    (t,) = r["replies"]
    assert r["ok"] and t["sentences"] == 2 and t["heard"] == 1 and t["seen"] is False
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
    assert got["ok"] and got["settings"] == [] and got["schema"]["sttMode"]["scope"] == "device"
    # global
    out = call(tools, "set_app_setting", key="rosterSort", value="machine", sender="operator")
    assert out["ok"] and out["scope"] == "global" and out["value"] == "machine" and out["changed"]
    out = call(tools, "set_app_setting", key="wakeEndPhrases", value="Over and out, send it", sender="operator")
    assert out["value"] == ["over and out", "send it"]
    assert call(tools, "set_app_setting", key="showTest", value="true", sender="operator")["value"] is True
    # per device: the one in use now, or by name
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
    out = call(tools, "set_app_setting", key="readAll", value=False, sender="operator", session="WriterBot")
    assert out["ok"] and out["scope"] == f"session:{SID}" and out["for"] == "WriterBot"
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
    bridge_log = [json.loads(x) for x in (app.config_dir / "settings_log.jsonl").read_text().splitlines()]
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
    checked by the bridge against voice/web/buttonactions.js). Device choice stays the user's."""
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
    # The phone pushed its map (the defaults for the SMART), as the page does after "Use as my button".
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
    # Asked by voice: channel down hold = talk to the operator; by words, not ids.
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
    # Press counts on the talk button: this map was saved before the press defaults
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
    assert out["ok"] and out["action"]["id"] == "stop" and out["was"]["id"] is None  # side keys count presses too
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
        if screen["name"] == "prompt_question_typing" and text == "Purple":
            screen["name"] = "prompt_question_typed"
    app.pane.capture, app.pane.send_key, app.pane.send_text = capture, send_key, send_text

    out = call(tools, "terminal_prompt", session="WriterBot", sender="DevBot")
    assert out["code"] == "no_agent_key"
    ppm.agent_key()
    assert call(tools, "terminal_prompt", session="WriterBot", sender="")["code"] == "bad_args"
    v = call(tools, "terminal_prompt", session="WriterBot", sender="DevBot")
    assert v["ok"] and v["kind"] == "choice" and v["question"] == "Which colour do you like?" and v["cancel"] is True
    assert [(o["choice"], o["label"], o.get("takes_text", False)) for o in v["options"]][3] == (4, "Type something.", True)
    assert "human_only" not in v and keys == []

    stale = call(tools, "answer_terminal_prompt", session="WriterBot", sender="DevBot", fingerprint="0" * 20, choice=2)
    assert stale["ok"] is False and stale["code"] == "changed" and keys == []
    out = call(tools, "answer_terminal_prompt", session="WriterBot", sender="DevBot",
               fingerprint=v["fingerprint"], choice=4, text="Purple")
    assert out["ok"] and out["taken"] is True and keys == ["4", "Enter"] and texts == ["Purple"], out
    assert acts(tmp_path)[-1]["tool"] == "answer_terminal_prompt" and acts(tmp_path)[-1]["outcome"] == "taken"

    screen["name"] = "prompt_question_live"
    v = call(tools, "terminal_prompt", session="WriterBot", sender="DevBot")
    out = call(tools, "answer_terminal_prompt", session="WriterBot", sender="DevBot", fingerprint=v["fingerprint"], cancel=True)
    assert out["ok"] and out["taken"] and keys[-1] == "Escape"

    screen["name"] = "prompt_bash"  # a permission prompt: the owner's call
    v = call(tools, "terminal_prompt", session="WriterBot", sender="DevBot")
    assert v["human_only"] is True
    n = len(keys)
    out = call(tools, "answer_terminal_prompt", session="WriterBot", sender="DevBot", fingerprint=v["fingerprint"], choice=1)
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
    assert call(tools, "stop_agent_task", session="WriterBot", sender="")["code"] == "bad_args"

    app.pane.status = "busy"
    out = call(tools, "stop_agent_task", session="WriterBot", sender="DevBot")
    assert out["ok"] is True and out["outcome"] == "stopped" and keys == ["Escape"], out
    assert acts(tmp_path)[-1]["tool"] == "stop_agent_task" and acts(tmp_path)[-1]["outcome"] == "stopped"

    screen["name"] = "prompt_bash"  # a permission prompt: Escape would answer it
    monkeypatch.setattr(stoptask, "_last_escape", {})
    out = call(tools, "stop_agent_task", session="WriterBot", sender="DevBot")
    assert out["ok"] is False and out["code"] == "question" and "not working" in out["message"] and keys == ["Escape"]

    screen["name"], app.pane.status = "idle_empty", "idle"
    out = call(tools, "stop_agent_task", session="WriterBot", sender="DevBot")
    assert out["outcome"] == "not_running" and keys == ["Escape"]


def test_places_tools_round_trip(app, tools, tmp_path, monkeypatch):
    """places, set_place, remove_place, subscribe_place: refused until the owner allows the agent
    (Settings > Places), then through the bridge, logged with the sender, and never a
    coordinate in an answer or the actions log. No tool can change who is allowed."""
    from app.places import PlacesStore
    owner = PlacesStore(app.config_dir)  # what the owner's switch in the app writes (the bridge's /api/places/access)
    assert {"places", "set_place", "remove_place", "subscribe_place"} <= set(tools)
    assert call(tools, "places", sender="")["code"] == "bad_args"
    assert call(tools, "set_place", name="kitchen", lat=12.5, lon=23.25, sender="")["code"] == "bad_args"
    # nobody is allowed by default, the operator included
    for out in (call(tools, "places", sender="operator"),
                call(tools, "set_place", name="Kitchen", lat=12.3, lon=23.4, sender="operator"),
                call(tools, "remove_place", name="kitchen", sender="operator"),
                call(tools, "subscribe_place", place="*", kind="enter", session="WriterBot", sender="operator")):
        assert out["ok"] is False and out["code"] == "not_allowed" and "Settings > Places" in out["message"], out
    # an agent cannot allow itself: no tool for it, and the settings tool refuses such a key
    assert not [t for t in tools if "access" in t or ("allow" in t and "place" in t)]
    assert call(tools, "set_app_setting", key="placesAllow", value=["operator"], sender="operator")["ok"] is False
    owner.set_access({"name": "operator", "persona": "operator"}, True, by="iPhone (dev-1)")
    out = call(tools, "set_place", name="Kitchen", lat=12.345678, lon=23.456789, sender="operator")
    assert out == {"ok": True, "name": "kitchen", "radius_m": 150}
    assert call(tools, "set_place", name="kitchen", radius_m=300, sender="operator")["radius_m"] == 300
    assert call(tools, "set_place", name="nowhere", radius_m=300, sender="operator")["code"] == "unknown_place"
    assert call(tools, "set_place", name="x", lat=1, lon=1, radius_m=5, sender="operator")["ok"] is False
    assert call(tools, "set_place", name="x", lat=1, sender="operator")["code"] == "bad_args"
    # here=true with no app open: said plainly
    assert call(tools, "set_place", name="home", here=True, sender="operator")["code"] == "no_app"
    got = call(tools, "places", sender="operator")
    assert got["ok"] and [p["name"] for p in got["places"]] == ["kitchen"] and got["places"][0]["radius_m"] == 300
    assert got["allowed"] == ["operator"]
    assert got["subscriptions"]["kitchen"] == {"enter": ["operator"], "exit": []} and got["here"] == []  # departures: nobody
    assert call(tools, "subscribe_place", place="*", kind="enter", session="WriterBot",
                sender="Plannerbot")["code"] == "not_allowed"
    out = call(tools, "subscribe_place", place="*", kind="enter", session="WriterBot", sender="operator")
    assert out["ok"] and out["session"] == SID and out["name"] == "WriterBot"
    assert out["dormant"] is True and "Settings > Places" in out["message"]  # WriterBot itself is not allowed
    assert call(tools, "subscribe_place", place="kitchen", kind="dwell", session="WriterBot", sender="operator")["code"] == "bad_kind"
    assert call(tools, "subscribe_place", place="kitchen", kind="enter", session="Nobody", sender="operator")["code"] == "unknown_session"
    got = call(tools, "places", sender="operator")
    here = f"{SID}@{app.machine}"  # the row's Mac (the bridge's own: delivered there without ssh)
    assert got["subscriptions"]["kitchen"]["enter"] == ["operator"] and got["dormant"][0]["session"] == here
    owner.set_access({"name": "WriterBot", "session_id": SID, "machine": app.machine}, True, by="iPhone (dev-1)")
    got = call(tools, "places", sender="WriterBot")  # allowed by its name too
    assert got["subscriptions"]["kitchen"]["enter"] == [here, "operator"] and got["subscriptions"]["*"]["enter"] == [here]
    assert got["dormant"] == []
    out = call(tools, "remove_place", name="kitchen", sender="operator")
    assert out["ok"] and call(tools, "places", sender="operator")["places"] == []
    assert call(tools, "remove_place", name="kitchen", sender="operator")["ok"] is False
    blob = json.dumps(got) + (tmp_path / "app-actions.jsonl").read_text()
    assert "12.34" not in blob and "23.456" not in blob
    assert [a["tool"] for a in acts(tmp_path)].count("set_place") >= 3


def test_switch_app_session_puts_him_on_the_line(app, tools, tmp_path):
    """An agent switches the session the user's app shows: resolved by name, sent to the device
    in use (or a named one), logged; an unknown session is refused and nothing is queued."""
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
    assert call(tools, "switch_app_session", session="WriterBot", sender="")["code"] == "bad_args"
    out = call(tools, "switch_app_session", session="Nobody", sender="operator")
    assert out["code"] == "unknown_session" and sent == []
    assert acts(tmp_path)[-1]["tool"] == "switch_app_session" and acts(tmp_path)[-1]["outcome"] == "refused"
    main.app.state.active_device = None
    (app.config_dir / "active_device.json").unlink(missing_ok=True)
    assert call(tools, "switch_app_session", session="WriterBot", sender="operator")["code"] == "no_device"
    _post("/api/device/active", {"device_id": "dev-phone1", "name": "iPhone"})
    _post("/api/device/hello", {"device_id": "dev-phone1", "name": "iPhone", "shell": "ios"})
    out = call(tools, "switch_app_session", session="writerbot", sender="operator")
    assert out["ok"] and out["applied"] is True and out["session_id"] == SID and out["name"] == "WriterBot", out
    ev = sent[-1]
    assert ev["type"] == "switch_session" and ev["session_id"] == SID and ev["device"] == "dev-phone1"
    assert ev["by"] == "agent:operator"
    row = acts(tmp_path)[-1]
    assert row["outcome"] == "applied" and row["target"] == SID and row["sender"] == "operator"
    # a named device, no page open: queued for a page that wakes within the minute
    book.broadcast = lambda ev: (sent.append(ev), 0)[1]
    book.wait = 0.2
    out = call(tools, "switch_app_session", session=SID, sender="operator", device="iPhone")
    assert out["ok"] and out["applied"] is False and out["pages"] == 0 and "60 seconds" in out["note"]
    assert book.pending_for("dev-phone1")["session_id"] == SID
    assert acts(tmp_path)[-1]["outcome"] == "queued"
    assert call(tools, "switch_app_session", session="WriterBot", sender="operator", device="nobody")["code"] == "unknown_device"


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
    """Agents can describe a voice, make it themselves and speak in it."""
    fake = _fake_voice_service(tmp_path, monkeypatch)
    v = call(tools, "app_voices")
    eng = {e["id"]: e for e in v["english"]}
    assert v["ok"] and v["default_voice"] == "af_heart"
    assert eng["af_heart"]["grade"] == "A" and eng["af_heart"]["accent"] == "American"
    assert eng["bm_george"]["gender"] == "male" and eng["bm_george"]["accent"] == "British"
    assert eng["af_heart"]["used_by"] == ["WriterBot"] and "af_heart" not in v["free"] and "bm_george" in v["free"]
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
    assert call(tools, "set_session_voice", session="WriterBot", sender="op", voice="my:nope")["code"] == "unknown_voice"
    out = call(tools, "set_session_voice", session="WriterBot", sender="op", voice="my:warm-narrator")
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
    assert v["blends"][0]["id"] == "my:warm-narrator" and v["blends"][0]["used_by"] == ["WriterBot"]
    assert "af_heart" in v["free"]

    # sharing a voice is warned about, never refused
    call(tools, "create_scratch_session", name="Alpha", sender="op")
    out = call(tools, "set_session_voice", session="Alpha", sender="op", voice="my:warm-narrator")
    assert out["ok"] and "WriterBot" in out["warning"]

    # a blend in use is not deleted; once nobody speaks in it, it is
    gone = call(tools, "save_voice_blend", name="Warm Narrator", sender="op", delete=True)
    assert gone["code"] == "in_use" and set(gone["used_by"]) == {"WriterBot", "Alpha"}
    for s in ("WriterBot", "Alpha"):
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
