"""What the Mac says aloud for alerts and pokes: short, and read as words."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402


def test_alert_speaks_only_the_first_sentence():
    assert fleet._spoken_first("Build failed on workmac. Check the logs and retry.") == "Build failed on workmac."


def test_alert_speech_is_capped_at_fifteen_words():
    said = fleet._spoken_first(" ".join(["word"] * 30))
    assert len(said.split()) == 15 and said.endswith(".")


def test_poke_wait_is_said_in_words():
    assert fleet._spoken_wait(12) == "12 minutes"
    assert fleet._spoken_wait(1) == "1 minute"
    assert fleet._spoken_wait(95) == "1.6 hours"
