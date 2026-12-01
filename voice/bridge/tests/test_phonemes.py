"""The Mac's word-to-sound step for the phone (app/phonemes.py, voice-service/g2p_worker.py).

The phone keeps making the audio, but speaks the Mac's phonemes, which ride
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
REAL_PY = Path(os.environ.get("FLEETVOICE_G2P_PYTHON", "/Users/alex/code/AgentOperator/voice/voice-service/.venv/bin/python"))


def test_chunker_sentences_keep_the_unspelled_form():
    c = SentenceChunker()
    out = c.feed("Tested macOS 15.8.3 at 9:05 on ESP32. Done.\n") + c.flush()
    assert out == ["Tested mac O S fifteen point eight point three at nine oh five on E S P thirty two.", "Done."]
    assert isinstance(out[0], Spoken) and out[0].plain == "Tested macOS 15.8.3 at 9:05 on ESP32."
    assert json.dumps({"text": out[0]}) == json.dumps({"text": str(out[0])})  # serializes as the text
    assert spoken_piece("**Hi** `ls -la` there.").plain == "Hi a command there."


def test_g2p_spelling_keeps_only_what_misaki_gets_wrong():
    g = spoken.spell_for_g2p
    # misaki reads these itself (checked on its phoneme output): left as written
    for t in ["It hits 50% now.", "That is 1,299 items.", "Pi is 3.14.", "Flash the QZ32-K7 and mDB54L15.",
              "The V3 fix on an M1.", "Robin left TideKit open on workmac with Xcode."]:
        assert g(t) == t, t
    # misaki reads these wrongly too: spelled as before
    assert g("macOS 15.8.3 at 9:05 and 7am.") == "macOS fifteen point eight point three at nine oh five and seven A em."
    assert g("Bake 1/2 a tray, 50% of that.") == "Bake one half a tray, 50% of that."
    assert g("The offset is -5, ~200 in 5-10 s.") == "The offset is minus 5, about 200 in 5 to 10 s."
    assert g("At 1.25x, 100ms, on 3/14/2027, 1/2 a tray, Mar 14.") == (
        "At one point two five times, one hundred milliseconds, on March fourteenth, twenty twenty seven, "
        "one half a tray, March 14.")


def test_g2p_dictionary_is_misakis_own_override_once_known():
    saved = (dict(spoken._g2p_ipa))
    try:
        spoken.set_g2p_phonemes({})
        assert spoken.spell_for_g2p("Ask Kokoro on kitchenmac.") == "Ask Koh koh roh on kitchen mac."  # before the worker is warm
        spoken.set_g2p_phonemes({"Kokoro": "kOkˈOɹO", "kitchenmac": "kˈɪʧən mˈæk"})
        assert spoken.spell_for_g2p("Ask Kokoro on kitchenmac, kokoro.") == (
            "Ask [Kokoro](/kOkˈOɹO/) on [kitchenmac](/kˈɪʧən mˈæk/), [kokoro](/kOkˈOɹO/).")
        assert spoken.spell_for_g2p("Xcode and TideKit") == "Xcode and TideKit"  # [old phone] entries: not for misaki
        assert spoken.spell_for_speech("Xcode and TideKit") == "ex code and tide kit"  # still for the old phone
    finally:
        spoken.set_g2p_phonemes(saved)


def test_dictionary_sections():
    rows = spoken.parse_lexicon_sections((VOICE / "pronounce.txt").read_text())
    mac = {w for w, _, m in rows if m}
    old = {w for w, _, m in rows if not m}
    assert {"Kokoro", "kitchenmac", "DevBot", "launchd", "securityd"} <= mac
    assert {"TideKit", "Xcode", "GitHub", "OS", "ID", "tmux"} <= old
    assert dict((w, s) for w, s, _ in rows)["kitchenmac"] == "kitchen mac"  # the file's own entry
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
        return {"id": req["id"], "ps": ["ðə ˈʌvən."]}
    monkeypatch.setattr(phonemes, "_wanted", True)
    monkeypatch.setattr(phonemes, "_worker", _worker_with(answer))
    s = spoken_piece("The oven at 9:05 on ESP32.")
    assert phonemes.fields(s) == {"ph": ["ðə ˈʌvən."]}
    assert seen == ["The oven at nine oh five on ESP32."]  # the time spelled (misaki slips), ESP32 left to misaki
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
