"""Every agent's expected name (fleet/agentnames.py), kept on its registry entry by the revive
pass (fleet.py _agent_titles) and used by account reconnect. Casey, Dec 9, 2026, 3:16 AM: [the owner's words, omitted]

The cases are goldmac's sessions as they were at 3:40 AM that night."""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import account  # noqa: E402
import agentnames as an  # noqa: E402
import fleet  # noqa: E402

NUDGE = "[fleet] You have 1 unread fleet inbox message; they arrive with this prompt. (Branch)"


def test_goldmac_cases():
    # CoinBot: launched as CoinProjects, renamed CoinBot by the operator; persona "coinbot"
    e = {"name": "coinbot"}
    assert an.resolve(e, "CoinProjects", "profit", "CoinProjects", {}, "CoinBot") == (
        "CoinBot", "its Claude title, one of its own names")
    # Sketch2CNC: its title became the fleet's nudge after a copy; the launch name stands
    want = an.expected({"name": "sketch2cnc"}, "Sketch2CNC", "s2cnc", "Sketch2CNC", {}, NUDGE)
    assert want == "Sketch2CNC"
    assert an.verdict(NUDGE, "user", want) == "fix"
    # InkBot: Claude's automatic name
    assert an.verdict("inkbot-49", "derived", "InkBot") == "fix"
    # ZestFX: "ZestFX redmac" may be a person's choice: left alone, reported
    assert an.expected({"name": "ZestFX-Discord"}, "ZestFX", "zestfx", "ZestFX", {}, "ZestFX redmac") == "ZestFX"
    assert an.verdict("ZestFX redmac", "user", "ZestFX") == "differs"
    # case is never fought
    assert an.verdict("operator", "user", "OPERATOR") == "ok"


def test_recorded_title_survives_a_garbled_one_and_the_map_wins():
    e = {"name": "coinbot", "title": "CoinBot"}
    assert an.expected(e, "CoinProjects", "profit", "", {}, NUDGE) == "CoinBot"
    assert an.expected(e, "CoinProjects", "profit", "", {"profit": "Coin Bot"}, "CoinBot") == "Coin Bot"
    # with a map, another of its own names is safe to correct
    assert an.verdict("CoinProjects", "user", "Coin Bot", own=["CoinProjects"]) == "fix"
    # a fleet launch with no name in its command: its tmux session "so-<Name>"
    assert an.expected({"name": "x"}, "", "so-OperatorLab", "", {}, "") == "OperatorLab"
    assert an.expected(None, "", "", "", {}, "") == ""


def test_garbled():
    for t in ("", "  ", NUDGE, "do the thing (Branch)", "x" * 61, "two\nlines"):
        assert an.garbled(t), t
    for t in ("CoinBot", "ZestFX redmac", "OPERATOR"):
        assert not an.garbled(t), t


class FakeIO:
    def __init__(self, procs, records):
        self._procs, self._records = procs, records

    def procs(self):
        return self._procs

    def records(self):
        return self._records


def test_revive_pass_writes_the_title_and_logs_who_and_why(tmp_path, monkeypatch):
    reg = {"sid-v": {"name": "sketch2cnc", "cwd": "/x/Sketch-to-CNC"},
           "sid-gone": {"name": "old"}}
    personas = tmp_path / "personas.json"
    personas.write_text(json.dumps(reg))
    log = tmp_path / "agent-names.jsonl"
    monkeypatch.setattr(fleet, "PERSONAS", personas)
    monkeypatch.setattr(fleet, "AGENT_NAMES_LOG", log)
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "_note_launch_records", lambda reg: None)
    monkeypatch.setattr(fleet, "_account_names", lambda: {})
    io = FakeIO([(101, 1, "claude --remote-control Sketch2CNC -c"), (5, 1, "zsh")],
                {101: {"pid": 101, "sessionId": "sid-v", "tmux": "s2cnc:@1.%3", "name": NUDGE, "nameSource": "user"},
                 7: {"pid": 7, "sessionId": "sid-gone", "name": "stale"}})
    changes = fleet._agent_titles(records={"s2cnc": {"name": "Sketch2CNC"}}, io=io, by="revive")
    assert [c["to"] for c in changes] == ["Sketch2CNC"]
    saved = json.loads(personas.read_text())
    assert saved["sid-v"]["title"] == "Sketch2CNC" and "title" not in saved["sid-gone"]
    row = json.loads(log.read_text().splitlines()[0])
    assert row["by"] == "revive" and row["why"] == "launch name" and row["session_id"] == "sid-v"
    # the next pass changes nothing and writes nothing
    assert fleet._agent_titles(records={}, io=io, by="revive") == []
    assert len(log.read_text().splitlines()) == 1


def test_account_reconnect_uses_the_expected_name(monkeypatch):
    """account_reconnect registered the launch name: CoinBot (renamed after launch) would have
    come back as CoinProjects in the Claude app."""
    assert account.proper_name("CoinProjects", "profit", {}, {"name": "coinbot"}, "CoinBot") == "CoinBot"
    assert account.proper_name("CoinProjects", "profit", {}, {"name": "coinbot", "title": "CoinBot"},
                               NUDGE) == "CoinBot"
    assert account.proper_name("DeskBot", "deskbot", {"deskbot": "Biz"}) == "Biz"
    assert account.proper_name("", "so-DemoBot", {}) == "DemoBot"
