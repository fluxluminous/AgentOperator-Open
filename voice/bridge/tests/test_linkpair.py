"""Connect an iPhone by QR code from the Mac's own pages (app/linkpair.py).

Every test runs against a temp AO_LINK_HOME and a stub ao-link, never the live sidecar. The
last test runs the real ao-link binary (AO_LINK_TEST_BIN, or a build in this checkout) against a
temp home with a fake status.json, so no network and no sidecar is started."""

import hashlib
import json
import logging
import os
import stat
import sys
import tempfile
import time
from pathlib import Path
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import linkpair

SECRET = "STUBSECRETSTUBSECRETSTUBSECRET22"
DEV_A = "a" * 64
DEV_B = "b" * 64

STUB = r'''
import json, os, sys, time
home = os.environ["AO_LINK_HOME"]
args = sys.argv[1:]
open(os.path.join(home, "calls.log"), "a").write(" ".join(args[:1]) + "\n")
if os.environ.get("STUB_FAIL"):
    print("ao-link: the link sidecar is not running here", file=sys.stderr); sys.exit(1)
if args[0] == "pair":
    exp = int(time.time()) + 300
    json.dump({"secret_sha256": "x", "expires": exp, "failures": 0}, open(os.path.join(home, "pairing.json"), "w"))
    pf = args[args.index("--payload-file") + 1]
    fd = os.open(pf, os.O_WRONLY | os.O_CREAT, 0o600)
    os.write(fd, ("agentoperator://pair?v=1&id=" + "c" * 64 + "&s=%s&exp=%d&n=Test%%20Mac" % (os.environ["STUB_SECRET"], exp)).encode())
    os.close(fd)
    print("Pairing window open for 300 s.")
elif args[0] == "revoke":
    p = os.path.join(home, "devices.json")
    d = json.load(open(p))
    d["devices"] = [x for x in d["devices"] if x["id"] != args[1]]
    json.dump(d, open(p, "w"))
'''


@pytest.fixture
def home(tmp_path, monkeypatch):
    h = tmp_path / "linkhome"
    h.mkdir(mode=0o700)
    stub = tmp_path / "ao-link"
    stub.write_text(f"#!{sys.executable}\n{STUB}")
    stub.chmod(0o755)
    monkeypatch.setenv("AO_LINK_HOME", str(h))
    monkeypatch.setenv("AO_LINK_BIN", str(stub))
    monkeypatch.setenv("STUB_SECRET", SECRET)
    monkeypatch.delenv("STUB_FAIL", raising=False)
    (h / "status.json").write_text(json.dumps({"id": "c" * 64, "relay": None, "pid": os.getpid(),
                                               "started": 0, "bridge": "127.0.0.1:8010"}))
    tmpdir = tmp_path / "tmp"
    tmpdir.mkdir()
    monkeypatch.setattr(tempfile, "tempdir", str(tmpdir))
    return h


def add_device(h: Path, id_: str, name: str):
    p = h / "devices.json"
    d = json.loads(p.read_text()) if p.exists() else {"devices": []}
    d["devices"].append({"id": id_, "name": name, "paired_at": int(time.time())})
    p.write_text(json.dumps(d))


def make_client(peer="127.0.0.1", base="http://127.0.0.1:8010"):
    app = FastAPI()
    app.include_router(linkpair.router)
    return TestClient(app, base_url=base, client=(peer, 50000))


def calls(h: Path) -> list[str]:
    p = h / "calls.log"
    return p.read_text().split() if p.exists() else []


ROUTES = [("post", "/api/link/pair"), ("get", "/api/link/pair/status"), ("delete", "/api/link/pair"),
          ("get", "/api/link/devices"), ("delete", f"/api/link/devices/{DEV_A}")]

REFUSED_HEADERS = [
    {"X-AO-Link-Device": "d" * 64},                          # came through the link sidecar
    {"x-ao-link-anything": "1"},
    {"X-Forwarded-For": "127.0.0.1"},                         # any proxy in front
    {"X-Forwarded-Host": "127.0.0.1"},
    {"X-Real-IP": "127.0.0.1"},
    {"Forwarded": "for=127.0.0.1"},
    {"Tailscale-User-Login": "someone@example.com"},          # tailscale serve
    {"Tailscale-Headers-Info": "x"},
    {"Host": "evil.example"},                                 # DNS rebinding
    {"Host": "redmac.tail1234.ts.net"},
    {"Host": "127.0.0.1.evil.example:8010"},
    {"Origin": "https://evil.example"},                       # another web page (CSRF)
    {"Origin": "null"},
    {"Origin": "http://127.0.0.1.evil.example"},
]


@pytest.mark.parametrize("hdrs", REFUSED_HEADERS, ids=lambda h: "|".join(f"{k}={v}" for k, v in h.items()))
@pytest.mark.parametrize("method,path", ROUTES)
def test_refused_unless_owner_at_this_mac(home, method, path, hdrs):
    add_device(home, DEV_A, "Phone A")
    r = getattr(make_client(), method)(path, headers=hdrs)
    assert r.status_code == 403
    assert "code" not in r.text and SECRET not in r.text
    assert calls(home) == []                       # ao-link never ran
    assert not (home / "pairing.json").exists()    # no window opened
    assert json.loads((home / "devices.json").read_text())["devices"]  # nothing removed


@pytest.mark.parametrize("method,path", ROUTES)
@pytest.mark.parametrize("peer", ["100.64.0.5", "192.168.1.20", "testclient"])
def test_refused_when_peer_not_loopback(home, method, path, peer):
    add_device(home, DEV_A, "Phone A")
    r = getattr(make_client(peer=peer), method)(path)
    assert r.status_code == 403
    assert calls(home) == []


@pytest.mark.parametrize("peer,base,origin", [
    ("127.0.0.1", "http://127.0.0.1:8010", None),
    ("127.0.0.1", "http://127.0.0.1:8010", "http://127.0.0.1:8878"),  # the dashboard
    ("127.0.0.1", "http://localhost:8010", "http://localhost:8010"),  # the web app itself
    ("::1", "http://[::1]:8010", "http://[::1]:8878"),
])
def test_owner_at_the_mac_is_allowed(home, peer, base, origin):
    r = make_client(peer=peer, base=base).get("/api/link/devices", headers={"Origin": origin} if origin else {})
    assert r.status_code == 200
    assert r.json() == {"ready": True, "devices": []}


def test_pair_gives_the_code_once_and_never_logs_it(home, caplog):
    caplog.set_level(logging.DEBUG)
    c = make_client()
    r = c.post("/api/link/pair", headers={"Origin": "http://127.0.0.1:8878"})
    assert r.status_code == 200
    body = r.json()
    assert body["code"].startswith("agentoperator://pair?") and f"s={SECRET}" in body["code"]
    assert 290 <= body["seconds"] <= 300
    assert r.headers["cache-control"] == "no-store"
    assert SECRET not in caplog.text and "agentoperator://" not in caplog.text
    assert os.listdir(tempfile.gettempdir()) == []   # the 0600 code file and its folder are gone
    assert c.get("/api/link/pair/status").json()["state"] == "waiting"


def test_status_follows_the_window(home, monkeypatch):
    c = make_client()
    assert c.get("/api/link/pair/status").json() == {"state": "idle"}
    add_device(home, DEV_A, "Old Phone")
    c.post("/api/link/pair")
    s = c.get("/api/link/pair/status").json()
    assert s["state"] == "waiting" and s["seconds"] > 0
    add_device(home, DEV_B, "Casey's iPhone")
    s = c.get("/api/link/pair/status").json()
    assert s == {"state": "paired", "device": {"id": DEV_B, "name": "Casey's iPhone"}}
    assert c.get("/api/link/pair/status").headers["cache-control"] == "no-store"


def test_status_expired_and_closed(home, monkeypatch):
    c = make_client()
    c.post("/api/link/pair")
    monkeypatch.setattr(linkpair, "CLOSED_GRACE", 0.0)
    (home / "pairing.json").unlink()           # too many wrong codes: ao-link closes the window
    assert c.get("/api/link/pair/status").json()["state"] == "closed"
    c.post("/api/link/pair")
    w = c.app.state.link_pair
    w.expires = int(time.time()) - 1
    assert c.get("/api/link/pair/status").json()["state"] == "expired"


def test_a_window_opened_elsewhere_closes_ours(home, monkeypatch):
    c = make_client()
    c.post("/api/link/pair")
    monkeypatch.setattr(linkpair, "CLOSED_GRACE", 0.0)
    p = json.loads((home / "pairing.json").read_text())
    p["expires"] += 7                          # `ao-link pair` run in Terminal: new secret
    (home / "pairing.json").write_text(json.dumps(p))
    assert c.get("/api/link/pair/status").json()["state"] == "closed"


def test_cancel_closes_only_our_window(home):
    c = make_client()
    c.post("/api/link/pair")
    assert (home / "pairing.json").exists()
    assert c.delete("/api/link/pair").json() == {"ok": True}
    assert not (home / "pairing.json").exists()
    assert c.get("/api/link/pair/status").json() == {"state": "idle"}
    (home / "pairing.json").write_text(json.dumps({"secret_sha256": "x", "expires": 1, "failures": 0}))
    c.delete("/api/link/pair")
    assert (home / "pairing.json").exists()    # not ours: left alone


def test_not_ready_without_sidecar_or_tool(home, monkeypatch):
    c = make_client()
    (home / "status.json").write_text(json.dumps({"id": "c" * 64, "pid": 999999, "relay": None}))
    assert c.post("/api/link/pair").status_code == 503
    assert c.get("/api/link/devices").json()["ready"] is False
    assert calls(home) == []
    monkeypatch.setenv("AO_LINK_BIN", str(home / "missing"))
    (home / "status.json").write_text(json.dumps({"id": "c" * 64, "pid": os.getpid()}))
    assert c.post("/api/link/pair").json() == {"error": "not_ready"}


def test_pair_failure_is_not_ready(home, monkeypatch):
    monkeypatch.setenv("STUB_FAIL", "1")
    r = make_client().post("/api/link/pair")
    assert r.status_code == 503 and r.json() == {"error": "not_ready"}


def test_devices_and_remove(home):
    add_device(home, DEV_A, "Phone A")
    add_device(home, DEV_B, "Phone B")
    c = make_client()
    names = [d["name"] for d in c.get("/api/link/devices").json()["devices"]]
    assert names == ["Phone A", "Phone B"]
    assert c.delete("/api/link/devices/Phone%20A").status_code == 400   # full ids only, no names
    assert c.delete("/api/link/devices/" + "a" * 16).status_code == 400  # no prefixes
    assert c.delete("/api/link/devices/" + "e" * 64).status_code == 404
    assert calls(home) == []
    r = c.delete(f"/api/link/devices/{DEV_A}", headers={"Origin": "http://127.0.0.1:8878"})
    assert r.status_code == 200
    assert [d["id"] for d in r.json()["devices"]] == [DEV_B]
    assert calls(home) == ["revoke"]


def test_wired_into_the_bridge():
    from app.main import app
    paths = app.openapi()["paths"]  # FastAPI 0.16x keeps included routers lazily, not in app.routes
    for method, path in [("post", "/api/link/pair"), ("get", "/api/link/pair/status"), ("delete", "/api/link/pair"),
                         ("get", "/api/link/devices"), ("delete", "/api/link/devices/{device_id}")]:
        assert method in paths.get(path, {}), (method, path)


def _real_bin():
    env = os.environ.get("AO_LINK_TEST_BIN")
    if env:
        return Path(env)
    link = Path(__file__).resolve().parents[2] / "link" / "target"
    for p in (link / "debug" / "ao-link", link / "release" / "ao-link"):
        if p.is_file():
            return p
    return None


@pytest.mark.skipif(_real_bin() is None, reason="no ao-link build here (set AO_LINK_TEST_BIN)")
def test_real_ao_link_against_a_temp_home(tmp_path, monkeypatch):
    """The real tool: the code it writes is what the page gets, the sidecar's pairing.json
    holds only the secret's hash (0600), and revoke removes a device by full id."""
    import subprocess
    h = tmp_path / "linkhome"
    monkeypatch.setenv("AO_LINK_HOME", str(h))
    monkeypatch.setenv("AO_LINK_BIN", str(_real_bin()))
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    mac_id = subprocess.run([str(_real_bin()), "id"], env={**os.environ}, capture_output=True, text=True,
                            timeout=30, check=True).stdout.strip()
    (h / "status.json").write_text(json.dumps({"id": mac_id, "relay": None, "relay_custom": False,
                                               "pid": os.getpid(), "started": 0, "bridge": "127.0.0.1:8010"}))
    c = make_client()
    r = c.post("/api/link/pair", headers={"Origin": "http://127.0.0.1:8878"})
    assert r.status_code == 200, r.text
    code = r.json()["code"]
    q = parse_qs(urlsplit(code).query)
    assert q["id"] == [mac_id] and q["v"] == ["1"]
    pending = json.loads((h / "pairing.json").read_text())
    assert pending["secret_sha256"] == hashlib.sha256(q["s"][0].encode()).hexdigest()
    assert pending["expires"] == int(q["exp"][0]) == r.json()["expires"]
    assert stat.S_IMODE((h / "pairing.json").stat().st_mode) == 0o600
    assert [p.name for p in tmp_path.iterdir() if p.name.startswith("ao-link-pair-")] == []
    assert c.get("/api/link/pair/status").json()["state"] == "waiting"
    add_device(h, DEV_A, "Test Phone")
    assert c.get("/api/link/pair/status").json()["state"] == "paired"
    assert c.delete(f"/api/link/devices/{DEV_A}").json() == {"ok": True, "devices": []}
    assert c.delete("/api/link/pair").json() == {"ok": True}
    assert not (h / "pairing.json").exists()


def test_link_bin_prefers_the_installed_helper_then_a_local_build(tmp_path, monkeypatch):
    """voice/link/install.sh puts the helper at ~/.agentoperator/bin/ao-link; a Mac without it
    keeps using a local cargo build in this checkout, as before."""
    monkeypatch.delenv("AO_LINK_BIN", raising=False)
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: tmp_path))
    built = tmp_path / "voice" / "link" / "target" / "release" / "ao-link"
    monkeypatch.setattr(linkpair, "BRIDGE_DIR", tmp_path / "voice" / "bridge")
    assert linkpair.link_bin() is None
    built.parent.mkdir(parents=True)
    built.write_text("#!/bin/sh\n")
    built.chmod(0o755)
    assert linkpair.link_bin() == built
    inst = tmp_path / ".agentoperator" / "bin" / "ao-link"
    inst.parent.mkdir(parents=True)
    inst.write_text("#!/bin/sh\n")
    inst.chmod(0o755)
    assert linkpair.link_bin() == inst
