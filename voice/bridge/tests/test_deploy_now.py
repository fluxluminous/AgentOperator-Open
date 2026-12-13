"""scripts/deploy.sh --now against a fake bridge (2026-12-06): a --now deploy drained while
the owner's hands-free mic was open (it counts as recording), held his sends ("Not sent yet: the
Mac is updating") for a minute, then deferred. Now --now asks the bridge whether a page is
recording first, waits at most NOW_WAIT without holding anything, and refuses at once when a
page still records; the drain is never called then. Nothing here restarts anything: the
fake drain always answers "deferred", so the script stops before launchctl."""
import json
import os
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "deploy.sh"


@pytest.fixture()
def fake(tmp_path):
    # A deploy.sh without these overrides would drain the REAL bridge on :8010 (it happened
    # once while this test was written, 2026-12-06 2:55 AM): never run one.
    text = SCRIPT.read_text()
    if any(k not in text for k in ("AO_DEPLOY_BASE", "AO_DEPLOY_LAUNCHCTL", "AO_DEPLOY_RELEASE", "AO_DEPLOY_LOCK")):
        pytest.fail("deploy.sh lacks AO_DEPLOY_BASE / LAUNCHCTL / RELEASE / LOCK: refusing to run it")
    state ={"recording": True, "calls": [], "stop_after": None, "t0": time.monotonic()}

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, body):
            data = json.dumps(body, separators=(",", ":")).encode()  # as FastAPI answers
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            state["calls"].append(("GET", self.path.split("?")[0]))
            if state["stop_after"] is not None and time.monotonic() - state["t0"] > state["stop_after"]:
                state["recording"] = False
            self._send({"recording": state["recording"], "clients": ["phone"] if state["recording"] else [],
                        "quiet_for_s": 0})

        def do_POST(self):
            state["calls"].append(("POST", self.path.split("?")[0]))
            self._send({"deferred": True, "still_recording": [], "still_busy": ["x"]})

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    log = tmp_path / "deploys.log"
    # Never the real launchctl: a fake that only notes the call (a restart would be a bug).
    bin_ = tmp_path / "bin"
    bin_.mkdir()
    kicked = tmp_path / "launchctl.calls"
    fake_lc = bin_ / "launchctl"
    fake_lc.write_text(f'#!/bin/bash\necho "$*" >> {kicked}\nexit 0\n')
    fake_lc.chmod(0o755)

    def run(*args, now_wait="2"):
        state["t0"] = time.monotonic()
        env = dict(os.environ, AO_DEPLOY_BASE=f"http://127.0.0.1:{srv.server_address[1]}",
                   AO_DEPLOY_LOG=str(log), AO_DEPLOY_NOW_WAIT=now_wait, TMPDIR=str(tmp_path),
                   AO_DEPLOY_LOCK=str(tmp_path / "deploy.lock"), AO_DEPLOY_RELEASE=str(tmp_path / "release"),
                   AO_DEPLOY_LAUNCHCTL=str(fake_lc), PATH=f"{bin_}:{os.environ.get('PATH', '')}")
        t0 = time.monotonic()
        r = subprocess.run(["/bin/bash", str(SCRIPT), "--skip-tests", *args, "test deploy"],
                           capture_output=True, text=True, env=env, timeout=60)
        return r, time.monotonic() - t0
    state["run"], state["log"] = run, log
    yield state
    srv.shutdown()
    assert not kicked.exists(), "deploy.sh tried to restart the bridge in a test"


def test_now_under_an_open_mic_refuses_without_draining(fake):
    r, took = fake["run"]("--now")
    assert r.returncode == 3, r.stderr
    assert "not deployed: the owner's mic is open or a reply is playing (waited 2s)" in r.stderr
    assert "No send was held" in r.stderr
    assert ("POST", "/api/admin/drain") not in fake["calls"]  # never drained: nothing held
    assert took < 10
    assert "REFUSED --now" in fake["log"].read_text()


def test_now_goes_on_once_the_mic_closes_within_the_wait(fake):
    fake["stop_after"] = 1.2
    r, _ = fake["run"]("--now", now_wait="5")
    assert ("POST", "/api/admin/drain") in fake["calls"], r.stderr
    assert r.returncode == 3 and "deferred" in r.stderr  # the fake drain defers: no restart here
    assert "--now: waited" in fake["log"].read_text()


def test_now_with_nobody_recording_drains_at_once(fake):
    fake["recording"] = False
    r, _ = fake["run"]("--now")
    assert fake["calls"][:2] == [("GET", "/api/admin/activity"), ("POST", "/api/admin/drain")]
    assert "waited" not in fake["log"].read_text()
