

def test_greeting_per_session(tmp_path):
    from app.voices import VoiceStore
    v = VoiceStore(tmp_path / "voices.json")
    assert "greeting" not in v.get("s1")
    assert v.set("s1", None, None, greeting="Ready, {name}.")["greeting"] == "Ready, {name}."
    assert VoiceStore(tmp_path / "voices.json").get("s1")["greeting"] == "Ready, {name}."
    assert "greeting" not in v.get("s2")
    assert "greeting" not in v.set("s1", None, None, greeting="  ")


KOKORO_IDS = (
    "af_alloy af_aoede af_bella af_heart af_jessica af_kore af_nicole af_nova af_river af_sarah af_sky "
    "am_adam am_echo am_eric am_fenrir am_liam am_michael am_onyx am_puck am_santa bf_alice bf_emma "
    "bf_isabella bf_lily bm_daniel bm_fable bm_george bm_lewis ef_dora em_alex em_santa ff_siwis hf_alpha "
    "hf_beta hm_omega hm_psi if_sara im_nicola jf_alpha jf_gongitsune jf_nezumi jf_tebukuro jm_kumo pf_dora "
    "pm_alex pm_santa zf_xiaobei zf_xiaoni zf_xiaoxiao zf_xiaoyi zm_yunjian zm_yunxi zm_yunxia zm_yunyang"
).split()


def test_every_voice_has_style_note():
    from app.voices import load_styles
    st = load_styles()
    for vid in KOKORO_IDS:
        assert 2 <= len(st.get(vid, "").split()) <= 6, vid


def test_blend_style_and_custom(tmp_path):
    from app.voices import VoiceStore, blend_style
    assert blend_style([["af_heart", 0.6], ["af_bella", 0.4]]) == "blend: 60% Heart, 40% Bella"
    v = VoiceStore(tmp_path / "voices.json")
    v.save_blend("Mix", [["af_heart", 0.6], ["af_bella", 0.4]])
    assert v.blends()[0]["style"] == "blend: 60% Heart, 40% Bella"
    v._data["blends"]["mix"]["style"] = "my fave"
    assert v.blends()[0]["style"] == "my fave"


def test_system_voice_in_defaults(tmp_path):
    from app.voices import VoiceStore
    v = VoiceStore(tmp_path / "voices.json")
    assert "system_voice" not in v.defaults  # unset: the web client uses its default (bm_fable)
    v.set_defaults(None, None, system_voice="bm_george")
    v2 = VoiceStore(tmp_path / "voices.json")
    assert v2.defaults["system_voice"] == "bm_george"
    assert v2.defaults["voice"] == "af_heart"  # session default untouched
    assert v2.get("s1") == {"voice": "af_heart", "speed": 1.0}  # never a session's voice
    v2.set_defaults("af_bella", 1.2)
    assert VoiceStore(tmp_path / "voices.json").defaults["system_voice"] == "bm_george"


def test_system_voice_endpoint(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from app import main
    from app.voices import VoiceStore
    store = VoiceStore(tmp_path / "voices.json")

    class M:
        voices = store
    monkeypatch.setattr(main, "mgr", lambda request: M)
    c = TestClient(main.app)
    assert c.put("/api/voices/defaults", json={"system_voice": "bm_fable"}).json()["system_voice"] == "bm_fable"
    assert c.get("/api/voices/defaults").json()["system_voice"] == "bm_fable"
