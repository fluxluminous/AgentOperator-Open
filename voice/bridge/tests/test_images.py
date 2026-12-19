"""Agent images (images.py): detection from transcript records, every serving rule, other Macs.

Fixture records are made up here (no real transcript content). Files live in tmp_path; the
temp roots are pointed at a folder of the test's own, since tmp_path is itself under
/var/folders (a real temp root)."""

import asyncio
import base64
import json
import os
import struct
import subprocess
import zlib

import pytest
from fastapi.testclient import TestClient

from app import images, main, uploads
from app.sessions import SessionManager
from app.voices import VoiceStore

SID = "img-sess-1"
OTHER = "img-sess-2"


def png(w=40, h=30, text_chunk=b""):
    raw = b"".join(b"\x00" + bytes([(y * 7) % 256, 90, 160]) * w for y in range(h))

    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d) & 0xFFFFFFFF)
    extra = chunk(b"tEXt", b"Comment\x00" + text_chunk) if text_chunk else b""
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 2, 0, 0, 0)) + extra
            + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b""))


def jpeg_with_gps(tmp_path):
    """A real JPEG (sips) with an EXIF APP1 that carries a GPS IFD and a marker string."""
    src = tmp_path / "gps-src.png"
    src.write_bytes(png(64, 48))
    out = tmp_path / "gps-src.jpg"
    subprocess.run(["/usr/bin/sips", "-s", "format", "jpeg", str(src), "--out", str(out)],
                   check=True, capture_output=True)
    data = out.read_bytes()
    tiff = (b"MM\x00\x2a\x00\x00\x00\x08" + b"\x00\x01" + b"\x88\x25\x00\x04\x00\x00\x00\x01\x00\x00\x00\x1a"
            + b"\x00\x00\x00\x00" + b"\x00\x01" + b"\x00\x01\x00\x02\x00\x00\x00\x02N\x00\x00\x00"
            + b"\x00\x00\x00\x00" + b"SECRETGPS-37.77,-122.41")
    app1 = b"Exif\x00\x00" + tiff
    seg = b"\xff\xe1" + struct.pack(">H", len(app1) + 2) + app1
    return data[:2] + seg + data[2:]


def u(text, ts):
    return {"type": "user", "timestamp": ts, "message": {"role": "user", "content": text}}


def a(mid, blocks, ts, **kw):
    return {"type": "assistant", "timestamp": ts, "message": {"id": mid, "role": "assistant", "content": blocks}, **kw}


def tr(tool_id, content, ts):
    return {"type": "user", "timestamp": ts,
            "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": tool_id, "content": content}]}}


def tool(tid, name, inp):
    return {"type": "tool_use", "id": tid, "name": name, "input": inp}


@pytest.fixture(autouse=True)
def _sandbox(tmp_path, monkeypatch):
    """Own cache, own uploads, own temp root, fresh registry: nothing outside tmp_path."""
    monkeypatch.setattr(images, "CACHE_DIR", tmp_path / "cache")
    monkeypatch.setattr(uploads, "UPLOAD_ROOT", tmp_path / "uploads")
    monkeypatch.setattr(images, "TEMP_ROOTS", (str(tmp_path / "faketmp"),))
    monkeypatch.setattr(images, "REGISTRY", images.Registry())
    (tmp_path / "faketmp").mkdir()
    (tmp_path / "proj").mkdir()


@pytest.fixture
def proj(tmp_path):
    return tmp_path / "proj"


# ---------- detection ----------------------------------------------------------------------
def test_scan_text_finds_paths_and_ignores_urls():
    text = ("Saved the plot to `out/My Plot.png` and ![chart](charts/c1.jpg). Also /tmp/shot.PNG, "
            "~/Desktop/x.webp, ./rel/y.gif and plain.heic. Not https://example.com/a.png, "
            "not file:///tmp/f.png, not data:image/png;base64,iVBOR, not icon.svg, not a.png.bak.")
    got = images.scan_text(text)
    assert "out/My Plot.png" in got and "charts/c1.jpg" in got and "/tmp/shot.PNG" in got
    assert "~/Desktop/x.webp" in got and "./rel/y.gif" in got and "plain.heic" in got
    assert not any("example.com" in p or "f.png" in p or "base64" in p or p.endswith(".svg") for p in got)
    assert not any(p.startswith("a.png") for p in got)


def test_collector_sources_a_to_d():
    pix = base64.b64encode(png()).decode()
    c = images.TurnImages()
    for rec in [
        a("m1", [tool("t1", "Write", {"file_path": "/p/out/written.png", "content": "x"})], "T1"),  # (a)
        tr("t1", "File created", "T2"),
        a("m1", [tool("t2", "Bash", {"command": "screencapture -x /tmp/screen.png"})], "T3"),  # (b) input
        tr("t2", [{"type": "text", "text": "listing: shots/listed.jpg"}], "T4"),  # (b) result: not scanned
        a("m2", [tool("t3", "mcp__shot__take", {"name": "x"})], "T5"),
        tr("t3", [{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": pix}}], "T6"),  # (d)
        a("m3", [{"type": "text", "text": "Here it is: ![p](plots/final.png)"}], "T7"),  # (c)
        a("s1", [{"type": "text", "text": "/p/sidechain.png"}], "T8", isSidechain=True),
        {"type": "user", "message": {"role": "user", "content": [
            {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": pix}}]}},  # his paste
    ]:
        c.feed(rec)
    refs = c.pop()
    raws = [r.get("raw") for r in refs]
    assert raws[0] == "plots/final.png"  # the reply's own text first
    assert "/p/out/written.png" in raws and "/tmp/screen.png" in raws
    assert "shots/listed.jpg" not in raws  # a tool's text output names nothing it meant to show
    assert sum(1 for r in refs if "inline" in r) == 1 and next(r for r in refs if "inline" in r)["tool"] == "mcp__shot__take"
    assert "/p/sidechain.png" not in raws
    assert not c and c.pop() == []


def test_paths_in_tool_output_and_file_commands_are_not_shown():
    """ Two
    PNGs modified in the repo were listed by `git status` in a Bash result, and every reply of
    that turn showed them as thumbnails."""
    c = images.TurnImages()
    for rec in [
        a("m1", [tool("t1", "Bash", {"command": "git status -sb | head -3",
                                     "description": "Show bolt.png status"})], "T1"),
        tr("t1", "## main...origin/main\n M .agent/handoff/agent-round-bolt-390-off-2026-12-06.png\n"
                 " M .agent/handoff/agent-round-bolt-390-regular-2026-12-06.png\n", "T2"),
        tr("t1", [{"type": "text", "text": "Saved to /tmp/elsewhere.png"}], "T2b"),
        a("m1", [tool("t2", "Bash", {"command": "cd /p && GIT_TERMINAL_PROMPT=0 git add docs/a.png && "
                                                "ls -la shots/b.png; rm -f /tmp/old.png"})], "T3"),
        tr("t2", "", "T4"),
        a("m2", [{"type": "text", "text": "Done, the commit is pushed."}], "T5"),
    ]:
        c.feed(rec)
    assert c.pop() == []
    # what the agent made or named still shows: a screenshot command, a script's output, its own words
    c.feed(a("m1", [tool("t1", "Bash", {"command": "cd /p && fleet-helper screenshot --out /tmp/s.png"})], "T1"))
    c.feed(a("m1", [tool("t2", "Bash", {"command": "git add x.png && python3 plot.py --out out/plot.png"})], "T2"))
    c.feed(a("m2", [{"type": "text", "text": "Here: `docs/a.png`"}], "T3"))
    assert [r["raw"] for r in c.pop()] == ["docs/a.png", "/tmp/s.png", "out/plot.png"]


def test_read_of_an_image_is_not_counted_twice():
    pix = base64.b64encode(png()).decode()
    c = images.TurnImages()
    c.feed(a("m1", [tool("t1", "Read", {"file_path": "/p/a.png"})], "T1"))
    c.feed(tr("t1", [{"type": "image", "source": {"type": "base64", "data": pix}}], "T2"))
    refs = c.pop()
    assert [r.get("raw") for r in refs] == ["/p/a.png"]


# ---------- resolving, rules ----------------------------------------------------------------
def _resolve(cwd, *raws, sid=SID, inline=()):
    refs = [{"raw": r, "prio": 0} for r in raws] + [{"inline": d, "tool": "t", "prio": 1} for d in inline]
    return asyncio.run(images.resolve_groups(images.ctx_local(sid, str(cwd)), [refs]))[0]


def test_rules_at_registration(tmp_path, proj):
    (proj / "ok.png").write_bytes(png())
    (proj / "fake.png").write_text("<svg onload=alert(1)>")  # not an image, whatever its name
    (tmp_path / "outside.png").write_bytes(png())
    (proj / "escape.png").symlink_to(tmp_path / "outside.png")  # symlink out of the project
    (proj / "dir.png").mkdir()
    os.mkfifo(proj / "pipe.png")
    (tmp_path / "faketmp" / "t.png").write_bytes(png())
    (tmp_path / "uploads").mkdir()
    (tmp_path / "uploads" / "his.png").write_bytes(png())
    rows = _resolve(proj, "ok.png", "fake.png", str(tmp_path / "outside.png"), "escape.png", "dir.png",
                    "pipe.png", str(tmp_path / "faketmp" / "t.png"), str(tmp_path / "uploads" / "his.png"),
                    "missing.png", "https://example.com/r.png", "./ok.png")
    assert [r["name"] for r in rows] == ["ok.png", "t.png"]  # deduped (./ok.png), the rest refused
    assert rows[0]["path"] == os.path.realpath(proj / "ok.png")
    assert rows[0]["thumb"].startswith(f"api/sessions/{SID}/images/") and "?v=thumb" in rows[0]["thumb"]


def test_cap_per_turn(proj):
    for i in range(images.KEEP + 5):
        (proj / f"p{i}.png").write_bytes(png(4, 4))
    rows = _resolve(proj, *[f"p{i}.png" for i in range(images.KEEP + 5)])
    assert len(rows) == images.KEEP


def test_root_is_never_slash_or_top_level():
    assert images.local_roots("/") == [r for r in images.local_roots(None)]
    assert not images.under("/etc/x.png", ["/"]) and not images.under("/Users/x.png", ["/Users"])


@pytest.fixture
def client(tmp_path, proj, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")

    async def agents():
        return []
    m = SessionManager(VoiceStore(tmp_path / "v.json"), tmp_path / "cfg", scratch_root=tmp_path / "scratch",
                       agents_fetcher=agents, sdk_lister=lambda: [])
    m.meta[SID] = {"cwd": str(proj)}
    m.meta[OTHER] = {"cwd": str(proj)}
    files = {}
    monkeypatch.setattr(main, "find_session_file", lambda sid, cwd=None: files.get(sid))
    main.app.state.mgr = m
    with TestClient(main.app) as c:
        yield c, files
    del main.app.state.mgr


def write_jsonl(path, recs):
    path.write_text("".join(json.dumps(r) + "\n" for r in recs))
    return path


def test_history_and_serving(client, tmp_path, proj):
    c, files = client
    (proj / "plot.png").write_bytes(png(1200, 600, text_chunk=b"SECRETTEXT"))
    (proj / "photo.jpg").write_bytes(jpeg_with_gps(tmp_path))
    files[SID] = write_jsonl(tmp_path / "s.jsonl", [
        u("make a plot", "2026-11-11T10:00:00.000Z"),
        a("m1", [{"type": "text", "text": "Working on it."}], "2026-11-11T10:00:01.000Z"),
        a("m1", [tool("t1", "Write", {"file_path": str(proj / "plot.png"), "content": ""})], "2026-11-11T10:00:02.000Z"),
        tr("t1", "ok", "2026-11-11T10:00:03.000Z"),
        a("m2", [{"type": "text", "text": "Done, see plot.png and photo.jpg."}], "2026-11-11T10:00:04.000Z"),
        {"type": "system", "subtype": "turn_duration", "timestamp": "2026-11-11T10:00:05.000Z"},
        u("thanks", "2026-11-11T10:01:00.000Z"),
        a("m3", [{"type": "text", "text": "You are welcome."}], "2026-11-11T10:01:01.000Z"),
    ])
    items = c.get(f"/api/sessions/{SID}/transcript").json()
    assert [i["role"] for i in items] == ["user", "assistant", "assistant", "user", "assistant"]
    assert "images" not in items[1] and "images" not in items[4]  # only the turn's last reply carries them
    imgs = items[2]["images"]
    assert [i["name"] for i in imgs] == ["plot.png", "photo.jpg"]
    r = c.get(imgs[0]["thumb"].replace("api/", "/api/", 1))
    assert r.status_code == 200 and r.headers["content-type"] == "image/png"
    assert r.headers["x-content-type-options"] == "nosniff"
    assert b"SECRETTEXT" not in r.content and r.content.startswith(b"\x89PNG")
    w, h = struct.unpack(">II", r.content[16:24])
    assert max(w, h) == 512  # thumbnail
    full = c.get(imgs[0]["full"].replace("api/", "/api/", 1))
    assert full.status_code == 200 and struct.unpack(">II", full.content[16:24]) == (1200, 600)  # never upscaled
    j = c.get(imgs[1]["full"].replace("api/", "/api/", 1))
    assert j.status_code == 200 and j.headers["content-type"] == "image/jpeg"
    assert b"SECRETGPS" not in j.content and b"Exif" not in j.content
    # a token belongs to its session only; unknown tokens and paths are refused
    tok = imgs[0]["token"]
    assert c.get(f"/api/sessions/{OTHER}/images/{tok}").status_code == 404
    assert c.get(f"/api/sessions/{SID}/images/notatokenatallxxxxxx").status_code == 404
    assert c.get(f"/api/sessions/{SID}/images/..%2F..%2Fetc%2Fpasswd").status_code == 404


def test_file_changed_after_registration_is_checked_again(client, tmp_path, proj, monkeypatch):
    c, files = client
    (proj / "a.png").write_bytes(png())
    (proj / "b.png").write_bytes(png())
    (proj / "c.png").write_bytes(png(300, 300))
    (tmp_path / "secret.png").write_bytes(png())
    files[SID] = write_jsonl(tmp_path / "s.jsonl", [
        u("go", "2026-11-11T10:00:00.000Z"),
        a("m1", [{"type": "text", "text": "a.png b.png c.png"}], "2026-11-11T10:00:01.000Z")])
    imgs = c.get(f"/api/sessions/{SID}/transcript").json()[1]["images"]
    url = {i["name"]: i["thumb"].replace("api/", "/api/", 1) for i in imgs}
    (proj / "a.png").unlink()
    (proj / "a.png").symlink_to(tmp_path / "secret.png")  # swapped for a link out of the project
    assert c.get(url["a.png"]).status_code == 404
    (proj / "b.png").write_text("not an image any more")
    assert c.get(url["b.png"]).status_code == 415
    monkeypatch.setattr(images, "MAX_PIXELS", 300 * 300 - 1)
    assert c.get(url["c.png"]).status_code == 413
    monkeypatch.setattr(images, "MAX_BYTES", 10)
    assert c.get(url["c.png"]).status_code == 413


def test_oversize_is_never_registered(proj, monkeypatch):
    (proj / "big.png").write_bytes(png(50, 50))
    monkeypatch.setattr(images, "MAX_BYTES", 100)
    assert _resolve(proj, "big.png") == []


def test_inline_images_are_cached_and_served(client, tmp_path):
    c, files = client
    pix = base64.b64encode(png(20, 20, text_chunk=b"SECRETTEXT")).decode()
    files[SID] = write_jsonl(tmp_path / "s.jsonl", [
        u("screenshot please", "2026-11-11T10:00:00.000Z"),
        a("m1", [tool("t1", "mcp__browser__screenshot", {})], "2026-11-11T10:00:01.000Z"),
        tr("t1", [{"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": pix}},
                  {"type": "image", "source": {"type": "base64", "data": base64.b64encode(b"<html>").decode()}}],
           "2026-11-11T10:00:02.000Z"),
        a("m2", [{"type": "text", "text": "Took it."}], "2026-11-11T10:00:03.000Z")])
    imgs = c.get(f"/api/sessions/{SID}/transcript").json()[1]["images"]
    assert len(imgs) == 1 and imgs[0]["path"] is None and "screenshot" in imgs[0]["name"]
    r = c.get(imgs[0]["thumb"].replace("api/", "/api/", 1))
    assert r.status_code == 200 and b"SECRETTEXT" not in r.content
    assert len(list((tmp_path / "cache" / "inline").iterdir())) == 1


def test_cache_is_pruned(tmp_path, monkeypatch):
    d = tmp_path / "cache" / "out"
    d.mkdir(parents=True)
    for i in range(6):
        (d / f"{i}.png").write_bytes(b"x" * 100)
        os.utime(d / f"{i}.png", (1000 + i, 1000 + i))
    monkeypatch.setattr(images, "CACHE_MAX_FILES", 4)
    images.prune_cache(force=True)
    assert sorted(p.name for p in d.iterdir()) == ["2.png", "3.png", "4.png", "5.png"]


def test_tokens_survive_a_bridge_restart(client, tmp_path, proj, monkeypatch):
    """Dec 18: a deploy restarted the bridge and every image already in his chat (Sketch2CNC's
    board renders) became "Image could not be loaded", Retry included. A token minted before a
    restart keeps serving its file after it."""
    c, files = client
    (proj / "board.png").write_bytes(png(300, 200))
    files[SID] = write_jsonl(tmp_path / "s.jsonl", [
        u("show me the board", "2026-12-18T19:30:00.000Z"),
        a("m1", [tool("t1", "Write", {"file_path": str(proj / "board.png"), "content": ""})], "2026-12-18T19:30:01.000Z"),
        tr("t1", "ok", "2026-12-18T19:30:02.000Z"),
        a("m2", [{"type": "text", "text": "Here is board.png."}], "2026-12-18T19:30:03.000Z"),
        {"type": "system", "subtype": "turn_duration", "timestamp": "2026-12-18T19:30:04.000Z"},
    ])
    items = c.get(f"/api/sessions/{SID}/transcript").json()
    thumb = items[-1]["images"][0]["thumb"].replace("api/", "/api/", 1)
    assert c.get(thumb).status_code == 200
    monkeypatch.setattr(images, "REGISTRY", images.Registry())  # the bridge restarts
    r = c.get(thumb)
    assert r.status_code == 200 and r.content.startswith(b"\x89PNG")
    assert c.get(thumb.replace(SID, OTHER)).status_code == 404  # still its own session only
    store = images.CACHE_DIR / "tokens"
    assert oct((store / "secret").stat().st_mode & 0o777) == "0o600"


def test_registry_store_is_bounded_and_can_be_off(tmp_path):
    reg = images.Registry(store=tmp_path / "t")
    reg.STORE_MAX_SESSIONS = 2
    for s in ("s1", "s2", "s3"):
        reg.add(s, {"kind": "local", "path": f"/x/{s}.png"})
        reg.flush(s)
    assert len(list((tmp_path / "t").glob("*.json"))) == 2
    off = images.Registry(store=False)
    tok = off.add("s1", {"kind": "local", "path": "/x/a.png"})
    off.flush("s1")
    assert images.Registry(store=False).get("s1", tok) is None
    assert images.Registry(store=tmp_path / "t").get("../x", "a" * 24) is None


def test_registry_is_bounded():
    reg = images.Registry(max_sessions=2, per_session=3)
    toks = [reg.add("s1", {"kind": "local", "path": f"/x/{i}.png"}) for i in range(5)]
    assert reg.get("s1", toks[0]) is None and reg.get("s1", toks[4])
    reg.add("s2", {"kind": "local", "path": "/x.png"})
    reg.add("s3", {"kind": "local", "path": "/x.png"})
    assert reg.get("s1", toks[4]) is None  # least recently used session dropped


# ---------- live: the follower sends "images" after turn_end ---------------------------------
async def test_follower_publishes_images_after_turn_end(tmp_path, proj):
    from test_relay import FakeTmux, collect, make_mgr, tool_turn
    (proj / "shot.png").write_bytes(png())
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    m = make_mgr(tmp_path, FakeTmux(jsonl, tool_turn, delay=0.01))
    q = m.subscribe("relay-1")
    s = await m.attach("relay-1")
    s.cwd = str(proj)
    await asyncio.sleep(0.7)
    with open(jsonl, "a") as fh:
        for r in [u("take a screenshot", None),
                  a("x1", [tool("t1", "Bash", {"command": f"screencapture -x {proj}/shot.png"})], None),
                  tr("t1", "", None),
                  a("x2", [{"type": "text", "text": "Saved shot.png."}], None),
                  {"type": "system", "subtype": "turn_duration"}]:
            fh.write(json.dumps(r) + "\n")
    evs = await collect(q, lambda ev, _: ev["type"] == "images", timeout=5)
    end = next(e for e in evs if e["type"] == "turn_end")
    img = evs[-1]
    assert img["turn_id"] == end["turn_id"] and [i["name"] for i in img["images"]] == ["shot.png"]
    assert evs.index(end) < len(evs) - 1  # after the turn ended
    await m.shutdown()


# ---------- other Macs (a fake ssh that runs the script locally in zsh) ------------------------
@pytest.fixture
def fake_ssh(monkeypatch):
    calls = []
    state = {"down": False}

    async def run(target, script, timeout=30):
        calls.append(script)
        if state["down"]:
            return 255, b""
        p = await asyncio.create_subprocess_exec("/bin/zsh", "-fc", script, stdout=asyncio.subprocess.PIPE,
                                                 stderr=asyncio.subprocess.DEVNULL)
        out, _ = await p.communicate()
        return p.returncode, out
    monkeypatch.setattr(images, "_ssh_bytes", run)
    return calls, state


def test_remote_check_fetch_and_serve(tmp_path, proj, fake_ssh, monkeypatch):
    calls, state = fake_ssh
    (proj / "remote.png").write_bytes(png(800, 400))
    (proj / "fake.png").write_text("text")
    (tmp_path / "outside.png").write_bytes(png())
    (proj / "link.png").symlink_to(tmp_path / "outside.png")
    ctx = images.ctx_remote(SID, {"cwd": str(proj), "home": str(tmp_path), "machine": "othermac", "target": "x"})
    refs = [{"raw": r, "prio": 0} for r in ("remote.png", "fake.png", "link.png", str(tmp_path / "outside.png"),
                                             "missing.png", "https://example.com/u.png")]
    rows = asyncio.run(images.resolve_groups(ctx, [refs]))[0]
    assert len(calls) == 1  # one ssh call for the whole turn
    assert [r["name"] for r in rows] == ["remote.png"] and rows[0]["machine"] == "othermac"
    entry = images.REGISTRY.get(SID, rows[0]["token"])
    data, ctype = asyncio.run(images.render(entry, "thumb"))
    assert ctype == "image/png" and max(struct.unpack(">II", data[16:24])) == 512
    assert len(list((tmp_path / "cache" / "remote").iterdir())) == 1
    # swapped on the other Mac for a link out of the project: refused there (and here)
    for p in (tmp_path / "cache").rglob("*"):
        if p.is_file():
            p.unlink()
    (proj / "remote.png").unlink()
    (proj / "remote.png").symlink_to(tmp_path / "outside.png")
    with pytest.raises(images.ImageError) as e:
        asyncio.run(images.render(entry, "full"))
    assert e.value.status == 404
    # too big on the other Mac: refused before anything is copied
    (proj / "remote.png").unlink()
    (proj / "remote.png").write_bytes(png(800, 400))
    monkeypatch.setattr(images, "MAX_BYTES", 50)
    script = images.fetch_script(str(proj / "remote.png"), [str(proj)], cap=50)
    out = asyncio.run(images._ssh_bytes("x", script))[1]
    assert out.startswith(b"@@ERR\tsize") and b"PNG" not in out
    monkeypatch.setattr(images, "MAX_BYTES", 25 << 20)
    # unreachable: 502 with the machine's name
    state["down"] = True
    with pytest.raises(images.ImageError) as e:
        asyncio.run(images.render(entry, "full"))
    assert e.value.status == 502 and "othermac" in str(e.value)


def test_remote_unreachable_answers_placeholder_text(client, fake_ssh):
    c, _ = client
    calls, state = fake_ssh
    state["down"] = True
    tok = images.REGISTRY.add(SID, {"kind": "remote", "path": "/r/proj/a.png", "machine": "graymac", "target": "x",
                                    "roots": ["/r/proj"], "name": "a.png", "display": "/r/proj/a.png"})
    r = c.get(f"/api/sessions/{SID}/images/{tok}?v=thumb")
    assert r.status_code == 502 and r.json() == {"detail": "Image on graymac could not be loaded", "machine": "graymac"}


def test_strip_metadata_keeps_the_picture(tmp_path):
    j = jpeg_with_gps(tmp_path)
    out = images.strip_metadata(j)
    assert b"SECRETGPS" not in out and out.startswith(b"\xff\xd8") and out.endswith(j[-2:])
    p = images.strip_metadata(png(text_chunk=b"SECRETTEXT"))
    assert b"SECRETTEXT" not in p and b"IDAT" in p


def test_image_names_are_not_spoken():
    # An image file's name is said "an image" (2026-11-18 audit: names vanished, "Edit and please").
    from app.chunker import clean_for_speech
    assert clean_for_speech("Saved the chart to plot.png, take a look.") == "Saved the chart to an image, take a look."
    assert clean_for_speech("Here: ![chart](out/c.png) done.") == "Here: done."
    assert clean_for_speech("Version 1.2 of file.py is fine.") == "Version one point two of file.py is fine."
