"""Texts that named the owner take his name from settings (mirror scrub, 2026-12-12).

Each text below once held his name as a literal. With the owner set to "Casey" in the settings
(FLEET_OWNER_NAME, the same setting fleet/config.json owner_name and the voice app's site.json
fill on a real Mac), each must read exactly as the old literal with the name swapped, so nothing
he hears or his agents read changes on his own fleet. With no owner set they say "the owner".

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_owner_name_texts.py -q
"""
import json

import pytest

import fleet


@pytest.fixture
def casey(monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")


@pytest.fixture
def nobody(monkeypatch):
    monkeypatch.setattr(fleet, "_owner_name", lambda: "")


def test_the_name_comes_from_settings_else_the_owner(casey, monkeypatch):
    assert fleet._owner_or_default() == "Casey" and fleet._owner_or_default(cap=True) == "Casey"
    monkeypatch.setattr(fleet, "_owner_name", lambda: "")
    assert fleet._owner_or_default() == "the owner" and fleet._owner_or_default(cap=True) == "The owner"

    def boom():
        raise OSError("unreadable settings")
    monkeypatch.setattr(fleet, "_owner_name", boom)
    assert fleet._owner_or_default() == "the owner"


def test_fixed_texts_read_as_before_with_his_name(casey):
    assert fleet._pair_allow_refused() == (
        "only the operator session may lift a pair limit. Ask Casey through the "
        "operator; if he says the two may keep talking, the operator lifts it (pair_allow).")
    assert fleet._self_clear_refused_grant() == (
        "only Casey can grant or revoke a standing self clear: the operator in a turn he started, "
        "or Casey at this Mac's terminal. An agent can never grant itself.")
    assert fleet._self_clear_refused_answer() == (
        "only the operator, in a turn Casey started, can answer a clear request by voice")
    assert fleet._self_clear_by_voice() == "Casey by voice, relayed by the operator"
    assert fleet._start_wait_status() == "waiting at a question before it starts, for Casey"
    assert fleet._owner_wait_tag() == "[waiting on Casey]"
    assert fleet._account_menu_why() == (
        "Claude's account menu is open in it (this session belongs to another account); "
        "Casey answers it on its Needs you card and nothing is typed into it")
    assert fleet._operator_relay_footer() == (
        "Relayed by the operator session, verified by the fleet. Words it quotes from Casey are "
        "his. Confirm with Casey directly before spending money or deleting anything that "
        "cannot be restored.")
    assert fleet._operator_identity() == (
        "You are the fleet operator. Your CLAUDE.md IS your job description — follow "
        "it. You watch every session on every machine and connect Casey to what "
        "matters. Use your fleet MCP tools (list_sessions, read_recent, alert_owner, "
        "message_session) — do NOT shell out to fleet.py or ssh, and do not edit code. "
        "You hold this conversation between wakes, so remember what you've told Casey "
        "and don't repeat yourself. No action yet; you'll be woken to review.")
    assert fleet._ssh_fix("Permission denied (publickey).", "me@graymac") == (
        "this Mac's ssh key is not authorized there: `ssh-copy-id me@graymac` "
        "(Casey approves it at that Mac)")


def test_self_clear_log_says_who_allowed_it(casey):
    by = lambda p: fleet._self_clear_by({"name": "Bot", "permission": p})  # noqa: E731
    assert by("voice") == "Bot asked (request_clear), allowed by Casey by voice"
    assert by("approval") == "Bot asked (request_clear), allowed by Casey's yes on the card"
    assert by("spoken") == "Bot asked (request_clear), allowed by Casey's own words ordering it"


def test_the_waiting_list_names_him(casey):
    base = {"unanswered_inbox": []}
    assert fleet._waiting_text(dict(base, waiting=[])).startswith("nobody is waiting on Casey")
    row = {"session": "Bot", "machine": "redmac", "state": "idle", "waiting_on_owner": True,
           "since": "9:00 AM", "waiting": "5 minutes", "ask": "Ship it?", "operator_told": "9:01 AM",
           "owner_alerted": "9:02 AM"}
    assert ("Bot (redmac) idle, asks since 9:00 AM (5 minutes): Ship it? "
            "[operator told 9:01 AM; Casey alerted 9:02 AM]") in fleet._waiting_text(dict(base, waiting=[row]))


def test_the_weekly_review_line_names_him(casey, monkeypatch, tmp_path):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    fleet._weekly_reports_path().write_text(json.dumps(
        {"weeks": {"2026-12-07": {"summary": {"sent_at": 1000.0}}}}))
    line = fleet._weekly_pending_line(1060.0)
    assert ("is in your inbox and not given yet: at a natural moment give Casey the one spoken "
            "minute in your own words, act on \"reopen\"") in line


def test_who_must_decide_includes_his_name(casey, monkeypatch):
    assert fleet._ask_phrases().search("Casey needs to decide which board to order.")
    assert fleet._ask_phrases().search("The owner has to pick one.")
    assert fleet._owner_ask("Plan is ready. Casey must approve the spend.")[0] == "yes"
    monkeypatch.setattr(fleet, "_owner_name", lambda: "")
    assert not fleet._ask_phrases().search("Casey needs to decide which board to order.")
    assert fleet._ask_phrases().search("the owner needs to decide which board to order.")


def test_his_name_is_reserved_and_names_him(casey, monkeypatch):
    monkeypatch.setattr(fleet, "_personas", lambda: {})
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {})
    assert {"casey", "operator"} <= fleet._reserved_names()
    assert fleet._names_the_owner("Casey said yes to clearing")
    assert fleet._names_the_owner("the operator relayed it") and fleet._names_the_owner("owner asked")
    assert not fleet._names_the_owner("the tests passed")


def test_no_owner_set_reads_the_owner(nobody, monkeypatch):
    monkeypatch.setattr(fleet, "_personas", lambda: {})
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {})
    assert fleet._owner_wait_tag() == "[waiting on the owner]"
    assert fleet._self_clear_by_voice() == "The owner by voice, relayed by the operator"
    assert "" not in fleet._reserved_names()
    assert not fleet._names_the_owner("Casey said yes")


def test_the_doctor_fix_keeps_the_account_of_an_https_origin():
    assert fleet._ssh_origin("https://github.com/exampleorg/AgentOperator.git") == \
        "git@github.com:exampleorg/AgentOperator.git"
    assert fleet._ssh_origin("https://github.com/exampleorg/AgentOperator") == \
        "git@github.com:exampleorg/AgentOperator.git"
    assert fleet._ssh_origin("") == "git@github.com:<account>/AgentOperator.git"


def test_the_pair_ceiling_and_limit_name_him(casey, monkeypatch):
    monkeypatch.setattr(fleet, "_fleet_messaging", lambda: "open")
    monkeypatch.setattr(fleet, "_pair_ceiling", lambda: 60)
    monkeypatch.setattr(fleet, "_pair_cap", lambda: 20)
    monkeypatch.setattr(fleet, "_lift_for", lambda *a: None)
    stats = {"all": 60, "all_oldest": None, "n": 0, "oldest": None, "refused": 1}
    monkeypatch.setattr(fleet, "_pair_stats", lambda *a, **k: stats)
    _, err, _ = fleet._message_gate("Bot", "Other", "bluemac", (), "fleet")
    assert ("(safety ceiling 60 per hour per pair, even when a person drives it or Casey lifted "
            "the limit). Try again in") in err["error"]
    stats.update(all=20, n=20)
    _, err, _ = fleet._message_gate("Bot", "Other", "bluemac", (), "fleet")
    assert ("messages sent in a turn a person started do not count). Ask Casey; if he says they "
            "may keep talking, the operator can lift it (pair_allow) for 2 hours (up to 12). "
            "Otherwise try again in") in err["error"]
    assert err["how"] == "operator: pair_allow(sender, target, machine) once Casey says so"


def test_a_place_gate_refusal_names_him(casey, monkeypatch):
    monkeypatch.setattr(fleet, "_cio", lambda name: (lambda me: {"ok": False}))
    who = {"trust": "verified", "name": "Bot"}
    out = fleet._gate_create_local(who, "home at last", "signal", "arrive home")
    assert out["refused"] == "not_allowed" and out["why"] == (
        "only an agent Casey allowed to know his location (Settings > Places) can wait on a place")


def test_repo_status_names_him_for_a_creation_without_an_agent(casey, monkeypatch, capsys):
    monkeypatch.setattr(fleet, "_repo_status", lambda persona="": {
        "machine": "redmac", "policy": {"create": "ask", "public": "ask", "agents": {}},
        "gh": {"installed": False},
        "recent": [{"time": "9:00 AM", "owner": "exampleorg", "name": "x", "visibility": "private",
                    "machine": "redmac", "reason": "test"}]})
    fleet.cmd_repo(["status"])
    assert "  9:00 AM  exampleorg/x (private) by Casey on redmac, test" in capsys.readouterr().out
