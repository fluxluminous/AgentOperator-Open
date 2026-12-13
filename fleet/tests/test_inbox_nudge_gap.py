"""A nudge that says N messages wait must bring them, or say plainly why not (Dec 7, 2026).

ZestFX on bluemac, twice on Dec 6 (the 10:05 and 23:50 batches): its prompt said [the owner's words, omitted]
, no message text came with the turn, and it
read ~/.agentoperator/fleet/inbox/<session>.jsonl itself. bluemac cannot be read from here. On
redmac the same day: 13 inbox files named by an 8-character session id or by a name with no session
here ("56e90419.jsonl", "TideOS.jsonl"), written when another Mac's fleet addressed a session that
way. No turn ever reads them, and the sender was told "delivered" (TideOS's 23:51 loop report to
OperatorLab is one). Now: a short id resolves to its full id, a name or id with no session here is
refused, files already stranded arrive with the session's next turn (marked late), and a nudge whose
count is not met says so in the turn and in inbox-delivery.jsonl, with the reason.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_inbox_nudge_gap.py -q
"""
import json
import sys
import time
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402

SID = "56e90419-0000-ca48-2430-2e7c823bac77"


@pytest.fixture()
def fx(tmp_path, monkeypatch):
    d = tmp_path / "fleet"
    (d / "inbox").mkdir(parents=True)
    for name, path in {"FLEET_DIR": d, "INBOX_DIR": d / "inbox", "STATUS_LOG": d / "status.jsonl",
                       "PERSONAS": d / "personas.json", "LINEAGE": d / "lineage.json",
                       "MESSAGES_LOG": d / "messages.jsonl", "HOSTS": d / "hosts.json",
                       "POLICY": d / "policy.json", "AUTOWAKE_STATE": d / "autowake.json"}.items():
        monkeypatch.setattr(fleet, name, path)
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_hosted_sessions", lambda: {})
    monkeypatch.setattr(fleet, "_predecessors", lambda sid, succ=None: [])
    (d / "personas.json").write_text(json.dumps({SID: {"name": "OperatorLab", "cwd": str(tmp_path)}}))
    return d


def _row(text, ts, frm="TideOS"):
    return json.dumps({"from": frm, "text": text, "ts": ts, "priority": 1}) + "\n"


def _context(capsys) -> str:
    out = capsys.readouterr().out.strip()
    if not out:
        return ""
    assert len(out.splitlines()) == 1  # one JSON object, never two
    return json.loads(out)["hookSpecificOutput"]["additionalContext"]


def test_a_short_id_resolves_to_the_full_one_and_an_unknown_target_is_refused(fx, monkeypatch, capsys):
    assert fleet._resolve("56e90419") == SID
    assert fleet._route("56e90419")[0] == SID
    monkeypatch.setattr(fleet, "_arriving_sender", lambda label, carried="": {
        "trust": "remote", "session_id": "sid-flow", "name": "TideOS", "machine": "bluemac"})
    monkeypatch.setattr(fleet, "_message_wake", lambda *a, **k: {"status": "not_requested"})
    fleet.cmd_msg(["56e90419", "loops rechecked", "TideOS", "--no-wake"])
    out = json.loads(capsys.readouterr().out)
    assert out["to"] == SID and (fx / "inbox" / f"{SID}.jsonl").exists()
    assert not (fx / "inbox" / "56e90419.jsonl").exists()
    fleet.cmd_msg(["TideOS", "hello", "x", "--no-wake"])  # TideOS has no session on this Mac
    out = json.loads(capsys.readouterr().out)
    assert "no such session 'TideOS' on redmac" in out["error"]
    assert not (fx / "inbox" / "TideOS.jsonl").exists()
    log = [json.loads(x) for x in fleet.MESSAGES_LOG.read_text().splitlines()]
    assert log[-1]["outcome"] == "refused" and log[-1]["target"] == "TideOS"


def test_messages_stranded_under_the_short_id_or_the_name_arrive_marked_late(fx, capsys):
    sent = time.time() - 3 * 3600
    (fx / "inbox" / "56e90419.jsonl").write_text(_row("loops rechecked, L-10 closed", sent))
    (fx / "inbox" / "operatorlab.jsonl").write_text(_row("an old note", sent - 60, "operator"))
    (fx / "inbox" / f"{SID}.jsonl").write_text(_row("a new one", time.time()))
    assert fleet._deliver_inbox(SID) == 3
    ctx = _context(capsys)
    assert "loops rechecked, L-10 closed" in ctx and "an old note" in ctx and "a new one" in ctx
    assert 'it was addressed to "56e90419", which no turn of yours read, so it arrives late' in ctx
    assert ctx.index("an old note") < ctx.index("loops rechecked") < ctx.index("a new one")
    assert sorted(p.name for p in (fx / "inbox").iterdir()) == []
    row = json.loads((fx / "inbox-delivery.jsonl").read_text().splitlines()[-1])
    assert row["delivered"] == 3 and sorted(row["aliases"]) == ["56e90419", "operatorlab"]


def test_a_nudge_with_nothing_to_bring_says_so_and_is_logged(fx, capsys):
    assert fleet._deliver_inbox(SID, expected=2) == 0
    ctx = _context(capsys)
    assert ctx.startswith("[fleet inbox] This prompt said 2 fleet messages were waiting; 0 arrived with this turn.")
    assert "None were found under this session's id (56e90419)" in ctx
    row = json.loads((fx / "inbox-delivery.jsonl").read_text().splitlines()[-1])
    assert row["nudge_n"] == 2 and row["delivered"] == 0 and row["miss"]


def test_a_nudge_after_the_messages_came_with_an_earlier_turn_says_when(fx, capsys):
    (fx / "inbox" / f"{SID}.jsonl").write_text(_row("one", time.time()) + _row("two", time.time()))
    assert fleet._deliver_inbox(SID) == 2  # a turn that started just before the nudge was typed
    capsys.readouterr()
    assert fleet._deliver_inbox(SID, expected=2) == 0
    ctx = _context(capsys)
    assert "2 came with your turn at" in ctx and "before this prompt was typed" in ctx


def test_a_nudge_that_is_met_adds_no_note(fx, capsys):
    (fx / "inbox" / f"{SID}.jsonl").write_text(_row("one", time.time()))
    assert fleet._deliver_inbox(SID, expected=1) == 1
    ctx = _context(capsys)
    assert "one" in ctx and "This prompt said" not in ctx
    row = json.loads((fx / "inbox-delivery.jsonl").read_text().splitlines()[-1])
    assert row == dict(row, nudge_n=1, delivered=1) and "miss" not in row


def test_the_nudge_count_is_read_from_the_prompt():
    assert fleet.NUDGE_PROMPT.match(fleet._nudge_text(3)).group(1) == "3"
    assert fleet.NUDGE_PROMPT.match(fleet._nudge_text(1)).group(1) == "1"
    assert not fleet.NUDGE_PROMPT.match("You have 3 unread")
