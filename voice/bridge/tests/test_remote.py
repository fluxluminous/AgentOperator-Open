"""Sessions on other Macs: probe parsing, roster rows, and relay over (fake) ssh."""

import asyncio
import json
import os
import shlex
import time

import pytest

from app import remote as remote_mod
from app.relay import JsonlTail
from test_relay import FakeTmux, _a, _u, collect, make_mgr

PROBE_OUT = "\n".join([
    "@@AGENTS",
    json.dumps([
        {"pid": 1830, "cwd": "/Users/kim/code/HouseKit", "kind": "interactive", "startedAt": 5,
         "sessionId": "r-home", "name": "housekit-3f", "status": "idle"},
        {"pid": 2429, "cwd": "/Users/kim/code/flow", "kind": "interactive", "startedAt": 4,
         "sessionId": "r-tide", "name": "Tide OS", "status": "idle"},
        {"cwd": "/Users/kim", "kind": "background", "sessionId": "r-bg", "name": "bg", "state": "blocked"},
    ]),
    "",
    "@@PANES",
    "900\t%3\t0\tHouseKit",
    "901\t%4\t1\tzsh",
    "@@PS",
    "1830 900", "900 1", "2429 77", "77 1",
    "@@PERSONAS",
    json.dumps({"r-home": {"name": "housekit", "pane": "%3", "cwd": "/Users/kim/code/HouseKit"}}),
    "@@HOME",
    "/Users/kim",
])


def test_parse_probe():
    d = remote_mod.parse_probe("graymac", PROBE_OUT)
    assert d["ok"] and d["home"] == "/Users/kim"
    assert d["panes"] == {900: "%3", 901: "%4"} and d["windows"] == {"%3": "HouseKit"}
    assert d["parents"][1830] == 900 and d["personas"][0]["name"] == "housekit"
    assert [a["sessionId"] for a in d["agents"]] == ["r-home", "r-tide", "r-bg"]


def test_parse_probe_mtimes_and_clock_skew(monkeypatch):
    """A remote session's last activity is its transcript mtime, moved onto this Mac's
    clock when the other Mac's clock differs (bluemac ran 100 s fast on 2026-11-11)."""
    out = PROBE_OUT + "\n" + "\n".join([
        "@@MTIMES",
        "1000 /Users/kim/.claude/projects/-Users-kim-code-HouseKit/r-home.jsonl",
        "garbage line",
        "@@NOW", "1100"])
    monkeypatch.setattr(remote_mod.time, "time", lambda: 1000.0)  # this Mac is 100 s behind
    d = remote_mod.parse_probe("graymac", out)
    assert d["skew"] == -100.0 and d["mtimes"] == {"r-home": 900_000}
    monkeypatch.setattr(remote_mod.time, "time", lambda: 1101.0)  # a second of ssh latency
    d = remote_mod.parse_probe("graymac", out)
    assert d["skew"] == 0.0 and d["mtimes"] == {"r-home": 1_000_000}
    assert remote_mod.parse_probe("graymac", PROBE_OUT)["mtimes"] == {}  # an older probe: none


def test_remote_jsonl_path():
    assert remote_mod.remote_jsonl_path("/Users/kim", "/Users/kim/code/HouseKit", "abc") == \
        "/Users/kim/.claude/projects/-Users-kim-code-HouseKit/abc.jsonl"


class FakeRemoteTail:
    """Stands in for `ssh tail -F`: a local JsonlTail started at the end of the file."""
    def __init__(self, target, path):
        self.inner = None
        self.local = FakeRemoteTail.local_path
        self.path = path

    async def start(self):
        self.inner = JsonlTail(self.local)

    def read_new(self, cap=0):
        return self.inner.read_new()

    @property
    def last_growth(self):
        return self.inner.last_growth

    async def close(self):
        FakeRemoteTail.closed += 1


async def test_remote_rows_and_relay_over_fake_ssh(tmp_path, monkeypatch):
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")

    def script(p):
        return [_u(p, promptSource="typed", origin={"kind": "human"}),
                _a("m1", [{"type": "text", "text": "Lights are on in the kitchen."}], "end_turn"),
                {"type": "system", "subtype": "turn_duration"}]
    fake = FakeTmux(jsonl, script, delay=0.01)

    async def alive(pane):
        return pane in ("%3", "%9")
    fake.alive = alive
    m = make_mgr(tmp_path, fake)
    m.hosts_loader = lambda: {"graymac": "graymac"}

    async def prober(machine, target):
        return remote_mod.parse_probe(machine, PROBE_OUT)
    m.prober = prober
    roster = await m.roster()
    by = {r["session_id"]: r for r in roster}
    home = by["r-home"]
    assert home["machine"] == "graymac" and home["name"] == "HouseKit" and "housekit-3f" in home["aliases"] and home["mode"] == "relay"
    assert home["pane"] == "%3" and "housekit" in home["aliases"]
    flow = by["r-tide"]  # not in tmux on that Mac
    assert flow["attachable"] is False and "on graymac" in flow["reason"]
    assert "r-bg" not in by  # background job without a pid
    assert by["relay-1"]["machine"] == remote_mod.this_machine()
    assert home["last_active"] == 5 and flow["last_active"] == 4  # no transcript mtime: startedAt
    machines = [r["machine"] for r in roster]
    assert machines.index("graymac") > machines.index(remote_mod.this_machine())  # this Mac first

    FakeRemoteTail.local_path = jsonl
    FakeRemoteTail.closed = 0
    monkeypatch.setattr(remote_mod, "RemoteTmux", lambda target: fake)
    monkeypatch.setattr(remote_mod, "RemoteJsonlTail", FakeRemoteTail)

    async def remote_agents(machine):
        return [{"sessionId": "r-home", "status": "idle"}]
    m.remote_agents = remote_agents
    q = m.subscribe("r-home")
    tid = await m.send("r-home", "turn on the kitchen lights")
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end")
    assert evs[-1]["turn_id"] == tid and evs[-1]["text"] == "Lights are on in the kitchen."
    assert ("text", "%3", "turn on the kitchen lights") == tuple(fake.log[0][:3])
    s = m.sessions["r-home"]
    assert s.machine == "graymac" and s.remote_path.endswith("/-Users-kim-code-HouseKit/r-home.jsonl")
    # Once attached, the relay must not also show up as a local row ("cwd missing" on
    # this Mac) that shadows the real one: one row, on graymac, attachable.
    m.remote_cache.clear()
    after = [r for r in await m.roster() if r["session_id"] == "r-home"]
    assert len(after) == 1, after
    assert after[0]["machine"] == "graymac" and after[0]["attachable"] is True
    for _ in range(40):  # the relay's own tail closes once its turn is over
        if FakeRemoteTail.closed >= 1:
            break
        await asyncio.sleep(0.1)
    assert FakeRemoteTail.closed >= 1
    await m.shutdown()


async def test_remote_tail_survives_a_dropped_ssh(tmp_path, monkeypatch):
    """TideOS, 2026-11-17: bluemac dropped off the network for 16 minutes, the follower's
    `ssh tail -F` ended, and its reader returned for good: every later reply was missing from
    the app. The real tail, with ssh swapped for a local shell: kill the stream, write while it
    is down, and every line still arrives once, in order, after it reopens by itself."""
    monkeypatch.setattr(remote_mod, "ssh_argv", lambda target, script, deadline=None: ["/bin/sh", "-c", script])
    monkeypatch.setattr(remote_mod.RemoteJsonlTail, "RETRY_FIRST", 0.05)
    f = tmp_path / "s.jsonl"
    f.write_text(json.dumps({"n": 0}) + "\n")  # before the tail starts: not streamed

    def add(n):
        with f.open("a") as fh:
            fh.write(json.dumps({"n": n, "pad": "x" * 70000}) + "\n")  # longer than one read chunk

    async def drain(want, timeout=5.0):
        got, end = [], time.monotonic() + timeout
        while len(got) < want and time.monotonic() < end:
            got += [r["n"] for r in t.read_new()]
            await asyncio.sleep(0.05)
        return got

    t = remote_mod.RemoteJsonlTail("bluemac", str(f))
    await t.start()
    try:
        add(1)
        assert await drain(1) == [1]
        t.proc.kill()  # the network goes: ssh ends
        await t.proc.wait()
        add(2)
        add(3)  # written while nothing is streaming
        assert await drain(2) == [2, 3]
        assert t.reopens == 1 and t.offset == f.stat().st_size
        add(4)
        assert await drain(1) == [4]  # and it keeps streaming
    finally:
        await t.close()
    assert t.proc.returncode is not None


async def test_follower_keeps_trying_to_open_the_transcript(tmp_path):
    """A remote Mac away at attach time no longer kills the follower for good."""
    from app.relay import Follower

    class S:
        session_id = "r-x"
    tries = []

    async def open_tail():
        tries.append(1)
        if len(tries) < 2:
            raise RuntimeError("ssh: connect to host bluemac port 22: Operation timed out")
        return JsonlTail(tmp_path / "none.jsonl")
    fol = Follower(S(), open_tail)
    fol.start()
    for _ in range(40):
        if len(tries) >= 2:
            break
        await asyncio.sleep(0.1)
    assert len(tries) == 2 and not fol.task.done()
    await fol.stop()


# The defaults come from voice/config/site.json, which is personal and gitignored: a fresh
# worktree has none. Pin them so the tests do not depend on this Mac's config.
SITE_EMOJI = {"graymac": "\U0001F3E0", "redmac": "\U0001F423"}


@pytest.fixture
def site_emoji(monkeypatch):
    monkeypatch.setattr(remote_mod, "DEFAULT_EMOJI", dict(SITE_EMOJI))


def test_machine_emoji_defaults_and_override(tmp_path, site_emoji):
    e = remote_mod.machine_emoji(tmp_path)
    assert e["graymac"] == "\U0001F3E0" and e["redmac"] == "\U0001F423"
    (tmp_path / "machines.json").write_text(json.dumps({"emoji": {"graymac": "H"}}))
    assert remote_mod.machine_emoji(tmp_path)["graymac"] == "H"


def test_machines_settings_endpoints(tmp_path, monkeypatch, site_emoji):
    from fastapi.testclient import TestClient
    from app import main
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    m = make_mgr(tmp_path, FakeTmux(tmp_path / "x.jsonl", lambda p: []))
    m.hosts_loader = lambda: {"graymac": "graymac", "bluemac": "bluemac@bluemac"}
    main.app.state.mgr = m
    try:
        with TestClient(main.app) as c:
            v = c.get("/api/machines").json()
            names = [x["machine"] for x in v["machines"]]
            assert names[0] == v["local"] and {"graymac", "bluemac"} <= set(names)
            graymac = next(x for x in v["machines"] if x["machine"] == "graymac")
            assert graymac["emoji"] == "\U0001F3E0" and graymac["display"] == "graymac"
            v = c.put("/api/machines", json={"machine": "graymac", "display": "Gray Mac", "emoji": "\U0001F3E1"}).json()
            graymac = next(x for x in v["machines"] if x["machine"] == "graymac")
            assert graymac["display"] == "Gray Mac" and graymac["emoji"] == "\U0001F3E1"
            cfg = json.loads((m.config_dir / "machines.json").read_text())
            assert cfg["display"]["graymac"] == "Gray Mac"
            v = c.put("/api/machines", json={"machine": "graymac", "reset": True}).json()
            graymac = next(x for x in v["machines"] if x["machine"] == "graymac")
            assert graymac["display"] == "graymac" and graymac["emoji"] == "\U0001F3E0"
            assert c.put("/api/machines", json={"machine": "nope", "emoji": "x"}).status_code == 404
            assert c.put("/api/voices/defaults", json={"voice": "bm_george", "speed": 1.2}).json() == {"voice": "bm_george", "speed": 1.2}
            assert c.get("/api/sessions/brand-new/voice").json()["voice"] == "bm_george"
    finally:
        del main.app.state.mgr


async def test_remote_turn_makes_it_most_recent(tmp_path):
    """A persona on another Mac that just had a turn sorts by that turn, not by when its
    process started (TideOS was buried under local sessions on 2026-11-11)."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, lambda p: [], delay=0.01))
    m.hosts_loader = lambda: {"graymac": "graymac"}
    now = time.time()
    out = PROBE_OUT + f"\n@@MTIMES\n{int(now) + 3600} /Users/kim/.claude/projects/x/r-home.jsonl\n@@NOW\n{int(now)}"

    async def prober(machine, target):
        return remote_mod.parse_probe(machine, out)
    m.prober = prober
    roster = await m.roster()
    by = {r["session_id"]: r for r in roster}
    assert by["r-home"]["last_active"] == (int(now) + 3600) * 1000
    assert by["r-tide"]["last_active"] == 4
    top = max(roster, key=lambda r: r.get("last_active") or 0)
    assert top["session_id"] == "r-home"
    await m.shutdown()


# -- remote deadline, single flight, backoff (bluemac 2026-11-13: 1,691 hung probes) ---------

def test_ssh_argv_bounds_the_remote_side():
    plain = remote_mod.ssh_argv("bluemac", "tail -F x")
    assert plain[-1].startswith("zsh -lc ")  # the long-lived stream stays unbounded
    argv = remote_mod.ssh_argv("bluemac", remote_mod.PROBE, remote_mod.remote_deadline(8))
    assert argv[-1].startswith("/usr/bin/perl -e ") and " 10 zsh -lc " in argv[-1]


@pytest.mark.skipif(not os.path.exists("/usr/bin/perl"), reason="needs macOS perl")
def _watchdog_argv(deadline: int, script: str) -> list[str]:
    """The watchdog as ssh runs it remotely, over /bin/sh (a login zsh can take seconds to start
    on a loaded Mac)."""
    return ["/usr/bin/perl", "-e", remote_mod.WATCHDOG, str(deadline), "/bin/sh", "-c", script]


# These tests never race the clock (the deploy runs them at load averages of 100 to 900): the
# deadline is far away, and "the deadline is reached" is SIGALRM sent to the watchdog once the
# child is ready (exactly what its alarm delivers), so a slow Mac only makes them slower.
FAR = 600


def _wait_file(path, secs=60.0):
    end = time.monotonic() + secs
    while time.monotonic() < end:
        if path.exists() and path.read_text().strip():
            return int(path.read_text())
        time.sleep(0.05)
    raise AssertionError(f"{path.name} never written")


def _gone(pid, secs=30.0):
    end = time.monotonic() + secs
    while time.monotonic() < end:
        try:
            os.kill(pid, 0)
        except ProcessLookupError:
            return True
        time.sleep(0.05)
    return False


@pytest.mark.skipif(not os.path.exists("/usr/bin/perl"), reason="needs macOS perl")
def test_watchdog_kills_the_whole_remote_group(tmp_path):
    """A child stuck inside $(...) is killed at the deadline, with its whole (own) group. Runs in
    a session of its own, so nothing here can ever reach the test runner's group."""
    import signal
    import subprocess
    marker = tmp_path / "pid"
    script = f'A=$(sh -c "echo \\$\\$ > {marker}; exec sleep 300"); echo "$A"'
    p = subprocess.Popen(_watchdog_argv(FAR, script), start_new_session=True,
                         stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        pid = _wait_file(marker)  # the grandchild is running, inside $(...)
        os.kill(p.pid, signal.SIGALRM)  # the deadline, now
        assert p.wait(timeout=60) == 124
        assert _gone(pid)
    finally:
        if p.poll() is None:
            p.kill()
            p.wait(timeout=10)


@pytest.mark.skipif(not os.path.exists("/usr/bin/perl"), reason="needs macOS perl")
def test_watchdog_never_signals_its_callers_group(tmp_path):
    """The group the watchdog runs in (here: a fresh session with a sibling in it, standing in for
    the bridge or launchd's children) is never signalled at the deadline: only the child's own."""
    import signal
    import subprocess
    sib, wd, child = tmp_path / "sibling", tmp_path / "watchdog", tmp_path / "child"
    inner = f"echo $$ > {child}; exec sleep 300"
    outer = (f'sleep 120 & echo $! > {sib}; '
             + " ".join(shlex.quote(a) for a in _watchdog_argv(FAR, inner))
             + f' & echo $! > {wd}; wait $!; echo "rc=$?"')
    p = subprocess.Popen(["/bin/sh", "-c", outer], start_new_session=True, stdout=subprocess.PIPE, text=True)
    try:
        sibling = _wait_file(sib)
        watchdog = _wait_file(wd)
        _wait_file(child)  # the child runs (in its own group)
        os.kill(watchdog, signal.SIGALRM)  # the deadline, now
        assert p.stdout.readline().strip() == "rc=124"
        os.kill(sibling, 0)  # still alive: its group (the caller's) was not signalled
    finally:
        try:
            if p.pid > 1 and os.getpgid(p.pid) == p.pid != os.getpgrp():
                os.killpg(p.pid, 9)  # this test's own session only
        except ProcessLookupError:
            pass
        p.wait(timeout=30)


@pytest.mark.skipif(not os.path.exists("/usr/bin/perl"), reason="needs macOS perl")
def test_watchdog_passes_output_and_exit_code_through():
    import subprocess
    r = subprocess.run(["/bin/sh", "-c", remote_mod.remote_command("echo hi; exit 3", deadline=FAR)],
                       capture_output=True, text=True, timeout=300)
    assert r.returncode == 3 and r.stdout.strip() == "hi"


async def test_one_probe_per_machine_and_backoff(tmp_path):
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, lambda p: [], delay=0.01))
    m.hosts_loader = lambda: {"bluemac": "bluemac", "graymac": "graymac"}
    gate = asyncio.Event()
    calls: list[str] = []

    async def prober(machine, target):
        calls.append(machine)
        if machine == "bluemac":
            await gate.wait()  # a hung Mac
            return {"machine": machine, "ok": False, "error": "ssh timeout", "agents": [], "ts": time.time()}
        return remote_mod.parse_probe(machine, PROBE_OUT)
    m.prober = prober
    await m.refresh_remote(wait=0.2)
    assert "graymac" in m.remote_cache  # the hung Mac did not hold up the other
    m.remote_cache["graymac"]["ts"] = 0  # graymac due again
    await m.refresh_remote(wait=0.2)
    assert calls.count("bluemac") == 1 and calls.count("graymac") == 2  # never a second bluemac probe
    gate.set()
    await asyncio.sleep(0.05)
    assert m._remote_fails["bluemac"] == 1
    now = time.time()
    m.remote_cache["bluemac"]["ts"] = now - m.REMOTE_TTL - 1
    assert not m.remote_due("bluemac", now)  # one failure: twice the wait
    m.remote_cache["bluemac"]["ts"] = now - 2 * m.REMOTE_TTL - 1
    assert m.remote_due("bluemac", now)
    m._remote_fails["bluemac"] = 50
    m.remote_cache["bluemac"]["ts"] = now - m.REMOTE_BACKOFF_MAX - 1
    assert m.remote_due("bluemac", now)  # capped
    await m.shutdown()


# -- a Mac that misses a check is not a closed pane (TideOS on bluemac, 2026-11-18) -----------

class RemotePaneTmux(FakeTmux):
    """The other Mac's tmux over ssh: pane_state answers from a script ("unknown" is an ssh
    timeout), then from the live pane list."""

    def __init__(self, jsonl, script, states):
        super().__init__(jsonl, script, delay=0.01)
        self.states = list(states)
        self.checks = 0

    async def pane_state(self, pane):
        self.checks += 1
        if self.states:
            return self.states.pop(0)
        return "alive" if pane == "%3" else "gone"


def _reply(p):
    return [_u(p, promptSource="typed", origin={"kind": "human"}),
            _a("m1", [{"type": "text", "text": "Got it."}], "end_turn"),
            {"type": "system", "subtype": "turn_duration"}]


async def _remote_mgr(tmp_path, monkeypatch, fake, probes):
    m = make_mgr(tmp_path, fake)
    m.hosts_loader = lambda: {"graymac": "graymac"}
    probed: list[str] = []

    async def prober(machine, target):
        probed.append(machine)
        ok = probes.pop(0) if probes else True
        if not ok:
            return {"machine": machine, "ok": False, "error": "ssh timeout", "agents": [], "ts": time.time()}
        return remote_mod.parse_probe(machine, PROBE_OUT)
    m.prober = prober
    m.probed = probed
    FakeRemoteTail.local_path = fake.jsonl
    FakeRemoteTail.closed = 0
    monkeypatch.setattr(remote_mod, "RemoteTmux", lambda target: fake)
    monkeypatch.setattr(remote_mod, "RemoteJsonlTail", FakeRemoteTail)

    async def remote_agents(machine):
        return [{"sessionId": "r-home", "status": "idle"}]
    m.remote_agents = remote_agents
    return m


async def test_remote_pane_check_that_fails_is_tried_again_not_gone(tmp_path, monkeypatch):
    """The exact 2026-11-18 sequence: the pane check over ssh times out, then tmux on that
    Mac does not list the pane once. The message waits ("retrying"), the roster of THAT Mac
    still has the session in %3, and it is typed there; it never fails as "gone"."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, ["unknown", "gone"])

    async def local_panes(agents_list, own):  # this Mac has a %3 too: never used for r-home
        return {"relay-1": "%3"}
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [True, True])
    m.pane_finder = local_panes
    await m.roster()
    q = m.subscribe("r-home")
    tid = await m.send("r-home", "the clutch has five LEDs per face")
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error"), timeout=8)
    assert evs[-1]["type"] == "turn_end" and evs[-1]["turn_id"] == tid
    codes = [(e["state"], e.get("code")) for e in evs if e["type"] == "delivery"]
    assert ("typing", "retrying") in codes and codes[-1][0] == "delivered"
    assert not any(e["state"] == "failed" for e in evs if e["type"] == "delivery")
    assert m.probed[-1] == "graymac"  # looked up on its own Mac
    assert m.sessions["r-home"].pane == "%3"
    await m.shutdown()


async def test_remote_session_gone_only_when_its_mac_says_so(tmp_path, monkeypatch):
    """tmux on that Mac has no such pane AND that Mac's roster no longer has the session:
    then, and only then, it is gone, said in plain words."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, ["gone"])
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [True])
    await m.roster()
    gone_probe = PROBE_OUT.replace('"sessionId": "r-home"', '"sessionId": "r-other"')

    async def prober(machine, target):
        return remote_mod.parse_probe(machine, gone_probe)
    m.prober = prober
    m.GONE_RETRY_FOR_S = 0  # past the background retry window (test_gone_retry_1212.py): fails as before
    q = m.subscribe("r-home")
    tid = await m.send("r-home", "hello")
    evs = await collect(q, lambda ev, _: ev["type"] == "error")
    assert evs[-1].get("plain") and "has stopped" in evs[-1]["message"]
    assert "%3" not in evs[-1]["message"] and "roster" not in evs[-1]["message"]
    assert m.delivery.by_turn(tid)["state"] == "failed"
    await m.shutdown()


async def test_send_while_its_mac_is_unreachable_is_queued_not_refused(tmp_path, monkeypatch):
    """A resend during the bluemac blip got 404 "unknown session": the Mac's failed probe
    had emptied its sessions from the index. Its last known place is kept; the message is
    accepted, waits while the Mac is away, and goes when it answers."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, ["unknown"])
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [True])
    await m.roster()
    assert "r-home" in m.remote_index
    m.remote_cache["graymac"] = {"machine": "graymac", "ok": False, "error": "ssh timeout", "agents": [],
                               "ts": time.time(), "target": "graymac"}
    m._remote_fails["graymac"] = 3
    await m.roster()
    assert "r-home" in m.remote_index  # kept while graymac does not answer
    q = m.subscribe("r-home")
    tid = await m.send("r-home", "sent while graymac is away")
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error"), timeout=8)
    assert evs[-1]["type"] == "turn_end" and evs[-1]["turn_id"] == tid
    # and a Mac that answers without the session drops it
    m.remote_cache["graymac"] = {**remote_mod.parse_probe(
        "graymac", PROBE_OUT.replace('"sessionId": "r-home"', '"sessionId": "r-other"')),
        "target": "graymac", "ts": time.time()}
    m._remote_fails.pop("graymac", None)
    await m.remote_rows()
    assert "r-home" not in m.remote_index
    await m.shutdown()


async def test_a_mac_that_misses_a_check_keeps_its_sessions_listed(tmp_path, monkeypatch):
    """2026-11-18 13:47: three ssh timeouts to a loaded bluemac and TideOS vanished from the
    app while it ran on. A Mac that misses a check keeps its sessions listed as last seen,
    marked not answering, still attachable (a message waits and goes when it answers)."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, [])
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [True])
    rows = {r["session_id"]: r for r in await m.remote_rows()}
    assert "r-home" in rows and not rows["r-home"].get("not_answering")
    m.remote_cache["graymac"] = {"machine": "graymac", "ok": False, "error": "ssh timeout", "agents": [],
                               "ts": time.time(), "target": "graymac"}
    m._remote_fails["graymac"] = 3
    rows = {r["session_id"]: r for r in await m.remote_rows()}
    assert "r-home" in rows  # the old code listed nothing for graymac here
    assert rows["r-home"]["not_answering"] and rows["r-home"]["attachable"]
    assert "r-home" in m.remote_index
    full = {r["session_id"]: r for r in await m.roster()}
    assert full["r-home"].get("not_answering")
    m.remote_cache["graymac"] = {**remote_mod.parse_probe("graymac", PROBE_OUT), "target": "graymac", "ts": time.time()}
    m._remote_good["graymac"] = m.remote_cache["graymac"]
    m._remote_fails.pop("graymac", None)
    rows = {r["session_id"]: r for r in await m.remote_rows()}
    assert not rows["r-home"].get("not_answering")  # answering again: the mark goes
    await m.shutdown()


# -- live sessions from Claude's own records, not the claude CLI (2026-11-18) -------------
# Every `claude agents --json` start reads the login keychain; bluemac's securityd kept
# crashing and each crash brought back the keychain password dialog.

def _rec(pid, sid, start="Tue Nov 17 23:30:39 2026", **kw):
    return {"pid": pid, "sessionId": sid, "cwd": f"/Users/x/{sid}", "startedAt": pid, "procStart": start,
            "kind": "interactive", "name": sid.upper(), "nameSource": "user", "status": "idle", **kw}


def test_agents_from_records_matches_claude_agents():
    starts = remote_mod.parse_starts([" 10 Tue Nov 17 23:30:39 2026", "20 Tue Nov 17 23:30:39 2026",
                                      "30 Wed Nov 18 01:00:00 2026", "40 Tue Nov 17 23:30:39 2026",
                                      "50 Tue Nov 17 23:30:39 2026", "60 Tue Nov 17 23:30:39 2026",
                                      "70 Tue Nov  3 09:05:01 2026"])
    recs = [
        _rec(20, "busy-one", status="shell"),          # Claude reports anything but idle/waiting as busy
        _rec(10, "first"),
        _rec(99, "dead"),                               # no such process
        _rec(30, "reused"),                             # pid now belongs to a later process
        _rec(40, "parked", parkedJobId="j1"),
        _rec(50, "bg", kind="bg"),
        _rec(60, "other", kind="sdk-ts"),
        _rec(70, "waits", start="Tue Nov 3 09:05:01 2026", status="waiting", waitingFor="permission",
             name="Wa\x07its\n"),
        _rec(10, "first-again"),                        # one record per pid
    ]
    agents = remote_mod.agents_from_records(recs, starts)
    assert [a["sessionId"] for a in agents] == ["first", "busy-one", "bg", "waits"]  # oldest first
    by = {a["sessionId"]: a for a in agents}
    assert by["busy-one"]["status"] == "busy" and by["first"]["status"] == "idle"
    assert by["bg"]["kind"] == "background" and by["first"]["kind"] == "interactive"
    assert by["waits"]["status"] == "waiting" and by["waits"]["waitingFor"] == "permission"
    assert by["waits"]["name"] == "Waits"
    assert set(by["first"]) == {"pid", "cwd", "kind", "startedAt", "sessionId", "name", "status", "nameSource"}


def test_agents_from_records_keeps_a_record_whose_start_cannot_be_compared():
    starts = remote_mod.parse_starts(["10 garbage"])
    assert [a["pid"] for a in remote_mod.agents_from_records([_rec(10, "a")], starts)] == [10]
    starts = remote_mod.parse_starts(["10 Tue Nov 17 23:30:39 2026"])
    assert [a["pid"] for a in remote_mod.agents_from_records([_rec(10, "a", start=None)], starts)] == [10]


def test_parse_records_reads_files_back_to_back_and_skips_a_damaged_one():
    text = json.dumps({"pid": 1}) + '{"pid": 2, "broken' + json.dumps({"pid": 3}) + "\n" + json.dumps([1])
    assert [r["pid"] for r in remote_mod.parse_records(text)] == [1, 3]


def test_parse_probe_from_session_records():
    rec = json.dumps(_rec(1830, "r-home")) + json.dumps(_rec(4444, "r-gone"))  # files have no newline
    out = PROBE_OUT.replace(PROBE_OUT.split("@@PANES")[0], "@@SESSIONS\n" + rec + "\n@@STARTS\n"
                            " 1830 Tue Nov 17 23:30:39 2026\n  900 Tue Nov 17 23:30:00 2026\n")
    d = remote_mod.parse_probe("graymac", out)
    assert [a["sessionId"] for a in d["agents"]] == ["r-home"]
    assert d["agents"][0]["nameSource"] == "user" and d["panes"] == {900: "%3", 901: "%4"}


def test_probe_runs_the_claude_cli_only_as_the_fallback():
    head = remote_mod.PROBE.split('echo "@@MTIMES"')[0]
    assert head.count("claude agents") == 1 and head.index("claude agents") > head.index("else")


async def test_probe_accepts_session_records(monkeypatch):
    async def fake_ssh(target, script, timeout=10, deadline=None):
        return 0, ("@@SESSIONS\n" + json.dumps(_rec(5, "s")) + "\n@@STARTS\n5 Tue Nov 17 23:30:39 2026\n"
                   "@@HOME\n/Users/x")
    monkeypatch.setattr(remote_mod, "ssh", fake_ssh)
    d = await remote_mod.probe("bluemac", "bluemac")
    assert d["ok"] and [a["sessionId"] for a in d["agents"]] == ["s"]


@pytest.mark.skipif(not os.path.exists("/bin/zsh"), reason="needs zsh")
def test_probe_script_never_starts_claude_when_records_exist(tmp_path):
    """The real probe script, run by zsh against a scratch HOME: the session comes from the
    records, and a `claude` on PATH that would record its start is never run."""
    import shutil
    import subprocess
    home = tmp_path
    (home / ".local" / "bin").mkdir(parents=True)
    marker = home / "claude-ran"
    fake = home / ".local" / "bin" / "claude"
    fake.write_text(f"#!/bin/sh\ntouch {marker}\necho '[]'\n")
    fake.chmod(0o755)
    pid = os.getpid()
    lstart = subprocess.run(["ps", "-o", "lstart=", "-p", str(pid)], capture_output=True, text=True,
                            env={**os.environ, "TZ": "UTC"}).stdout.strip()
    (home / ".claude" / "sessions").mkdir(parents=True)
    (home / ".claude" / "sessions" / f"{pid}.json").write_text(json.dumps(_rec(pid, "live-one", start=lstart)))
    env = {**os.environ, "HOME": str(home)}
    script = remote_mod.PRELUDE + remote_mod.PROBE
    r = subprocess.run(["/bin/zsh", "-fc", script], capture_output=True, text=True, env=env, timeout=30)
    d = remote_mod.parse_probe("here", r.stdout)
    assert [a["sessionId"] for a in d["agents"]] == ["live-one"]
    assert not marker.exists()
    # No sessions folder (an old Claude Code): the CLI is the fallback.
    shutil.rmtree(home / ".claude" / "sessions")
    r = subprocess.run(["/bin/zsh", "-fc", script], capture_output=True, text=True, env=env, timeout=30)
    assert "@@AGENTS" in r.stdout and marker.exists()


@pytest.mark.skipif(not os.path.exists("/bin/zsh"), reason="needs zsh")
def test_probe_fallback_runs_claude_at_most_once_per_10_minutes(tmp_path):
    """A Mac with no sessions folder: the probe runs every 10 s, and each `claude agents`
    start reads that Mac's Keychain (2026-11-28). The CLI runs at most once per 10 minutes
    there; probes in between reuse its last output, and a failed run keeps the last good one
    and still waits."""
    import subprocess
    home = tmp_path
    (home / ".local" / "bin").mkdir(parents=True)
    count = home / "claude-runs"
    out = home / "claude-out"
    out.write_text('[{"sessionId": "11111111-2222-3333-4444-555555555555"}]')
    fake = home / ".local" / "bin" / "claude"
    fake.write_text(f"#!/bin/sh\necho x >> {count}\ncat {out}\n")
    fake.chmod(0o755)
    env = {**os.environ, "HOME": str(home)}
    script = remote_mod.PRELUDE + remote_mod.PROBE
    runs = lambda: len(count.read_text().split()) if count.exists() else 0

    def probe():
        r = subprocess.run(["/bin/zsh", "-fc", script], capture_output=True, text=True, env=env, timeout=30)
        return r.stdout.split("@@AGENTS\n", 1)[1].split("@@MTIMES")[0]

    first = probe()
    assert "11111111-2222" in first and runs() == 1
    assert probe() == first and runs() == 1                      # within 10 minutes: reused
    cache = home / ".cache" / "agentoperator" / "agents.json"
    old = time.time() - 11 * 60
    os.utime(cache, (old, old))
    out.write_text("")                                           # the CLI now fails (prints nothing)
    assert probe() == first and runs() == 2                      # ran again, kept the last good output
    assert probe() == first and runs() == 2                      # and the failure still waits


# -- a /clear on another Mac (TideOS on bluemac, 2026-11-18 8:17 PM PST) --------------------
# He cleared TideOS's context from the app; /clear gave bluemac's pane %0 a new session id and
# the fleet there re-keyed its persona ("replaces" the old id). The relay never followed (it
# followed /clear on this Mac only), a deploy restarted the bridge 7 s later, and his next
# message got 404 "unknown session <old id>" twice: never typed.

def _cleared_probe(registry=True):
    """graymac after /clear in %3: r-home is gone, r-home2 runs in the same pane."""
    out = PROBE_OUT.replace('"sessionId": "r-home"', '"sessionId": "r-home2"')
    reg = {"r-home2": {"name": "housekit", "pane": "%3", "cwd": "/Users/kim/code/HouseKit",
                       **({"replaces": "r-home"} if registry else {})}}
    old = json.dumps({"r-home": {"name": "housekit", "pane": "%3", "cwd": "/Users/kim/code/HouseKit"}})
    assert old in out
    return out.replace(old, json.dumps(reg))


def _now_cleared(m, registry=True):
    async def prober(machine, target):
        return remote_mod.parse_probe(machine, _cleared_probe(registry))
    m.prober = prober

    async def remote_agents(machine):
        return [{"sessionId": "r-home2", "status": "idle"}]
    m.remote_agents = remote_agents


async def test_clear_from_the_app_on_another_mac_is_followed_at_once(tmp_path, monkeypatch, _no_real_clear_start):
    """The app's Clear on a session on another Mac: the relay moves to the new id in the same
    pane (rebound event, its new transcript there), and the next message is typed in that pane."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, [])
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [])
    await m.roster()
    q = m.subscribe("r-home")
    await m.send("r-home", "record the lessons first")
    await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    for _ in range(50):  # the relay lets go of the turn just after its turn_end
        if m.sessions["r-home"].turn is None:
            break
        await asyncio.sleep(0.05)
    _now_cleared(m, registry=False)
    fake.log.clear()
    r = await m.control("r-home", "clear")
    assert r["detail"] == "clear" and ("text", "%3", "/clear") == tuple(fake.log[0][:3])
    # F-082: the start message is marked on graymac itself (its fleet sees the SessionStart)
    assert [(t, mc, a[:3]) for t, mc, a in _no_real_clear_start.calls] == [
        ("graymac", "graymac", ["clear-start", "mark", "r-home"])]
    evs = await collect(q, lambda ev, _: ev["type"] == "rebound", timeout=8)
    assert evs[-1]["old_session_id"] == "r-home" and evs[-1]["session_id"] == "r-home2"
    s = m.sessions["r-home2"]
    assert "r-home" not in m.sessions and m.resolve("r-home") == "r-home2"
    assert s.pane == "%3" and s.remote_path.endswith("/-Users-kim-code-HouseKit/r-home2.jsonl")
    await asyncio.sleep(0.3)  # the /clear's own scripted turn in the fake pane ends
    fake.log.clear()
    tid = await m.send("r-home", "Just cleared context")  # the page still on the old id
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error") and ev.get("turn_id") == tid, timeout=8)
    assert evs[-1]["type"] == "turn_end"
    assert ("text", "%3", "Just cleared context") == tuple(fake.log[0][:3])
    assert m.delivery.by_turn(tid)["state"] == "delivered"
    await m.shutdown()


async def test_send_after_a_clear_and_a_bridge_restart_reaches_the_same_pane(tmp_path, monkeypatch):
    """The exact 2026-11-18 order: the relay ran r-home in %3, /clear made it r-home2, the
    bridge restarted before anything followed, and the page sent to r-home. Delivered in
    %3; attach answers with the new id so the page follows (no 404 "unknown session")."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, [])
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [])
    await m.roster()
    await m.attach("r-home")
    await m.shutdown()  # the deploy restart

    m2 = await _remote_mgr(tmp_path, monkeypatch, fake, [])  # same config dir
    _now_cleared(m2, registry=False)  # no persona entry: found by the pane it ran in
    q = m2.subscribe("r-home")
    s = await m2.attach_and_wait("r-home")
    assert s.session_id == "r-home2" and s.pane == "%3"
    evs = await collect(q, lambda ev, _: ev["type"] == "rebound", timeout=5)
    assert evs[-1]["session_id"] == "r-home2"
    fake.log.clear()
    tid = await m2.send("r-home", "Just cleared context")
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error"), timeout=8)
    assert evs[-1]["type"] == "turn_end" and evs[-1]["turn_id"] == tid
    assert ("text", "%3", "Just cleared context") == tuple(fake.log[0][:3])
    await m2.shutdown()


async def test_an_old_id_that_runs_again_is_no_longer_sent_to_its_dead_successor(tmp_path, monkeypatch):
    """ZESTFX, 2026-12-13, 9:30 AM: bluemac was restored from a backup and resumed the older
    conversation 88397b1e. followed.json still linked 88397b1e -> 8b0351a6 (a Dec 8 clear), so
    every send and open went to 8b0351a6, gone: 404 "unknown session". The live id wins and the
    stale link goes, saved."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, [])
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [])
    m.aliases["r-home"] = "r-gone"  # the stale link from before the restore
    m._save_followed()
    await m.roster()  # r-home is live on graymac again
    q = m.subscribe("r-home")
    tid = await m.send("r-home", "Are you actually needing anything?")
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error"), timeout=8)
    assert evs[-1]["type"] == "turn_end" and evs[-1]["turn_id"] == tid
    assert ("text", "%3", "Are you actually needing anything?") == tuple(fake.log[0][:3])
    assert "r-home" not in m.aliases and m.resolve("r-home") == "r-home"
    assert "r-home" not in json.loads((m._followed_file).read_text())["aliases"]
    await m.shutdown()


async def test_a_session_cleared_elsewhere_is_found_by_its_persona_after_a_restart(tmp_path, monkeypatch):
    """Never opened from this bridge (no remembered pane): the persona registry on that Mac
    says the new id replaces the old one, so a send to the old id still goes."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, [])
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [])
    _now_cleared(m, registry=True)
    q = m.subscribe("r-home")
    tid = await m.send("r-home", "Just cleared context")
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error"), timeout=8)
    assert evs[-1]["type"] == "turn_end" and evs[-1]["turn_id"] == tid
    assert any(e["type"] == "rebound" and e["session_id"] == "r-home2" for e in evs)
    assert m.resolve("r-home") == "r-home2"
    await m.shutdown()


# -- a session the fleet moved to another Mac (fleet.py move, 2026-12-04: 2DBot to bluemac) -----
# The move keeps the id as a rule, so nothing needs following; when the start there gave a new id,
# this Mac's moved.json names it (new_session_id). Both are the same agent in two folders: an
# explicit record, never a guess, so the different-agents rule (2026-12-04) must not refuse it.

def _moved_here(tmp_path, m, new_sid="r-home2"):
    """m-old lived on this Mac in /Users/sam/code/HouseKit and moved to graymac."""
    m.personas_path = tmp_path / "fleet" / "personas.json"
    m.personas_path.parent.mkdir(exist_ok=True)
    m.personas_path.write_text("{}")
    (tmp_path / "fleet" / "moved.json").write_text(json.dumps({"m-old": {
        "name": "housekit", "to": "graymac", "to_cwd": "/Users/kim/code/HouseKit",
        "from_cwd": "/Users/sam/code/HouseKit", "new_session_id": new_sid}}))
    m.claude_projects_dir = tmp_path / "projects"
    (m.claude_projects_dir / "-Users-sam-code-HouseKit").mkdir(parents=True, exist_ok=True)
    (m.claude_projects_dir / "-Users-sam-code-HouseKit" / "m-old.jsonl").write_text("")
    m.pane_history["m-old"] = ("%15", "/Users/sam/code/HouseKit")


async def test_a_moved_session_with_a_new_id_is_followed_by_its_move_record(tmp_path, monkeypatch):
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, [])
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [])
    _now_cleared(m, registry=False)  # graymac runs r-home2 in %3; its registry names no "replaces"
    _moved_here(tmp_path, m)
    assert not m.different_agents("m-old", "r-home2", {"r-home2": "/Users/kim/code/HouseKit"})
    q = m.subscribe("m-old")
    tid = await m.send("m-old", "Still there after the move?")
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error"), timeout=8)
    assert evs[-1]["type"] == "turn_end" and evs[-1]["turn_id"] == tid
    assert any(e["type"] == "rebound" and e["session_id"] == "r-home2" for e in evs)
    assert m.resolve("m-old") == "r-home2"
    assert ("text", "%3", "Still there after the move?") == tuple(fake.log[0][:3])
    await m.shutdown()


async def test_without_a_move_record_another_folder_is_still_another_agent(tmp_path, monkeypatch):
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, [])
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [])
    _moved_here(tmp_path, m)
    (tmp_path / "fleet" / "moved.json").write_text("{}")
    assert m.different_agents("m-old", "r-home2", {"r-home2": "/Users/kim/code/HouseKit"})
    # A saved link from an older id of the moved session to its id on the other Mac is kept
    # at load only when the move record says so.
    (tmp_path / "fleet" / "moved.json").write_text(json.dumps({"x": {
        "from_cwd": "/Users/sam/code/HouseKit", "to_cwd": "/Users/kim/code/HouseKit"}}))
    m.remote_places["r-home"] = {"machine": "graymac", "pane": "%3", "cwd": "/Users/kim/code/HouseKit"}
    m.aliases["m-old"] = "r-home"
    m._save_followed()
    m2 = make_mgr(tmp_path, fake)
    m2.personas_path, m2.claude_projects_dir = m.personas_path, m.claude_projects_dir
    m2.aliases.clear()
    m2._load_followed()
    assert m2.resolve("m-old") == "r-home"
    # A registry on the Mac it went to says the same (moved_from), with no moved.json here.
    (tmp_path / "fleet" / "moved.json").write_text("{}")
    assert m.different_agents("m-old", "r-home2", {"r-home2": "/Users/kim/code/HouseKit"})
    m.remote_cache["graymac"] = {"ok": True, "registry": {"r-home2": {
        "name": "housekit", "cwd": "/Users/kim/code/HouseKit",
        "moved_from": {"machine": "redmac", "cwd": "/Users/sam/code/HouseKit"}}}}
    assert not m.different_agents("m-old", "r-home2", {"r-home2": "/Users/kim/code/HouseKit"})
    await m.shutdown()
    await m2.shutdown()


def test_folder_key_normalises_home_slashes_and_symlinks(tmp_path):
    import app.sessions as sessions_mod
    real = tmp_path / "real"
    real.mkdir()
    (tmp_path / "link").symlink_to(real)
    k = sessions_mod.folder_key(str(real))
    assert sessions_mod.folder_key(str(tmp_path / "link") + "/") == k
    assert sessions_mod.folder_key("~/code/X") == sessions_mod.folder_key(os.path.expanduser("~/code/X"))
    if os.path.realpath("/tmp") == "/private/tmp":
        assert sessions_mod.folder_key("/tmp/x") == sessions_mod.folder_key("/private/tmp/x")
    assert sessions_mod.folder_key("") == "" and sessions_mod.folder_key(None) == ""


async def test_a_relay_cleared_elsewhere_follows_on_the_next_send(tmp_path, monkeypatch):
    """Cleared in the terminal or the Claude app while the relay ran: the next send finds
    the old id gone, looks on its own Mac, and is typed in the same pane under the new id."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, [])
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [])
    await m.roster()
    q = m.subscribe("r-home")
    await m.send("r-home", "first")
    await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    _now_cleared(m, registry=False)
    fake.log.clear()
    tid = await m.send("r-home", "after the clear")
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error"), timeout=8)
    assert evs[-1]["type"] == "turn_end" and evs[-1]["turn_id"] == tid
    assert any(e["type"] == "rebound" and e["session_id"] == "r-home2" for e in evs)
    assert ("text", "%3", "after the clear") == tuple(fake.log[0][:3])
    await m.shutdown()


async def test_remote_enter_swallowed_is_pressed_again_with_no_question(tmp_path, monkeypatch):
    """A session on another Mac shares the local submit: Enter again over ssh while the box
    holds exactly his words, typed once, no question."""
    import sys
    from test_delivery import ASKS_HIM, delivery_codes, eat_enters, quick_policy
    quick_policy(monkeypatch)
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, [])
    eat_enters(fake, 3)
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [True])
    await m.roster()
    q = m.subscribe("r-home")
    tid = await m.send("r-home", "check the porch light schedule")
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error"), timeout=60)
    assert evs[-1]["type"] == "turn_end", evs[-3:]
    codes = [e.get("code") for e in evs if e["type"] == "delivery"]
    assert "not_submitted" in codes and not ASKS_HIM & set(codes), codes
    assert m.delivery.by_turn(tid)["state"] == "delivered"
    assert [x[2] for x in fake.log if x[0] == "text"] == ["check the porch light schedule"]
    assert [x for x in fake.log if x[0] == "key" and x[2] == "Enter"].__len__() == 4
    assert "agentoperator_fleet_panesend" in sys.modules
    await m.shutdown()


async def test_follower_reads_a_new_reply_block_within_a_tenth_of_a_second(tmp_path):
    """2026-11-28: the follower polled every 0.25 s, so a written reply block waited 125 ms on
    average before it was shown and its first sentence was asked for. Now FOLLOW_POLL (0.1 s)."""
    import time as _time
    from app import relay as relay_mod
    from app.relay import Follower

    assert relay_mod.FOLLOW_POLL <= 0.1 < relay_mod.POLL

    class S:
        session_id = "r-poll"
    f = tmp_path / "t.jsonl"
    f.write_text("")
    seen = []
    fol = Follower(S(), lambda: asyncio.sleep(0, JsonlTail(f)))
    fol.feed = lambda rec: seen.append((_time.monotonic(), rec))
    fol.start()
    try:
        await asyncio.sleep(0.3)  # open and settle on the empty file
        waits = []
        for i in range(5):
            await asyncio.sleep(0.037 * i)  # land at different points of the poll
            t0 = _time.monotonic()
            with f.open("a") as fh:
                fh.write(json.dumps({"type": "noop", "i": i}) + "\n")
            for _ in range(100):
                if len(seen) > i:
                    break
                await asyncio.sleep(0.005)
            waits.append(seen[i][0] - t0)
        assert max(waits) < 0.2, waits  # one poll at most (slack for a loaded Mac)
    finally:
        await fol.stop()


# -- one follower per session after a clear (PromoBot on goldmac, Dec 9 2026, 6:22 AM) --------
# The fleet cleared PromoBot at 6:22:21 AM (not the app's Clear, so nothing followed it
# at once). At 6:22:52 the follow-all pass (A9) saw the new id in goldmac's roster, found no relay
# for it and started one; at 6:23:09 his next send made the old relay find its successor and
# rebind() moved it onto the same id. Two relays, two followers, one transcript: every reply became
# two turns (ext-4f09c6746f, ext-cbdb5e6646, 0.11 s apart) and his own message a second "You -
# terminal" bubble with a "reply - terminal" copy of the answer (fb-20261209-062754-0093).

def _all_relays(m):
    import gc
    from app.relay import RelaySession
    return [o for o in gc.get_objects() if isinstance(o, RelaySession) and o.mgr is m]


def _live_followers(m, sid):
    return [s for s in _all_relays(m) if s.session_id == sid and s.follower is not None
            and s.follower.task is not None and not s.follower.task.done()]


async def _cleared_with_a_relay(tmp_path, monkeypatch):
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, [])
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [])
    await m.roster()
    q = m.subscribe("r-home")
    await m.send("r-home", "first")
    await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=8)
    for _ in range(50):  # the relay lets go of the turn just after its turn_end
        if m.sessions["r-home"].turn is None:
            break
        await asyncio.sleep(0.05)
    _now_cleared(m, registry=True)  # cleared by the fleet on its Mac: its registry says "replaces"
    m.remote_cache.clear()  # the next roster read asks that Mac again
    fake.log.clear()
    return m, fake, q


@pytest.mark.parametrize("old_pass", [False, True])
async def test_a_clear_elsewhere_then_follow_all_never_leaves_two_followers(tmp_path, monkeypatch, old_pass):
    """Dec 9 end to end: clear, the follow-all pass, his next send. One follower, one turn under
    the bridge's own id, no "terminal" copy of his message, the reply spoken once. old_pass: the
    pass as it was (it starts the second relay), so rebind's own guard alone must hold."""
    m, fake, q = await _cleared_with_a_relay(tmp_path, monkeypatch)
    if old_pass:
        m._follow_all_held = lambda cands: cands
    await m.follow_all_once()  # the pass that started the second relay on Dec 9
    tid = await m.send("r-home", "the Juke Temple track")  # the page still on the old id
    seen = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error") and ev.get("turn_id") == tid,
                         timeout=8)
    assert seen[-1]["type"] == "turn_end"
    await asyncio.sleep(0.5)  # a second follower would have sent its copy by now
    assert len(_live_followers(m, "r-home2")) == 1
    assert [s for s in _all_relays(m) if s.task and not s.task.done()
            and s.session_id in ("r-home", "r-home2")] == [m.sessions["r-home2"]]
    while not q.empty():  # the old id's stream carries the new id's events too (aliases)
        seen.append(q.get_nowait())
    assert [e["turn_id"] for e in seen if e["type"] == "turn_start"] == [tid]  # the bridge's own id only
    assert not [e for e in seen if e["type"] == "user_message"]  # no "You - terminal" copy
    assert [e["text"] for e in seen if e["type"] == "sentence"] == ["Got it."]
    assert [r["turn_id"] for r in m.receipts.receipts("r-home2")] == [tid]
    await m.shutdown()


async def test_follow_all_moves_the_old_relay_to_the_new_id_instead_of_starting_a_second(tmp_path, monkeypatch):
    """The trigger: a pane a live relay of the same agent holds never gets a second relay; the
    pass moves that relay to the new id (rebound), reading only, nothing typed."""
    m, fake, q = await _cleared_with_a_relay(tmp_path, monkeypatch)
    old = m.sessions["r-home"]
    assert "r-home2" not in await m.follow_all_once()  # (the fake local pane relay-1 may start)
    assert m.sessions.get("r-home2") is old and "r-home" not in m.sessions
    assert m.resolve("r-home") == "r-home2"
    evs = await collect(q, lambda ev, _: ev["type"] == "rebound", timeout=5)
    assert evs[-1]["session_id"] == "r-home2" and evs[-1]["old_session_id"] == "r-home"
    await asyncio.sleep(0.2)
    assert len(_live_followers(m, "r-home2")) == 1
    assert fake.log == []
    await m.shutdown()


async def test_rebind_onto_an_id_another_relay_holds_retires_that_relay(tmp_path, monkeypatch):
    """Defense: rebind() never leaves two relays on one id. The idle one already there (the
    follow-all relay of Dec 9) is stopped; the relay that moved keeps the id and its follower."""
    m, fake, q = await _cleared_with_a_relay(tmp_path, monkeypatch)
    old = m.sessions["r-home"]
    await m.remote_rows()
    dup = m._start_remote_relay("r-home2", m.remote_index["r-home2"])  # what the pass did on Dec 9
    await asyncio.sleep(0.2)
    m.rebind(old, {"sessionId": "r-home2", "cwd": dup.cwd}, m.remote_index["r-home2"])
    for _ in range(60):
        if dup.task.done():
            break
        await asyncio.sleep(0.05)
    assert dup.task.done() and m.sessions["r-home2"] is old
    assert len(_live_followers(m, "r-home2")) == 1
    await m.shutdown()


async def test_an_orphaned_relay_stops_following(tmp_path, monkeypatch):
    """Defense: a relay no longer registered for its id (another holds it) stops its follower at
    its next read, so it can never speak or show a reply a second time."""
    m, fake, q = await _cleared_with_a_relay(tmp_path, monkeypatch)
    old = m.sessions["r-home"]
    await m.remote_rows()
    dup = m._start_remote_relay("r-home2", m.remote_index["r-home2"])
    await asyncio.sleep(0.2)
    m.sessions.pop("r-home", None)
    old.session_id = "r-home2"
    m.sessions["r-home2"] = old  # rebind's old move, without retiring dup
    old._restart_follower()
    for _ in range(60):
        if dup.follower.task.done():
            break
        await asyncio.sleep(0.05)
    assert dup.follower.task.done()
    assert len(_live_followers(m, "r-home2")) == 1
    await m.shutdown()


async def test_send_to_a_session_the_fleet_moved_to_another_mac_follows_it(tmp_path, monkeypatch):
    """Dec 12, 1:58 PM (DeskBot, "DeskBot"): the fleet moved it from this Mac to
    another under the same session id. The bridge's relay still held the old local pane, and
    his message failed as "its terminal window closed" while it ran fine there. The pane here
    is gone and this Mac's roster has no such session, but the other Mac's roster lists it:
    the relay moves there and the message is typed there, never failed."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, [])  # %9 (the old local pane) gone, %3 alive
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [])
    s = m._start_relay("r-home", {"cwd": "/Users/kim/code/HouseKit", "name": "DeskBot"}, "%9")
    assert s.machine is None and not s.tail_factory  # a relay into this Mac, from before the move
    q = m.subscribe("r-home")
    tid = await m.send("r-home", "have we gotten iMessage working yet")
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error"), timeout=8)
    assert evs[-1]["type"] == "turn_end" and evs[-1]["turn_id"] == tid
    assert not any(e["state"] == "failed" for e in evs if e["type"] == "delivery")
    assert m.sessions["r-home"] is s and s.machine == "graymac" and s.pane == "%3"
    assert ("text", "%3", "have we gotten iMessage working yet") in [x[:3] for x in fake.log]
    assert m.remote_places["r-home"]["machine"] == "graymac"
    await m.shutdown()


async def test_follow_all_moves_an_idle_relay_to_the_mac_its_session_moved_to(tmp_path, monkeypatch):
    """The same move, found before he speaks: the follow-all pass sees the session id on
    another Mac while the relay here holds a pane that is gone, and moves that relay there
    (one relay, its replies in the receipts again). A relay whose pane here is alive stays."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, [])
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [])
    s = m._start_relay("r-home", {"cwd": "/Users/kim/code/HouseKit", "name": "DeskBot"}, "%3")
    await m.follow_all_once()  # %3 is alive here (the fake answers for both): not moved
    assert s.machine is None and not s.tail_factory
    s.pane = "%9"  # now the pane here is gone
    await m.follow_all_once()
    assert m.sessions["r-home"] is s and s.machine == "graymac" and s.pane == "%3"
    assert s.tail_factory is not None
    assert sum(1 for x in m.sessions.values() if getattr(x, "session_id", "") == "r-home") == 1
    await m.shutdown()


async def test_a_closed_pane_is_still_stopped_when_no_other_mac_has_the_session(tmp_path, monkeypatch):
    """Not moved anywhere: the other Macs' rosters do not list it, so it is stopped as before."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, [])
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [])
    s = m._start_relay("r-gone", {"cwd": "/Users/kim/code/Gone", "name": "Gone"}, "%9")
    q = m.subscribe("r-gone")
    await m.send("r-gone", "hello")
    evs = await collect(q, lambda ev, _: ev["type"] == "error", timeout=8)
    assert evs[-1].get("plain") and "has stopped" in evs[-1]["message"]
    assert s.machine is None
    await m.shutdown()


async def test_a_relay_into_another_mac_follows_its_session_moved_here(tmp_path, monkeypatch):
    """The other direction: the session moved from that Mac to this one. That Mac no longer
    lists it and this Mac has it in a pane: the relay moves here and the message is typed here."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, [])
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [])
    await m.roster()
    s = m._start_remote_relay("r-home", m.remote_index["r-home"])
    gone_probe = PROBE_OUT.replace('"sessionId": "r-home"', '"sessionId": "r-other"')

    async def prober(machine, target):
        return remote_mod.parse_probe(machine, gone_probe)
    m.prober = prober

    async def agents():
        return [{"pid": os.getpid(), "cwd": str(tmp_path), "kind": "interactive", "startedAt": 1,
                 "sessionId": "r-home", "name": "DeskBot", "status": "idle"}]
    m.agents_fetcher = agents
    s.pane = "%9"  # gone on that Mac

    async def panes(agents_list, own):
        return {"r-home": "%3"}
    m.pane_finder = panes
    q = m.subscribe("r-home")
    tid = await m.send("r-home", "hello here")
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error"), timeout=8)
    assert evs[-1]["type"] == "turn_end" and evs[-1]["turn_id"] == tid
    assert s.machine is None and s.tail_factory is None and s.pane == "%3"
    assert "r-home" not in m.remote_places
    await m.shutdown()
