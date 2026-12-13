"""Catch-up summaries switched off (Casey, Dec 10, 2026, about 9:20 AM, by voice: [the owner's words, omitted]
and
[the owner's words, omitted]). Setting
replySummaries, global, default off: no pile, no model call, and the replies carry their texts so the
page plays each in full. On: exactly as before.
    cd voice/bridge && python -m pytest tests/test_reply_summaries_off_1210.py -q
"""

import asyncio
from pathlib import Path

import pytest

from app import main, pilesum
from app.pilesum import PileSummarizer
from app.receipts import ReceiptStore
from app.settings import SCHEMA, SettingsStore
from test_pilesum import FakeRunner, three
from test_relay import FakeTmux, make_mgr


@pytest.fixture(autouse=True)
def _short_replies_pile(monkeypatch):
    monkeypatch.setattr(pilesum, "PILE_MIN_WORDS", 0)
    monkeypatch.setattr(pilesum, "SUMMARY_SHARE", 100)


def summarizer(tmp_path, runner, on):
    st = ReceiptStore(tmp_path / "r.json")
    return st, PileSummarizer(st, tmp_path, runner=runner, debounce=0.05, on=on)


def test_the_setting_is_global_and_off_by_default(tmp_path):
    assert SCHEMA["replySummaries"]["scope"] == "global" and SCHEMA["replySummaries"]["default"] is False
    assert pilesum.enabled(tmp_path) is False  # no settings file: off
    SettingsStore(tmp_path / "settings.json").put("global", {"replySummaries": True}, "test")
    assert pilesum.enabled(tmp_path) is True
    SettingsStore(tmp_path / "settings.json").put("global", {"replySummaries": False}, "test")
    assert pilesum.enabled(tmp_path) is False


def test_off_no_pile_no_call_and_every_reply_carries_its_text(tmp_path):
    runner = FakeRunner()
    st, ps = summarizer(tmp_path, runner, on=lambda: False)
    three(st)
    asyncio.run(ps.check("s"))
    assert runner.calls == []  # no model call
    assert ps.pile("s") is None and ps.state("s") == {"pile": None}
    b = ps.brief("s")
    assert b["pile"] is None and b["count"] == 3
    assert [t["turn_id"] for t in b["turns"]] == ["ext-a", "ext-b", "ext-c"]  # in order
    assert [t["texts"] for t in b["turns"]] == [["The build passed.", "I pushed it."], ["Should I deploy it to greenmac too?"],
                                                ["Done.", "The logs are clean now."]]
    assert ps.heard("s", "anyhash") == {"ok": False, "marked": 0}


def test_on_the_pile_and_its_summary_are_unchanged(tmp_path):
    runner = FakeRunner()
    st, ps = summarizer(tmp_path, runner, on=lambda: True)
    three(st)
    asyncio.run(ps.check("s"))
    assert len(runner.calls) == 1
    b = ps.brief("s")
    assert b["pile"]["state"] == "ready" and "texts" not in b["turns"][0]


def test_the_bridge_reads_the_setting_live(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    m = make_mgr(tmp_path, FakeTmux(tmp_path / "x.jsonl", lambda p: []))
    three(m.receipts, "relay-1")
    ps = main._pile_summarizer(m)
    assert ps.on() is False and ps.brief("relay-1")["pile"] is None
    SettingsStore(Path(m.config_dir) / "settings.json").put("global", {"replySummaries": True}, "test")
    assert ps.on() is True and ps.brief("relay-1")["pile"]["count"] == 3
