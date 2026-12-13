"""His "Update now" releases a deploy waiting for its quiet gap (Casey, Dec 9, 2026, about 2:24 PM:
[the owner's words, omitted]
). sessions.py drain / release_deploy_wait,
main.py /api/deploy/release and the stream's deploy_waiting event."""
import asyncio
import threading
import time

from test_sessions import client  # noqa: F401  (fixture)


def events(q, kind="deploy_waiting"):
    out = []
    while not q.empty():
        e = q.get_nowait()
        if e.get("type") == kind:
            out.append(e)
    return out


def paired(c, name="iPhone"):
    _dev, token = c.app.state.devices.add(name)
    return {"Authorization": f"Device {token}"}


def drain_in_thread(m, **kw):
    """The deploy's drain, running as the bridge runs it while the test acts on the side."""
    box = {}

    def run():
        t0 = time.monotonic()
        box["out"] = asyncio.run(m.drain(**kw))
        box["took"] = time.monotonic() - t0

    t = threading.Thread(target=run, daemon=True)
    t.start()
    for _ in range(100):
        if m.deploy_wait:
            break
        time.sleep(0.02)
    return t, box


def test_waiting_is_broadcast_at_start_and_end(client):
    c, m = client
    q = m.subscribe("sess-scratch")
    m.note_activity("phone", True)  # he is busy: the quiet wait goes on
    t, box = drain_in_thread(m, timeout=0.3, quiet=0.5, quiet_timeout=10, commit="abc1234", reason="auto-update abc1234")
    assert m.deploy_wait, "the wait started"
    got = events(q)
    assert got == [{"type": "deploy_waiting", "waiting": True, "commit": "abc1234", "reason": "auto-update abc1234",
                    "since": got[0]["since"]}], got
    m.note_activity("phone", False)  # quiet now: the wait ends on its own
    t.join(10)
    assert "deferred" not in box["out"] and "released" not in box["out"], box
    end = events(q)
    assert end and end[0] == {"type": "deploy_waiting", "waiting": False, "commit": "abc1234", "outcome": "quiet"}, end
    assert m.deploy_wait is None
    m.undrain()


def test_a_page_that_connects_during_the_wait_gets_it(client):
    c, m = client
    m.note_activity("phone", True)
    t, _box = drain_in_thread(m, timeout=0.3, quiet=60, quiet_timeout=30, commit="def5678", reason="r")
    with c.websocket_connect("/api/sessions/sess-scratch/stream") as ws:
        ev = ws.receive_json()
    assert ev["type"] == "deploy_waiting" and ev["waiting"] is True and ev["commit"] == "def5678", ev
    assert c.post("/api/deploy/release", json={}, headers=paired(c)).json()["released"] is True
    m.note_activity("phone", False)
    t.join(10)
    m.undrain()


def test_no_pill_when_nothing_waits(client):
    c, m = client
    q = m.subscribe("sess-scratch")
    # A --now deploy (no quiet wait) never shows it; nor does a page connecting with nothing waiting.
    asyncio.run(m.drain(timeout=0.2, quiet=0))
    assert events(q) == []
    m.undrain()
    assert m.deploy_wait_event() == {"type": "deploy_waiting", "waiting": False}
    r = c.post("/api/deploy/release", json={}, headers=paired(c))
    assert r.status_code == 200 and r.json() == {"released": False, "waiting": False}


def test_the_press_releases_the_wait_at_once(client):
    c, m = client
    q = m.subscribe("sess-scratch")
    m.note_activity("mac", True, voice=True, talk=False)  # a reply playing on the Mac: he pressed anyway
    t, box = drain_in_thread(m, timeout=0.5, quiet=120, quiet_timeout=900, at_cap="gap", commit="abc1234", reason="r")
    time.sleep(0.3)
    t0 = time.monotonic()
    r = c.post("/api/deploy/release", json={"client": "phone"}, headers=paired(c, "Casey's iPhone"))
    assert r.status_code == 200 and r.json()["released"] is True and r.json()["by"] == "device:Casey's iPhone", r.json()
    t.join(5)
    assert not t.is_alive() and time.monotonic() - t0 < 2.5, "released at once, not after 120 s"
    out = box["out"]
    assert "deferred" not in out and out["released"]["by"] == "device:Casey's iPhone", out
    assert out["released"]["after_recording_ms"] == 0
    got = events(q)
    assert got[-1]["waiting"] is False and got[-1]["outcome"] == "released" and got[-1]["released"] == {"by": "device:Casey's iPhone"}
    assert m.draining  # the normal finish: sends held, pages told it restarts
    m.undrain()


def test_a_press_while_he_records_goes_when_the_recording_ends(client):
    c, m = client
    m.note_activity("phone", True, voice=True, talk=True)
    t, box = drain_in_thread(m, timeout=0.5, quiet=120, quiet_timeout=900, commit="abc1234", reason="r")
    assert c.post("/api/deploy/release", json={}, headers=paired(c)).json()["recording"] is True
    time.sleep(0.8)
    assert t.is_alive(), "never under an open recording"
    assert not m.draining
    m.note_activity("phone", False, voice=False, talk=False)
    t.join(5)
    out = box["out"]
    assert "deferred" not in out and out["released"]["after_recording_ms"] >= 700, out
    m.undrain()


def test_only_a_paired_device_or_an_agent_may_release(client):
    from app import paneprompts
    c, m = client
    m.note_activity("phone", True)
    t, _box = drain_in_thread(m, timeout=0.3, quiet=60, quiet_timeout=30, commit="abc1234", reason="r")
    for hdr in ({}, {"Authorization": "Device not-a-token"}, {"Authorization": "Agent wrong-key"}):
        r = c.post("/api/deploy/release", json={"by": "agent:x"}, headers=hdr)
        assert r.status_code == 401, (hdr, r.status_code)
    assert m.deploy_wait and not m._deploy_release, "nothing released"
    key = paneprompts.agent_key()
    r = c.post("/api/deploy/release", json={}, headers={"Authorization": f"Agent {key}"})
    assert r.status_code == 400  # an agent says who it is
    r = c.post("/api/deploy/release", json={"by": "agent:operator", "why": "update now"},
               headers={"Authorization": f"Agent {key}"})
    assert r.status_code == 200 and r.json()["by"] == "agent:operator", r.json()
    m.note_activity("phone", False)
    t.join(10)
    m.undrain()
