"""The per-Mac updater against a temp git remote: fast-forward, dirty tree refused, failed
health check rolls back and holds that commit, the status file, redmac's voice rules."""
import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import updater  # noqa: E402


def git(cwd, *args):
    return subprocess.run(["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True).stdout.strip()


def commit(repo, name, text, msg):
    p = Path(repo) / name
    p.parent.mkdir(parents=True, exist_ok=True)
    p.write_text(text)
    git(repo, "add", name)
    git(repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", msg)
    git(repo, "push", "-q", "origin", "HEAD:main")
    return git(repo, "rev-parse", "HEAD")


@pytest.fixture
def env(tmp_path, monkeypatch):
    origin, dev, mac = tmp_path / "origin.git", tmp_path / "dev", tmp_path / "mac"
    subprocess.run(["git", "init", "-q", "--bare", "-b", "main", str(origin)], check=True)
    subprocess.run(["git", "clone", "-q", str(origin), str(dev)], check=True, capture_output=True)
    git(dev, "checkout", "-q", "-b", "main")
    first = commit(dev, "fleet/fleet.py", "v1\n", "first")
    subprocess.run(["git", "clone", "-q", str(origin), str(mac)], check=True)
    state = tmp_path / "state"
    for k, v in {"FLEET_STATE": state, "CONFIG": state / "updater.json", "STATUS": state / "update-status.json",
                 "LOG": state / "update-log.jsonl", "LOCK": state / "updater.lock",
                 "STATUS_LOCK": state / "update-status.lock"}.items():
        monkeypatch.setattr(updater, k, v)
    cfg = dict(updater.load_config(), repo=str(mac), services=[], dashboard_url="", mcp_python="")
    return {"dev": dev, "mac": mac, "cfg": cfg, "first": first, "state": state}


def head(repo):
    return git(repo, "rev-parse", "HEAD")


def test_up_to_date_is_recorded(env):
    st = updater.cycle(env["cfg"])
    assert st["ok"] and st["state"] == "current" and st["commit"] == env["first"][:7]
    saved = json.loads(updater.STATUS.read_text())
    assert saved["machine"] == updater.machine() and saved["checked_at"]


def test_fast_forward_and_status(env):
    new = commit(env["dev"], "docs/a.md", "x\n", "docs line")
    st = updater.cycle(env["cfg"])
    assert head(env["mac"]) == new
    assert st["ok"] and st["state"] == "updated" and st["commit"] == new[:7] and st["subject"] == "docs line"
    assert st["updated_at"] and "updated from" in st["message"]
    log = [json.loads(x) for x in updater.LOG.read_text().splitlines()]
    assert log[-1]["event"] == "updated" and log[-1]["to"] == new[:7]


def test_dirty_tree_is_refused_and_left_alone(env):
    (env["mac"] / "fleet" / "fleet.py").write_text("his edit\n")
    commit(env["dev"], "docs/a.md", "x\n", "docs line")
    st = updater.cycle(env["cfg"])
    assert head(env["mac"]) == env["first"]
    assert not st["ok"] and st["state"] == "refused" and "changed locally" in st["message"]
    assert (env["mac"] / "fleet" / "fleet.py").read_text() == "his edit\n"


def test_local_commits_are_refused(env):
    git(env["mac"], "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "local")
    commit(env["dev"], "docs/a.md", "x\n", "docs line")
    st = updater.cycle(env["cfg"])
    assert st["state"] == "refused" and "not on main" in st["message"]


def test_health_probes_this_macs_root_not_the_fleet_wide_data(env, monkeypatch):
    # /data waits on every other Mac over ssh; an unreachable one made it slower than the
    # probe timeout, so every update and every rollback "did not answer" (2026-11-17)
    assert updater.dashboard_probe_url("http://127.0.0.1:8878/data") == "http://127.0.0.1:8878/"
    assert updater.dashboard_probe_url("http://127.0.0.1:8878/") == "http://127.0.0.1:8878/"
    asked = []
    monkeypatch.setattr(updater, "http_ok", lambda url, timeout=3: asked.append(url) or url.endswith(":8878/"))
    cfg = dict(env["cfg"], dashboard_url="http://127.0.0.1:8878/data", health_timeout=1)
    assert updater.health(cfg, str(env["mac"])) == ""
    assert asked == ["http://127.0.0.1:8878/"]


def test_failed_health_rolls_back_and_holds_the_commit(env):
    bad = commit(env["dev"], "fleet/a.py", "x\n", "bad one")
    cfg = dict(env["cfg"], dashboard_url="http://127.0.0.1:9/none", health_timeout=1)
    st = updater.cycle(cfg)
    assert head(env["mac"]) == env["first"]
    assert not st["ok"] and st["state"] == "rolled_back" and st["failed_commit"] == bad
    assert "dashboard did not answer" in st["message"] and "rolled back to" in st["message"]
    # held: the next cycle does not try the same commit again
    st = updater.cycle(env["cfg"])
    assert head(env["mac"]) == env["first"] and st["state"] == "rolled_back"
    # a newer commit on main is tried normally
    good = commit(env["dev"], "fleet/b.py", "y\n", "fix")
    st = updater.cycle(env["cfg"])
    assert head(env["mac"]) == good and st["ok"] and st["failed_commit"] == ""


def test_only_non_fleet_changes_skip_the_restart(env, monkeypatch):
    # graymac restarted its dashboard for every voice/ push (189 runs, 2026-11-21)
    restarted = []
    monkeypatch.setattr(updater, "restart", lambda services: restarted.append(services) or [])
    cfg = dict(env["cfg"], services=["dash"])
    new = commit(env["dev"], "voice/a.js", "x\n", "voice only")
    st = updater.cycle(cfg)
    assert head(env["mac"]) == new and st["ok"] and "not restarted" in st["message"] and restarted == []
    new = commit(env["dev"], "fleet/fleet.py", "v2\n", "fleet change")
    st = updater.cycle(cfg)
    assert head(env["mac"]) == new and st["ok"] and restarted == [["dash"]]


def test_rehearsal_rolls_back_without_holding(env):
    new = commit(env["dev"], "docs/a.md", "x\n", "docs line")
    st = updater.cycle(env["cfg"], fail_health=True)
    assert head(env["mac"]) == env["first"] and st["state"] == "rolled_back"
    assert "simulated failure" in st["message"] and st["failed_commit"] == ""
    st = updater.cycle(env["cfg"])
    assert head(env["mac"]) == new and st["state"] == "updated"


def test_voice_mode_waits_for_the_release_folder(env, monkeypatch):
    commit(env["dev"], "voice/web/a.js", "1\n", "page change")
    monkeypatch.setattr(updater, "http_json", lambda url, timeout=3: {"bridge": "ok", "web_release": False})
    st = updater.cycle(dict(env["cfg"], mode="voice"))
    assert head(env["mac"]) == env["first"] and st["state"] == "refused" and "release folder" in st["message"]
    monkeypatch.setattr(updater, "http_json", lambda url, timeout=3: {})  # bridge down: wait, never pull
    st = updater.cycle(dict(env["cfg"], mode="voice"))
    assert head(env["mac"]) == env["first"] and "not answering" in st["note"]


def test_voice_mode_starts_a_deploy_only_when_voice_changed(env, monkeypatch):
    started = []

    class FakePopen:
        def __init__(self, argv, **kw):
            started.append(argv)
            self.pid = 999999

    monkeypatch.setattr(updater, "_spawn", FakePopen)
    monkeypatch.setattr(updater, "http_json", lambda url, timeout=3: {"bridge": "ok", "web_release": True})
    cfg = dict(env["cfg"], mode="voice")
    st = updater.cycle(cfg)  # first run adopts the current commit as deployed
    assert st["voice"]["state"] == "deployed" and not started
    commit(env["dev"], "fleet/x.py", "1\n", "fleet only")
    st = updater.cycle(cfg)
    assert st["state"] == "updated" and not started and st["voice"]["state"] == "deployed"
    new = commit(env["dev"], "voice/web/a.js", "1\n", "page change")
    st = updater.cycle(cfg)
    assert started and started[0][-2:] == ["voice-deploy", new]
    assert st["voice"]["state"] == "deploying"
    assert "--skip-tests" not in " ".join(started[0])


REPO = Path(__file__).resolve().parents[2]


def test_bridge_fleet_paths_cover_what_the_bridge_holds():
    """Dec 9, 2026: a fix in fleet/paneprompt.py alone was recorded as deployed while the running
    bridge kept the old code. The fleet modules the bridge loads in its own process (and what
    those load) are read from its source; fleet.py runs as a fresh subprocess, so it is left out."""
    got = set(updater.bridge_fleet_paths(REPO))
    for name in ("paneprompt", "panesend", "menuscreens", "permsummary", "explain", "loopfeed",
                 "loops", "attention", "asks", "whenparse", "namebook", "keychain"):
        assert f"fleet/{name}.py" in got, name
    assert "fleet/fleet.py" not in got


def test_every_bridge_load_of_a_fleet_file_is_seen():
    """Fails when the bridge starts loading a fleet module in a way bridge_fleet_paths cannot
    see: every bridge file that loads a fleet file by path names at least one module it found."""
    got = {Path(p).stem for p in updater.bridge_fleet_paths(REPO)}
    for f in sorted((REPO / "voice" / "bridge" / "app").rglob("*.py")):
        src = f.read_text()
        from_source = re.search(r'parents\[\d\]\s*/\s*"fleet"|FLEET_SRC|_FLEET\b', src)
        loads_fleet = ("spec_from_file_location" in src and from_source) or "attention._load(" in src
        if not loads_fleet:
            continue
        named = set(updater._PY_LIT.findall(src)) | set(updater._LOAD_CALL.findall(src))
        assert named & got, f"{f.name} loads a fleet module the updater does not watch"


def test_a_fleet_module_the_bridge_holds_starts_a_voice_deploy(env, monkeypatch):
    started = []

    class FakePopen:
        def __init__(self, argv, **kw):
            started.append(argv)
            self.pid = 999999

    monkeypatch.setattr(updater, "_spawn", FakePopen)
    monkeypatch.setattr(updater, "http_json", lambda url, timeout=3: {"bridge": "ok", "web_release": True})
    commit(env["dev"], "fleet/panesend.py", "v1\n", "panesend")
    commit(env["dev"], "voice/bridge/app/panesend.py",
           'SRC = ROOT / "fleet" / "panesend.py"\n', "bridge loads panesend")
    cfg = dict(env["cfg"], mode="voice")
    updater.cycle(cfg)  # pulls both, adopts the commit as the deployed baseline
    assert not started
    commit(env["dev"], "fleet/fleet.py", "v2\n", "fleet.py only: a fresh subprocess, no deploy")
    st = updater.cycle(cfg)
    assert not started and st["voice"]["state"] == "deployed"
    new = commit(env["dev"], "fleet/panesend.py", "v2\n", "panesend fix")
    st = updater.cycle(cfg)
    assert started and started[0][-2:] == ["voice-deploy", new] and st["voice"]["state"] == "deploying"


def test_a_failed_deploy_names_the_failed_test():
    err = "warning: something\nFAILED: web/tests/needsyou.test.mjs (exit 1)\nnot ok 3 - card\nlast line\n"
    assert updater.failure_line("", err) == "FAILED: web/tests/needsyou.test.mjs (exit 1)"
    out = "....F\nFAILED tests/test_places.py::test_x - AssertionError\n1 failed, 4 passed\n"
    assert updater.failure_line(out, "").startswith("FAILED tests/test_places.py::test_x")
    assert updater.failure_line("a\nb\n", "c\nd\n") == "d"
    # deploy.sh's line when its test time limit stopped a hung run is what the status shows
    err = "FAILED: bridge tests ran over the 1200s limit (a hang); see bridge/logs/deploy-tests.log\n"
    assert updater.failure_line("....\n", err).startswith("FAILED: bridge tests ran over the 1200s limit")


def test_a_deploy_running_past_any_normal_time_is_marked_stuck(env):
    """Dec 9, 2026: a deploy's pytest sat idle for 49 min while the status kept saying "tests,
    then the next gap with no recording". Past the longest a deploy can take it says stuck."""
    import os
    from datetime import datetime
    at = "2026-12-01T12:20:26-07:00"
    start = datetime.fromisoformat(at).timestamp()
    v = {"state": "deploying", "pid": os.getpid(), "commit": "aa82a98", "at": at,
         "message": "tests, then the next gap with no recording"}
    updater.update_status(voice=v)
    assert updater.flag_stuck_deploy(v, now=start + 60 * 60) is None  # within the normal time
    st = updater.flag_stuck_deploy(v, now=start + 80 * 60)
    assert st["voice"]["state"] == "deploying" and st["voice"]["stuck"] is True
    assert st["voice"]["message"].startswith("stuck: deploying for 80 min")
    assert f"pid {os.getpid()}" in st["voice"]["message"]
    assert json.loads(updater.STATUS.read_text())["voice"]["stuck"] is True
    events = [json.loads(ln) for ln in updater.LOG.read_text().splitlines()]
    assert [e["state"] for e in events if e.get("event") == "voice_deploy"] == ["stuck"]
    assert updater.flag_stuck_deploy(st["voice"], now=start + 80 * 60) is None  # nothing new to write
    # The cycle path: a live deploy still is not started twice, but its status is flagged.
    updater.update_status(voice=v)
    st = updater.maybe_voice_deploy(env["cfg"], None, "x")
    assert st["voice"]["stuck"] is True and st["voice"]["pid"] == os.getpid()


def test_deploy_stuck_limit_covers_the_longest_deploy():
    """The stuck mark must never hit a deploy that is only slow: the tests at most deploy.sh's
    TEST_LIMIT, then its drain curl's own max time (QUIET_CAP + 1800 + 90 s), then the restart."""
    text = (REPO / "voice" / "scripts" / "deploy.sh").read_text()
    test_limit = int(re.search(r'TEST_LIMIT="\$\{AO_DEPLOY_TEST_LIMIT:-(\d+)\}"', text).group(1))
    cap = int(re.search(r"^QUIET_CAP=(\d+)", text, re.M).group(1))
    assert "--max-time $((QUIET_CAP + 1800 + 90))" in text
    assert test_limit + 180 + cap + 1800 + 90 + 60 < updater.DEPLOY_STUCK_S
