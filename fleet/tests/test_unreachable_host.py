"""One unreachable Mac must never slow /data (bluemac 2026-11-17: greenmac's hostname did not
resolve and every /data took 5 s). ssh is faked: `deadmac` fails like an unresolvable host
after a delay, `upmac` answers at once."""
import json
import socket
import subprocess
import threading
import time
import urllib.request

import pytest

import fleet

DEAD_DELAY = 2.0


@pytest.fixture
def fleet_env(monkeypatch, tmp_path):
    hosts = tmp_path / "hosts.json"
    hosts.write_text(json.dumps({"deadmac": {"ssh": "deadmac"}, "upmac": {"ssh": "upmac"}}))
    monkeypatch.setattr(fleet, "HOSTS", hosts)
    monkeypatch.setattr(fleet, "HOST_HEALTH", tmp_path / "host-health.json")
    monkeypatch.setattr(fleet, "FANOUT_DEADLINE_S", 0.5)
    monkeypatch.setattr(fleet, "_FETCHES", {})
    monkeypatch.setattr(fleet, "_LAST_GOOD", {})
    monkeypatch.setattr(fleet, "HOST_REDIAL_PAUSE_S", 0.1)
    monkeypatch.setattr(fleet, "_local_dump",
                        lambda hours=24, **kw: {"machine": "here", "sessions": []})
    calls = []
    alive = {"deadmac": False}
    real_run = subprocess.run

    def fake_run(argv, **kw):
        if not argv or argv[0] != "ssh":
            return real_run(argv, **kw)
        target = argv[argv.index("ConnectTimeout=5") + 1]
        calls.append(target)
        if target == "deadmac" and not alive["deadmac"]:
            time.sleep(DEAD_DELAY)
            return subprocess.CompletedProcess(
                argv, 255, "", "ssh: Could not resolve hostname deadmac: nodename nor servname")
        return subprocess.CompletedProcess(
            argv, 0, json.dumps({"machine": target, "sessions": [{"session_id": "s1"}]}), "")
    monkeypatch.setattr(subprocess, "run", fake_run)
    yield {"calls": calls, "alive": alive}
    # Background reads write the health file when they end: let them end while it is still
    # this test's file, never the real ~/.agentoperator one.
    for f in list(fleet._FETCHES.values()):
        f["done"].wait(10)


def _by_name(machines):
    return {m["machine"]: m for m in machines}


def _wait_for(pred, limit=5.0):
    end = time.monotonic() + limit
    while time.monotonic() < end:
        if pred():
            return True
        time.sleep(0.05)
    return False


def test_first_read_is_capped_by_the_deadline(fleet_env):
    t0 = time.monotonic()
    got = _by_name(fleet._all_machines(24, owned_only=True))
    took = time.monotonic() - t0
    assert took < 1.0, f"/data waited {took:.2f}s on a dead Mac"
    assert set(got) == {"here", "deadmac", "upmac"}  # the dead Mac is shown, not hidden
    assert got["deadmac"]["offline"] and got["deadmac"]["error"]
    assert got["upmac"]["sessions"] and not got["upmac"].get("error")


def test_known_dead_mac_answers_instantly_without_ssh(fleet_env):
    fleet._all_machines(24, owned_only=True)
    assert _wait_for(lambda: "deadmac" in fleet._host_health(), 10)  # background read finished
    n = fleet_env["calls"].count("deadmac")
    t0 = time.monotonic()
    got = _by_name(fleet._all_machines(24, owned_only=True))
    took = time.monotonic() - t0
    assert took < 0.3, f"a known-dead Mac still cost {took:.2f}s"
    assert fleet_env["calls"].count("deadmac") == n  # not dialed again inside the retry window
    assert got["deadmac"]["offline"]
    assert got["deadmac"]["error"].startswith("could not reach deadmac ")
    assert "(name not found" in got["deadmac"]["error"]
    assert fleet_env["calls"].count("deadmac") == 2  # the first failure was redialed once


def test_direct_remote_calls_fail_fast_too(fleet_env):
    """message_session / list_sessions(machine=...) go through _remote with the cache."""
    fleet._host_note("deadmac", "ssh: Could not resolve hostname deadmac")
    t0 = time.monotonic()
    out = fleet._remote({"ssh": "deadmac"}, ["msg", "x", "hi"])
    assert time.monotonic() - t0 < 0.2
    assert out["offline"] and "could not reach deadmac" in out["error"]
    assert "deadmac" not in fleet_env["calls"]


def test_dead_mac_is_reprobed_in_the_background_and_recovers(fleet_env, monkeypatch):
    fleet._host_note("deadmac", "ssh: Could not resolve hostname deadmac", retry_s=0)
    fleet_env["alive"]["deadmac"] = True  # it came back
    t0 = time.monotonic()
    got = _by_name(fleet._all_machines(24, owned_only=True))
    assert time.monotonic() - t0 < 0.3  # the re-probe does not hold up this read
    assert got["deadmac"]["offline"]
    assert _wait_for(lambda: "deadmac" not in fleet._host_health())
    got = _by_name(fleet._all_machines(24, owned_only=True))
    assert not got["deadmac"].get("error") and got["deadmac"]["sessions"]


def test_late_but_alive_mac_shows_its_last_good_answer(fleet_env, monkeypatch):
    fleet._all_machines(24, owned_only=True)
    assert _wait_for(lambda: fleet._LAST_GOOD)
    real = subprocess.run

    def slow(argv, **kw):  # upmac now slower than the deadline, but still answering
        if argv and argv[0] == "ssh" and "upmac" in argv:
            time.sleep(1.0)
        return real(argv, **kw)
    monkeypatch.setattr(subprocess, "run", slow)
    got = _by_name(fleet._all_machines(24, owned_only=True))
    assert got["upmac"]["sessions"] and "stale_s" in got["upmac"]


def test_dashboard_data_endpoint_stays_fast(fleet_env, monkeypatch):
    monkeypatch.setenv("FLEET_NAG", "0")
    monkeypatch.setenv("FLEET_ROUTER", "0")
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    threading.Thread(target=fleet.cmd_dashboard, args=([str(port), "--no-open"],),
                     daemon=True).start()
    assert _wait_for(lambda: _port_open(port))
    for _ in range(3):
        t0 = time.monotonic()
        body = urllib.request.urlopen(f"http://127.0.0.1:{port}/data", timeout=10).read()
        took = time.monotonic() - t0
        assert took < 1.0, f"/data took {took:.2f}s with a dead Mac"
        got = _by_name(json.loads(body))
        assert got["deadmac"]["offline"] and got["upmac"]["sessions"]


def _port_open(port):
    try:
        socket.create_connection(("127.0.0.1", port), timeout=0.2).close()
        return True
    except OSError:
        return False


# One failed dial is not an outage (2026-11-25: one 5 s blip to bluemac refused two relays of
# Casey's words for minutes). ssh is scripted per call: "timeout" is a connect timeout (exit
# 255), "denied" reached the Mac but the key was refused, "fail" ran there and failed.
SSH_ERR = {"timeout": "ssh: connect to host bluemac port 22: Operation timed out",
           "denied": "bluemac: Permission denied (publickey)."}


@pytest.fixture
def ssh(monkeypatch, tmp_path):
    monkeypatch.setattr(fleet, "HOST_HEALTH", tmp_path / "host-health.json")
    monkeypatch.setattr(fleet, "HOST_REDIAL_PAUSE_S", 0.05)
    monkeypatch.setattr(fleet, "_REDIALS", {})
    monkeypatch.setattr(fleet, "_HOST_LAST_OK", {})
    st = {"script": [], "calls": 0, "delay": 0.0, "lock": threading.Lock()}
    real_run = subprocess.run

    def fake_run(argv, **kw):
        if not argv or argv[0] != "ssh":
            return real_run(argv, **kw)
        with st["lock"]:
            st["calls"] += 1
            what = st["script"].pop(0) if st["script"] else "ok"
        time.sleep(st["delay"])
        if what == "ok":
            return subprocess.CompletedProcess(argv, 0, json.dumps({"delivered": True}), "")
        if what == "fail":
            return subprocess.CompletedProcess(argv, 1, "", "unknown session s9")
        return subprocess.CompletedProcess(argv, 255, "", SSH_ERR[what])
    monkeypatch.setattr(subprocess, "run", fake_run)
    return st


BIG = {"ssh": "bluemac"}
MSG = ["msg", "s1", "hi"]


def _age_last_try(seconds):
    h = fleet._host_health()
    h["bluemac"]["last_try"] = time.time() - seconds
    fleet._save_json(fleet.HOST_HEALTH, h)


def test_one_blip_then_success_delivers_with_no_offline_record(ssh):
    ssh["script"] = ["timeout", "ok"]
    out = fleet._remote(BIG, MSG)
    assert out == {"delivered": True}
    assert ssh["calls"] == 2
    assert fleet._host_health() == {}


def test_two_failures_mark_down_with_a_short_first_hold(ssh):
    ssh["script"] = ["timeout", "timeout"]
    out = fleet._remote(BIG, MSG)
    assert ssh["calls"] == 2
    rec = fleet._host_health()["bluemac"]
    assert rec["fails"] == 1
    assert 11 <= rec["retry_at"] - time.time() <= 12
    assert out["offline"] and out["offline_since"] == rec["down_since"]
    assert out["retry_in_s"] == 12
    assert out["error"] == ("could not reach bluemac just now (timed out); "
                            "trying again in 12 seconds, or send again")
    assert "Operation timed out" in out["detail"]


def test_backoff_doubles_and_caps(ssh):
    holds = []
    for _ in range(6):
        rec = fleet._host_note("bluemac", SSH_ERR["timeout"])
        holds.append(round(rec["retry_at"] - time.time()))
    assert holds == [12, 24, 48, 60, 60, 60]
    assert fleet.HOST_RETRY_S == 60  # the cap stays what it was
    # a probe lease moves the hold but is not a failure
    fleet._host_note("bluemac", "x", fleet.HOST_PROBE_LEASE_S)
    assert fleet._host_health()["bluemac"]["fails"] == 6


def test_an_already_down_mac_is_dialed_once_not_twice(ssh):
    fleet._host_note("bluemac", SSH_ERR["timeout"])
    ssh["script"] = ["timeout"]
    out = fleet._remote(BIG, ["dump", "24"], cached=False)  # the dashboard's re-probe
    assert ssh["calls"] == 1 and out["offline"]
    assert fleet._host_health()["bluemac"]["fails"] == 2


def test_success_clears_the_record_and_is_remembered(ssh):
    assert fleet._remote(BIG, MSG) == {"delivered": True}  # reached: no write, remembered
    assert fleet._host_health() == {}
    ssh["script"] = ["timeout", "timeout"]
    out = fleet._remote(BIG, MSG)
    assert "; last reached " in out["error"]
    assert fleet._remote(BIG, ["dump", "24"], cached=False) == {"delivered": True}
    assert fleet._host_health() == {}


def test_action_in_a_hold_redials_when_the_last_try_is_old(ssh):
    fleet._host_note("bluemac", SSH_ERR["timeout"])
    out = fleet._remote(BIG, MSG)  # tried just now: answered from the record, no dial
    assert out["offline"] and ssh["calls"] == 0
    _age_last_try(fleet.HOST_ACTION_REDIAL_S + 1)
    out = fleet._remote(BIG, MSG)  # the Mac is back
    assert out == {"delivered": True} and ssh["calls"] == 1
    assert fleet._host_health() == {}


def test_action_redial_that_fails_backs_off_further(ssh):
    fleet._host_note("bluemac", SSH_ERR["timeout"])
    _age_last_try(fleet.HOST_ACTION_REDIAL_S + 1)
    ssh["script"] = ["timeout"]
    out = fleet._remote(BIG, MSG)
    assert ssh["calls"] == 1  # in a hold: one dial, no extra redial
    assert out["offline"] and out["retry_in_s"] == 24


def test_dashboard_reads_still_use_the_cache(ssh):
    fleet._host_note("bluemac", SSH_ERR["timeout"])
    _age_last_try(30)
    for args in (["dump", "24"], ["tail", "s1", "20"], ["permission-modes"]):
        out = fleet._remote(BIG, args)
        assert out["offline"] and "retry_in_s" in out
    assert ssh["calls"] == 0


def test_concurrent_actions_cause_one_dial(ssh):
    fleet._host_note("bluemac", SSH_ERR["timeout"])
    _age_last_try(30)
    ssh["script"] = ["timeout"] * 10
    ssh["delay"] = 0.3
    outs = []
    threads = [threading.Thread(target=lambda: outs.append(fleet._remote(BIG, MSG)))
               for _ in range(6)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(5)
    assert ssh["calls"] == 1
    assert len(outs) == 6 and all(o["offline"] for o in outs)


def test_only_connection_failures_count(ssh):
    ssh["script"] = ["denied"]
    out = fleet._remote(BIG, MSG)
    assert ssh["calls"] == 1 and not out.get("offline") and "Permission denied" in out["error"]
    ssh["script"] = ["fail"]
    out = fleet._remote(BIG, MSG)
    assert not out.get("offline") and "unknown session" in out["error"]
    assert fleet._host_health() == {}


def test_a_long_outage_says_since_when(ssh):
    rec = fleet._host_note("bluemac", SSH_ERR["timeout"])
    rec.update(down_since=time.time() - 600, last_try=time.time() - 30)
    out = fleet._offline_reply(rec, "bluemac")
    assert "(timed out; failing since " in out["error"]
    assert "could not reach bluemac at " in out["error"]
