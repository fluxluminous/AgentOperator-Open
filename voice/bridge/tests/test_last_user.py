"""last_user_active: when the owner last started a turn in a session (the "My latest interaction"
sort). The owner's turns move it; routine and other agents' turns never do. Local from the transcript,
remote from the existing probe (skew corrected). Records are scrubbed shapes (test_origin)."""

import asyncio
import json
import shutil
import subprocess
import time

import pytest

from app import remote as remote_mod
from app import transcript as tr
from test_origin import CHANNEL, FLEET_TYPED, HUMAN_TYPED, PEER, QUEUED_TASK, SCHEDULED, TASK_NOTE, TOOL_RESULT
from test_relay import FakeTmux, make_mgr
from test_remote import PROBE_OUT

SID = "abcdef01-2345-4678-9abc-def012345678"


def _iso(sec):
    return time.strftime("%Y-%m-%dT%H:%M:%S.000Z", time.gmtime(sec))


def _line(rec, sec):
    return json.dumps({**rec, "timestamp": _iso(sec)}, separators=(",", ":")) + "\n"


def _transcript(path, items):
    path.write_text("".join(_line(r, t) for r, t in items))


def test_his_turn_counts_routine_and_agent_do_not(tmp_path):
    tr._HIM_CACHE.clear()
    p = tmp_path / f"{SID}.jsonl"
    _transcript(p, [(HUMAN_TYPED, 1000), (SCHEDULED, 2000), (TASK_NOTE, 3000), (PEER, 4000),
                    (FLEET_TYPED, 5000), (TOOL_RESULT, 6000), (QUEUED_TASK, 6500)])
    assert tr.last_him_ms(p) == 1_000_000
    with open(p, "a") as f:  # more routine and agent turns: no move (appended bytes only)
        f.write(_line(SCHEDULED, 7000) + _line(FLEET_TYPED, 8000))
    assert tr.last_him_ms(p) == 1_000_000
    with open(p, "a") as f:  # the owner's Telegram message is theirs
        f.write(_line(CHANNEL, 9000))
    assert tr.last_him_ms(p) == 9_000_000
    with open(p, "a") as f:
        f.write(_line(HUMAN_TYPED, 10000) + '{"type":"user","partial')  # a line still being written
    assert tr.last_him_ms(p) == 10_000_000
    tr._HIM_CACHE.clear()  # cold read backwards, small blocks
    assert tr.last_him_ms(p) == 10_000_000


def test_never_addressed_is_none(tmp_path):
    tr._HIM_CACHE.clear()
    p = tmp_path / "x.jsonl"
    _transcript(p, [(SCHEDULED, 1), (PEER, 2)])
    assert tr.last_him_ms(p) is None
    assert tr.last_him_ms(None) is None and tr.last_him_ms(tmp_path / "missing.jsonl") is None


def test_backward_scan_across_blocks(tmp_path, monkeypatch):
    tr._HIM_CACHE.clear()
    monkeypatch.setattr(tr, "BLOCK", 64)
    p = tmp_path / "big.jsonl"
    _transcript(p, [(HUMAN_TYPED, 1000)] + [(SCHEDULED, 2000 + i) for i in range(30)])
    assert tr.last_him_ms(p) == 1_000_000


def test_probe_parses_his_turn_with_skew(monkeypatch):
    out = PROBE_OUT + "\n" + "\n".join([
        "@@HIM", f'r-home "timestamp":"{_iso(1000)}"', "garbage", "@@NOW", "1100"])
    monkeypatch.setattr(remote_mod.time, "time", lambda: 1000.0)  # this Mac 100 s behind
    d = remote_mod.parse_probe("kitchenmac", out)
    assert d["him"] == {"r-home": 900_000}
    assert remote_mod.parse_probe("kitchenmac", PROBE_OUT)["him"] == {}


@pytest.mark.skipif(not shutil.which("zsh"), reason="zsh")
def test_probe_shell_picks_his_latest_turn(tmp_path):
    """The probe's own shell lines, run here on a fake home: the timestamp of the owner's newest turn,
    never a routine, agent, fleet or tool record after it."""
    proj = tmp_path / ".claude" / "projects" / "-Users-x-code-y"
    proj.mkdir(parents=True)
    _transcript(proj / f"{SID}.jsonl", [(HUMAN_TYPED, 1000), (CHANNEL, 2000), (SCHEDULED, 3000), (TASK_NOTE, 4000),
                                         (PEER, 5000), (FLEET_TYPED, 6000), (TOOL_RESULT, 7000)])
    probe = remote_mod.PROBE
    seg = probe[probe.index('echo "@@HIM"'):probe.index('echo "@@NOW"')]
    agents = json.dumps([{"sessionId": SID}])
    r = subprocess.run(["zsh", "-fc", 'A=$1; ' + seg, "zsh", agents], capture_output=True, text=True,
                       env={"HOME": str(tmp_path), "PATH": "/usr/bin:/bin"}, timeout=20)
    d = remote_mod.parse_probe("kitchenmac", "@@HIM\n" + r.stdout.split("@@HIM", 1)[-1])
    assert d["him"] == {SID: 2_000_000}, r.stdout + r.stderr


def test_roster_rows_carry_it(tmp_path, monkeypatch):
    """Local rows from their transcript; a remote row from the probe; never addressed: None."""
    tr._HIM_CACHE.clear()
    jsonl = tmp_path / "local.jsonl"
    _transcript(jsonl, [(HUMAN_TYPED, 1000), (SCHEDULED, 2000)])
    m = make_mgr(tmp_path, FakeTmux(jsonl, lambda p: [], delay=0.01))
    m.relay_file_finder = lambda sid, cwd=None: jsonl if sid == "mine" else None
    rows = [{"session_id": "mine", "machine": m.machine, "live": True},
            {"session_id": "other", "machine": m.machine, "live": True},
            {"session_id": "far", "machine": "kitchenmac", "last_user_active": 5}]
    m._annotate_him(rows)
    assert [r["last_user_active"] for r in rows] == [1_000_000, None, 5]

    now = time.time()
    out = PROBE_OUT + f'\n@@HIM\nr-home "timestamp":"{_iso(now - 60)}"\n@@NOW\n{int(now)}'
    m.hosts_loader = lambda: {"kitchenmac": "kitchenmac"}

    async def prober(machine, target):
        return remote_mod.parse_probe(machine, out)
    m.prober = prober

    async def go():
        roster = await m.roster()
        await m.shutdown()
        return {r["session_id"]: r for r in roster}
    by = asyncio.run(go())
    assert by["r-home"]["last_user_active"] == int(now - 60) * 1000
    assert by["r-tide"]["last_user_active"] is None
