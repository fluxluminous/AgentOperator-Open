"""voicepace.py: one speed, the same pace in every voice (web/voicepace.js, the same rule)."""
import json

from app import voicepace as vp

T = {"af_a": 0.8, "af_b": 1.2, "af_c": 1.0, "af_slow": 0.5, "af_fast": 2.0}


def test_factor_plain_unknown_blend():
    assert vp.pace_factor("af_a", tab=T) == 0.8
    assert vp.pace_factor("nobody", tab=T) == 1.0
    assert vp.pace_factor("my:x", [["af_a", 0.5], ["af_b", 0.5]], tab=T) == 1.0
    assert vp.pace_factor("my:y", [["af_a", 3], ["af_c", 1]], tab=T) == 0.85


def test_even_rate_and_clamp():
    assert vp.even_rate("af_a", tab=T) == 1.25
    assert vp.even_rate("af_b", tab=T) == 0.833
    assert vp.even_rate("af_slow", tab=T) == vp.EVEN_MAX
    assert vp.even_rate("af_fast", tab=T) == vp.EVEN_MIN


def test_off_is_old_behaviour():
    for v in ("af_a", "af_b", "af_slow", "nobody"):
        assert vp.even_rate(v, on=False, tab=T) == 1.0
        assert vp.even_speed(2, v, on=False, tab=T) == 2.0
    assert vp.even_speed(None, "af_a", tab=T) is None


def test_even_speed_same_pace():
    a = T["af_a"] * vp.even_speed(2, "af_a", tab=T)
    b = T["af_b"] * vp.even_speed(2, "af_b", tab=T)
    assert abs(a - b) < 0.01
    assert vp.even_speed(4, "af_a", tab=T) == 4.0  # clamped to the saved speed's range


def test_table_matches_web_data():
    data = json.loads(vp.PACE_FILE.read_text())
    assert len(data["factor"]) >= 54
    js = (vp.PACE_FILE.parent.parent.parent / "web" / "voicepace-data.js").read_text()
    body = json.loads(js[js.index("{"): js.rindex("}") + 1])
    assert body == data["factor"]


class _Mgr:
    def __init__(self, tmp, on):
        self.config_dir = tmp
        (tmp / "settings.json").write_text(json.dumps({"global": {"voicePaceEven": {"value": on}}}))


def test_paced_speed_setting(tmp_path):
    on = vp.paced_speed(_Mgr(tmp_path, True), "af_river", 2)
    assert on < 2  # af_river is faster than the median: slowed a little
    assert vp.paced_speed(_Mgr(tmp_path, False), "af_river", 2) == 2.0


def test_clip_samples_and_log_factors():
    ev = [
        {"ev": "tts-local", "chars": 100, "sec": 5, "voice": "af_a"},
        {"ev": "tts-local", "chars": 100, "sec": 4, "voice": "blend", "blend": "my:x"},
        {"ev": "tts-local", "chars": 10, "sec": 1, "voice": "af_a"},  # too short
        {"ev": "tts-first-audio", "chars": 100, "sec": 5, "voice": "af_a"},
        {"ev": "tts-local", "chars": 100, "sec": 0, "voice": "af_b"},
    ]
    s = vp.clip_samples(ev)
    assert s == {"af_a": [20.0], "my:x": [25.0]}
    samples = {"af_a": [20.0] * 3, "af_b": [24.0] * 3, "af_c": [18.0] * 3, "my:x": [22.0] * 3, "af_d": [30.0]}
    mac = {"af_a": 1.0, "af_b": 1.0, "af_c": 1.0, "af_d": 1.2}
    f = vp.log_factors(samples, mac, min_n=3)
    assert set(f) == {"af_a", "af_b", "af_c", "my:x"}  # af_d: too few clips
    assert f["af_a"]["factor"] == 1.0 and f["af_b"]["factor"] == 1.2 and f["af_c"]["factor"] == 0.9
    assert f["my:x"]["factor"] == 1.1  # a blend: its own measured value
    # After evening every logged voice sounds the same (pace / factor).
    heard = {v: samples[v][0] / f[v]["factor"] for v in f}
    assert max(heard.values()) - min(heard.values()) < 0.01
    assert vp.log_factors({}, mac) == {}


def test_logged_factors_in_table():
    data = json.loads(vp.PACE_FILE.read_text())
    for v, row in (data.get("log") or {}).items():
        assert data["factor"][v] == row["factor"]
    for v, f in (data.get("mac_factor") or {}).items():
        if v not in (data.get("log") or {}):
            assert data["factor"][v] == f
