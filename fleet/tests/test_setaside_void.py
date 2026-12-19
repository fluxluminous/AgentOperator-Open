"""Set-aside lines nobody typed (Dec 17, L-301): between the unsent-text net (L-299) and the box
reader fix (L-300), Claude Code's suggested prompt in RETRO_CORE's box was set aside 168 times, each
with a notice offering to send it. A void line is never sent and never offered; the same words for
one session are set aside once; a suggestion is never set aside; withdrawn notices leave the feed."""
import json
import subprocess
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "voice" / "bridge"))
import fleet  # noqa: E402
import panesend as ps  # noqa: E402
from test_box_reader import Ghost  # noqa: E402
from test_unsent_text import SID, rig  # noqa: E402,F401

BENCH = "Let's do the bench test tomorrow."


@pytest.fixture
def alerts_log(rig, monkeypatch):
    tmp = rig[4]
    monkeypatch.setattr(fleet, "ALERTS_LOG", tmp / "alerts.jsonl")
    monkeypatch.setattr(fleet, "ALERTS_WITHDRAWN", tmp / "alerts-withdrawn.jsonl")
    return tmp / "alerts.jsonl"


def offer(log: Path, rid: str, aid: str) -> None:
    with log.open("a") as f:
        f.write(json.dumps({"ts": time.time(), "priority": 1, "id": aid, "sid": SID, "kind": "unsent-set-aside",
                            "message": f'... "{BENCH}" ... (fleet.py setaside send {rid}).'}) + "\n")


def test_the_same_words_for_one_session_are_set_aside_once(tmp_path):
    log = tmp_path / "set-aside.jsonl"
    a = ps.set_aside(SID, "%892", BENCH, "fleet-pass", "bluemac", log)
    b = ps.set_aside(SID, "%892", "  Let's do the bench   test tomorrow.", "fleet-delivery", "bluemac", log)
    c = ps.set_aside("other", "%1", BENCH, "fleet-pass", "bluemac", log)
    assert a and a == b and c != a
    assert len(ps.set_aside_rows(log)) == 2


def test_text_that_reappears_after_each_clear_is_one_row_and_one_notice(rig):
    make, _jsonl, alerts, _n, tmp = rig
    p = make(box="Hand it to Nora.")
    for _ in range(4):
        fleet._unsent_pass(0)
        p.box = "Hand it to Nora."  # it comes back after every clear
    assert len(ps.set_aside_rows(tmp / "set-aside.jsonl")) == 1
    assert len(alerts) == 1


def test_a_suggestion_is_never_set_aside_nor_told_on_any_pass(rig, monkeypatch):
    _make, jsonl, alerts, _n, tmp = rig
    p = Ghost(jsonl)
    monkeypatch.setattr(subprocess, "run", p.run)
    for _ in range(3):
        assert fleet._unsent_pass(0) == []
    assert fleet._type_into_pane("%892", "[fleet] new note", SID).get("state") == "delivered"
    assert ps.set_aside_rows(tmp / "set-aside.jsonl") == [] and not alerts


def test_a_void_line_is_never_sent_and_never_offered(rig, monkeypatch):
    _make, _jsonl, alerts, _n, tmp = rig
    log = tmp / "set-aside.jsonl"
    rid = ps.set_aside(SID, "%892", BENCH, "fleet-pass", "bluemac", log)
    assert ps.set_aside_void([rid], "a suggested prompt", log) == [rid]
    assert ps.set_aside_void([rid], "again", log) == []  # marked once; the row stays
    rows = ps.set_aside_rows(log)
    assert len(rows) == 1 and rows[0]["void"]["reason"] == "a suggested prompt"
    typed = []
    monkeypatch.setattr(fleet, "_type_into_pane", lambda *a, **k: typed.append(a) or {"state": "delivered"})
    monkeypatch.setattr(fleet, "_persona_for", lambda sid: {"pane": "%892"})
    with pytest.raises(SystemExit) as e:
        fleet.cmd_setaside(["send", rid])
    assert "void" in str(e.value) and "nobody typed it" in str(e.value) and not typed
    assert fleet._unsent_tell(rows) == 0 and not alerts


def test_cleanup_voids_repeats_withdraws_their_notices_and_leaves_real_lines(rig, alerts_log, monkeypatch, capsys):
    _make, _jsonl, _alerts, _n, tmp = rig
    log = tmp / "set-aside.jsonl"
    # the old net wrote a repeat as a new row each pass: write them the old way
    for i in range(3):
        rid = f"sa-{i:x}-1"
        with log.open("a") as f:
            f.write(json.dumps({"id": rid, "ts": time.time(), "sid": SID, "pane": "%892", "text": BENCH}) + "\n")
        offer(alerts_log, rid, f"al{i}")
    real = ps.set_aside("s2", "%5", "half a thought", "fleet-pass", "bluemac", log)
    offer(alerts_log, real, "alreal")
    monkeypatch.setattr(fleet, "_unsent_capture", lambda pane: "")
    fleet.cmd_setaside(["cleanup"])
    out = json.loads(capsys.readouterr().out)
    assert out["suggestion_rows"] == 3 and out["voided"] == 3 and out["withdrawn"] == 3
    assert [x["text"] for x in out["live"]] == ["half a thought"]
    rows = {r["id"]: r for r in ps.set_aside_rows(log)}
    assert len(rows) == 4 and not rows[real].get("void")
    gone = {json.loads(x)["id"] for x in (tmp / "alerts-withdrawn.jsonl").read_text().splitlines()}
    assert gone == {"al0", "al1", "al2"}


def test_cleanup_voids_a_single_row_whose_words_are_the_panes_suggestion(rig, alerts_log, monkeypatch, capsys):
    _make, jsonl, _a, _n, tmp = rig
    log = tmp / "set-aside.jsonl"
    rid = ps.set_aside(SID, "%892", BENCH, "fleet-pass", "bluemac", log)
    monkeypatch.setattr(fleet, "_unsent_capture", lambda pane: Ghost(jsonl).screen())
    fleet.cmd_setaside(["cleanup"])
    assert json.loads(capsys.readouterr().out)["voided"] == 1
    assert ps.set_aside_rows(log)[0]["void"] and rid


def test_the_phone_feed_drops_a_withdrawn_alert(tmp_path):
    from app import phonealerts
    log = tmp_path / "alerts.jsonl"
    now = time.time()
    # quiet False: a priority 2 row raised in quiet hours is held, so the test reads the same at night
    log.write_text("".join(json.dumps({"ts": now - 5, "priority": 2, "id": i, "message": "hi " + i,
                                       "quiet": False}) + "\n"
                           for i in ("keep", "gone")))
    (tmp_path / "alerts-withdrawn.jsonl").write_text(json.dumps({"id": "gone"}) + "\n")
    feed = phonealerts.AlertFeed(log, clock=lambda: now)
    assert [a["id"] for a in feed.recent(0)] == ["keep"]
