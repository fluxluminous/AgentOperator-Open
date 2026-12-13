"""A Mac with no published phone build answers 404 for /native/latest.json, never 500 (Dec 12)."""

from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles
from fastapi.testclient import TestClient

from app import main


def _client(path):
    app = FastAPI()
    app.mount("/native", StaticFiles(directory=str(path), check_dir=False), name="native")
    return TestClient(app, raise_server_exceptions=False)


def test_missing_folder_is_created_and_answers_404(tmp_path):
    missing = tmp_path / "ios" / "ota"
    assert main.native_dir_ready(missing) == missing
    assert missing.is_dir()
    assert _client(missing).get("/native/latest.json").status_code == 404


def test_published_build_is_served(tmp_path):
    (tmp_path / "latest.json").write_text('{"build": 1}')
    main.native_dir_ready(tmp_path)
    r = _client(tmp_path).get("/native/latest.json")
    assert r.status_code == 200 and r.json() == {"build": 1}
