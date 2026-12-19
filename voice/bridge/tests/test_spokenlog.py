"""The spoken log (app/spokenlog.py; Casey, 2026-12-10)
The page's batches, the bridge's own clips, the shell's
speech moved out of client.log, the file's protection and age, and a lint: speech the bridge makes,
or the iPhone shell asks it for, cannot bypass the log."""

import asyncio
import json
import os
import re
import time
from pathlib import Path

import pytest

from app import proxy, spokenlog

APP = Path(__file__).resolve().parents[1] / "app"
SWIFT = Path(__file__).resolve().parents[2] / "ios" / "native" / "App" / "App"


@pytest.fixture
def sd(monkeypatch, tmp_path):
    d = tmp_path / "spoken"
    monkeypatch.setenv("FLEETVOICE_SPOKEN_DIR", str(d))
    monkeypatch.setattr(spokenlog, "_pruned_day", None)
    return d


def rows(d):
    return [json.loads(ln) for f in sorted(d.glob("*.jsonl")) for ln in f.read_text().splitlines()]


def test_a_page_batch_lands_with_its_words_and_only_known_fields(sd):
    n = spokenlog.record_page({"device": "dev-abc", "version": "9e01", "dropped": 3, "recs": [
        {"t": 1, "stage": "started", "said": "ab-1", "kind": "reply", "text": "The build passed.", "turn": "t1", "index": 0,
         "sid": "S1", "name": "CoinBot", "path": "hereSentence<onStreamEvent", "by": "app", "secret": "never kept"},
        {"t": 2, "stage": "refused", "kind": "reply", "text": "x" * 5000, "guard": "muted"},
        "not a record"]}, ip="100.1.2.3", ua="Mozilla/5.0 (iPhone; CPU iPhone OS 18_0)")
    assert n == 3
    got = rows(sd)
    assert got[0]["text"] == "The build passed." and got[0]["src"] == "page" and got[0]["device"] == "dev-abc"
    assert got[0]["ua"] == "iPhone" and "secret" not in got[0] and got[0]["path"] == "hereSentence<onStreamEvent"
    assert len(got[1]["text"]) == spokenlog.TEXT_MAX and got[1]["guard"] == "muted"
    assert got[2]["stage"] == "lost" and got[2]["n"] == 3  # the page's bound lost some: said so


def test_the_file_is_private_and_old_days_go(sd):
    now = time.time()
    sd.mkdir(parents=True)
    old = sd / (time.strftime("%Y-%m-%d", time.localtime(now - 20 * 86400)) + ".jsonl")
    old.write_text("{}\n")
    kept = sd / (time.strftime("%Y-%m-%d", time.localtime(now - 10 * 86400)) + ".jsonl")
    kept.write_text("{}\n")
    spokenlog.append([{"stage": "started", "text": "Hi."}], now)
    f = spokenlog.day_file(now)
    assert oct(f.stat().st_mode & 0o777) == "0o600"
    assert not old.exists() and kept.exists()  # 15 days kept


def test_never_raises_on_a_bad_folder(monkeypatch, tmp_path):
    blocker = tmp_path / "file"
    blocker.write_text("")
    monkeypatch.setenv("FLEETVOICE_SPOKEN_DIR", str(blocker / "spoken"))
    assert spokenlog.append([{"stage": "x"}]) == 0
    spokenlog.note_tts("Hi.", voice="v", speed=1.0, how="made", ms=1)


def test_the_shells_speech_leaves_client_log_for_the_spoken_log(sd):
    events = [{"t": 1, "ev": "mic-on"},
              {"t": 2, "ev": "spoken", "native": True, "stage": "started", "kind": "reply", "text": "Said away.",
               "turn": "t", "index": 1, "path": "native-bgvoice"}]
    rest = spokenlog.divert(events, "127.0.0.1", "Mozilla/5.0 (iPhone)")
    assert rest[0] == {"t": 1, "ev": "mic-on"}
    assert rest[1] == {"t": 2, "ev": "spoken", "stage": "started", "kind": "reply", "chars": 10}  # no words
    got = rows(sd)
    assert got[0]["src"] == "native" and got[0]["text"] == "Said away." and got[0]["path"] == "native-bgvoice"
    assert spokenlog.divert([{"ev": "x"}]) == [{"ev": "x"}]


class Resp:
    status_code = 200

    def __init__(self, content):
        self.content = content
        self.text = ""


class Client:
    def __init__(self):
        self.posts = []

    async def post(self, url, json=None, **kw):
        self.posts.append(json)
        return Resp(f"ID3{json['input']}".encode())


class Req:
    class client:
        host = "100.9.9.9"

    headers = {"user-agent": "App/1 CFNetwork/1568 Darwin/24.0.0"}


def test_every_clip_the_bridge_makes_is_a_row_with_its_said_id(sd, monkeypatch, tmp_path):
    monkeypatch.setenv("FLEETVOICE_TTS_LOG", str(tmp_path / "tts.log"))
    proxy.tts_cache_clear()
    monkeypatch.setattr(proxy, "client", lambda: Client())

    async def run():
        await proxy.tts(proxy.TTSRequest(text="Version 15.8.3 is out.", voice="af_heart", said="ab-7", path="page"), Req())
        await proxy.synth("Hello.", "af_heart", 1.0, Req(), path="native-bgvoice")
        await proxy.synth("Hello.", "af_heart", 1.0, Req(), path="native-bgvoice")  # the cache

    asyncio.run(run())
    got = rows(sd)
    assert [r["how"] for r in got] == ["made", "made", "hit"]
    assert got[0]["said"] == "ab-7" and got[0]["path"] == "page" and got[0]["text"] == "Version 15.8.3 is out."
    assert "fifteen" in got[0]["spelled"]  # what the engine read, when spelling changed it
    assert got[1]["src"] == "bridge" and got[1]["path"] == "native-bgvoice" and got[1]["ua"] == "iPhone"
    proxy.tts_cache_clear()


def test_an_older_page_without_said_still_works(sd):
    r = proxy.TTSRequest(text="Hi.", voice="af_heart", speed=1.0)
    assert r.said is None and r.path is None
    assert proxy.TTSRequest(text="Hi.", extra_field="ignored").text == "Hi."  # a newer page: extras ignored


def test_the_endpoints(sd, monkeypatch, tmp_path):
    """POST /api/spoken keeps a page's batch; POST /api/clientlog moves "spoken" events here and
    writes only their fact to client.log."""
    from fastapi.testclient import TestClient

    from app import main
    from app.sessions import SessionManager
    from app.voices import VoiceStore

    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    monkeypatch.setattr(main, "LOG_DIR", tmp_path / "logs")

    async def agents():
        return []

    main.app.state.mgr = SessionManager(VoiceStore(tmp_path / "voices.json"), tmp_path / "config",
                                        scratch_root=tmp_path / "scratch", agents_fetcher=agents, sdk_lister=lambda: [])
    try:
        with TestClient(main.app) as c:
            r = c.post("/api/spoken", json={"device": "dev-1", "recs": [{"t": 1, "stage": "started", "kind": "update", "text": "Updated."}]})
            assert r.json() == {"ok": True, "n": 1}
            assert c.post("/api/spoken", content=b"not json", headers={"content-type": "application/json"}).json() == {"ok": False}
            c.post("/api/clientlog", json={"events": [{"t": 2, "ev": "spoken", "stage": "started", "kind": "reply", "text": "Words away."}]})
    finally:
        del main.app.state.mgr
    got = rows(sd)
    assert [(r["src"], r["text"]) for r in got] == [("page", "Updated."), ("native", "Words away.")]
    client_log = (tmp_path / "logs" / "client.log").read_text()
    assert "Words away." not in client_log and '"chars": 11' in client_log


# ---------- the lint: speech the bridge makes cannot bypass the log ----------

def _src(name):
    return (APP / name).read_text()


def test_lint_every_synthesis_goes_through_synth_which_logs():
    proxy_src = _src("proxy.py")
    synth_body = proxy_src[proxy_src.index("async def synth("):proxy_src.index("def _spoken_note(")]
    assert synth_body.count("_spoken_note(") == 2, "synth logs the clip and its failure"
    # the voice service's speech endpoint: only _synthesize (logged by synth) and the warm-up (never played)
    for f in APP.glob("*.py"):
        s = f.read_text()
        for m in re.finditer(r"/v1/audio/speech", s):
            fn = re.findall(r"\n(?:async )?def (\w+)\(", s[:m.start()])[-1]
            assert (f.name, fn) in {("proxy.py", "_synthesize"), ("proxy.py", "warm_up")}, \
                f"{f.name} {fn}: a new speech path must go through proxy.synth (spoken log)"
    assert [f.name for f in APP.glob("*.py") if "_synthesize(" in f.read_text()] == ["proxy.py"]
    assert proxy_src.count("_synthesize(") == 2  # its definition and synth's one call


def test_lint_clientlog_diverts_spoken_events_before_writing():
    main = _src("main.py")
    body = main[main.index("async def client_log("):main.index('@app.post("/api/spoken")')]
    assert body.index("spokenlog.divert(") < body.index('LOG_DIR / "client.log"')


@pytest.mark.skipif(not SWIFT.is_dir(), reason="no iPhone sources here")
def test_lint_every_native_tts_request_names_its_path():
    """Since 2026-12-17 (028de70) the iPhone shell makes its speech on the phone and asks the Mac's
    api/tts nowhere. Any request that does (an old or a new one) must send a path, and every
    PTTHTTP.tts caller names its own (the bridge's spoken log row)."""
    found = []
    for f in SWIFT.glob("*.swift"):
        s = f.read_text()
        for m in re.finditer(r'URL\(string: "api/tts"', s):
            found.append(f.name)
            assert '"path"' in s[m.start():m.start() + 600], f"{f.name}: api/tts without a path"
        for m in re.finditer(r"PTTHTTP\.tts\(", s):
            assert "path:" in s[m.start():m.start() + 200], f"{f.name}: PTTHTTP.tts without path:"
    assert set(found) <= {"BgVoice.swift", "PushToTalkLink.swift"}, f"a new api/tts request in {found}"
    bg = (SWIFT / "BgVoice.swift").read_text()
    assert 'NativeEventLog.shared.send("spoken", said)' in bg  # its own speech, as it starts
