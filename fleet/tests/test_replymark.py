"""replymark (Dec 7): the marker check behind the Stop hook's reply-marker gate. Pure."""
import json
import re
from pathlib import Path

import pytest

import replymark


@pytest.mark.parametrize("text", [
    "[needs you]\nShall I?", "[NEEDS]\nx", "[news]\nIt shipped.", "[ack]\nGot it.", "[quiet]\nx",
    "[attention]\nx", "[for Casey]\nx", "\n\n  [ack]  \nGot it.", "[ack]"])
def test_a_first_line_marker_counts(text):
    assert replymark.marked(text) and not replymark.needs_marker(text)


@pytest.mark.parametrize("text", [
    "Got it.", "[ack] Got it.", "Got it.\n[ack]", "**[news]**\nx", "[needs-you]\nx",
    "The whole file is saved and pushed."])
def test_no_marker_alone_on_the_first_line_needs_one(text):
    assert replymark.needs_marker(text)


@pytest.mark.parametrize("text", ["", "  \n ", "Handed over.", "Handed back."])
def test_nothing_to_mark(text):
    assert not replymark.needs_marker(text)


def test_the_refusal_is_short_and_fits_the_reply_length():
    short, long = replymark.refusal("Yes, pushed."), replymark.refusal("word " * 40)
    assert "same reply again, unchanged" in short and "do not repeat the reply" in long
    for r in (short, long):
        assert len(re.findall(r"[.!?](?:\s|$)", r)) <= 2 and "—" not in r


def test_markers_match_the_apps_table():
    js = (Path(__file__).resolve().parents[2] / "voice" / "web" / "background.js").read_text()
    table = json.loads(re.search(r"export const MARKS = (.*?);\n", js).group(1))
    marks = {m.lower() for v in table.values() for m in v if "{name}" not in m}
    assert marks == set(replymark.MARKERS)
    assert any("{name}" in m for v in table.values() for m in v)  # "[for {name}]": _FOR_HIM
