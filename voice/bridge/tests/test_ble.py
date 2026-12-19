"""Bluetooth lab on the bridge (app/ble.py): the command channel to the phone and the safety
rules the bridge enforces before anything reaches the phone (the native module checks again;
its own tests are voice/ios/scripts/test-blelab.sh)."""

import asyncio
import os
import re
import stat
import threading
import time
from pathlib import Path

import pytest

from app import ble
from app.ble import BleFail, BleHub

from test_sessions import client  # noqa: F401  (fixture)

SWIFT = Path(__file__).resolve().parents[2] / "ios" / "native" / "App" / "App" / "BLELabCore.swift"
RING = "00000000-0000-0000-0000-00000000A001"
METER = "00000000-0000-0000-0000-00000000B002"


class Clock:
    def __init__(self):
        self.t = 1_000_000.0

    def __call__(self):
        return self.t


def hub(tmp_path, active=None, clock=None):
    return BleHub(tmp_path, active_device=lambda: active or {}, now=clock or Clock())


async def phone_answers(h, device, answer):
    """The page: take the next command and post the native answer (answer(cmd) -> body)."""
    cmds = await h.next(device, "iPhone", wait=5)
    for c in cmds:
        assert h.result(c["id"], device, answer(c))
    return cmds


async def run_with_phone(h, op, args, answer, device="dev-phone", agent="operator"):
    task = asyncio.create_task(h.command(op, args, agent))
    cmds = await phone_answers(h, device, answer)
    return await task, cmds


# --- lists and helpers ------------------------------------------------------------------

def test_blocklist_matches_the_native_one():
    src = SWIFT.read_text()
    block = src.split("// BEGIN BLOCKLIST")[1].split("// END BLOCKLIST")[0]
    svcs = dict(re.findall(r'"([0-9A-F-]+)": "([^"]+)"', block))
    assert svcs == ble.BLOCKED_SERVICES
    names = [(p.replace("\\\\", "\\"), r) for p, r in re.findall(r'\("((?:[^"\\]|\\.)+)", "([^"]+)"\)', block)]
    assert names == ble.BLOCKED_NAMES


def test_uuid_hex_and_glob():
    assert ble.norm_uuid("0x180d") == "180D" == ble.norm_uuid("0000180d-0000-1000-8000-00805f9b34fb")
    assert ble.valid_uuid("FFE1") and ble.valid_uuid("a92ee200-5501-11e4-916c-0800200c9a66")
    assert not ble.valid_uuid("xyz") and not ble.valid_uuid("12345")
    assert ble.parse_hex("0a ff") == b"\x0a\xff" == ble.parse_hex("0x0AFF") and ble.parse_hex("0a:f") is None
    assert ble.glob_match("OnCtrl*", "OnCtrl Ring II") and not ble.glob_match("OnCtrl*", "Other")
    assert not ble.pattern_ok("*") and ble.pattern_ok("Pry*")


@pytest.mark.parametrize("name", ["OnCtrl Ring II", "Pryme PTT-Z", "BT-PTT-ZU", "HYSHIKRA", "Shelly BLU Button1",
                                  "Omi", "Flic 2", "AB Shutter3", "Genki Wave", "Colmi R02"])
def test_owners_test_hardware_is_not_blocked(name):
    assert ble.blocked_reason(name, ["FFE0", "180F", "180A", "1812"]) is None


@pytest.mark.parametrize("name,why", [("Dexcom G7", "medical"), ("Nuki Smart Lock", "lock"), ("Tesla Model Y", "car"),
                                      ("S1a2b3c4d5e6f7a8bC", "car"), ("Square Reader", "payment"),
                                      ("YubiKey 5", "security"), ("Omnipod 5", "medical")])
def test_blocked_by_name(name, why):
    assert why in ble.blocked_reason(name)


@pytest.mark.parametrize("svc", ["1808", "183A", "180D", "181F", "1822", "1810", "FFF5", "FFFD", "fe24",
                                 "0000180d-0000-1000-8000-00805f9b34fb"])
def test_blocked_by_service(svc):
    assert ble.blocked_reason("x", [svc])


def test_allow_list_file_is_0600_and_hand_edits_apply(tmp_path):
    a = ble.AllowList(tmp_path / "ble-devices.json")
    assert a.allowed(RING, "Test Ring") is None
    a.add({"name": "Test Ring", "identifier": RING, "added": "now", "note": ""})
    assert stat.S_IMODE(os.stat(a.path).st_mode) == 0o600
    assert a.allowed(RING.lower(), None)["name"] == "Test Ring"
    a.path.write_text('{"devices": [{"name": "Pryme", "name_pattern": "Pryme*"}]}')
    assert a.allowed("other", "Pryme PTT-Z") and not a.allowed(RING, "Test Ring")
    a.path.write_text('{"devices": [{"name": "any", "name_pattern": "*"}]}')
    assert a.allowed("x", "anything") is None  # a pattern that names nothing allows nothing
    a.path.write_text("not json")
    assert a.entries() == []
    a.add({"name": "Test Ring", "identifier": RING})
    assert a.remove(RING) and not a.remove(RING)


# --- the command channel --------------------------------------------------------------------

async def test_no_phone_says_so_plainly(tmp_path):
    h = hub(tmp_path)
    with pytest.raises(BleFail) as e:
        await h.command("scan", {}, "operator")
    assert e.value.status == 503 and e.value.code == "no_phone" and "iPhone" in e.value.message
    assert h.status()["message"] == ble.no_phone()


async def test_round_trip_scan_and_what_the_bridge_learns(tmp_path):
    h = hub(tmp_path)
    h.hello("dev-phone", "iPhone", {"supported": True})
    scan = {"ok": True, "data": {"devices": [
        {"id": RING, "name": "Test Ring", "rssi": -50, "services": ["FFE0"]},
        {"id": METER, "name": "Meter 7", "rssi": -60, "blocked": "glucose meter"}]}}
    out, cmds = await run_with_phone(h, "scan", {"seconds": 2, "services": "ffe0"}, lambda c: scan)
    assert out["ok"] and out["data"]["devices"][0]["id"] == RING
    (c,) = cmds
    assert c["op"] == "scan" and c["agent"] == "operator" and c["args"]["services"] == ["FFE0"] and c["args"]["seconds"] == 2
    assert h.known[METER]["blocked"] == "glucose meter"
    assert h.recent[-1]["op"] == "scan" and h.recent[-1]["ok"]
    assert h.status()["session"]["agent"] == "operator"


async def test_blocked_device_never_reaches_the_phone(tmp_path):
    h = hub(tmp_path)
    h.hello("dev-phone", "iPhone", {})
    h.known[METER] = {"name": "Meter 7", "services": ["1808"]}
    h.known["lock"] = {"name": "Front Door Lock"}
    for op, args in [("connect", {"id": METER}), ("read", {"id": METER, "char": "2A18"}),
                     ("connect", {"id": "lock"}), ("allow", {"id": METER, "name": "Meter 7"})]:
        with pytest.raises(BleFail) as e:
            await h.command(op, args, "operator")
        assert e.value.status == 403 and e.value.code == "blocked"
    assert h.queues.get("dev-phone", []) == []


async def test_writes_are_off_until_owner_allows_on_the_phone(tmp_path):
    h = hub(tmp_path)
    h.hello("dev-phone", "iPhone", {})
    h.known[RING] = {"name": "Test Ring", "services": ["FFE0"]}
    with pytest.raises(BleFail) as e:
        await h.command("write", {"id": RING, "char": "FFE1", "hex": "01"}, "operator")
    assert e.value.code == "not_allowed" and "ble_allow" in e.value.message
    assert h.queues.get("dev-phone", []) == []
    # Casey says no on the phone: nothing is added.
    with pytest.raises(BleFail) as e:
        await run_with_phone(h, "allow", {"id": RING, "name": "Test Ring"},
                             lambda c: {"ok": False, "code": "denied", "message": "Casey said no."})
    assert e.value.code == "denied" and h.allow.entries() == []
    # Casey taps Allow: the phone's answer adds it here too.
    entry = {"name": "Test Ring", "identifier": RING, "note": "button test"}
    out, _ = await run_with_phone(h, "allow", {"id": RING, "name": "Test Ring", "note": "button test"},
                                  lambda c: {"ok": True, "data": {"allowed": True, "entry": entry}})
    assert out["ok"]
    (saved,) = h.allow.entries()
    assert saved["identifier"] == RING and saved["confirmed"] == "on the phone" and saved["agent"] == "operator"
    out, cmds = await run_with_phone(h, "write", {"id": RING, "char": "ffe1", "hex": "0a FF"},
                                     lambda c: {"ok": True, "data": {"written": 2}})
    assert out["data"]["written"] == 2 and cmds[0]["args"]["hex"] == "0aff"


async def test_write_and_allow_arguments_are_checked(tmp_path):
    h = hub(tmp_path)
    h.hello("dev-phone", "iPhone", {})
    h.allow.add({"name": "Test Ring", "identifier": RING})
    for args in [{"id": RING, "char": "FFE1", "hex": "zz"}, {"id": RING, "char": "FFE1", "hex": "00" * 513},
                 {"id": RING, "char": "nope", "hex": "01"}, {"id": RING, "hex": "01"}]:
        with pytest.raises(BleFail) as e:
            await h.command("write", args, "operator")
        assert e.value.code == "bad_args"
    for args in [{"name": "x", "namePattern": "*"}, {"name": "Test Ring"}, {"name": "Nuki 3", "namePattern": "Nuki*"}]:
        with pytest.raises(BleFail) as e:
            await h.command("allow", args, "operator")
        assert e.value.code in ("bad_args", "blocked")
    with pytest.raises(BleFail) as e:
        await h.command("scan", {}, "  ")
    assert e.value.code == "bad_args" and "sender" in e.value.message
    with pytest.raises(BleFail) as e:
        await h.command("pair", {}, "operator")
    assert e.value.code == "bad_args"


async def test_stop_on_the_phone_refuses_everything(tmp_path):
    h = hub(tmp_path)
    h.hello("dev-phone", "iPhone", {"stopped": True})
    with pytest.raises(BleFail) as e:
        await h.command("scan", {}, "operator")
    assert e.value.status == 423 and e.value.code == "stopped" and "Bluetooth for agents" in e.value.message
    h.hello("dev-phone", "iPhone", {"stopped": False})
    out, _ = await run_with_phone(h, "scan", {}, lambda c: {"ok": True, "data": {"devices": []}})
    assert out["ok"]


async def test_native_refusals_come_back_with_their_code(tmp_path):
    h = hub(tmp_path)
    h.hello("dev-phone", "iPhone", {})
    h.known[RING] = {"name": "Plain Tag"}
    with pytest.raises(BleFail) as e:
        await run_with_phone(h, "connect", {"id": RING},
                             lambda c: {"ok": False, "code": "blocked", "message": "Disconnected: it has a heart rate monitor service."})
    assert e.value.status == 403 and h.known[RING]["blocked"]
    with pytest.raises(BleFail):  # and the bridge now refuses it without asking the phone
        await h.command("connect", {"id": RING}, "operator")
    assert h.queues.get("dev-phone", []) == []


async def test_rate_limits(tmp_path):
    clock = Clock()
    h = hub(tmp_path, clock=clock)
    h.hello("dev-phone", "iPhone", {})
    for _ in range(10):
        h._rate("scan")
    with pytest.raises(BleFail) as e:
        h._rate("scan")
    assert e.value.status == 429
    clock.t += 61
    for _ in range(60):
        h._rate("read")
    with pytest.raises(BleFail):
        h._rate("read")


async def test_timeouts_say_whether_the_phone_took_it(tmp_path, monkeypatch):
    monkeypatch.setitem(ble.TIMEOUTS, "default", 0.2)
    h = hub(tmp_path, clock=time.time)
    h.hello("dev-phone", "iPhone", {})
    with pytest.raises(BleFail) as e:
        await h.command("services", {"id": RING}, "operator")
    assert e.value.code == "timeout" and "did not pick" in e.value.message
    assert h.queues["dev-phone"] == []  # the stale command is not handed out later
    task = asyncio.create_task(h.command("services", {"id": RING}, "operator"))
    await h.next("dev-phone", wait=1)  # taken, never answered
    with pytest.raises(BleFail) as e:
        await task
    assert "took the command" in e.value.message


async def test_result_only_from_the_phone_it_was_sent_to(tmp_path):
    h = hub(tmp_path)
    h.hello("dev-phone", "iPhone", {})
    task = asyncio.create_task(h.command("services", {"id": RING}, "operator"))
    (c,) = await h.next("dev-phone", wait=1)
    assert not h.result(c["id"], "dev-other", {"ok": True})
    assert not h.result("nope", "dev-phone", {"ok": True})
    assert h.result(c["id"], "dev-phone", {"ok": True, "data": {"services": []}})
    assert not h.result(c["id"], "dev-phone", {"ok": True})  # once
    assert (await task)["ok"]


async def test_idle_session_ends_on_both_sides(tmp_path):
    clock = Clock()
    h = hub(tmp_path, clock=clock)
    h.hello("dev-phone", "iPhone", {})
    out, _ = await run_with_phone(h, "scan", {}, lambda c: {"ok": True, "data": {"devices": []}})
    assert h.status()["session"]["agent"] == "operator"
    clock.t += ble.IDLE_LIMIT - 5
    assert h.hello("dev-phone", "iPhone", {})["end_session"] is False
    clock.t += 10
    assert h.hello("dev-phone", "iPhone", {})["end_session"] is True
    assert h.status()["session"] is None
    (end,) = h.queues["dev-phone"]
    assert end["op"] == "end_session"


def test_target_prefers_the_active_phone_and_drops_stale_ones(tmp_path):
    clock = Clock()
    active = {"id": "dev-b"}
    h = hub(tmp_path, active=active, clock=clock)
    h.hello("dev-a", "iPhone A", {})
    clock.t += 1
    h.hello("dev-b", "iPhone B", {})
    clock.t += 1
    h.hello("dev-a", "iPhone A", {})
    assert h.target() == "dev-b"
    active["id"] = "dev-mac"  # the Mac is active: it has no lab, so the phone heard last
    assert h.target() == "dev-a"
    clock.t += ble.PRESENT_S + 1
    assert h.target() is None


def test_log_upload_dedupes_and_filters(tmp_path):
    h = hub(tmp_path)
    e = [{"seq": 1, "t": 10, "kind": "seen", "id": RING}, {"seq": 2, "t": 20, "kind": "notify", "id": RING, "hex": "01"},
         {"seq": 3, "t": 30, "kind": "seen", "id": METER}]
    assert h.add_events("dev-phone", e) == 3
    assert h.add_events("dev-phone", e) == 0
    assert [x["seq"] for x in h.read_log(since_t=10)] == [2, 3]
    assert [x["seq"] for x in h.read_log(ident=RING)] == [1, 2]
    assert h.read_log(limit=1)[0]["seq"] == 3 and h.read_log()[0]["device"] == "dev-phone"


def test_log_survives_a_bridge_restart(tmp_path):
    h = hub(tmp_path)
    h.add_events("dev-phone", [{"seq": 1, "t": 10, "kind": "seen", "id": RING},
                               {"seq": 2, "t": 20, "kind": "notify", "id": RING, "hex": "01"}])
    path = tmp_path / ble.LOG_FILE
    assert stat.S_IMODE(os.stat(path).st_mode) == 0o600
    h2 = hub(tmp_path)  # a new bridge process on the same config folder
    assert [x["seq"] for x in h2.read_log(since_t=10)] == [2]
    assert h2.read_log()[0]["device"] == "dev-phone"
    # The page's catch-up upload resends its ring buffer: nothing doubles after the restart.
    assert h2.add_events("dev-phone", [{"seq": 2, "t": 20, "kind": "notify"}, {"seq": 3, "t": 30, "kind": "seen"}]) == 1
    assert [x["seq"] for x in hub(tmp_path).read_log()] == [1, 2, 3]
    assert h2.status()["log_entries"] == 3


def test_log_on_disk_is_bounded_and_rotates(tmp_path):
    h = hub(tmp_path)
    h.log_max_bytes = 2000
    for i in range(60):
        h.add_events("dev-phone", [{"seq": i, "t": 1000 + i, "kind": "notify", "id": RING, "hex": "ab" * 10}])
    path = tmp_path / ble.LOG_FILE
    old = tmp_path / (ble.LOG_FILE + ".1")
    assert old.exists() and path.stat().st_size <= 2000 + 200 and old.stat().st_size <= 2000 + 200
    assert len(list(tmp_path.glob(ble.LOG_FILE + "*"))) == 2  # one older file, never more
    back = hub(tmp_path).read_log(limit=2000)
    assert back[-1]["seq"] == 59 and [x["seq"] for x in back] == sorted(x["seq"] for x in back)
    assert hub(tmp_path).read_log(since_t=1058)[0]["seq"] == 59


def test_log_keeps_the_last_entries_and_skips_a_torn_line(tmp_path, monkeypatch):
    monkeypatch.setattr(ble, "LOG_KEEP", 5)
    h = hub(tmp_path)
    h.add_events("dev-phone", [{"seq": i, "t": i, "kind": "seen"} for i in range(1, 9)])
    with open(tmp_path / ble.LOG_FILE, "a") as f:
        f.write('{"seq": 99, "t": 9')  # the bridge died mid-write
    h2 = hub(tmp_path)
    assert [x["seq"] for x in h2.read_log()] == [4, 5, 6, 7, 8]
    h2.add_events("dev-phone", [{"seq": 10, "t": 10, "kind": "seen"}])  # starts a fresh line
    assert [x["seq"] for x in hub(tmp_path).read_log()] == [5, 6, 7, 8, 10]


def test_log_huge_entry_is_stored_without_its_payload(tmp_path):
    h = hub(tmp_path)
    h.add_events("dev-phone", [{"seq": 1, "t": 5, "kind": "services", "id": RING, "data": "x" * 50_000}])
    assert len(h.read_log()[0]["data"]) == 50_000  # in memory as sent
    e = hub(tmp_path).read_log()[0]
    assert e["truncated"] is True and e["kind"] == "services" and e["id"] == RING and "data" not in e


def test_log_unwritable_folder_still_works_in_memory(tmp_path):
    h = BleHub(tmp_path, log_path=tmp_path / "missing" / "nope" / ble.LOG_FILE)
    (tmp_path / "missing").write_text("a file where the folder should be")
    assert h.add_events("dev-phone", [{"seq": 1, "t": 5, "kind": "radio"}]) == 1
    assert h.read_log()[0]["kind"] == "radio"


# --- over HTTP -------------------------------------------------------------------------------

def test_http_no_phone_and_status(client):  # noqa: F811
    c, m = client
    r = c.post("/api/ble/cmd", json={"op": "scan", "args": {}, "agent": "operator"})
    assert r.status_code == 503 and r.json()["code"] == "no_phone"
    s = c.get("/api/ble/status").json()
    assert s["phone"] is None and "iPhone" in s["message"]


def test_http_round_trip_and_allow_file(client, tmp_path):  # noqa: F811
    c, m = client
    c.post("/api/device/active", json={"device_id": "dev-phone", "name": "iPhone"})
    assert c.post("/api/ble/hello", json={"device": "dev-phone", "name": "iPhone", "status": {"supported": True}}).status_code == 200
    out = {}

    def agent():
        out["r"] = c.post("/api/ble/cmd", json={"op": "scan", "args": {"seconds": 1}, "agent": "operator"})

    t = threading.Thread(target=agent)
    t.start()
    cmds = []
    for _ in range(50):
        cmds = c.get("/api/ble/next", params={"device": "dev-phone", "wait": 1}).json()["commands"]
        if cmds:
            break
    (cmd,) = cmds
    body = {"device": "dev-phone", "ok": True, "data": {"devices": [{"id": RING, "name": "Test Ring", "rssi": -50}]}}
    assert c.post(f"/api/ble/result/{cmd['id']}", json={**body, "device": "dev-other"}).status_code == 404
    assert c.post(f"/api/ble/result/{cmd['id']}", json=body).status_code == 200
    t.join(5)
    assert out["r"].status_code == 200 and out["r"].json()["data"]["devices"][0]["name"] == "Test Ring"
    r = c.post("/api/ble/cmd", json={"op": "write", "args": {"id": RING, "char": "FFE1", "hex": "01"}, "agent": "operator"})
    assert r.status_code == 403 and r.json()["code"] == "not_allowed"
    assert c.post("/api/ble/log", json={"device": "dev-phone", "entries": [{"seq": 1, "t": 5, "kind": "radio"}]}).json()["added"] == 1
    assert c.get("/api/ble/log").json()["entries"][0]["kind"] == "radio"
    assert (m.config_dir / ble.LOG_FILE).exists()  # on disk, in the bridge's config folder
    m_dir = m.config_dir
    ble.AllowList(m_dir / "ble-devices.json").add({"name": "Test Ring", "identifier": RING})
    assert c.get("/api/ble/allow").json()["devices"][0]["name"] == "Test Ring"
    assert c.delete("/api/ble/allow", params={"key": RING}).json()["removed"] is True


async def test_resume_clears_only_the_stop_and_his_stop_still_wins(tmp_path):
    h = hub(tmp_path)
    h.hello("dev-phone", "iPhone", {"stopped": True})
    task = asyncio.create_task(h.resume("OperatorLab", "turn it on yourself"))
    cmds = await h.next("dev-phone", "iPhone", wait=5)
    assert [c["op"] for c in cmds] == ["resume"] and cmds[0]["agent"] == "OperatorLab"
    assert h.result(cmds[0]["id"], "dev-phone", {"ok": True, "data": {"status": {"stopped": False}}})
    out = await task
    assert out == {"ok": True, "data": {"stopped": False}}
    out, _ = await run_with_phone(h, "scan", {}, lambda c: {"ok": True, "data": {"devices": []}})
    assert out["ok"]
    h.hello("dev-phone", "iPhone", {"stopped": True})  # he stops again: it wins
    with pytest.raises(BleFail) as e:
        await h.command("scan", {}, "operator")
    assert e.value.code == "stopped"


async def test_resume_needs_a_sender_and_a_phone_and_is_a_no_op_when_on(tmp_path):
    h = hub(tmp_path)
    with pytest.raises(BleFail) as e:
        await h.resume("", "x")
    assert e.value.code == "bad_args"
    with pytest.raises(BleFail) as e:
        await h.resume("OperatorLab", "x")
    assert e.value.code == "no_phone"
    h.hello("dev-phone", "iPhone", {"stopped": False})
    assert (await h.resume("OperatorLab", "x"))["data"] == {"stopped": False, "already": True}
    assert h.queues.get("dev-phone", []) == []


# --- B-070 the pinned lab phone (app setting bleLabDevice) -----------------------------------

LAB = "dev-b20e9f988f12c1a28b1fd326"
HIS = "dev-927fc226b1bf21a1bfeb9f6f"


def lab_hub(tmp_path, setting, clock=None):
    active = {"id": HIS, "name": "iPhone"}
    h = BleHub(tmp_path, active_device=lambda: active, now=clock or Clock(), lab_device=lambda: setting["v"])
    return h, active


async def test_lab_phone_gets_every_command_and_his_phone_none(tmp_path):
    setting = {"v": LAB}
    h, active = lab_hub(tmp_path, setting)
    h.hello(HIS, "iPhone", {})
    h.hello(LAB, "iPhone", {})
    h.hello(HIS, "iPhone", {})  # his phone is active and heard last: still not the target
    out, cmds = await run_with_phone(h, "scan", {}, lambda c: {"ok": True, "data": {"devices": []}}, device=LAB)
    assert out["ok"] and [c["op"] for c in cmds] == ["scan"]
    assert h.queues.get(HIS, []) == [] and h.session["phone"] == LAB
    assert active == {"id": HIS, "name": "iPhone"}  # his spoken replies stay on his phone
    setting["v"] = "dev-b20e9f98"  # the short form resolves too
    assert h.route() == LAB
    setting["v"] = ""
    assert h.route() == HIS  # not set: the phone in use, as before


async def test_lab_phone_away_never_falls_back(tmp_path):
    clock = Clock()
    setting = {"v": LAB}
    h, _ = lab_hub(tmp_path, setting, clock)
    h.hello(LAB, "iPhone", {})
    clock.t += ble.PRESENT_S + 1
    h.hello(HIS, "iPhone", {})
    with pytest.raises(BleFail) as e:
        await h.command("scan", {}, "BeaconFirmware")
    assert e.value.status == 503 and e.value.code == "lab_away"
    assert "lab phone" in e.value.message and "open Agent Operator on that phone" in e.value.message
    assert h.queues.get(HIS, []) == [] and h.queues.get(LAB, []) == []
    with pytest.raises(BleFail) as e:
        await h.resume("BeaconFirmware", "x")
    assert e.value.code == "lab_away"
    setting["v"] = "dev-neverheard0"  # set to a phone never heard: refused the same way
    with pytest.raises(BleFail) as e:
        await h.command("scan", {}, "BeaconFirmware")
    assert e.value.code == "lab_away" and h.queues.get(HIS, []) == []
    st = h.status()
    assert st["phone"] is None and "lab phone" in st["message"]
    assert st["lab_phone"]["connected"] is False


async def test_device_per_call_overrides_but_not_a_stopped_phone(tmp_path):
    setting = {"v": LAB}
    h, active = lab_hub(tmp_path, setting)
    h.hello(LAB, "iPhone", {})
    h.hello("dev-third", "Bench phone", {})
    h.hello(HIS, "iPhone", {"stopped": True})
    task = asyncio.create_task(h.command("scan", {}, "operator", device="dev-third"))
    await phone_answers(h, "dev-third", lambda c: {"ok": True, "data": {}})
    assert (await task)["ok"] and h.queues.get(LAB, []) == []
    h.hello("dev-third", "Bench phone", {})
    assert h.route("Bench phone") == "dev-third" == h.route("dev-third")  # by its name or id
    with pytest.raises(BleFail) as e:
        await h.command("scan", {}, "operator", device=HIS)
    assert e.value.status == 423 and e.value.code == "stopped" and h.queues.get(HIS, []) == []
    with pytest.raises(BleFail) as e:
        await h.command("scan", {}, "operator", device="nobody")
    assert e.value.code == "unknown_phone"
    h.hello(LAB, "iPhone", {"stopped": True})  # the stop switch stays per phone
    with pytest.raises(BleFail) as e:
        await h.command("scan", {}, "operator")
    assert e.value.code == "stopped"
    assert active["id"] == HIS


def test_status_names_the_lab_phone_and_each_phones_state(tmp_path):
    setting = {"v": LAB}
    h, _ = lab_hub(tmp_path, setting)
    h.hello(HIS, "iPhone", {"stopped": True, "radio": "poweredOn", "authorization": "allowedAlways"})
    h.hello(LAB, "iPhone", {"stopped": False, "radio": "poweredOn"})
    st = h.status()
    assert st["lab_phone"]["device"] == LAB and st["lab_phone"]["connected"] is True
    assert st["phone"]["device"] == LAB and st["message"] is None
    rows = {p["device"]: p for p in st["phones"]}
    assert rows[LAB]["lab_phone"] is True and rows[LAB]["stopped"] is False
    assert rows[HIS]["lab_phone"] is False and rows[HIS]["stopped"] is True
    assert rows[HIS]["authorization"] == "allowedAlways"
    setting["v"] = ""
    assert h.status()["lab_phone"] is None


def test_http_lab_setting_routes_and_leaves_the_speaking_device(client):  # noqa: F811
    c, m = client
    c.post("/api/device/active", json={"device_id": HIS, "name": "iPhone"})
    r = c.put("/api/settings", json={"scope": "global", "values": {"bleLabDevice": LAB}, "by": "agent:operator"})
    assert r.status_code == 200
    c.post("/api/ble/hello", json={"device": HIS, "name": "iPhone", "status": {}})
    r = c.post("/api/ble/cmd", json={"op": "scan", "args": {}, "agent": "operator"})
    assert r.status_code == 503 and r.json()["code"] == "lab_away"
    assert c.get("/api/ble/status").json()["lab_phone"]["setting"] == LAB
    assert c.get("/api/device/active").json()["id"] == HIS
    c.post("/api/ble/hello", json={"device": LAB, "name": "iPhone", "status": {}})
    out = {}

    def agent():
        out["r"] = c.post("/api/ble/cmd", json={"op": "scan", "args": {"seconds": 1}, "agent": "operator"})

    t = threading.Thread(target=agent)
    t.start()
    cmds = []
    for _ in range(50):
        cmds = c.get("/api/ble/next", params={"device": LAB, "wait": 1}).json()["commands"]
        if cmds:
            break
    (cmd,) = cmds
    assert c.post(f"/api/ble/result/{cmd['id']}", json={"device": LAB, "ok": True, "data": {}}).status_code == 200
    t.join(5)
    assert out["r"].status_code == 200
    assert c.get("/api/device/active").json()["id"] == HIS  # his replies still speak on his phone
