import json

from app.health import HealthTracker

IP, UA = "1.1.1.1", "iPhone"
NOW = 1_800_000_000.0
REG = {"ip": IP, "ua": UA, "shellBuild": 5, "webVersion": "abc", "connected": True, "lastSeen": NOW}


def ev(dt, name, **kw):
    return {"t": int((NOW + dt) * 1000), "ev": name, **kw}


def run(events, tmp_path=None, now=NOW + 1):
    h = HealthTracker(tmp_path)
    h.feed(IP, UA, events, NOW)
    return h, h.compute([REG], 5, now)[0]


def test_ok():
    _, c = run([ev(-30, "ws-open"), ev(-20, "handsfree-on"), ev(-10, "native-capture-stats", fps=30, drops=0)])
    assert c["status"] == "ok" and c["mic"]["state"] == "on" and c["upToDate"] is True
    assert c["lastCaptureStats"]["fps"] == 30


def test_morning_outage_failing(tmp_path):
    h, c = run([ev(-60, "ws-open"), ev(-50, "handsfree-start-retry", err="stale start"),
                ev(-40, "handsfree-failed", err="microphone start timed out"),
                ev(-30, "handsfree-failed", err="microphone start timed out")], tmp_path)
    assert c["status"] == "failing" and "microphone start timed out" in c["reason"]
    assert c["mic"]["state"] == "failed"
    assert len(c["errors15m"]) == 3
    assert "-> failing" in (tmp_path / "health-transitions.log").read_text()
    assert json.loads((tmp_path / "health.json").read_text())["clients"][0]["status"] == "failing"


def test_one_failure_degraded_and_recovery():
    _, c = run([ev(-40, "handsfree-failed", err="x")])
    assert c["status"] == "degraded"
    _, c = run([ev(-40, "handsfree-failed", err="x"), ev(-30, "handsfree-failed", err="x"),
                ev(-10, "mic-auto-recovered")])
    assert c["status"] == "ok" and c["mic"]["state"] == "on"


def test_drops_and_restarts_degraded():
    _, c = run([ev(-10, "native-capture-stats", fps=20, drops=3)])
    assert c["status"] == "degraded"
    _, c = run([ev(-i, "native-engine-restart") for i in range(1, 8)])
    assert c["status"] == "degraded" and c["nativeEngineRestarts15m"] == 7


def test_no_connection_failing_and_window():
    _, c = run([ev(-100, "ws-open"), ev(-90, "ws-closed")])
    assert c["status"] == "failing" and "no connection" in c["reason"]
    _, c = run([ev(-100, "ws-open"), ev(-90, "ws-closed"), ev(-85, "visibility", state="hidden")])
    assert c["status"] == "ok"
    _, c = run([ev(-2000, "handsfree-failed", err="x")])
    assert c["status"] == "ok" and c["errors15m"] == []


def test_mode_and_endpoint(monkeypatch):
    _, c = run([ev(-10, "standby-off", to="hold")])
    assert c["voiceMode"] == "hold"
    from fastapi.testclient import TestClient
    from app import main
    with TestClient(main.app) as cl:
        d = cl.get("/api/admin/health").json()
    assert d["bridge"]["ok"] and "clients" in d


def test_ws_closed_codes_counted():
    _, c = run([ev(-50, "ws-open"), ev(-45, "ws-closed", code=1006), ev(-40, "ws-open"),
                ev(-35, "ws-closed", code=1006), ev(-30, "ws-closed", code=1001), ev(-20, "ws-open")])
    assert c["wsClosedCodes15m"] == {"1006": 2, "1001": 1}
    assert c["wsReconnects15m"] == 2 and c["status"] == "ok"


def test_more_than_five_reconnects_degraded():
    five = [ev(-100 + i, "ws-open") for i in range(6)]  # 5 reconnects
    _, c = run(five + [ev(-10, "handsfree-on")])
    assert c["status"] == "ok"
    six = [ev(-100 + i, "ws-open") for i in range(7)]  # 6 reconnects
    _, c = run(six + [ev(-10, "handsfree-on")])
    assert c["status"] == "degraded" and "6 ws reconnects" in c["reason"]


def test_crash_report_degrades_and_is_summarized():
    rep = ev(-20, "crash-report-prev", gapMs=95000, hiddenAtDeath=True, prevVersion="abc",
             events=[{"ev": "send"}, {"ev": "playback-end"}, {"ev": "visibility"}],
             lifecycle=[{"state": "hidden"}])
    _, c = run([ev(-30, "ws-open"), ev(-10, "handsfree-on"), rep, ev(-5, "app-lifecycle", state="visible", awayMs=7000, source="web")])
    assert c["status"] == "degraded" and "crash report" in c["reason"]
    assert c["crashReports15m"] == 1
    k = c["lastCrashReport"]
    assert k["gapMs"] == 95000 and k["hiddenAtDeath"] is True and k["lastEvents"] == ["send", "playback-end", "visibility"]
    assert k["lifecycle"] == ["hidden"]
    assert c["lifecycle"]["state"] == "visible" and c["lifecycle"]["awayMs"] == 7000


def test_native_process_termination_counts_as_crash():
    _, c = run([ev(-10, "webkit-process-terminated", native=True), ev(-5, "handsfree-on")])
    assert c["status"] == "degraded" and c["crashReports15m"] == 1
    assert c["lastCrashReport"]["kind"] == "webkit-process-terminated"
