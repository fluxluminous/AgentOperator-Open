"""scripts/deploy.sh fails closed (Lightning round analysis, Dec 7, 2026, recommendation 7).

Dec 6, 11:25 PM: two deploys waited at once (the fleet updater's and an agent's: the lock lived
under $TMPDIR, which differs between launchd and an agent's shell). Both drains returned in the
same gap (bridge.err.log 23:25:23.739 and .742), so every page was told the Mac was restarting
("Updating, one moment.") and his sends were held; then both raced on bridge/release/web.new (an
rsync error; "rm: bridge/release/web.new: Directory not empty"), set -e stopped both scripts,
nothing was restarted or shipped, the drain was never undone (his messages reached the agents
up to 90 s late) and deploys.log had no line for either failure.

Now: one lock for every caller; the page is staged before the drain (a copy that fails stops
the deploy before anything is announced); a failure after the drain undoes it, never restarts
the bridge and writes one FAILED line. Run against a fake bridge, a fake launchctl and a stub
rsync on PATH in a scratch release folder: nothing here drains, restarts or deploys anything real.
"""
import json
import os
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[2] / "scripts" / "deploy.sh"


@pytest.fixture()
def fake(tmp_path):
    text = SCRIPT.read_text()
    if any(k not in text for k in ("AO_DEPLOY_BASE", "AO_DEPLOY_LAUNCHCTL", "AO_DEPLOY_RELEASE", "AO_DEPLOY_LOCK")):
        pytest.fail("deploy.sh lacks a test override (BASE, LAUNCHCTL, RELEASE, LOCK): refusing to run it")
    calls = []

    class H(BaseHTTPRequestHandler):
        def log_message(self, *a):
            pass

        def _send(self, body):
            data = json.dumps(body, separators=(",", ":")).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_GET(self):
            path = self.path.split("?")[0]
            calls.append(("GET", path))
            if path == "/api/health":
                return self._send({"bridge": "ok", "voice_service": True})
            self._send({"recording": False, "clients": [], "quiet_for_s": 999})

        def do_POST(self):
            path = self.path.split("?")[0]
            calls.append(("POST", path))
            if path == "/api/admin/drain":  # drained at once: pages told "restarting"
                return self._send({"waited_s": 0.0, "quiet_wait_s": 0.0, "still_busy": [], "still_recording": [],
                                   "ignored_stuck": [], "released_while_recording": 0})
            self._send({"ok": True})

    srv = ThreadingHTTPServer(("127.0.0.1", 0), H)
    threading.Thread(target=srv.serve_forever, daemon=True).start()
    bin_ = tmp_path / "bin"
    bin_.mkdir()
    kicked = tmp_path / "launchctl.calls"
    lc = bin_ / "launchctl"
    lc.write_text(f'#!/bin/bash\necho "$*" >> {kicked}\nexit 0\n')
    lc.chmod(0o755)
    # The copy step, stubbed: call n (1 = the stage before the drain, 2 = the refresh after it)
    # fails when listed in RSYNC_FAIL; otherwise it makes the destination with a marker, so the
    # swap can be checked without copying the real page.
    count = tmp_path / "rsync.count"
    rs = bin_ / "rsync"
    rs.write_text(
        "#!/bin/bash\n"
        f'n=$(( $(cat {count} 2>/dev/null || echo 0) + 1 )); echo $n > {count}\n'
        'for f in $RSYNC_FAIL; do [[ "$f" == "$n" ]] && { echo "rsync: write failed (stub)" >&2; exit 23; }; done\n'
        'dest="${@: -1}"; mkdir -p "$dest" && echo new > "$dest/marker"\n')
    rs.chmod(0o755)
    release = tmp_path / "release"
    (release / "web").mkdir(parents=True)
    (release / "web" / "marker").write_text("old\n")
    log = tmp_path / "deploys.log"
    lock = tmp_path / "deploy.lock"

    def run(*args, fail="", tmpdir=None, test_cmd=None, test_limit=None):
        env = dict(os.environ, AO_DEPLOY_BASE=f"http://127.0.0.1:{srv.server_address[1]}",
                   AO_DEPLOY_LOG=str(log), AO_DEPLOY_LAUNCHCTL=str(lc), AO_DEPLOY_RELEASE=str(release),
                   AO_DEPLOY_LOCK=str(lock), TMPDIR=str(tmpdir or tmp_path), RSYNC_FAIL=fail,
                   PATH=f"{bin_}:{os.environ.get('PATH', '')}")
        skip = ["--skip-tests"]
        if test_cmd:  # run the test step, with a fake test command instead of the real suite
            skip = []
            env.update(AO_DEPLOY_TEST_CMD=test_cmd, AO_DEPLOY_TEST_PY=sys.executable,
                       AO_DEPLOY_TEST_LIMIT=str(test_limit or 60), AO_DEPLOY_TEST_LOG=str(tmp_path / "tests.log"))
        return subprocess.run(["/bin/bash", str(SCRIPT), *skip, "--now", *args, "test deploy"],
                              capture_output=True, text=True, env=env, timeout=60)

    yield dict(run=run, calls=calls, log=log, kicked=kicked, release=release, lock=lock, tmp=tmp_path, bin=bin_)
    srv.shutdown()


def served(f):
    return (f["release"] / "web" / "marker").read_text().strip()


def test_copy_failing_before_the_drain_announces_nothing(fake):
    r = fake["run"](fail="1")
    assert r.returncode == 1, r.stderr
    assert ("POST", "/api/admin/drain") not in fake["calls"]  # no "Updating", no send held
    assert not fake["kicked"].exists()  # never restarted
    text = fake["log"].read_text()
    assert "FAILED: the page copy failed before the drain; nothing announced, bridge not restarted" in text
    assert "rsync: write failed (stub)" in text
    assert "deployed:" not in text and "deploy waiting" not in text
    assert served(fake) == "old"


def test_copy_failing_after_the_drain_undoes_it_and_never_restarts(fake):
    r = fake["run"](fail="2")
    assert r.returncode == 1, r.stderr
    posts = [p for m, p in fake["calls"] if m == "POST"]
    assert posts == ["/api/admin/drain", "/api/admin/undrain"]  # his sends released at once
    assert not fake["kicked"].exists()
    text = fake["log"].read_text()
    assert "FAILED: stopped after the drain (exit 1, the page copy failed: rsync: write failed (stub))" in text
    assert "drain undone, bridge not restarted, nothing shipped" in text
    assert "deployed:" not in text
    assert served(fake) == "old"  # the old page is still the one served


def test_a_good_deploy_still_ships_and_restarts_once(fake):
    r = fake["run"]()
    assert r.returncode == 0, r.stderr
    assert fake["kicked"].read_text().split()[:2] == ["kickstart", "-k"]
    assert ("POST", "/api/admin/undrain") not in fake["calls"]
    assert "deployed: test deploy" in fake["log"].read_text()
    assert served(fake) == "new"
    assert not (fake["release"] / "web.new").exists() and not (fake["release"] / "web.old").exists()


def test_the_lock_is_shared_whatever_tmpdir_says(fake):
    # Another caller (the updater, another shell with its own $TMPDIR) holds the lock: coalesced.
    fake["lock"].mkdir()
    other = fake["tmp"] / "elsewhere"
    other.mkdir()
    r = fake["run"](tmpdir=other)
    assert r.returncode == 0 and "coalesced" in fake["log"].read_text()
    assert fake["calls"] == [] and not fake["kicked"].exists()
    # And the default no longer depends on $TMPDIR.
    line = next(x for x in SCRIPT.read_text().splitlines() if x.startswith("LOCK="))
    assert "TMPDIR" not in line


def test_a_hung_test_run_is_stopped_at_the_limit_and_fails_closed(fake):
    """Dec 9, 2026: the deploy's pytest sat idle for 49 min (0% CPU) until it was killed by hand,
    and every later deploy waited behind it. Now the test step has a hard limit: past it the
    whole run is stopped, children included (one left holding the output pipe would keep the
    updater waiting), the deploy fails closed and deploys.log says why."""
    hang = fake["bin"] / "hang-tests"
    marker = fake["tmp"] / "child.pid"
    hang.write_text("#!/bin/bash\necho 'collected 3 items'\n"
                    f"sleep 300 & echo $! > {marker}\n"  # a child holding stdout, as a stray test child would
                    "sleep 300\n")
    hang.chmod(0o755)
    t0 = time.monotonic()
    r = fake["run"](test_cmd=str(hang), test_limit=2)
    took = time.monotonic() - t0
    assert r.returncode == 124, (r.stdout, r.stderr)
    assert took < 30, took  # stopped at the limit (plus the grace), never the full sleep
    assert "FAILED: bridge tests ran over the 2s limit" in r.stderr
    text = fake["log"].read_text()
    assert "FAILED: the bridge tests ran over 2s and were stopped (a test hung)" in text
    assert "collected 3 items" in (fake["tmp"] / "tests.log").read_text()  # the output is kept
    assert fake["calls"] == [] and not fake["kicked"].exists()  # nothing drained, nothing restarted
    child = int(marker.read_text())
    with pytest.raises(ProcessLookupError):
        os.kill(child, 0)  # the stray child is gone too
    assert not fake["lock"].exists()


def test_a_failing_test_run_still_stops_the_deploy_with_its_code(fake):
    bad = fake["bin"] / "bad-tests"
    bad.write_text("#!/bin/bash\necho 'FAILED tests/test_x.py::test_y - AssertionError'\nexit 1\n")
    bad.chmod(0o755)
    r = fake["run"](test_cmd=str(bad))
    assert r.returncode == 1
    assert "FAILED tests/test_x.py::test_y" in r.stdout
    assert "ran over" not in fake["log"].read_text() if fake["log"].exists() else True
    assert fake["calls"] == [] and not fake["kicked"].exists()
