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
        {"pid": 1830, "cwd": "/Users/jo/code/HomeBot", "kind": "interactive", "startedAt": 5,
         "sessionId": "r-home", "name": "homebot-3f", "status": "idle"},
        {"pid": 2429, "cwd": "/Users/jo/code/tidekit", "kind": "interactive", "startedAt": 4,
         "sessionId": "r-tide", "name": "Tide Kit", "status": "idle"},
        {"cwd": "/Users/jo", "kind": "background", "sessionId": "r-bg", "name": "bg", "state": "blocked"},
    ]),
    "",
    "@@PANES",
    "900\t%3\t0\tHomeBot",
    "901\t%4\t1\tzsh",
    "@@PS",
    "1830 900", "900 1", "2429 77", "77 1",
    "@@PERSONAS",
    json.dumps({"r-home": {"name": "homebot", "pane": "%3", "cwd": "/Users/jo/code/HomeBot"}}),
    "@@HOME",
    "/Users/jo",
])


def test_parse_probe():
    d = remote_mod.parse_probe("kitchenmac", PROBE_OUT)
    assert d["ok"] and d["home"] == "/Users/jo"
    assert d["panes"] == {900: "%3", 901: "%4"} and d["windows"] == {"%3": "HomeBot"}
    assert d["parents"][1830] == 900 and d["personas"][0]["name"] == "homebot"
    assert [a["sessionId"] for a in d["agents"]] == ["r-home", "r-tide", "r-bg"]


def test_parse_probe_mtimes_and_clock_skew(monkeypatch):
    """A remote session's last activity is its transcript mtime, moved onto this Mac's
    clock when the other Mac's clock differs (here it runs 100 s fast)."""
    out = PROBE_OUT + "\n" + "\n".join([
        "@@MTIMES",
        "1000 /Users/jo/.claude/projects/-Users-jo-code-HomeBot/r-home.jsonl",
        "garbage line",
        "@@NOW", "1100"])
    monkeypatch.setattr(remote_mod.time, "time", lambda: 1000.0)  # this Mac is 100 s behind
    d = remote_mod.parse_probe("kitchenmac", out)
    assert d["skew"] == -100.0 and d["mtimes"] == {"r-home": 900_000}
    monkeypatch.setattr(remote_mod.time, "time", lambda: 1101.0)  # a second of ssh latency
    d = remote_mod.parse_probe("kitchenmac", out)
    assert d["skew"] == 0.0 and d["mtimes"] == {"r-home": 1_000_000}
    assert remote_mod.parse_probe("kitchenmac", PROBE_OUT)["mtimes"] == {}  # an older probe: none


def test_remote_jsonl_path():
    assert remote_mod.remote_jsonl_path("/Users/jo", "/Users/jo/code/HomeBot", "abc") == \
        "/Users/jo/.claude/projects/-Users-jo-code-HomeBot/abc.jsonl"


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
                _a("m1", [{"type": "text", "text": "The oven schedule is saved."}], "end_turn"),
                {"type": "system", "subtype": "turn_duration"}]
    fake = FakeTmux(jsonl, script, delay=0.01)

    async def alive(pane):
        return pane in ("%3", "%9")
    fake.alive = alive
    m = make_mgr(tmp_path, fake)
    m.hosts_loader = lambda: {"kitchenmac": "kitchenmac"}

    async def prober(machine, target):
        return remote_mod.parse_probe(machine, PROBE_OUT)
    m.prober = prober
    roster = await m.roster()
    by = {r["session_id"]: r for r in roster}
    home = by["r-home"]
    assert home["machine"] == "kitchenmac" and home["name"] == "HomeBot" and "homebot-3f" in home["aliases"] and home["mode"] == "relay"
    assert home["pane"] == "%3" and "homebot" in home["aliases"]
    tide = by["r-tide"]  # not in tmux on that Mac
    assert tide["attachable"] is False and "on kitchenmac" in tide["reason"]
    assert "r-bg" not in by  # background job without a pid
    assert by["relay-1"]["machine"] == remote_mod.this_machine()
    assert home["last_active"] == 5 and tide["last_active"] == 4  # no transcript mtime: startedAt
    machines = [r["machine"] for r in roster]
    assert machines.index("kitchenmac") > machines.index(remote_mod.this_machine())  # this Mac first

    FakeRemoteTail.local_path = jsonl
    FakeRemoteTail.closed = 0
    monkeypatch.setattr(remote_mod, "RemoteTmux", lambda target: fake)
    monkeypatch.setattr(remote_mod, "RemoteJsonlTail", FakeRemoteTail)

    async def remote_agents(machine):
        return [{"sessionId": "r-home", "status": "idle"}]
    m.remote_agents = remote_agents
    q = m.subscribe("r-home")
    tid = await m.send("r-home", "save the oven schedule")
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end")
    assert evs[-1]["turn_id"] == tid and evs[-1]["text"] == "The oven schedule is saved."
    assert ("text", "%3", "save the oven schedule") == tuple(fake.log[0][:3])
    s = m.sessions["r-home"]
    assert s.machine == "kitchenmac" and s.remote_path.endswith("/-Users-jo-code-HomeBot/r-home.jsonl")
    # Once attached, the relay must not also show up as a local row ("cwd missing" on
    # this Mac) that shadows the real one: one row, on kitchenmac, attachable.
    m.remote_cache.clear()
    after = [r for r in await m.roster() if r["session_id"] == "r-home"]
    assert len(after) == 1, after
    assert after[0]["machine"] == "kitchenmac" and after[0]["attachable"] is True
    for _ in range(40):  # the relay's own tail closes once its turn is over
        if FakeRemoteTail.closed >= 1:
            break
        await asyncio.sleep(0.1)
    assert FakeRemoteTail.closed >= 1
    await m.shutdown()


async def test_remote_tail_survives_a_dropped_ssh(tmp_path, monkeypatch):
    """A remote Mac that drops off the network ends the follower's `ssh tail -F`; a reader
    that returned for good there would miss every later reply. The real tail, with ssh swapped for a local shell: kill the stream, write while it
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

    t = remote_mod.RemoteJsonlTail("workmac", str(f))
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
            raise RuntimeError("ssh: connect to host workmac port 22: Operation timed out")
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
SITE_EMOJI = {"kitchenmac": "\U0001F373", "studiomac": "\U0001F3A8"}


@pytest.fixture
def site_emoji(monkeypatch):
    monkeypatch.setattr(remote_mod, "DEFAULT_EMOJI", dict(SITE_EMOJI))


def test_machine_emoji_defaults_and_override(tmp_path, site_emoji):
    e = remote_mod.machine_emoji(tmp_path)
    assert e["kitchenmac"] == "\U0001F373" and e["studiomac"] == "\U0001F3A8"
    (tmp_path / "machines.json").write_text(json.dumps({"emoji": {"kitchenmac": "H"}}))
    assert remote_mod.machine_emoji(tmp_path)["kitchenmac"] == "H"


def test_machines_settings_endpoints(tmp_path, monkeypatch, site_emoji):
    from fastapi.testclient import TestClient
    from app import main
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    m = make_mgr(tmp_path, FakeTmux(tmp_path / "x.jsonl", lambda p: []))
    m.hosts_loader = lambda: {"kitchenmac": "kitchenmac", "workmac": "workmac@workmac"}
    main.app.state.mgr = m
    try:
        with TestClient(main.app) as c:
            v = c.get("/api/machines").json()
            names = [x["machine"] for x in v["machines"]]
            assert names[0] == v["local"] and {"kitchenmac", "workmac"} <= set(names)
            kitchenmac = next(x for x in v["machines"] if x["machine"] == "kitchenmac")
            assert kitchenmac["emoji"] == "\U0001F373" and kitchenmac["display"] == "kitchenmac"
            v = c.put("/api/machines", json={"machine": "kitchenmac", "display": "Kitchen Mac", "emoji": "\U0001F9C1"}).json()
            kitchenmac = next(x for x in v["machines"] if x["machine"] == "kitchenmac")
            assert kitchenmac["display"] == "Kitchen Mac" and kitchenmac["emoji"] == "\U0001F9C1"
            cfg = json.loads((m.config_dir / "machines.json").read_text())
            assert cfg["display"]["kitchenmac"] == "Kitchen Mac"
            v = c.put("/api/machines", json={"machine": "kitchenmac", "reset": True}).json()
            kitchenmac = next(x for x in v["machines"] if x["machine"] == "kitchenmac")
            assert kitchenmac["display"] == "kitchenmac" and kitchenmac["emoji"] == "\U0001F373"
            assert c.put("/api/machines", json={"machine": "nope", "emoji": "x"}).status_code == 404
            assert c.put("/api/voices/defaults", json={"voice": "bm_george", "speed": 1.2}).json() == {"voice": "bm_george", "speed": 1.2}
            assert c.get("/api/sessions/brand-new/voice").json()["voice"] == "bm_george"
    finally:
        del main.app.state.mgr


async def test_remote_turn_makes_it_most_recent(tmp_path):
    """A persona on another Mac that just had a turn sorts by that turn, not by when its
    process started (otherwise it is buried under local sessions)."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, lambda p: [], delay=0.01))
    m.hosts_loader = lambda: {"kitchenmac": "kitchenmac"}
    now = time.time()
    out = PROBE_OUT + f"\n@@MTIMES\n{int(now) + 3600} /Users/jo/.claude/projects/x/r-home.jsonl\n@@NOW\n{int(now)}"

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


# -- remote deadline, single flight, backoff (a loaded Mac must not pile up hung probes) ------

def test_ssh_argv_bounds_the_remote_side():
    plain = remote_mod.ssh_argv("workmac", "tail -F x")
    assert plain[-1].startswith("zsh -lc ")  # the long-lived stream stays unbounded
    argv = remote_mod.ssh_argv("workmac", remote_mod.PROBE, remote_mod.remote_deadline(8))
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
    m.hosts_loader = lambda: {"workmac": "workmac", "kitchenmac": "kitchenmac"}
    gate = asyncio.Event()
    calls: list[str] = []

    async def prober(machine, target):
        calls.append(machine)
        if machine == "workmac":
            await gate.wait()  # a hung Mac
            return {"machine": machine, "ok": False, "error": "ssh timeout", "agents": [], "ts": time.time()}
        return remote_mod.parse_probe(machine, PROBE_OUT)
    m.prober = prober
    await m.refresh_remote(wait=0.2)
    assert "kitchenmac" in m.remote_cache  # the hung Mac did not hold up the other
    m.remote_cache["kitchenmac"]["ts"] = 0  # kitchenmac due again
    await m.refresh_remote(wait=0.2)
    assert calls.count("workmac") == 1 and calls.count("kitchenmac") == 2  # never a second workmac probe
    gate.set()
    await asyncio.sleep(0.05)
    assert m._remote_fails["workmac"] == 1
    now = time.time()
    m.remote_cache["workmac"]["ts"] = now - m.REMOTE_TTL - 1
    assert not m.remote_due("workmac", now)  # one failure: twice the wait
    m.remote_cache["workmac"]["ts"] = now - 2 * m.REMOTE_TTL - 1
    assert m.remote_due("workmac", now)
    m._remote_fails["workmac"] = 50
    m.remote_cache["workmac"]["ts"] = now - m.REMOTE_BACKOFF_MAX - 1
    assert m.remote_due("workmac", now)  # capped
    await m.shutdown()


# -- a Mac that misses a check is not a closed pane ------------------------------------------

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
    m.hosts_loader = lambda: {"kitchenmac": "kitchenmac"}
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
    """The sequence: the pane check over ssh times out, then tmux on that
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
    tid = await m.send("r-home", "the rye loaves need ten more minutes")
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error"), timeout=8)
    assert evs[-1]["type"] == "turn_end" and evs[-1]["turn_id"] == tid
    codes = [(e["state"], e.get("code")) for e in evs if e["type"] == "delivery"]
    assert ("typing", "retrying") in codes and codes[-1][0] == "delivered"
    assert not any(e["state"] == "failed" for e in evs if e["type"] == "delivery")
    assert m.probed[-1] == "kitchenmac"  # looked up on its own Mac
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
    q = m.subscribe("r-home")
    tid = await m.send("r-home", "hello")
    evs = await collect(q, lambda ev, _: ev["type"] == "error")
    assert evs[-1].get("plain") and "has stopped" in evs[-1]["message"]
    assert "%3" not in evs[-1]["message"] and "roster" not in evs[-1]["message"]
    assert m.delivery.by_turn(tid)["state"] == "failed"
    await m.shutdown()


async def test_send_while_its_mac_is_unreachable_is_queued_not_refused(tmp_path, monkeypatch):
    """A resend during the workmac blip got 404 "unknown session": the Mac's failed probe
    had emptied its sessions from the index. Its last known place is kept; the message is
    accepted, waits while the Mac is away, and goes when it answers."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, ["unknown"])
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [True])
    await m.roster()
    assert "r-home" in m.remote_index
    m.remote_cache["kitchenmac"] = {"machine": "kitchenmac", "ok": False, "error": "ssh timeout", "agents": [],
                               "ts": time.time(), "target": "kitchenmac"}
    m._remote_fails["kitchenmac"] = 3
    await m.roster()
    assert "r-home" in m.remote_index  # kept while kitchenmac does not answer
    q = m.subscribe("r-home")
    tid = await m.send("r-home", "sent while kitchenmac is away")
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error"), timeout=8)
    assert evs[-1]["type"] == "turn_end" and evs[-1]["turn_id"] == tid
    # and a Mac that answers without the session drops it
    m.remote_cache["kitchenmac"] = {**remote_mod.parse_probe(
        "kitchenmac", PROBE_OUT.replace('"sessionId": "r-home"', '"sessionId": "r-other"')),
        "target": "kitchenmac", "ts": time.time()}
    m._remote_fails.pop("kitchenmac", None)
    await m.remote_rows()
    assert "r-home" not in m.remote_index
    await m.shutdown()


async def test_a_mac_that_misses_a_check_keeps_its_sessions_listed(tmp_path, monkeypatch):
    """A few ssh timeouts to a loaded Mac must not make its sessions vanish from the app
    while they run on. A Mac that misses a check keeps its sessions listed as last seen,
    marked not answering, still attachable (a message waits and goes when it answers)."""
    jsonl = tmp_path / "remote.jsonl"
    jsonl.write_text("")
    fake = RemotePaneTmux(jsonl, _reply, [])
    m = await _remote_mgr(tmp_path, monkeypatch, fake, [True])
    rows = {r["session_id"]: r for r in await m.remote_rows()}
    assert "r-home" in rows and not rows["r-home"].get("not_answering")
    m.remote_cache["kitchenmac"] = {"machine": "kitchenmac", "ok": False, "error": "ssh timeout", "agents": [],
                               "ts": time.time(), "target": "kitchenmac"}
    m._remote_fails["kitchenmac"] = 3
    rows = {r["session_id"]: r for r in await m.remote_rows()}
    assert "r-home" in rows  # the old code listed nothing for kitchenmac here
    assert rows["r-home"]["not_answering"] and rows["r-home"]["attachable"]
    assert "r-home" in m.remote_index
    full = {r["session_id"]: r for r in await m.roster()}
    assert full["r-home"].get("not_answering")
    m.remote_cache["kitchenmac"] = {**remote_mod.parse_probe("kitchenmac", PROBE_OUT), "target": "kitchenmac", "ts": time.time()}
    m._remote_good["kitchenmac"] = m.remote_cache["kitchenmac"]
    m._remote_fails.pop("kitchenmac", None)
    rows = {r["session_id"]: r for r in await m.remote_rows()}
    assert not rows["r-home"].get("not_answering")  # answering again: the mark goes
    await m.shutdown()


# -- live sessions from Claude's own records, not the claude CLI ---------------------------
# Every `claude agents --json` start reads the login keychain, which can raise a password
# dialog on that Mac.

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
    d = remote_mod.parse_probe("kitchenmac", out)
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
    d = await remote_mod.probe("workmac", "workmac")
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
    start reads that Mac's Keychain. The CLI runs at most once per 10 minutes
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


# -- a /clear on another Mac -----------------------------------------------------------------
# A /clear from the app gives the remote pane a new session id and the fleet there re-keys its
# persona ("replaces" the old id). The relay must follow, also across a bridge restart right
# after, or the next message gets 404 "unknown session <old id>" and is never typed.

def _cleared_probe(registry=True):
    """kitchenmac after /clear in %3: r-home is gone, r-home2 runs in the same pane."""
    out = PROBE_OUT.replace('"sessionId": "r-home"', '"sessionId": "r-home2"')
    reg = {"r-home2": {"name": "homebot", "pane": "%3", "cwd": "/Users/jo/code/HomeBot",
                       **({"replaces": "r-home"} if registry else {})}}
    old = json.dumps({"r-home": {"name": "homebot", "pane": "%3", "cwd": "/Users/jo/code/HomeBot"}})
    assert old in out
    return out.replace(old, json.dumps(reg))


def _now_cleared(m, registry=True):
    async def prober(machine, target):
        return remote_mod.parse_probe(machine, _cleared_probe(registry))
    m.prober = prober

    async def remote_agents(machine):
        return [{"sessionId": "r-home2", "status": "idle"}]
    m.remote_agents = remote_agents


async def test_clear_from_the_app_on_another_mac_is_followed_at_once(tmp_path, monkeypatch):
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
    evs = await collect(q, lambda ev, _: ev["type"] == "rebound", timeout=8)
    assert evs[-1]["old_session_id"] == "r-home" and evs[-1]["session_id"] == "r-home2"
    s = m.sessions["r-home2"]
    assert "r-home" not in m.sessions and m.resolve("r-home") == "r-home2"
    assert s.pane == "%3" and s.remote_path.endswith("/-Users-jo-code-HomeBot/r-home2.jsonl")
    await asyncio.sleep(0.3)  # the /clear's own scripted turn in the fake pane ends
    fake.log.clear()
    tid = await m.send("r-home", "Just cleared context")  # the page still on the old id
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error") and ev.get("turn_id") == tid, timeout=8)
    assert evs[-1]["type"] == "turn_end"
    assert ("text", "%3", "Just cleared context") == tuple(fake.log[0][:3])
    assert m.delivery.by_turn(tid)["state"] == "delivered"
    await m.shutdown()


async def test_send_after_a_clear_and_a_bridge_restart_reaches_the_same_pane(tmp_path, monkeypatch):
    """The order: the relay ran r-home in %3, /clear made it r-home2, the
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
    holds exactly the owner's words, typed once, no question."""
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
    tid = await m.send("r-home", "check the reading-room hours")
    evs = await collect(q, lambda ev, _: ev["type"] in ("turn_end", "error"), timeout=60)
    assert evs[-1]["type"] == "turn_end", evs[-3:]
    codes = [e.get("code") for e in evs if e["type"] == "delivery"]
    assert "not_submitted" in codes and not ASKS_HIM & set(codes), codes
    assert m.delivery.by_turn(tid)["state"] == "delivered"
    assert [x[2] for x in fake.log if x[0] == "text"] == ["check the reading-room hours"]
    assert [x for x in fake.log if x[0] == "key" and x[2] == "Enter"].__len__() == 4
    assert "agentoperator_fleet_panesend" in sys.modules
    await m.shutdown()


async def test_follower_reads_a_new_reply_block_within_a_tenth_of_a_second(tmp_path):
    """The follower polls every FOLLOW_POLL (0.1 s), not 0.25 s, so a written reply block
    waits little before it is shown and its first sentence is asked for."""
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
