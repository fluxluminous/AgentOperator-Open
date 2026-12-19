"""The operator is not a go-between (the owner, Dec 17, 4:54 PM and 6:10 PM, L-299; feature O-004).

His decision: the operator never carries another agent's question or need to him. When it learns an
agent needs him it pokes that agent to ask him itself (ask_agent_to_ask), so the ask is in his line
under the asking agent; its own asks (ask_owner on its own behalf) count as its own content, and an
ask_owner of the operator that repeats another agent's open ask is refused as a relay. Its role is a
fleet standard block written only into the operator's own folder. Temp files and fake sends only."""
import json

import pytest

import asks
import fleet
import operatorrole

T0 = 1_800_000_000.0
OPERATOR = {"trust": "verified", "session_id": "OP", "name": "operator", "machine": "redmac"}
PROFIT = {"trust": "verified", "session_id": "PB", "name": "coinbot", "machine": "redmac"}
TIMESHEET = "Timesheet for Dec 12 to 17, 38 hours: yes to log it, or what should change?"
CHECKED = ["timesheet mapping handoff", "OPEN_LOOPS.md"]


@pytest.fixture
def L(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "MESSAGES_LOG", tmp_path / "messages.jsonl")
    monkeypatch.setattr(fleet, "POKES_PATH", tmp_path / "operator-pokes.json")
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "redmac", "persona": "operator"})
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "OP")
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    monkeypatch.setattr(fleet, "_personas", lambda: {"PB": {"name": "coinbot"}})
    monkeypatch.setattr(fleet, "_follow", lambda sid: [sid])
    monkeypatch.setenv("FLEET_CLARIFY_FILTER", "off")

    class O:
        pass
    o = O()
    o.told = []
    monkeypatch.setattr(fleet, "_auto_wake", lambda sid, reason="", driven="": {"status": "woken"})
    monkeypatch.setattr(fleet, "_asks_tell_agent", lambda sid, machine, text, wake: (
        o.told.append((sid, machine, text, wake))))
    monkeypatch.setattr(fleet, "_sender_is_operator",
                        lambda s, mode="local": (s or {}).get("session_id") == "OP")
    o.ask = lambda text, who, now=T0: fleet._ask_owner_local(dict(who), text, list(CHECKED), now=now,
                                                             context="voice", shape="quick")
    o.ledger = lambda: json.loads((tmp_path / "asks.json").read_text())["asks"]
    return o


def test_the_operators_own_ask_is_recorded_under_the_operator(L):
    out = L.ask("Shall I restart the fleet on redmac tonight, after the last agent finishes?", OPERATOR)
    assert out["ok"] and out["recorded"], out
    rec = L.ledger()[out["id"]]
    assert rec["sid"] == "OP" and rec["source"] == "ask_owner"


def test_a_relayed_ask_is_refused_and_stays_under_the_asking_agent(L):
    first = L.ask(TIMESHEET, PROFIT)
    assert first["ok"], first
    out = L.ask(TIMESHEET, OPERATOR, now=T0 + 60)
    assert out["ok"] is False and out["refused"] == "relay"
    assert "coinbot" in out["why"] and out["earlier"]["id"] == first["id"]
    assert [r["sid"] for r in L.ledger().values()] == ["PB"]  # nothing recorded under the operator


def test_relay_of_ignores_the_operators_own_and_closed_asks():
    led = {"asks": {"A-1": {"id": "A-1", "sid": "OP", "state": "open", "text": TIMESHEET},
                    "A-2": {"id": "A-2", "sid": "PB", "state": "answered", "text": TIMESHEET}}}
    assert asks.relay_of(TIMESHEET, led, "OP") is None
    led["asks"]["A-3"] = {"id": "A-3", "sid": "PB", "state": "open", "agent": "coinbot",
                          "text": TIMESHEET}
    assert asks.relay_of(TIMESHEET, led, "OP")["id"] == "A-3"
    assert asks.relay_of("Which shelf label size should I print for the spring stock?", led, "OP") is None


def test_a_poke_tells_the_owning_agent_to_ask_him_itself_once(L):
    out = fleet._poke_to_ask("CoinBot", "your timesheet for Dec 12 to 17 (38 h): yes to log it?",
                             now=T0)
    assert out["ok"] and out["sid"] == "PB"
    (sid, machine, text, wake), = L.told
    assert sid == "PB" and wake is True
    assert "ask_owner" in text and "in your own words" in text and "timesheet" in text
    again = fleet._poke_to_ask("coinbot", "your timesheet for Dec 12 to 17 (38 h): yes to log it?",
                               now=T0 + 600)
    assert again["refused"] == "repeat" and len(L.told) == 1
    later = fleet._poke_to_ask("coinbot", "your timesheet for Dec 12 to 17 (38 h): yes to log it?",
                               now=T0 + 7 * 3600)
    assert later["ok"] and len(L.told) == 2


def test_the_operators_turn_line_names_who_waits_and_never_hands_it_a_question():
    rows = [{"id": "A-5", "agent": "coinbot", "text": TIMESHEET},
            {"id": "A-6", "agent": "PromoBot", "text": "May I go ahead with AudD?"}]
    line = asks.hook_text(rows, T0)
    assert line.startswith("[operator queue] 2 asks wait on the owner, from coinbot, PromoBot.")
    assert TIMESHEET not in line and "AudD" not in line
    assert "never raise" in line and "owner_answered" not in line
    assert asks.hook_text([], T0) == ""


def test_the_role_block_goes_only_into_the_operators_folder(tmp_path, monkeypatch):
    home = tmp_path / "operator"
    other = tmp_path / "CoinProjects"
    home.mkdir()
    other.mkdir()
    (home / "CLAUDE.md").write_text("# The Operator\n\nOwn rules.\n")
    (other / "CLAUDE.md").write_text("# CoinBot\n")
    monkeypatch.setattr(fleet, "OPERATOR_HOME", home)
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    monkeypatch.setattr(fleet, "_extension_errors_refusal", lambda: "")
    monkeypatch.setattr(fleet, "_ensure_rule_packs", lambda folder: {})
    monkeypatch.setattr(fleet, "_ensure_git_repos_detail", lambda folder, owner: {})
    out = fleet._ensure_standard_rules(str(home))
    assert out["operator_role"] == "added"
    text = (home / "CLAUDE.md").read_text()
    assert operatorrole.HEADING in text and "Own rules." in text
    assert "ask_agent_to_ask" in text and "Casey" in text
    assert fleet._ensure_standard_rules(str(home))["operator_role"] == "present"
    assert "operator_role" not in fleet._ensure_standard_rules(str(other))
    assert operatorrole.HEADING not in (other / "CLAUDE.md").read_text()


def test_the_open_loops_block_says_agents_ask_him_themselves():
    import loops
    text = loops.block("Casey")
    assert "You ask Casey yourself, in your own words" in text
    assert "Tell the operator only when something is stuck" in text
    assert "send a question for Casey to the operator" not in text
