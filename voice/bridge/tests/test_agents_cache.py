"""The live-session list never polls `claude agents --json` (it reads the login keychain).

2026-11-25: relays asked bluemac `claude agents --json` over ssh every 2 s near each turn's
end, about 130 runs a minute, until its securityd crashed and the keychain came back locked.
These pin the replacement: Claude's session files first, one answer shared for a moment,
and the CLI only as a rate-limited fallback with backoff. Nothing here runs ssh or claude.
"""
import asyncio
import json
import os

import pytest

from app import remote as remote_mod
from app.sessions import AgentsCache, Unavailable, read_local_agents
from test_relay import FakeTmux, make_mgr


class Clock:
    def __init__(self):
        self.t = 1000.0

    def __call__(self):
        return self.t


class Source:
    """A fake read_files / run_cli pair that counts its calls."""

    def __init__(self, files=None, cli=None):
        self.files, self.cli = files, cli
        self.file_reads = self.cli_runs = 0

    async def read_files(self):
        self.file_reads += 1
        await asyncio.sleep(0)
        return self.files

    async def run_cli(self):
        self.cli_runs += 1
        await asyncio.sleep(0)
        if isinstance(self.cli, Exception):
            raise self.cli
        return self.cli


async def test_files_answer_and_one_answer_is_shared_for_a_moment():
    src, clock = Source(files=[{"sessionId": "a", "status": "busy"}], cli=[]), Clock()
    c = AgentsCache(src.read_files, src.run_cli, fresh=1.5, clock=clock)
    got = await asyncio.gather(*(c.get() for _ in range(5)))  # five relays polling at once
    assert all(g == [{"sessionId": "a", "status": "busy"}] for g in got)
    assert src.file_reads == 1 and src.cli_runs == 0
    got[0][0]["status"] = "changed by a caller"
    clock.t += 1.0
    assert (await c.get())[0]["status"] == "busy" and src.file_reads == 1  # a copy, still fresh
    clock.t += 1.0
    await c.get()
    assert src.file_reads == 2 and src.cli_runs == 0  # stale: read again, still no CLI


async def test_cli_fallback_runs_at_most_once_a_minute():
    src, clock = Source(files=None, cli=[{"sessionId": "b"}]), Clock()
    c = AgentsCache(src.read_files, src.run_cli, fresh=1.5, fallback_every=60.0, clock=clock)
    for _ in range(30):  # a relay polling every 2 s for a minute
        assert await c.get() == [{"sessionId": "b"}]
        clock.t += 2.0
    assert src.cli_runs == 1 and src.file_reads == 30  # the files are still tried each time
    clock.t += 1.0
    await c.get()
    assert src.cli_runs == 2


async def test_cli_fallback_backs_off_after_failures():
    src, clock = Source(files=None, cli=Unavailable("keychain locked")), Clock()
    c = AgentsCache(src.read_files, src.run_cli, fresh=0.0, fallback_every=60.0, max_backoff=300.0, clock=clock)
    with pytest.raises(Unavailable):
        await c.get()
    assert src.cli_runs == 1
    for _ in range(59):  # 118 s of polling: still waiting out the 120 s backoff
        clock.t += 2.0
        with pytest.raises(Unavailable):
            await c.get()
    assert src.cli_runs == 1
    clock.t += 2.0
    with pytest.raises(Unavailable):
        await c.get()
    assert src.cli_runs == 2  # 120 s: tried again, failed again, now 240 s
    clock.t += 239.0
    with pytest.raises(Unavailable):
        await c.get()
    assert src.cli_runs == 2
    clock.t += 1.0
    with pytest.raises(Unavailable):
        await c.get()
    assert src.cli_runs == 3  # next wait is capped at max_backoff (300 s), not 480 s
    clock.t += 300.0
    src.cli = [{"sessionId": "back"}]
    assert await c.get() == [{"sessionId": "back"}] and src.cli_runs == 4
    clock.t += 30.0
    assert await c.get() == [{"sessionId": "back"}] and src.cli_runs == 4  # success: once a minute again


async def test_files_coming_back_end_the_fallback():
    src, clock = Source(files=None, cli=[{"sessionId": "old"}]), Clock()
    c = AgentsCache(src.read_files, src.run_cli, fresh=0.0, clock=clock)
    await c.get()
    src.files = [{"sessionId": "new"}]
    clock.t += 1.0
    assert await c.get() == [{"sessionId": "new"}] and src.cli_runs == 1


def test_parse_agents_probe():
    rec = {"pid": 1830, "sessionId": "s1", "cwd": "/x", "startedAt": 1, "procStart": "Tue Nov 17 23:30:39 2026",
           "kind": "interactive", "status": "busy"}
    out = ("@@SESSIONS\n" + json.dumps(rec) + json.dumps({**rec, "pid": 4444, "sessionId": "gone"})
           + "\n@@STARTS\n 1830 Tue Nov 17 23:30:39 2026\n  900 Tue Nov 17 23:30:00 2026\n")
    agents = remote_mod.parse_agents_probe(out)
    assert [(a["sessionId"], a["status"]) for a in agents] == [("s1", "busy")]
    assert remote_mod.parse_agents_probe("@@NOSESSIONS\n") is None
    assert remote_mod.parse_agents_probe("") is None
    assert "claude agents" not in remote_mod.AGENTS_PROBE and "claude " not in remote_mod.AGENTS_PROBE  # never the CLI


async def test_remote_agents_reads_files_over_ssh_and_never_the_cli(tmp_path):
    m = make_mgr(tmp_path, FakeTmux(tmp_path / "t.jsonl", lambda p: []))
    m.hosts_loader = lambda: {"bluemac": "bluemac@bluemac"}
    rec = {"pid": 7, "sessionId": "r1", "cwd": "/x", "startedAt": 1, "kind": "interactive", "status": "idle"}
    calls = []

    async def fake_ssh(target, script, timeout=10, deadline=None):
        calls.append((target, script))
        return 0, "@@SESSIONS\n" + json.dumps(rec) + "\n@@STARTS\n 7 Tue Nov 17 23:30:39 2026\n"
    m.remote_ssh = fake_ssh
    for _ in range(3):
        agents = await asyncio.gather(*(m.remote_agents("bluemac") for _ in range(4)))
        assert all(a[0]["sessionId"] == "r1" for a in agents)
    assert 1 <= len(calls) <= 3  # shared answers, not one ssh per caller
    assert all(t == "bluemac@bluemac" and s == remote_mod.AGENTS_PROBE for t, s in calls)
    assert not any("claude agents" in s for _, s in calls)


async def test_remote_agents_cli_fallback_is_rate_limited(tmp_path):
    m = make_mgr(tmp_path, FakeTmux(tmp_path / "t.jsonl", lambda p: []))
    m.hosts_loader = lambda: {"oldmac": "oldmac"}
    scripts = []

    async def fake_ssh(target, script, timeout=10, deadline=None):
        scripts.append(script)
        if script == remote_mod.AGENTS_PROBE:
            return 0, "@@NOSESSIONS\n"
        return 0, json.dumps([{"sessionId": "o1", "status": "busy"}])
    m.remote_ssh = fake_ssh
    assert (await m.remote_agents("oldmac"))[0]["sessionId"] == "o1"
    clock = Clock()
    m._agents_caches["oldmac"].clock = clock
    m._agents_caches["oldmac"]._cli_next = clock.t + 60.0
    for _ in range(25):
        clock.t += 2.0
        assert (await m.remote_agents("oldmac"))[0]["sessionId"] == "o1"
    assert sum("claude agents" in s for s in scripts) == 1


async def test_remote_agents_unavailable_when_the_probe_fails_and_no_cli_then(tmp_path):
    m = make_mgr(tmp_path, FakeTmux(tmp_path / "t.jsonl", lambda p: []))
    m.hosts_loader = lambda: {"bluemac": "bluemac@bluemac"}
    scripts = []

    async def fake_ssh(target, script, timeout=10, deadline=None):
        scripts.append(script)
        return 255, "ssh: connect to host bluemac: Operation timed out"
    m.remote_ssh = fake_ssh
    for _ in range(3):
        with pytest.raises(Unavailable):
            await m.remote_agents("bluemac")
    assert scripts and all(s == remote_mod.AGENTS_PROBE for s in scripts)  # an unreachable Mac never gets the CLI


async def test_remote_agents_for_an_unknown_mac_is_unavailable(tmp_path):
    m = make_mgr(tmp_path, FakeTmux(tmp_path / "t.jsonl", lambda p: []))
    m.hosts_loader = lambda: {}

    async def fake_ssh(*a, **k):
        raise AssertionError("no ssh for a Mac that is not listed")
    m.remote_ssh = fake_ssh
    with pytest.raises(Unavailable):
        await m.remote_agents("nowhere")


async def test_read_local_agents_from_session_files(tmp_path):
    d = tmp_path / "sessions"
    assert await read_local_agents(d) is None  # no folder: the caller falls back
    d.mkdir()
    me = os.getpid()
    (d / f"{me}.json").write_text(json.dumps({"pid": me, "sessionId": "mine", "cwd": "/x", "startedAt": 1,
                                              "kind": "interactive", "status": "busy", "nameSource": "user",
                                              "statusUpdatedAt": 123}))
    (d / "999999.json").write_text(json.dumps({"pid": 999999, "sessionId": "dead", "kind": "interactive"}))
    (d / "bad.json").write_text("{not json")
    agents = await read_local_agents(d)
    assert [a["sessionId"] for a in agents] == ["mine"]
    assert agents[0]["status"] == "busy" and agents[0]["nameSource"] == "user" and agents[0]["statusUpdatedAt"] == 123
