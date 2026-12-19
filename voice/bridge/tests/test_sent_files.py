"""Files an agent sends on purpose (images.py sent_call / sent_group, relay.py Follower._sent):
Claude Code's SendUserFile, the fleet's publish_file and `fleet.py publish`, shown where they were
sent with the caption, live and in history, served only by token and only within the rules.

Fixture records are made up here."""

import asyncio
import json
import os

import pytest
from fastapi.testclient import TestClient

from app import images, main, scoped, uploads
from app.sessions import SessionManager
from app.voices import VoiceStore

from test_images import a, png, tool, tr, u, write_jsonl
from test_relay import FakeTmux, _a, _u, collect, make_mgr

SID = "sent-sess-1"
OTHER = "sent-sess-2"


@pytest.fixture(autouse=True)
def _sandbox(tmp_path, monkeypatch):
    """Own home, cache, uploads and temp root, fresh registry."""
    monkeypatch.setattr(images, "CACHE_DIR", tmp_path / "cache")
    monkeypatch.setattr(uploads, "UPLOAD_ROOT", tmp_path / "home" / "uploads")
    monkeypatch.setattr(images, "TEMP_ROOTS", (str(tmp_path / "faketmp"),))
    monkeypatch.setattr(images, "REGISTRY", images.Registry())
    monkeypatch.setenv("HOME", str(tmp_path / "home"))
    for d in ("faketmp", "home/proj", "home/.agentoperator/for-casey/Bot/drafts", "home/other/media", "outside"):
        (tmp_path / d).mkdir(parents=True)


@pytest.fixture
def home(tmp_path):
    return tmp_path / "home"


def send(tid, files, **kw):
    return tool(tid, "SendUserFile", {"files": files, **kw})


def ctx(home):
    return images.ctx_local(SID, str(home / "proj"))


# ---------- detection ----------------------------------------------------------------------
def test_sent_call_reads_each_way_to_send_and_ignores_unknown_fields():
    c = images.sent_call(send("t1", ["/a/b.png", "/a/c.pdf"], caption=" Look ", status="normal",
                              display="render", someday_field={"x": 1}))
    assert c == {"files": ["/a/b.png", "/a/c.pdf"], "caption": "Look", "draft": False, "via": "send", "id": "t1"}
    assert images.sent_call(send("t2", "/a/one.png"))["files"] == ["/a/one.png"]  # a lone string
    p = images.sent_call(tool("t3", "mcp__fleet__publish_file", {"path": "x/m.png", "title": "Mockup", "draft": True}))
    assert p["files"] == ["x/m.png"] and p["caption"] == "Mockup" and p["draft"] and p["via"] == "publish"
    b = images.sent_call(tool("t4", "Bash", {"command": "python3 ~/code/AgentOperator/fleet/fleet.py publish "
                                                       "'/tmp/a b.png' 'The plan' 'desc' --draft"}))
    assert b["files"] == ["/tmp/a b.png"] and b["caption"] == "The plan" and b["draft"]
    # not a send: other tools, URLs, junk input
    assert images.sent_call(tool("t5", "Write", {"file_path": "/a/b.png"})) is None
    assert images.sent_call(send("t6", ["https://example.com/x.png", "", 5, "a\nb"])) is None
    assert images.sent_call(tool("t7", "SendUserFile", "not a dict")) is None
    assert images.sent_call(tool("t8", "Bash", {"command": "echo fleet publish"})) is None


def test_collector_keeps_sends_apart_and_never_twice():
    c = images.TurnImages()
    c.feed(a("m1", [{"type": "text", "text": "Made /p/x.png for you."}], "T1"))
    c.feed(a("m1", [send("t1", ["/p/x.png"], caption="X")], "T2"))
    c.feed(tr("t1", "1 file delivered to user.\n  /p/x.png -> file_uuid: abc", "T3"))
    c.feed(a("m2", [tool("t2", "Write", {"file_path": "/p/y.png"})], "T4"))
    got = c.take_sent()
    assert [(g["id"], g["files"], g["caption"], g["ts"], g["mid"]) for g in got] == [("t1", ["/p/x.png"], "X", "T2", "m1")]
    assert c.take_sent() == []
    assert [r["raw"] for r in c.pop()] == ["/p/y.png"]  # the sent one is not in the turn's strip


# ---------- registration and serving rules -------------------------------------------------
def test_sent_group_rows_and_what_is_left_out(tmp_path, home):
    pub = home / ".agentoperator/for-casey/Bot/drafts/mock.png"
    pub.write_bytes(png())
    (home / "other/media/clip.pdf").write_bytes(b"%PDF-1.4 x")
    (home / "proj/notes.svg").write_text("<svg onload=alert(1)>")
    (tmp_path / "outside/far.png").write_bytes(png())
    (home / ".ssh").mkdir()
    (home / ".ssh/id_ed25519").write_text("KEY")
    (home / "proj/.env").write_text("TOKEN=1")
    (home / "proj/api_key.txt").write_text("k")
    (home / "proj/escape.png").symlink_to(tmp_path / "outside/far.png")
    (home / "uploads").mkdir()
    (home / "uploads/his.png").write_bytes(png())
    call = {"id": "t1", "caption": "Here", "files": [str(pub), "~/other/media/clip.pdf", "notes.svg",
                                                    str(tmp_path / "outside/far.png"), "~/.ssh/id_ed25519",
                                                    ".env", "api_key.txt", "escape.png", "missing.png",
                                                    str(home / "uploads/his.png"), str(pub)]}
    g = images.sent_group(ctx(home), call)
    assert [r["name"] for r in g["images"]] == ["mock.png"]
    assert [r["name"] for r in g["files"]] == ["clip.pdf", "notes.svg"]  # svg: a file row, never inline
    assert g["caption"] == "Here" and g["call"] == "t1" and g["via"] == "send"
    assert g["files"][0]["url"].endswith("?v=file") and "thumb" not in g["files"][0]


def test_serve_by_token_only_and_every_rule_again(tmp_path, home, monkeypatch):
    pub = home / "proj/shot.png"
    pub.write_bytes(png(900, 300))
    (home / "proj/report.pdf").write_bytes(b"%PDF-1.4 hello")
    (home / "proj/page.html").write_text("<script>alert(1)</script>")
    g = images.sent_group(ctx(home), {"id": "t1", "files": [str(pub), str(home / "proj/report.pdf"),
                                                               str(home / "proj/page.html")]})
    img, pdf, html = g["images"][0]["token"], g["files"][0]["token"], g["files"][1]["token"]

    def get(tok, v, sid=SID):
        return asyncio.run(images.serve(sid, tok, v, who="test"))
    r = get(img, "thumb")
    assert r.status_code == 200 and r.media_type == "image/png" and r.headers["x-content-type-options"] == "nosniff"
    r = get(pdf, "file")
    assert r.status_code == 200 and r.body == b"%PDF-1.4 hello" and r.headers["content-type"] == "application/pdf"
    assert r.headers["content-disposition"].startswith("inline; filename=\"report.pdf\"")
    r = get(html, "file")
    assert r.headers["content-type"] == "application/octet-stream" and r.headers["content-disposition"].startswith("attachment")
    assert "sandbox" in r.headers["content-security-policy"]
    assert get(img, "file").status_code == 404 and get(pdf, "thumb").status_code == 404  # the variant must match
    assert get(img, "thumb", sid=OTHER).status_code == 404  # another session's token
    assert get("not-a-token-at-all-0000", "thumb").status_code == 404  # never a path from the caller
    # swapped after it was sent: a symlink out, too large, gone
    (tmp_path / "outside/x.pdf").write_bytes(b"%PDF secret")
    (home / "proj/report.pdf").unlink()
    (home / "proj/report.pdf").symlink_to(tmp_path / "outside/x.pdf")
    assert get(pdf, "file").status_code == 404
    (home / "proj/report.pdf").unlink()
    (home / "proj/report.pdf").write_bytes(b"x" * 100)
    monkeypatch.setattr(images, "MAX_BYTES", 50)
    assert get(pdf, "file").status_code == 413
    monkeypatch.setattr(images, "MAX_BYTES", 25 << 20)
    (home / "proj/report.pdf").unlink()
    assert get(pdf, "file").status_code == 404


def test_secret_looking_paths():
    for p in ("/u/.ssh/config.png", "/u/.env", "/u/proj/.env.local", "/u/a/id_rsa", "/u/k.pem",
              "/u/Library/Keychains/login.keychain-db", "/u/p/.git/config", "/u/client_secret.json",
              "/u/aws_credentials.txt", "/u/private-key.txt", "/u/.config/gh/hosts.yml", "/"):
        assert images.secret_looking(p), p
    for p in ("/u/.agentoperator/for-casey/Bot/a.png", "/u/code/x/shot.png", "/tmp/plot.jpg", "/u/token-art.png"):
        assert not images.secret_looking(p), p


def test_scoped_client_never_reaches_a_sent_file():
    assert not scoped.client_route("GET", f"/api/sessions/{SID}/images/abcdefghijklmnopqrstuv")
    assert "sent_files" not in scoped.EVENTS and "images" not in scoped.EVENTS


@pytest.fixture
def client(tmp_path, home, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")

    async def agents():
        return []
    m = SessionManager(VoiceStore(tmp_path / "v.json"), tmp_path / "cfg", scratch_root=tmp_path / "scratch",
                       agents_fetcher=agents, sdk_lister=lambda: [])
    m.meta[SID] = {"cwd": str(home / "proj")}
    files = {}
    monkeypatch.setattr(main, "find_session_file", lambda sid, cwd=None: files.get(sid))
    main.app.state.mgr = m
    with TestClient(main.app) as c:
        yield c, files
    del main.app.state.mgr


def test_history_puts_each_send_where_it_was_sent(client, tmp_path, home):
    c, files = client
    (home / ".agentoperator/for-casey/Bot/drafts/a.png").write_bytes(png())
    (home / "proj/b.png").write_bytes(png())
    (home / "proj/c.png").write_bytes(png())
    (home / "proj/d.png").write_bytes(png())
    files[SID] = write_jsonl(tmp_path / "s.jsonl", [
        u("show me", "2026-12-07T10:00:00.000Z"),
        a("m1", [send("t1", [str(home / ".agentoperator/for-casey/Bot/drafts/a.png")], caption="First")],
          "2026-12-07T10:00:01.000Z"),
        tr("t1", "1 file delivered", "2026-12-07T10:00:02.000Z"),
        a("m2", [{"type": "text", "text": "Sent the first."}], "2026-12-07T10:00:03.000Z"),
        a("m2", [tool("t2", "mcp__fleet__publish_file", {"path": "b.png", "title": "Second", "draft": True})],
          "2026-12-07T10:00:04.000Z"),
        tr("t2", json.dumps({"ok": True, "file": str(home / ".agentoperator/for-casey/Bot/b.png")}),
           "2026-12-07T10:00:05.000Z"),
        a("m3", [{"type": "text", "text": "And the second. Saved c.png too."}], "2026-12-07T10:00:06.000Z"),
        {"type": "system", "subtype": "turn_duration", "timestamp": "2026-12-07T10:00:07.000Z"},
        u("only a picture", "2026-12-07T10:01:00.000Z"),
        a("m4", [send("t3", [str(home / "proj/d.png")])], "2026-12-07T10:01:01.000Z"),
        tr("t3", "1 file delivered", "2026-12-07T10:01:02.000Z"),
        {"type": "system", "subtype": "turn_duration", "timestamp": "2026-12-07T10:01:03.000Z"},
    ])
    items = c.get(f"/api/sessions/{SID}/transcript").json()
    replies = [i for i in items if i["role"] == "assistant"]
    assert [i["text"] for i in replies] == ["Sent the first.", "And the second. Saved c.png too.", ""]
    first, second, alone = replies
    assert [(g["at"], g["caption"], [x["name"] for x in g["images"]]) for g in first["sent"]] == \
        [("top", "First", ["a.png"])]
    assert [(g["at"], g["caption"], [x["name"] for x in g["images"]]) for g in second["sent"]] == \
        [("top", "Second", ["b.png"])]  # between the words before it and after it
    assert second["sent"][0]["draft"] is True and second["sent"][0]["via"] == "publish"
    assert [x["name"] for x in second["images"]] == ["c.png"]  # the turn's other image, not the sent ones
    assert alone["sent"][0]["images"][0]["name"] == "d.png" and alone["ts"] == "2026-12-07T10:01:01.000Z"
    r = c.get(first["sent"][0]["images"][0]["full"])
    assert r.status_code == 200 and r.headers["content-type"] == "image/png"
    # a path the transcript never named cannot be asked for
    assert c.get(f"/api/sessions/{SID}/images/{'A' * 24}?v=file").status_code == 404


# ---------- other Macs (fake ssh: the script runs here in zsh) --------------------------------
@pytest.fixture
def fake_ssh(monkeypatch):
    calls = []

    async def run(target, script, timeout=30):
        calls.append(script)
        p = await asyncio.create_subprocess_exec("/bin/zsh", "-fc", script, stdout=asyncio.subprocess.PIPE,
                                                 stderr=asyncio.subprocess.DEVNULL)
        out, _ = await p.communicate()
        return p.returncode, out
    monkeypatch.setattr(images, "_ssh_bytes", run)
    return calls


def test_remote_send_checked_there_before_a_byte_is_copied(tmp_path, home, fake_ssh):
    (home / "other/media/m.png").write_bytes(png(600, 300))
    (home / "other/media/n.pdf").write_bytes(b"%PDF-1.4 remote")
    (tmp_path / "outside/k.pdf").write_bytes(b"%PDF far")
    (home / "other/media/link.pdf").symlink_to(tmp_path / "outside/k.pdf")
    (home / ".ssh").mkdir()
    (home / ".ssh/key.txt").write_text("KEY")
    (home / "other/media/sneaky.pdf").symlink_to(home / ".ssh/key.txt")
    rctx = images.ctx_remote(SID, {"cwd": str(home / "proj"), "home": str(home), "machine": "othermac", "target": "x"})
    g = images.sent_group(rctx, {"id": "t1", "caption": "From there", "files": [
        str(home / "other/media/m.png"), str(home / "other/media/n.pdf"), str(home / "other/media/link.pdf"),
        str(home / "other/media/sneaky.pdf"), "~/.ssh/key.txt"]})
    assert not fake_ssh  # nothing read when it is sent
    assert [x["name"] for x in g["images"]] == ["m.png"] and g["images"][0]["machine"] == "othermac"
    assert [x["name"] for x in g["files"]] == ["n.pdf", "link.pdf", "sneaky.pdf"]

    def get(tok, v):
        return asyncio.run(images.serve(SID, tok, v, who="test"))
    assert get(g["images"][0]["token"], "thumb").status_code == 200
    r = get(g["files"][0]["token"], "file")
    assert r.status_code == 200 and r.body == b"%PDF-1.4 remote"
    n = len(fake_ssh)
    assert get(g["files"][1]["token"], "file").status_code == 404  # links out of home: refused there
    assert len(fake_ssh) == n + 1 and "head -c" not in fake_ssh[-1]  # only the check ran, no copy
    assert get(g["files"][2]["token"], "file").status_code == 403  # really a key: refused before the copy
    assert "head -c" not in fake_ssh[-1]


# ---------- the cache stays bounded -------------------------------------------------------
def test_preview_cache_is_bounded(tmp_path, home, monkeypatch):
    monkeypatch.setattr(images, "CACHE_MAX_FILES", 4)
    toks = []
    for i in range(6):
        (home / f"proj/p{i}.png").write_bytes(png(40 + i, 30))
        g = images.sent_group(ctx(home), {"id": f"t{i}", "files": [str(home / f"proj/p{i}.png")]})
        toks.append(g["images"][0]["token"])
    for t in toks:
        assert asyncio.run(images.serve(SID, t, "thumb")).status_code == 200
    images.prune_cache(force=True)
    cache = tmp_path / "cache"  # tokens/ is the token store (survives restarts), not previews
    n = sum(1 for p in cache.rglob("*") if p.is_file() and p.relative_to(cache).parts[0] != "tokens")
    assert n <= 4


# ---------- live: the follower shows it where it was sent, and speaks the caption --------------
async def test_follower_sends_where_sent_and_speaks_only_the_caption(tmp_path, monkeypatch):
    home = tmp_path / "home"
    (home / "proj/mock.png").write_bytes(png())
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text(json.dumps(_u("old history")) + "\n")
    m = make_mgr(tmp_path, FakeTmux(jsonl, lambda p: []))
    q = m.subscribe("relay-1")
    await m.attach("relay-1")
    await asyncio.sleep(0.7)

    def append(*recs):
        with open(jsonl, "a") as fh:
            for r in recs:
                fh.write(json.dumps(r) + "\n")
    p = str(home / "proj/mock.png")
    # a turn that sends before it writes anything, then writes
    append(_u("show the mockup", promptSource="queued", origin={"kind": "human"}),
           _a("x1", [send("t1", [p], caption="The mockup, layout A.")], "tool_use"),
           _u([{"type": "tool_result", "tool_use_id": "t1", "content": f"1 file delivered to user.\n  {p}"}]),
           _a("x2", [{"type": "text", "text": "Sent. Layout A is my pick."}], "end_turn"),
           {"type": "system", "subtype": "turn_duration"})
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=5)
    kinds = [e["type"] for e in evs]
    assert kinds.index("turn_start") < kinds.index("sent_files") < kinds.index("delta")
    sf = next(e for e in evs if e["type"] == "sent_files")
    ts = next(e for e in evs if e["type"] == "turn_start")
    assert sf["turn_id"] == ts["turn_id"] and sf["caption"] == "The mockup, layout A."
    assert [x["name"] for x in sf["images"]] == ["mock.png"] and sf["files"] == []
    said = [e["text"] for e in evs if e["type"] == "sentence"]
    assert said == ["The mockup, layout A.", "Sent.", "Layout A is my pick."]
    assert not any("mock" in s and ".png" in s for s in said)  # never the path
    assert evs[-1]["text"] == "Sent. Layout A is my pick."  # the caption is not the reply's text
    await asyncio.sleep(0.3)
    later = []
    while not q.empty():
        later.append(q.get_nowait())
    assert not any(e["type"] == "images" for e in later)  # not again in the turn's strip
    # without a caption nothing extra is said
    append(_u("again", promptSource="queued", origin={"kind": "human"}),
           _a("y1", [{"type": "text", "text": "Here."}], "tool_use"),
           _a("y1", [send("t2", [p])], "tool_use"),
           {"type": "system", "subtype": "turn_duration"})
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end", timeout=5)
    assert [e["text"] for e in evs if e["type"] == "sentence"] == ["Here."]
    kinds = [e["type"] for e in evs]
    assert kinds.index("delta") < kinds.index("sent_files")
    await m.shutdown()


def test_a_sent_image_s_original_for_his_share_button(tmp_path, home):
    """Dec 17: the viewer's Share button gets the original of an image an agent sent (v=orig), with
    every rule of a sent file and still a real image; never for an image it only mentioned."""
    pub = home / ".agentoperator/for-casey/Bot/title.png"
    pub.write_bytes(png(1200, 600))
    g = images.sent_group(ctx(home), {"id": "t1", "files": [str(pub)]})
    row = g["images"][0]
    assert row["orig"].endswith("?v=orig")
    tok = row["token"]

    def get(v):
        return asyncio.run(images.serve(SID, tok, v, who="test"))
    r = get("orig")
    assert r.status_code == 200 and r.body == pub.read_bytes() and r.media_type == "image/png"
    assert r.headers["content-disposition"].startswith("attachment; filename=\"title.png\"")
    assert "sandbox" in r.headers["content-security-policy"]
    pub.write_text("<script>not an image</script>")  # swapped after it was sent
    assert get("orig").status_code == 415
    images.REGISTRY.get(SID, tok)["sent"] = False  # an image a reply only pointed to
    assert get("orig").status_code == 404
