"""The token audit page route, read only (tokenpage.py, V-157: "Where the usage went")."""

import pytest
from fastapi.testclient import TestClient

from app import main, tokenpage


@pytest.fixture
def rel(tmp_path, monkeypatch):
    folder = tmp_path / ".agent" / "reliability"
    folder.mkdir(parents=True)
    monkeypatch.setenv("AO_DATA_REPO", str(tmp_path))
    return folder


@pytest.fixture
def c():
    return TestClient(main.app)


def _page(folder, day, body=None):
    (folder / f"{day}-tokens.html").write_text(body or f"<!DOCTYPE html><title>{day}</title><p>page {day}</p>")


def _no_store_and_sandboxed(r):
    assert r.headers["cache-control"] == "no-store"
    csp = r.headers["content-security-policy"]
    assert "sandbox allow-scripts" in csp and "default-src 'none'" in csp and "allow-same-origin" not in csp
    assert r.headers["x-content-type-options"] == "nosniff"


def test_newest_page_served(rel, c):
    for d in ("2026-12-06", "2026-12-08", "2026-12-07"):
        _page(rel, d)
    (rel / "2026-12-09-audit.md").write_text("not a page")
    (rel / "2026-12-31-tokens.json").write_text("{}")  # a dump, not a page
    r = c.get("/api/reports/tokens")
    assert r.status_code == 200 and "page 2026-12-08" in r.text
    assert r.headers["content-type"].startswith("text/html")
    _no_store_and_sandboxed(r)
    j = c.get("/api/reports/tokens/newest")
    assert j.status_code == 200 and j.json() == {"day": "2026-12-08"}
    assert j.headers["cache-control"] == "no-store"
    # behind the page's version prefix too (the app's base href)
    assert "page 2026-12-08" in c.get("/v/abcdef1234/api/reports/tokens").text


def test_explicit_day_served(rel, c):
    _page(rel, "2026-12-07")
    _page(rel, "2026-12-08")
    r = c.get("/api/reports/tokens/2026-12-07")
    assert r.status_code == 200 and "page 2026-12-07" in r.text
    _no_store_and_sandboxed(r)
    missing = c.get("/api/reports/tokens/2026-12-01")
    assert missing.status_code == 404 and "No usage page for 2026-12-01." in missing.text
    assert missing.headers["cache-control"] == "no-store"


@pytest.mark.parametrize("bad", ["2026-12-8", "20261208", "2026-13-01", "2026-02-30", "..", "..%2F..%2Fsecret",
                                 "2026-12-08-tokens", "2026-12-08.html", "%2e%2e", "x" * 300, "2026-12-08%00"])
def test_bad_day_rejected(rel, c, bad):
    _page(rel, "2026-12-08")
    (rel.parent / "secret-tokens.html").write_text("secret")
    assert c.get("/api/reports/tokens/2026-12-08").status_code == 200  # the route is there
    r = c.get(f"/api/reports/tokens/{bad}")
    assert r.status_code == 404, (bad, r.status_code)
    assert "secret" not in r.text and "page 2026-12-08" not in r.text


def test_no_listing_of_the_folder(rel, c):
    _page(rel, "2026-12-08")
    for p in ("/api/reports/tokens/", "/api/reports/", "/api/reports/tokens/2026-12-08/x"):
        r = c.get(p)
        assert "2026-12-08-tokens.html" not in r.text, p


def test_scoped_client_refused_exactly_like_other_private_pages(rel, c):
    _page(rel, "2026-12-08")
    h = {"Authorization": "Client sometoken"}
    other = c.get("/api/uploads/sess-1/x.png", headers=h)  # an existing private file route
    assert other.status_code == 403
    for p in ("/api/reports/tokens", "/api/reports/tokens/2026-12-08", "/api/reports/tokens/newest",
              "/v/abcdef1234/api/reports/tokens"):
        assert c.get(p).status_code == 200, p  # the app itself (tailnet or link, no Client header) reaches it
        r = c.get(p, headers=h)
        assert r.status_code == other.status_code and r.json() == other.json() == {
            "detail": "this app may not use this route", "code": "out_of_scope"}, p
        assert "page 2026-12-08" not in r.text


def test_no_page_gives_the_plain_message(rel, c):
    r = c.get("/api/reports/tokens")
    assert r.status_code == 200
    assert "No usage page yet. The daily audit makes one each morning." in r.text
    assert "<script" not in r.text
    _no_store_and_sandboxed(r)
    assert c.get("/api/reports/tokens/newest").json() == {"day": None}


def test_no_folder_at_all(tmp_path, monkeypatch, c):
    monkeypatch.setenv("AO_DATA_REPO", str(tmp_path / "nowhere"))
    assert c.get("/api/reports/tokens/newest").json() == {"day": None}
    assert "No usage page yet." in c.get("/api/reports/tokens").text


def test_default_folder_is_the_checkouts_reliability(monkeypatch):
    monkeypatch.delenv("AO_DATA_REPO", raising=False)
    assert tokenpage.reliability_dir() == main.BRIDGE_DIR.parents[1] / ".agent" / "reliability"
