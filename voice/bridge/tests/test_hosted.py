"""Hosted sessions survive a bridge restart, and one the bridge let go of is never "closed"
for no reason (hosted.py; 2026-11-11, the "Hire Nora" session a deploy ended)."""

import asyncio
import json
import time

from app.hosted import KEEP_DAYS, HostedStore
from test_policy import FakeClient, home, idle_manager, next_event  # noqa: F401 (home: fixture)

SID = "s-scratch"


def manager(tmp_path, home, monkeypatch, minutes=30, **kw):
    m = idle_manager(tmp_path, home, monkeypatch, minutes, **kw)
    m._ensure_reaper = lambda: None
    m.status_log = tmp_path / "status.jsonl"  # never the Mac's real hook log
    m.attn_cache = tmp_path / "attn.json"
    return m


async def row(m, sid=SID):
    return next(r for r in await m.roster() if r["session_id"] == sid)


def on_disk(tmp_path):
    return json.loads((tmp_path / "config" / "hosted.json").read_text())


async def test_a_restart_starts_hosted_sessions_again_and_sends_nothing(tmp_path, home, monkeypatch):
    m = manager(tmp_path, home, monkeypatch)
    q = m.subscribe(SID)
    await m.send(SID, "hi")
    await next_event(q, "turn_end")
    assert on_disk(tmp_path)[SID]["released"] is None
    await m.shutdown()  # the deploy
    assert on_disk(tmp_path)[SID]["released"] is None  # still ours: the next bridge starts it

    m2 = manager(tmp_path, home, monkeypatch)
    try:
        r = await row(m2)
        assert (r["state"], r["resting"], r["live"]) == ("idle", "restart", False)  # never "closed"
        assert await m2.resume_hosted() == [SID]
        s = m2.sessions[SID]
        await asyncio.wait_for(s.ready.wait(), 5)
        assert s.attached and len(FakeClient.instances) == 1
        assert FakeClient.instances[0].q.empty()  # nothing was sent into it
        r = await row(m2)
        assert r["live"] and r["state"] == "idle" and "resting" not in r
        # Asked again, or a page attaching: the running one, never a second process.
        assert await m2.resume_hosted() == []
        assert await m2.attach(SID) is s and len(FakeClient.instances) == 1
    finally:
        await m2.shutdown()


async def test_a_session_a_page_reopened_first_is_not_started_twice(tmp_path, home, monkeypatch):
    m = manager(tmp_path, home, monkeypatch)
    await m.attach_and_wait(SID)
    await m.shutdown()

    m2 = manager(tmp_path, home, monkeypatch)
    try:
        s = await m2.attach_and_wait(SID)  # the open phone app got there first
        assert await m2.resume_hosted() == []
        assert m2.sessions[SID] is s and len(FakeClient.instances) == 1
    finally:
        await m2.shutdown()


async def test_idle_drop_rests_instead_of_closing_and_is_not_restarted(tmp_path, home, monkeypatch):
    now = [0.0]
    m = manager(tmp_path, home, monkeypatch, clock=lambda: now[0])
    q = m.subscribe(SID)
    await m.send(SID, "hi")
    await next_event(q, "turn_end")
    now[0] = 31 * 60
    assert await m.reap_idle() == [SID]
    assert on_disk(tmp_path)[SID]["released"] == "idle"
    r = await row(m)
    assert (r["state"], r["resting"], r["live"], r["attachable"]) == ("idle", "idle", False, True)
    await m.shutdown()

    m2 = manager(tmp_path, home, monkeypatch)
    try:
        assert await m2.resume_hosted() == [] and not FakeClient.instances  # let go on purpose: stays down
        assert (await row(m2))["resting"] == "idle"
        await m2.attach_and_wait(SID)  # opening it resumes it
        assert on_disk(tmp_path)[SID]["released"] is None and "resting" not in await row(m2)
    finally:
        await m2.shutdown()


async def test_restart_keeps_the_idle_clock_and_skips_one_already_past_it(tmp_path, home, monkeypatch):
    m = manager(tmp_path, home, monkeypatch)
    await m.attach_and_wait(SID)
    await m.shutdown()
    cfg = tmp_path / "config" / "hosted.json"

    d = json.loads(cfg.read_text())
    d[SID]["active_at"] = time.time() - 20 * 60  # last used 20 minutes before the restart
    cfg.write_text(json.dumps(d))
    now = [5000.0]
    m2 = manager(tmp_path, home, monkeypatch, clock=lambda: now[0])
    assert await m2.resume_hosted() == [SID]
    await asyncio.wait_for(m2.sessions[SID].ready.wait(), 5)
    assert 19 * 60 < now[0] - m2.sessions[SID].last_activity < 21 * 60  # not a fresh 30 minutes per deploy
    assert time.time() - on_disk(tmp_path)[SID]["active_at"] > 19 * 60
    await m2.shutdown()

    d = json.loads(cfg.read_text())
    d[SID]["active_at"] = time.time() - 45 * 60  # already past the 30 minute limit
    cfg.write_text(json.dumps(d))
    m3 = manager(tmp_path, home, monkeypatch)
    try:
        assert await m3.resume_hosted() == [] and not FakeClient.instances
        assert (await row(m3))["resting"] == "idle"
    finally:
        await m3.shutdown()


async def test_a_new_session_with_no_turns_shows_and_opens(tmp_path, home, monkeypatch):
    m = manager(tmp_path, home, monkeypatch)
    try:
        made = m.create(None, "Fresh")
        r = await row(m, made["session_id"])
        # It was "closed", and a closed scratch row hides behind "Show test sessions".
        assert (r["state"], r["resting"], r["scratch"], r["attachable"]) == ("idle", "new", True, True)
        s = await m.attach_and_wait(made["session_id"])
        assert s.attached and s.new
        r = await row(m, made["session_id"])
        assert r["live"] and "resting" not in r
    finally:
        await m.shutdown()


async def test_gone_sessions_are_forgotten_and_old_ones_read_closed(tmp_path, home, monkeypatch):
    m = manager(tmp_path, home, monkeypatch)
    try:
        m.hosted.hosting("no-such-session", "/nowhere")
        assert await m.resume_hosted() == []
        assert "no-such-session" not in on_disk(tmp_path)  # unknown to Claude: dropped, not retried
        m.hosted.hosting(SID, m.meta[SID]["cwd"], idle_for=(KEEP_DAYS + 1) * 86400)
        assert (await row(m))["state"] == "closed"  # unused for a week: closed, as before
        assert await m.resume_hosted() == [] and SID not in on_disk(tmp_path)
    finally:
        await m.shutdown()


def test_store_survives_a_bad_file(tmp_path):
    p = tmp_path / "hosted.json"
    p.write_text("{not json")
    s = HostedStore(p)
    assert s.to_resume() == []
    s.hosting("a", "/x")
    s.release("a", "idle")
    assert HostedStore(p).get("a")["released"] == "idle" and HostedStore(p).to_resume() == []
    s.touch("missing")  # no entry: nothing happens
    s.drop("a")
    assert json.loads(p.read_text()) == {}


def test_bridge_startup_resumes_hosted_sessions(tmp_path, home, monkeypatch):
    """The real startup path (main.lifespan), as after a deploy: no page asks for anything."""
    from fastapi.testclient import TestClient

    from app import main

    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    m = manager(tmp_path, home, monkeypatch)
    m.hosted.hosting(SID, m.meta[SID]["cwd"])  # what the bridge before the restart left on disk
    main.app.state.mgr = m
    try:
        with TestClient(main.app) as c:
            deadline = time.time() + 5
            r = {}
            while time.time() < deadline and not r.get("live"):
                r = next(x for x in c.get("/api/sessions").json() if x["session_id"] == SID)
                time.sleep(0.05)
            assert r["live"] and r["owner"] == "bridge" and r["state"] == "idle" and "resting" not in r
            assert len(FakeClient.instances) == 1 and FakeClient.instances[0].q.empty()
        assert on_disk(tmp_path)[SID]["released"] is None  # shut down again: still hosted
    finally:
        del main.app.state.mgr
