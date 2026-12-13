"""The Mac's word-to-sound step for the phone (app/phonemes.py, voice-service/g2p_worker.py).

Casey, 2026-11-18: the phone keeps making the audio, but speaks the Mac's phonemes, which ride
in the sentence event that already carries the text. Nothing may depend on it: no worker, a
slow one or a dead one means no "ph", and the text is exactly what it was.
"""

import json
import os
import sys
import threading
from pathlib import Path

import pytest

from app import phonemes, spoken
from app.chunker import SentenceChunker, Spoken, spoken_piece

VOICE = Path(__file__).resolve().parents[2]
CASES = json.loads((VOICE / "web" / "tests" / "spoken-cases.json").read_text())
# The test dictionary (web/tests/spoken-lexicon.txt), never the household's own voice/pronounce.txt.
LEX = (VOICE / "web" / "tests" / "spoken-lexicon.txt").read_text()


@pytest.fixture(autouse=True)
def _test_dictionary(monkeypatch):
    saved = spoken.LEXICON_TEXT
    monkeypatch.setattr(spoken, "LEXICON_TEXT", LEX)
    spoken.set_lexicon(LEX)
    yield
    spoken.set_lexicon(saved)


REAL_PY = Path(os.environ.get("FLEETVOICE_G2P_PYTHON", "/Users/sam/code/AgentOperator/voice/voice-service/.venv/bin/python"))


def test_chunker_sentences_keep_the_unspelled_form():
    c = SentenceChunker()
    out = c.feed("Shipped macOS 15.8.3 for $20 on ESP32. Done.\n") + c.flush()
    assert out == ["Shipped mac O S fifteen point eight point three for twenty dollars on E S P thirty two.", "Done."]
    assert isinstance(out[0], Spoken) and out[0].plain == "Shipped macOS 15.8.3 for $20 on ESP32."
    assert json.dumps({"text": out[0]}) == json.dumps({"text": str(out[0])})  # serializes as the text
    assert spoken_piece("**Hi** `ls -la` there.").plain == "Hi a command there."


def test_g2p_spelling_keeps_only_what_misaki_gets_wrong():
    g = spoken.spell_for_g2p
    # misaki reads these itself (checked on its phoneme output, 2026-11-18): left as written
    for t in ["It hits 50% now.", "That is 1,299 items.", "Pi is 3.14.", "Flash the ESP32-H2 and nRF54L15.",
              "The V3 fix on an M1.", "Ping Tomas about TideKit on workmac with Xcode."]:
        assert g(t) == t, t
    # misaki reads these wrongly too: spelled as before
    assert g("macOS 15.8.3 at 9:05 and 7am.") == "macOS fifteen point eight point three at nine oh five and seven A em."
    assert g("It costs $20, 50% of that.") == "It costs twenty dollars, 50% of that."
    assert g("The offset is -5, ~200 in 5-10 s.") == "The offset is minus 5, about 200 in 5 to 10 s."
    assert g("At 1.25x, 100ms, on 11/18/2026, 1/2 a cup, Nov 17.") == (
        "At one point two five times, one hundred milliseconds, on November eighteenth, twenty twenty six, "
        "one half a cup, November 17.")


def test_g2p_present_read_is_reed_past_stays():
    # Casey, 2026-12-05: [the owner's words, omitted]. misaki
    # gets "reed" as ɹˈid; a past "read" is left for its own tagging (checked 2026-12-06).
    g = spoken.spell_for_g2p
    assert g("Can you read it aloud? I'll read the log.") == "Can you reed it aloud? I'll reed the log."
    assert g("It is read-only.") == "It is reed-only."
    for t in ["I read it yesterday.", "It was read aloud.", "I have read the file."]:
        assert g(t) == t, t


def test_g2p_dictionary_is_misakis_own_override_once_known():
    saved = (dict(spoken._g2p_ipa))
    try:
        spoken.set_g2p_phonemes({})
        assert spoken.spell_for_g2p("Ask Gnocchi on kitchenmac.") == "Ask nyo kee on kitchen mac."  # before the worker is warm
        spoken.set_g2p_phonemes({"Gnocchi": "njˈOki", "kitchenmac": "kˈɪʧən mˈæk"})
        assert spoken.spell_for_g2p("Ask Gnocchi on kitchenmac, gnocchi.") == (
            "Ask [Gnocchi](/njˈOki/) on [kitchenmac](/kˈɪʧən mˈæk/), [gnocchi](/njˈOki/).")
        assert spoken.spell_for_g2p("Tomas and TideKit") == "Tomas and TideKit"  # [old phone] entries: not for misaki
        assert spoken.spell_for_speech("Tomas and TideKit") == "toe mahss and tide kit"  # still for the old phone
    finally:
        spoken.set_g2p_phonemes(saved)


def test_dictionary_sections():
    rows = spoken.parse_lexicon_sections(LEX)
    mac = {w for w, _, m in rows if m}
    old = {w for w, _, m in rows if not m}
    assert {"Gnocchi", "Kokoro", "Quinoa", "Zorvia", "kitchenmac", "DevBot", "launchd", "securityd"} <= mac
    assert {"TideKit", "Tomas", "Xcode", "GitHub", "OS", "ID", "workmac"} <= old
    assert dict((w, s) for w, s, _ in rows)["kitchenmac"] == "kitchen mac"
    assert set(spoken.g2p_entries()) == mac


def test_no_worker_means_no_phonemes_and_the_same_event(monkeypatch):
    monkeypatch.setattr(phonemes, "_wanted", False)
    assert phonemes.fields(spoken_piece("Hello 15.8.3.")) == {}
    monkeypatch.setattr(phonemes, "_wanted", True)
    monkeypatch.setattr(phonemes, "_worker", phonemes.Worker(python=Path("/nonexistent/python")))
    assert phonemes.fields(spoken_piece("Hello.")) == {}  # cannot start: nothing, at once
    monkeypatch.setenv("FLEETVOICE_PHONEMES", "0")
    assert phonemes.fields(spoken_piece("Hello.")) == {}


class FakeProc:
    """A worker that answers each request (or never, when slow)."""

    def __init__(self, answer):
        self.answer, self.lines = answer, []
        r, w = os.pipe()
        self.stdout = os.fdopen(r, "r", encoding="utf-8")
        self._w = os.fdopen(w, "w", encoding="utf-8")
        me = self

        class In:
            def write(self, s):
                me.lines.append(json.loads(s))
                a = me.answer(me.lines[-1])
                if a is not None:
                    me._w.write(json.dumps(a) + "\n")
                    me._w.flush()

            def flush(self):
                pass

            def close(self):
                pass

        self.stdin = In()

    def poll(self):
        return None

    def terminate(self):
        self._w.close()


def _worker_with(answer):
    w = phonemes.Worker()
    w.proc = FakeProc(answer)
    threading.Thread(target=w._read, args=(w.proc,), daemon=True).start()
    w.ready.set()
    return w


def test_phonemes_ride_in_the_event_from_the_unspelled_text(monkeypatch):
    seen = []

    def answer(req):
        seen.append(req["t"])
        return {"id": req["id"], "ps": ["ðə fˈIv dˈɑləɹz."]}
    monkeypatch.setattr(phonemes, "_wanted", True)
    monkeypatch.setattr(phonemes, "_worker", _worker_with(answer))
    s = spoken_piece("The $5 on ESP32.")
    assert phonemes.fields(s) == {"ph": ["ðə fˈIv dˈɑləɹz."]}
    assert seen == ["The five dollars on ESP32."]  # money spelled (misaki slips), ESP32 left to misaki
    assert phonemes.status()["ok"] == 1


def test_slow_or_bad_answers_mean_no_phonemes(monkeypatch):
    monkeypatch.setattr(phonemes, "_wanted", True)
    monkeypatch.setattr(phonemes, "_worker", _worker_with(lambda req: None))  # never answers
    monkeypatch.setattr(phonemes, "TIMEOUT_S", 0.05)
    assert phonemes.fields(spoken_piece("Hello there.")) == {}
    monkeypatch.setattr(phonemes, "_worker", _worker_with(lambda req: {"id": req["id"], "err": "boom"}))
    assert phonemes.fields(spoken_piece("Hello there.")) == {}
    monkeypatch.setattr(phonemes, "_worker", _worker_with(lambda req: {"id": req["id"], "ps": ["x" * 511]}))
    assert phonemes.fields(spoken_piece("Hello there.")) == {}  # over Kokoro's 510 a pass


@pytest.mark.skipif(not REAL_PY.exists(), reason="the voice service's Python is not on this Mac")
def test_the_real_worker_matches_the_voice_service():
    """The worker is mlx-audio's own KokoroPipeline (model=False): the phonemes the Mac speaks."""
    w = phonemes.Worker(python=REAL_PY)
    try:
        assert w.start()
        assert w.ready.wait(60)
        ps = w.phonemize("Ask about macOS today.", timeout=5)
        assert ps and "mˌækˌOˈɛs" in ps[0]
        long = " ".join(["This sentence is long enough to need more than one pass."] * 12)
        ps = w.phonemize(long, timeout=10)
        assert ps and len(ps) >= 2 and all(len(p) <= 510 for p in ps)
    finally:
        w.stop()
