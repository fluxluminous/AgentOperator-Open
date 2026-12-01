"""Persona names resolve to session ids, exactly first, then ignoring case."""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402


def _with(reg, monkeypatch):
    monkeypatch.setattr(fleet, "_personas", lambda: reg)


def test_exact_name(monkeypatch):
    _with({"a": {"name": "DevBot"}, "b": {"name": "operator"}}, monkeypatch)
    assert fleet._resolve("DevBot") == "a"
    assert fleet._resolve("operator") == "b"


def test_case_insensitive_name(monkeypatch):
    _with({"a": {"name": "DevBot"}, "b": {"name": "operator"}}, monkeypatch)
    assert fleet._resolve("devbot") == "a"
    assert fleet._resolve("DEVBOT") == "a"


def test_ambiguous_case_is_left_alone(monkeypatch):
    _with({"a": {"name": "Bot"}, "b": {"name": "bot"}}, monkeypatch)
    assert fleet._resolve("BOT") == "BOT"
    assert fleet._resolve("bot") == "b"


def test_session_id_passes_through(monkeypatch):
    _with({"a": {"name": "DevBot"}}, monkeypatch)
    assert fleet._resolve("abcd1234-5678") == "abcd1234-5678"
