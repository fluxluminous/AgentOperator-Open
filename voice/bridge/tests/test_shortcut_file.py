"""The Action button Shortcut file route (/shortcuts/<name>.shortcut)."""

import pytest
from fastapi.testclient import TestClient

from app import main


def test_shortcut_served_and_names_checked(tmp_path, monkeypatch):
    (tmp_path / "AgentOperatorTalk.shortcut").write_bytes(b"AEA1test")
    (tmp_path / "secret.txt").write_text("no")
    monkeypatch.setattr(main, "SHORTCUTS_DIR", tmp_path)
    c = TestClient(main.app)
    r = c.get("/shortcuts/AgentOperatorTalk.shortcut")
    assert r.status_code == 200 and r.content == b"AEA1test"
    assert r.headers["content-type"] == "application/octet-stream"
    assert "AgentOperatorTalk.shortcut" in r.headers.get("content-disposition", "")
    assert c.get("/shortcuts/secret.txt").status_code == 404
    assert c.get("/shortcuts/Missing.shortcut").status_code == 404
    assert c.get("/shortcuts/..%2Fsecret.shortcut").status_code == 404


def test_committed_shortcut_is_signed():
    p = main.BRIDGE_DIR.parent / "ios" / "shortcuts" / "AgentOperatorTalk.shortcut"
    if not p.exists():  # a tree without the signed file (each owner signs their own: make_shortcut.py)
        pytest.skip("no signed shortcut in this tree")
    assert p.read_bytes()[:4] == b"AEA1"  # Apple Encrypted Archive: what `shortcuts sign` writes
