"""Extensions on the bridge (extensions.py): discovery by the fleet's rule, register(api) all or
nothing, routes, settings and aliases, said-wrappers, GET /api/extensions and the page files at
/x/<name>/ (never outside the extension's web/ folder), and the page version that includes them.
Every extension here is a temporary one; the repository's own are never loaded by these tests."""
import json
import textwrap

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import extensions as X
from app import settings as S


GOOD = textwrap.dedent('''
    from fastapi import APIRouter
    r = APIRouter()

    @r.get("/api/demo-ping")
    async def ping():
        return {"pong": True}

    def register(api):
        api.router(r)
        api.setting("demoMode", {"scope": "global", "type": "enum", "values": ["a", "b"], "default": "a",
                                 "label": "A demo setting"})
        api.setting_alias("oldDemo", "demoMode", {"x": "b"})
        api.wrapper("errand")
        api.file_alias("demo-new.json", "demo-old.json", env="DEMO_OLD_CONFIG")
        L = api.module("listround")

        async def read(rd, cfg):
            return {"ok": True, "items": [{"feed": "errands", "id": "e1", "line": "Post office?"}]}

        async def answer(request, b, cfg):
            if b.decision != "done":
                return L.refuse("bad-answer", b)
            return {"ok": await L.send(request, cfg, f"[errand {b.id}] done"), "sent": True}
        api.list_feed("errands", {"kind": "errand", "read": read, "answer": answer,
                                  "defaults": {"agent": "DemoBot"}, "label": "errand-round", "batch": 4,
                                  "loop_fields": {"kind": "errand-loop"}})
''')

BAD = textwrap.dedent('''
    def register(api):
        api.wrapper("chore")       # registered first, then the error: nothing of it may stay
        api.setting("badKey", {"scope": "global"})
''')


@pytest.fixture
def ext(tmp_path, monkeypatch):
    """A repository of our own with two extensions: demo (good, with a page module) and broken."""
    root = tmp_path / "repo" / "extensions"
    (root / "demo" / "web" / "sub").mkdir(parents=True)
    (root / "demo" / "bridge_ext.py").write_text(GOOD)
    (root / "demo" / "web" / "index.js").write_text("export function register(api) {}\n")
    (root / "demo" / "web" / "sub" / "more.js").write_text("export const x = 1;\n")
    (root / "demo" / "web" / ".hidden.js").write_text("secret\n")
    (root / "demo" / "secret.txt").write_text("outside web\n")
    (root / "broken").mkdir()
    (root / "broken" / "bridge_ext.py").write_text(BAD)
    (root / "_off").mkdir()
    (root / "_off" / "bridge_ext.py").write_text("raise SystemExit")
    seam = X._seam()
    monkeypatch.setattr(seam, "REPO", tmp_path / "repo")
    monkeypatch.setenv("AO_EXTENSIONS", "on")
    monkeypatch.delenv("AO_EXTENSIONS_PATH", raising=False)
    reg = X.load(fresh=True)
    yield reg
    monkeypatch.undo()
    X.load(fresh=True)


def test_good_one_loads_broken_one_adds_nothing(ext):
    assert ext.loaded == ["demo"]
    assert [e["extension"] for e in ext.errors] == ["broken"]
    assert "chore" not in X.wrappers() and X.wrappers() == ["errand"]
    assert "badKey" not in S.SCHEMA


def test_settings_and_aliases_apply_and_are_taken_back(ext, tmp_path):
    assert S.SCHEMA["demoMode"]["default"] == "a"
    st = S.SettingsStore(tmp_path / "settings.json")
    p = tmp_path / "settings.json"
    p.write_text(json.dumps({"global": {"oldDemo": {"value": "x", "updated": 1, "by": "t"}}}))
    assert st.value("demoMode") == "b"  # stored under the old name, read as the new one with its value
    out = st.put("global", {"oldDemo": "a"}, "t")  # a write to the old name goes to the new one
    assert out["changed"] == ["demoMode"] and st.value("demoMode") == "a"


def test_without_extensions_nothing_is_added(monkeypatch):
    monkeypatch.setenv("AO_EXTENSIONS", "off")
    reg = X.load(fresh=True)
    try:
        assert reg.loaded == [] and reg.errors == [] and X.summary() == {"loaded": [], "errors": [], "web": []}
        assert "demoMode" not in S.SCHEMA and S.ALIASES == {}
    finally:
        monkeypatch.undo()
        X.load(fresh=True)


def test_file_alias(ext, tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    d.mkdir()
    assert X.file_path("demo-new.json", d) == d / "demo-new.json"  # neither: the new name
    (d / "demo-old.json").write_text("{}")
    assert X.file_path("demo-new.json", d) == d / "demo-old.json"  # only the old one: read it
    (d / "demo-new.json").write_text("{}")
    assert X.file_path("demo-new.json", d) == d / "demo-new.json"  # the new one wins
    monkeypatch.setenv("DEMO_OLD_CONFIG", str(tmp_path / "elsewhere.json"))
    assert X.file_path("demo-new.json", d) == tmp_path / "elsewhere.json"
    monkeypatch.setenv("DEMO_NEW_CONFIG", str(tmp_path / "first.json"))
    assert X.file_path("demo-new.json", d, env="DEMO_NEW_CONFIG") == tmp_path / "first.json"


def test_routes_list_and_page_files(ext):
    app = FastAPI()
    app.include_router(X.router)
    for r in X.routers():
        app.include_router(r)
    c = TestClient(app)
    assert c.get("/api/demo-ping").json() == {"pong": True}
    j = c.get("/api/extensions").json()
    assert j["loaded"] == ["demo"] and j["web"] == ["/x/demo/index.js"]
    assert j["errors"][0]["extension"] == "broken" and "SettingError" not in j["errors"][0]["error"]
    r = c.get("/x/demo/index.js")
    assert r.status_code == 200 and "register" in r.text and r.headers["content-type"].startswith("text/javascript")
    assert c.get("/x/demo/sub/more.js").status_code == 200
    for bad in ("/x/demo/../secret.txt", "/x/demo/%2e%2e/secret.txt", "/x/demo/.hidden.js", "/x/demo/",
                "/x/broken/index.js", "/x/nope/index.js", "/x/demo/sub/../../secret.txt"):
        assert c.get(bad).status_code == 404, bad


def test_a_list_feed_joins_the_list_round(ext, tmp_path, monkeypatch):
    from app import listround as R
    from app import loopfeed as L
    monkeypatch.setenv("FLEETVOICE_FLEET_DIR", str(tmp_path))
    assert R.names() == ("todos", "errands") and R.kinds() == ("to-do", "errand")
    assert S.SCHEMA["listRound"]["values"] == ["off", "todos", "errands", "all"]
    sent = []

    async def send(cfg, text):
        sent.append((cfg["agent"], text, cfg["label"]))
        return True

    async def loops():
        return {"all": [{"ref": "a@m/L-1", "id": "L-1", "agent": "a", "machine": "m", "why": "errand",
                         "say": "Pick up the parcel?", "sig": "x"}], "items": [], "at": 0}
    app = FastAPI()
    app.include_router(R.router)
    app.state.listround_send = send
    app.state.loopfeed = L.Feed(runner=loops, store=L.AnswerStore(tmp_path / "a.json"))
    monkeypatch.setattr(R, "mode", lambda request: "errands")
    c = TestClient(app)
    j = c.get("/api/listround").json()
    assert j["feeds"] == ["todos", "errands"] and j["todos"] is None and j["mode"] == "errands"
    e = j["errands"]
    assert e["kind"] == "errand" and e["agent"] == "DemoBot"
    assert [i["id"] for i in e["items"]] == ["e1", "loop:a@m/L-1"]
    assert e["items"][1]["kind"] == "errand-loop" and "batch" not in e  # a fixed batch: never the count
    r = c.post("/api/listround/answer", json={"feed": "errands", "id": "e1", "decision": "done"})
    assert r.json() == {"ok": True, "sent": True}
    assert sent == [("DemoBot", "[errand e1] done", "errand-round")]
    r = c.post("/api/listround/answer", json={"feed": "errands", "id": "e1", "decision": "x"})
    assert r.status_code == 409 and r.json()["why"] == "bad-answer"
    r = c.post("/api/listround/answer", json={"feed": "todos", "id": "t", "decision": "done"})
    assert r.json()["why"] == "off"


def test_a_said_wrapper_is_a_presented_kind(ext):
    from app import presented as P
    assert "errand" in P.kinds() and P.said_kinds() == ("todo", "errand")
    item = {"kind": "errand", "id": "e1", "text": "x", "at": 1}
    assert P.wrap(item, "which one?", 2) == "[errand e1] said: which one?"
    assert P.is_tagged("[errand e1] said: hi") and not P.is_tagged("[chore e1] said: hi")


def test_page_files_are_in_the_version(ext):
    files = [rel for rel, _ in X.web_files()]
    assert files == ["x/demo/index.js", "x/demo/sub/more.js"]


def test_the_released_page_serves_the_staged_copy(ext, tmp_path, monkeypatch):
    # The deploy stages extension page files beside the released page (deploy.sh stage_page): served
    # from there, so a bare pull never changes the phone's page; with no staged copy, the checkout's.
    rel = tmp_path / "release" / "web"
    rel.mkdir(parents=True)
    monkeypatch.setenv("FLEETVOICE_WEB_DIR", str(rel))
    assert dict(X.web_roots())["demo"] == ext.web["demo"]
    (rel / "x" / "demo").mkdir(parents=True)
    (rel / "x" / "demo" / "index.js").write_text("export function register(api) { /* staged */ }\n")
    assert dict(X.web_roots())["demo"] == rel / "x" / "demo"
    assert [r for r, _ in X.web_files()] == ["x/demo/index.js"]
    app = FastAPI()
    app.include_router(X.router)
    assert "staged" in TestClient(app).get("/x/demo/index.js").text
