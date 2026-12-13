"""The spoken log's reader (fleet/spokenlog.py, `fleet.py spoken`, the fleet tool spoken_log) and
fleet.py's own `say` lines (Casey, 2026-12-10: [the owner's words, omitted]
)."""

import json
import time

import pytest

import spokenlog


@pytest.fixture
def sd(monkeypatch, tmp_path):
    d = tmp_path / "spoken"
    monkeypatch.setenv("FLEETVOICE_SPOKEN_DIR", str(d))
    return d


NOW = time.mktime((2026, 12, 10, 12, 31, 0, 0, 0, -1))


def write(d, rows, day=NOW):
    """Rows into the day file the bridge would use for `day` (the reader picks files by name)."""
    d.mkdir(parents=True, exist_ok=True)
    f = d / (time.strftime("%Y-%m-%d", time.localtime(day)) + ".jsonl")
    with open(f, "a") as fh:
        for r in rows:
            fh.write(json.dumps(r) + "\n")


def page(at, **kw):
    return {"at": NOW - at, "src": "page", "device": "dev-1", "ua": "iPhone", **kw}


ROWS = [
    page(60, stage="queued", said="a1", kind="reply", text="The build passed.", sid="S1abcdef9", name="CoinBot", turn="t1", index=0,
         path="hereSentence<onStreamEvent"),
    page(59, stage="started", said="a1", kind="reply", text="The build passed.", sid="S1abcdef9", name="CoinBot", turn="t1", index=0),
    page(58, stage="finished", said="a1", kind="reply", sid="S1abcdef9", name="CoinBot", turn="t1", index=0, sec=1.4, dur=1.4),
    page(50, stage="queued", said="a2", kind="update", text="Updating, one moment.", by="app"),
    page(49, stage="started", said="a2", kind="update", text="Updating, one moment."),
    page(48, stage="cut", said="a2", kind="update", sec=0.6, dur=1.5, end="flush", path="stopForTalk<onSpeechStart"),
    page(40, stage="refused", kind="reply", text="Old words.", sid="S2", name="FitBot", guard="another-device"),
    {"at": NOW - 30, "src": "bridge", "stage": "tts", "text": "Said away.", "how": "made", "ms": 300, "path": "native-bgvoice"},
    {"at": NOW - 29, "src": "bridge", "stage": "tts", "text": "The build passed.", "how": "hit", "ms": 1, "path": "page", "said": "a1"},
    {"at": NOW - 28, "src": "bridge", "stage": "tts", "text": "Ahead.", "how": "made", "ms": 1, "path": "page-ahead"},
]


def test_the_default_view_says_what_was_heard_and_why_not(sd):
    write(sd, ROWS)
    got = spokenlog.query(n=50, now=NOW)
    assert [(r["stage"], r.get("text")) for r in got] == [
        ("started", "The build passed."), ("started", "Updating, one moment."), ("cut", "Updating, one moment."),
        ("refused", "Old words."), ("tts", "Said away.")]  # the shell's clip no page reported is shown
    assert len(spokenlog.query(n=50, all_stages=True, now=NOW)) == len(ROWS)


def test_filters(sd):
    write(sd, ROWS)
    assert [r["text"] for r in spokenlog.query(session="fit", now=NOW)] == ["Old words."]
    assert [r["text"] for r in spokenlog.query(session="S1abc", now=NOW)] == ["The build passed."]
    assert [r["stage"] for r in spokenlog.query(kind="update", now=NOW)] == ["started", "cut"]
    assert [r["stage"] for r in spokenlog.query(stage="finished,cut", now=NOW)] == ["finished", "cut"]
    assert [r["text"] for r in spokenlog.query(text="BUILD", now=NOW)] == ["The build passed."]
    assert [r["text"] for r in spokenlog.query(since="45s", now=NOW)] == ["Old words.", "Said away."]
    assert len(spokenlog.query(n=2, now=NOW)) == 2
    with pytest.raises(ValueError):
        spokenlog.query(since="soonish", now=NOW)


def test_lines_are_short_and_readable_with_12_hour_times(sd):
    write(sd, ROWS)
    lines = [spokenlog.fmt(r) for r in spokenlog.query(n=50, now=NOW)]
    assert lines[0].startswith("12:30:01 PM") and "said" in lines[0] and "CoinBot" in lines[0]
    assert '"The build passed."' in lines[0] and "[t t1 #0]" in lines[0]
    assert "0.6 of 1.5 s" in lines[2] and "flush" in lines[2] and "(stopForTalk<onSpeechStart)" in lines[2]
    assert "another-device" in lines[3]
    assert "native-bgvoice" in lines[4]
    assert spokenlog.parse_since("12:30 PM", NOW) == NOW - 60


def test_fleet_say_lines_are_logged(sd):
    spokenlog.note("CoinBot has been blocked 20 minutes", kind="reminder", path="fleet-poke", now=NOW, name="CoinBot")
    r = spokenlog.query(now=NOW + 1)[0]
    assert r["stage"] == "say" and r["src"] == "fleet" and r["kind"] == "reminder" and r["name"] == "CoinBot"
    assert oct(next(sd.glob("*.jsonl")).stat().st_mode & 0o777) == "0o600"


def test_cmd_and_tool(sd, capsys):
    import fleet

    now = time.time()  # the command reads the real clock: rows and their day file follow it
    write(sd, [dict(r, at=now - (NOW - r["at"])) for r in ROWS], day=now)
    fleet.cmd_spoken(["-n", "2", "--json"])
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] and len(out["lines"]) == 2 and out["rows"][-1]["text"] == "Said away."
    fleet.cmd_spoken(["--kind", "update"])
    assert "Updating, one moment." in capsys.readouterr().out
    assert fleet._spoken(since="nope")["ok"] is False


def test_no_log_on_this_mac(monkeypatch, tmp_path):
    import fleet

    monkeypatch.setenv("FLEETVOICE_SPOKEN_DIR", str(tmp_path / "absent"))
    r = fleet._spoken()
    assert r["ok"] and r["lines"] == [] and "bridge" in r["note"]
