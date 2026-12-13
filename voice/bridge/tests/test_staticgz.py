"""staticgz: the page's own text files are gzipped once per version; nothing else changes."""

import gzip

from fastapi import FastAPI
from fastapi.responses import JSONResponse
from fastapi.staticfiles import StaticFiles
from fastapi.testclient import TestClient

from app import staticgz

BIG = ("export const x = " + "'abcdefghij'.repeat(1);\n" * 400)


def _client(tmp_path, mw=None):
    (tmp_path / "app.js").write_text(BIG)
    (tmp_path / "tiny.js").write_text("export {};\n")
    (tmp_path / "pic.png").write_bytes(b"\x89PNG" + b"0" * 5000)
    app = FastAPI()

    @app.get("/api/big")
    async def big():
        return JSONResponse({"x": BIG})

    app.mount("/", StaticFiles(directory=str(tmp_path)), name="web")
    app.add_middleware(staticgz.StaticGzip)
    return TestClient(app)


def test_js_is_gzipped_and_same_after_decode(tmp_path):
    c = _client(tmp_path)
    r = c.get("/app.js", headers={"Accept-Encoding": "gzip"})
    assert r.status_code == 200
    assert r.headers["content-encoding"] == "gzip"
    assert "Accept-Encoding" in r.headers["vary"]
    assert r.text == BIG  # the client decodes it
    assert int(r.headers["content-length"]) < len(BIG) / 4
    assert r.headers.get("etag")


def test_cached_once_per_version(tmp_path, monkeypatch):
    c = _client(tmp_path)
    calls = []
    real = gzip.compress
    monkeypatch.setattr(staticgz.gzip, "compress", lambda *a, **k: calls.append(1) or real(*a, **k))
    for _ in range(3):
        assert c.get("/app.js", headers={"Accept-Encoding": "gzip"}).text == BIG
    assert len(calls) == 1


def test_untouched(tmp_path):
    c = _client(tmp_path)
    plain = c.get("/app.js", headers={"Accept-Encoding": "identity"})
    assert "content-encoding" not in plain.headers and plain.text == BIG
    assert "content-encoding" not in c.get("/tiny.js", headers={"Accept-Encoding": "gzip"}).headers
    assert "content-encoding" not in c.get("/pic.png", headers={"Accept-Encoding": "gzip"}).headers
    assert "content-encoding" not in c.get("/api/big", headers={"Accept-Encoding": "gzip"}).headers


def test_revalidation_still_304(tmp_path):
    c = _client(tmp_path)
    etag = c.get("/app.js", headers={"Accept-Encoding": "gzip"}).headers["etag"]
    r = c.get("/app.js", headers={"Accept-Encoding": "gzip", "If-None-Match": etag})
    assert r.status_code == 304


def test_cache_is_bounded():
    g = staticgz.StaticGzip(None, cache_bytes=10)
    g._put(("a", b"1"), b"12345")
    g._put(("b", b"1"), b"12345")
    g._put(("c", b"1"), b"12345")
    assert g.size <= 10 and ("a", b"1") not in g.cache
