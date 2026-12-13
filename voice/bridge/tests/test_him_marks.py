"""The "My latest interaction" sort never loses his latest turn (himmarks.py, Dec 9, 2026).

PromoBot on goldmac: his message at 5:08 AM, then more than 4 MB of agent output, so the
probe's 4 MB tail found no time and the row sank to the bottom. Every time once seen is kept on
disk; a delivered message of his stamps it at once; a session never found gets one deeper look."""

import asyncio
import functools
import json
import shutil
import subprocess
import time

import pytest

from app import himmarks
from app import remote as remote_mod
from app import sessions as sessions_mod
from app import transcript as tr
from app.delivery import DELIVERED, QUEUED, TYPING
from test_last_user import SID, _iso, _line, _transcript
from test_origin import FLEET_TYPED, HUMAN_TYPED, SCHEDULED, TOOL_RESULT
from test_relay import FakeTmux, make_mgr


def _mgr(tmp_path):
    jsonl = tmp_path / "none.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, lambda p: [], delay=0.01))
    m.relay_file_finder = lambda sid, cwd=None: None
    return m


def _remote(sid, seen, **kw):
    return {"session_id": sid, "machine": "goldmac", "live": True, "last_user_active": seen, **kw}


def _sorted_mine(rows):
    return [r["session_id"] for r in sorted(rows, key=lambda r: -(r.get("last_user_active") or 0))]


def test_remote_row_keeps_its_time_when_the_probe_loses_it(tmp_path):
    m = _mgr(tmp_path)
    rows = [_remote("mkt", 5_000_000)]
    m._annotate_him(rows)
    assert rows[0]["last_user_active"] == 5_000_000
    rows = [_remote("mkt", None)]  # the agent wrote past the probe's window
    m._annotate_him(rows)
    assert rows[0]["last_user_active"] == 5_000_000


def test_a_restart_keeps_it(tmp_path):
    m = _mgr(tmp_path)
    m._annotate_him([_remote("mkt", 5_000_000)])
    m2 = _mgr(tmp_path)  # a new bridge process on the same config folder
    rows = [_remote("mkt", None)]
    m2._annotate_him(rows)
    assert rows[0]["last_user_active"] == 5_000_000


def test_a_newer_time_replaces_it_an_older_one_never_does(tmp_path):
    m = _mgr(tmp_path)
    m._annotate_him([_remote("mkt", 5_000_000)])
    rows = [_remote("mkt", 7_000_000)]
    m._annotate_him(rows)
    assert rows[0]["last_user_active"] == 7_000_000
    rows = [_remote("mkt", 6_000_000)]
    m._annotate_him(rows)
    assert rows[0]["last_user_active"] == 7_000_000


def test_a_send_from_the_app_moves_the_row_to_the_top_once_delivered(tmp_path):
    m = _mgr(tmp_path)
    q = m.subscribe("anything")
    rows = [_remote("other", 9_000_000), _remote("mkt", 1_000_000)]
    m._annotate_him(rows)
    assert _sorted_mine(rows) == ["other", "mkt"]
    m.delivery.add("mkt", "t1", "post the reel please")
    m.set_delivery("t1", QUEUED)
    m.set_delivery("t1", TYPING, "unsent_text")  # held at the terminal: not his turn yet
    rows = [_remote("other", 9_000_000), _remote("mkt", None)]
    m._annotate_him(rows)
    assert _sorted_mine(rows) == ["other", "mkt"] and q.empty()
    m.set_delivery("t1", DELIVERED)
    rows = [_remote("other", 9_000_000), _remote("mkt", None)]
    m._annotate_him(rows)
    assert _sorted_mine(rows) == ["mkt", "other"]
    assert rows[1]["last_user_active"] > time.time() * 1000 - 60_000
    assert q.get_nowait()["type"] == "roster_changed"  # every page reorders now, not at the next probe
    # A fleet line the bridge types is the fleet's, as the transcript counts it: no move.
    m.delivery.add("other", "t2", "[fleet] You have 2 unread fleet inbox messages")
    m.set_delivery("t2", DELIVERED)
    assert m.him_marks.sids.get("other") == 9_000_000


def test_carried_to_the_agents_new_session_after_a_move(tmp_path):
    m = _mgr(tmp_path)
    m._annotate_him([{"session_id": "old", "machine": m.machine, "live": True, "persona": "PromoBot",
                      "persona_main": True, "last_user_active": None}])
    m.him_marks.note("old", 4_000_000)
    m._annotate_him([{"session_id": "old", "machine": m.machine, "live": True, "persona": "PromoBot",
                      "persona_main": True}])
    rows = [_remote("new", None, persona="promobot", persona_main=True),
            _remote("copy", None, persona="PromoBot", persona_main=False)]
    m._annotate_him(rows)
    assert [r["last_user_active"] for r in rows] == [4_000_000, None]


def test_remote_deeper_look_runs_once_ever(tmp_path):
    m = _mgr(tmp_path)
    m.hosts_loader = lambda: {"goldmac": "goldmac"}
    calls = []

    async def runner(target, sids):
        calls.append(list(sids))
        return {"mkt": 3_000_000}

    m.him_deep_runner = runner

    async def go():
        rows = [_remote("mkt", None), _remote("quiet", None), _remote("away", None, not_answering=True)]
        m._annotate_him(rows)
        m._him_deep_remote(rows)
        await asyncio.gather(*m._him_deep_tasks.values())
        rows = [_remote("mkt", None), _remote("quiet", None)]
        m._annotate_him(rows)
        m._him_deep_remote(rows)
        return rows

    rows = asyncio.run(go())
    assert calls == [["mkt", "quiet"]]
    assert [r["last_user_active"] for r in rows] == [3_000_000, None]
    m2 = _mgr(tmp_path)  # restarted: "quiet" (never talked to) is not looked at again
    m2.hosts_loader = m.hosts_loader
    m2.him_deep_runner = runner
    m2._him_deep_remote([_remote("quiet", None)])
    assert "goldmac" not in m2.__dict__.get("_him_deep_tasks", {})


def test_remote_deeper_look_retries_when_the_mac_did_not_answer(tmp_path):
    m = _mgr(tmp_path)
    m.hosts_loader = lambda: {"goldmac": "goldmac"}

    async def runner(target, sids):
        return None

    m.him_deep_runner = runner

    async def go():
        m._him_deep_remote([_remote("mkt", None)])
        await asyncio.gather(*m._him_deep_tasks.values())

    asyncio.run(go())
    assert not m.him_marks.looked("mkt")


def _big_after_his_turn(path, after_bytes):
    """His turn, then routine, fleet and tool output past `after_bytes` (a screenshot-like blob)."""
    blob = "A" * 200_000
    with open(path, "w") as f:
        f.write(_line(SCHEDULED, 900) + _line(HUMAN_TYPED, 1000))
        written, i = 0, 0
        while written < after_bytes:
            rec = dict(TOOL_RESULT, message={"role": "user", "content": [
                {"type": "tool_result", "content": [{"type": "image", "data": blob}]}]})
            line = _line(rec if i % 3 else FLEET_TYPED, 1001 + i)
            f.write(line)
            written += len(line)
            i += 1


@pytest.mark.skipif(not shutil.which("zsh"), reason="zsh")
def test_probe_misses_a_turn_more_than_4mb_back_the_deeper_look_finds_it(tmp_path):
    proj = tmp_path / ".claude" / "projects" / "-Users-x-code-y"
    proj.mkdir(parents=True)
    _big_after_his_turn(proj / f"{SID}.jsonl", remote_mod.HIM_WINDOW + 500_000)
    env = {"HOME": str(tmp_path), "PATH": "/usr/bin:/bin"}
    probe = remote_mod.PROBE
    seg = probe[probe.index('echo "@@HIM"'):probe.index('echo "@@NOW"')]
    r = subprocess.run(["zsh", "-fc", "A=$1; " + seg, "zsh", json.dumps([{"sessionId": SID}])],
                       capture_output=True, text=True, env=env, timeout=30)
    assert remote_mod.parse_probe("dm", "@@HIM\n" + r.stdout.split("@@HIM", 1)[-1])["him"] == {}, r.stdout
    r = subprocess.run(["zsh", "-fc", remote_mod.deep_him_script([SID, "x; rm -rf ~"])],
                       capture_output=True, text=True, env=env, timeout=30)
    sec = remote_mod._sections(r.stdout)
    assert remote_mod.parse_him(sec["HIM"], 0.0) == {SID: 1_000_000}, r.stdout + r.stderr
    assert sec["NOW"][0].strip().isdigit()


def test_local_deeper_look_once(tmp_path, monkeypatch):
    tr._HIM_CACHE.clear()
    monkeypatch.setattr(tr, "BLOCK", 4096)
    p = tmp_path / "big.jsonl"
    _big_after_his_turn(p, 300_000)
    short = functools.partial(tr.last_him_ms, max_scan=100_000)  # stands in for the 16 MB read
    assert short(p) is None and tr.deep_him_ms(p) == 1_000_000
    tr._HIM_CACHE.clear()
    monkeypatch.setattr(sessions_mod, "last_him_ms", short)
    looks = []
    monkeypatch.setattr(sessions_mod, "deep_him_ms", lambda path: looks.append(path) or tr.deep_him_ms(path))
    m = _mgr(tmp_path)
    m.relay_file_finder = lambda sid, cwd=None: p
    rows = [{"session_id": "loc", "machine": m.machine, "live": True}]
    m._annotate_him(rows)
    assert rows[0]["last_user_active"] == 1_000_000 and len(looks) == 1
    rows = [{"session_id": "loc", "machine": m.machine, "live": True}]
    m._annotate_him(rows)
    assert rows[0]["last_user_active"] == 1_000_000 and len(looks) == 1


def test_store_survives_a_bad_file(tmp_path):
    (tmp_path / "him_marks.json").write_text("{not json")
    s = himmarks.HimMarks(tmp_path / "him_marks.json")
    assert s.resolve("a", None) is None and s.resolve("a", 5) == 5
    s.save()
    assert json.loads((tmp_path / "him_marks.json").read_text())["sids"] == {"a": 5}
