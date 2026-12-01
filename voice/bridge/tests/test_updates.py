"""Auto-update status per Mac (fleet/updater.py) for the app, and the page's release folder."""

import json
from pathlib import Path

from app import remote as remote_mod


def test_parse_update_status_trims_and_tolerates_junk():
    raw = {"machine": "workmac", "commit": "abc1234", "ok": True, "state": "updated", "updated_at": "t",
           "failed_commit": "x" * 40, "voice": {"state": "deployed", "commit": "abc1234", "pid": 5, "commit_full": "y"}}
    got = remote_mod.parse_update_status(json.dumps(raw))
    assert got["commit"] == "abc1234" and got["ok"] is True and "failed_commit" not in got
    assert got["voice"] == {"state": "deployed", "commit": "abc1234", "at": None, "message": None}
    assert remote_mod.parse_update_status("") == {}
    assert remote_mod.parse_update_status("{not json") == {}
    assert remote_mod.parse_update_status("[1]") == {}


def test_local_status_reads_the_home_file(tmp_path):
    f = tmp_path / remote_mod.UPDATE_STATUS
    f.parent.mkdir(parents=True)
    f.write_text(json.dumps({"commit": "1234567", "ok": False, "state": "refused", "message": "not updated"}))
    assert remote_mod.local_update_status(tmp_path)["state"] == "refused"
    assert remote_mod.local_update_status(tmp_path / "none") == {}


def test_pick_web_dir(tmp_path):
    from app.main import pick_web_dir
    bridge = tmp_path / "voice" / "bridge"
    bridge.mkdir(parents=True)
    assert pick_web_dir({}, bridge) == tmp_path / "voice" / "web"  # no release yet: the checkout
    rel = bridge / "release" / "web"
    rel.mkdir(parents=True)
    assert pick_web_dir({}, bridge) == tmp_path / "voice" / "web"  # an empty folder is not a release
    (rel / "index.html").write_text("<html>")
    assert pick_web_dir({}, bridge) == rel
    assert pick_web_dir({"FLEETVOICE_WEB_DIR": "/x"}, bridge) == Path("/x")


def test_updates_endpoint_one_entry_per_machine(monkeypatch):
    from fastapi.testclient import TestClient
    from app import main

    class M:
        machine = "studiomac"
        config_dir = Path("/nonexistent")
        remote_cache: dict = {}

        @staticmethod
        def hosts_loader():
            return {"workmac": "workmac@workmac", "kitchenmac": "kitchenmac"}

    async def fake_remote(target, timeout=8):
        if target == "kitchenmac":
            return {"unreachable": True}
        return {"commit": "bbbbbbb", "ok": True, "state": "current"}

    monkeypatch.setattr(main, "mgr", lambda request: M)
    monkeypatch.setattr(remote_mod, "remote_update_status", fake_remote)
    monkeypatch.setattr(remote_mod, "local_update_status", lambda: {"commit": "aaaaaaa", "ok": True, "state": "updated"})
    main._updates_cache.update(at=0.0, data=None)
    d = TestClient(main.app).get("/api/fleet/updates").json()
    main._updates_cache.update(at=0.0, data=None)
    assert d["local"] == "studiomac"
    by = {m["machine"]: m for m in d["machines"]}
    assert list(by) == ["studiomac", "kitchenmac", "workmac"]
    assert by["studiomac"]["commit"] == "aaaaaaa" and by["workmac"]["state"] == "current"
    assert by["kitchenmac"]["unreachable"] is True and by["kitchenmac"]["display"] == "kitchenmac"
