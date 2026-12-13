"""Voice blending: tensor mix, blend/tts endpoints, voices.json round trip."""

import json
import struct
from array import array

import pytest

from app import blend, main, proxy
from app.sessions import SessionManager
from app.voices import VoiceStore
from fastapi.testclient import TestClient


def _write_voice(path, values):
    body = array("f", values).tobytes()
    hdr = json.dumps({"voice": {"dtype": "F32", "shape": [len(values), 1, 1],
                                "data_offsets": [0, len(body)]}}).encode()
    hdr += b" " * (-len(hdr) % 8)
    path.write_bytes(struct.pack("<Q", len(hdr)) + hdr + body)


def _read_values(raw):
    n = struct.unpack("<Q", raw[:8])[0]
    a = array("f")
    a.frombytes(raw[8 + n:])
    return list(a)


class FakeResp:
    status_code = 200
    content = b"ID3fake-mp3"
    text = ""

    def json(self):
        return {"data": [{"id": "af_heart", "name": "af_heart"}]}


class FakeClient:
    def __init__(self):
        self.posts = []

    async def post(self, url, json=None, **kw):
        self.posts.append(json)
        return FakeResp()

    async def get(self, url, **kw):
        return FakeResp()


@pytest.fixture
def env(tmp_path, monkeypatch):
    vdir = tmp_path / "kvoices"
    vdir.mkdir()
    _write_voice(vdir / "af_heart.safetensors", [1.0, 2.0, 3.0, 4.0])
    _write_voice(vdir / "bm_george.safetensors", [3.0, 2.0, 1.0, 0.0])
    _write_voice(vdir / "zf_xiaobei.safetensors", [0.0, 0.0, 0.0, 0.0])
    monkeypatch.setenv("FLEETVOICE_KOKORO_VOICES", str(vdir))
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    fake = FakeClient()
    monkeypatch.setattr(proxy, "client", lambda: fake)

    async def agents():
        return []

    m = SessionManager(VoiceStore(tmp_path / "voices.json"), tmp_path / "config",
                       scratch_root=tmp_path / "scratch", agents_fetcher=agents, sdk_lister=lambda: [])
    main.app.state.mgr = m
    with TestClient(main.app) as c:
        yield c, m, fake, tmp_path
    del main.app.state.mgr


def test_blend_math_and_clean_parts():
    parts = blend.clean_parts([{"voice": "af_heart", "weight": 3}, {"voice": "bm_george", "weight": 1}])
    assert parts == [("af_heart", 0.75), ("bm_george", 0.25)]
    with pytest.raises(blend.BlendError):
        blend.clean_parts([{"voice": "../evil", "weight": 1}])
    with pytest.raises(blend.BlendError):
        blend.clean_parts([{"voice": f"af_v{i}", "weight": 1} for i in range(4)])
    with pytest.raises(blend.BlendError):
        blend.clean_parts([{"voice": "af_heart", "weight": 0}])


def test_blend_file_is_weighted_mix(env):
    _, m, _, tmp = env
    p = blend.ensure_file([("af_heart", 0.5), ("bm_george", 0.5)], tmp / "cache")
    assert _read_values(p.read_bytes()) == [2.0, 2.0, 2.0, 2.0]
    assert blend.ensure_file([("af_heart", 0.5), ("bm_george", 0.5)], tmp / "cache") == p  # cached


def test_voice_pack_endpoint_serves_raw_floats(env):
    """The phone fetches blend components from the Mac (never the internet): the raw float32 body."""
    c, _, _, _ = env
    r = c.get("/api/voices/pack/af_heart")
    assert r.status_code == 200 and r.headers["content-type"] == "application/octet-stream"
    a = array("f")
    a.frombytes(r.content)
    assert list(a) == [1.0, 2.0, 3.0, 4.0]
    assert c.get("/api/voices/pack/xx_nope").status_code == 404
    assert c.get("/api/voices/pack/..%2Fevil").status_code == 404
    assert c.get("/api/voices/pack/AF_HEART").status_code == 404


def test_preview_endpoint_sends_blended_path(env):
    c, m, fake, tmp = env
    r = c.post("/api/voices/blend", json={"parts": [{"voice": "af_heart", "weight": 1},
                                                    {"voice": "bm_george", "weight": 1}]})
    assert r.status_code == 200 and r.headers["content-type"] == "audio/mpeg"
    sent = fake.posts[-1]
    assert sent["voice"].endswith(".safetensors") and "blend-cache" in sent["voice"]
    assert sent["input"] == "Hi Casey, this is my blended voice."  # his name from site.json owner_name
    assert sent["lang_code"] in ("a", "b")
    assert c.post("/api/voices/blend", json={"parts": [{"voice": "xx_nope", "weight": 1}]}).status_code == 400


def test_saved_blends_round_trip_and_tts(env):
    c, m, fake, tmp = env
    body = {"name": "Warm Mix", "parts": [{"voice": "af_heart", "weight": 2}, {"voice": "bm_george", "weight": 1}]}
    saved = c.put("/api/voices/blends", json=body).json()
    assert saved["id"] == "my:warm-mix"
    # on disk (voices.json), and a fresh store reads it back
    on_disk = json.loads((tmp / "voices.json").read_text())
    assert on_disk["blends"]["warm-mix"]["name"] == "Warm Mix"
    again = VoiceStore(tmp / "voices.json").blends()
    assert again[0]["id"] == "my:warm-mix" and again[0]["parts"][0] == ["af_heart", 0.6667]
    # appears in the picker list and can be a session's voice
    lst = c.get("/api/voices").json()["data"]
    assert any(v["id"] == "my:warm-mix" and v["custom"] for v in lst)
    assert c.put("/api/sessions/s1/voice", json={"voice": "my:warm-mix"}).json()["voice"] == "my:warm-mix"
    assert c.post("/api/tts", json={"text": "hello", "voice": "my:warm-mix"}).status_code == 200
    assert fake.posts[-1]["voice"].endswith(".safetensors")
    # session voices and blends share the file without clobbering each other
    assert VoiceStore(tmp / "voices.json").get("s1")["voice"] == "my:warm-mix"
    assert c.delete("/api/voices/blends/warm-mix").status_code == 200
    assert c.delete("/api/voices/blends/warm-mix").status_code == 404
    # a deleted blend falls back to the default voice instead of failing
    assert c.post("/api/tts", json={"text": "hello", "voice": "my:warm-mix"}).status_code == 200
    assert fake.posts[-1]["voice"] == "af_heart"


def test_latin_text_with_chinese_voice_uses_english_pipeline(env):
    c, _, fake, _ = env
    c.post("/api/tts", json={"text": "hello there", "voice": "zf_xiaobei"})
    assert fake.posts[-1]["lang_code"] == "a"
    c.post("/api/tts", json={"text": "你好", "voice": "zf_xiaobei"})
    assert fake.posts[-1]["lang_code"] == "z"


def test_saved_speed_goes_to_four_synthesis_stays_at_two(env):
    """Casey, 2026-11-12: [the owner's words, omitted]. The saved speed goes to 4; a clip is synthesized at most
    at 2 (the clients play it faster on top), so an old phone build sending 4 gets a 2x clip."""
    c, _, fake, _ = env
    assert c.put("/api/sessions/s1/voice", json={"speed": 4}).json()["speed"] == 4.0
    assert c.put("/api/sessions/s1/voice", json={"speed": 9}).json()["speed"] == 4.0
    assert c.put("/api/voices/defaults", json={"speed": 3.5}).json()["speed"] == 3.5
    for asked, sent in ((4, 2.0), (2.5, 2.0), (2, 2.0), (1.5, 1.5), (0.1, 0.5), (None, 1.0)):
        assert c.post("/api/tts", json={"text": "hello", "speed": asked}).status_code == 200
        assert fake.posts[-1]["speed"] == sent, (asked, fake.posts[-1]["speed"])
