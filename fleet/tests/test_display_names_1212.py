"""Old names never reach the owner (Casey, Dec 12, 2026, 7:34 PM, from the app's feedback box: [the owner's words, omitted]
).

The banner read "The Planner: Waiting on you: PlanBot (12m): ..." the day PlanBot became The
Planner: _owner_wait_escalate wrote the persona name (the agent's identity) into his line.
fleet/displaynames.py is the one map from any identifier to the shown name; fleet.py routes every
composed line through _display_name and every alert and approval card through _shown_text."""

import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import displaynames as D  # noqa: E402
import fleet  # noqa: E402
import selfclear  # noqa: E402

SID = "5cf21aea-0000-4000-8000-000000000001"
SID2 = "0cab603e-0000-4000-8000-000000000002"
NAMES_MAP = {"PlanBot": "The Planner", "OKRbot": "The Taskmaster"}
REG = {SID: {"name": "PlanBot", "title": "The Planner", "title_map": True, "cwd": "/x/PlanBot"},
       SID2: {"name": "okrbot", "title": "The Taskmaster", "title_map": True, "cwd": "/x/aims"}}
FORMER = ("PlanBot", "planbot", "OKRbot", "okrbot")


def table():
    entries = [dict(e, session_id=s) for s, e in REG.items()]
    return D.build(entries, NAMES_MAP, D.KNOWN_RENAMES)


def no_old(text):
    low = str(text).casefold()
    return not any(f.casefold() in low for f in FORMER)


@pytest.fixture
def renamed(tmp_path, monkeypatch):
    """A Mac where PlanBot was renamed The Planner and okrbot The Taskmaster."""
    personas = tmp_path / "personas.json"
    personas.write_text(json.dumps(REG))
    monkeypatch.setattr(fleet, "PERSONAS", personas)
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "ALERTS_LOG", tmp_path / "alerts.jsonl")
    monkeypatch.setattr(fleet, "_account_names", lambda: dict(NAMES_MAP))
    monkeypatch.setattr(fleet, "_NAME_TABLE", {})
    return tmp_path


# ---------------------------------------------------------------- the resolver

def test_every_identifier_resolves_to_the_shown_name():
    t = table()
    for ref in ("PlanBot", "planbot", "PLANBOT", SID, SID[:8], "The Planner"):
        assert D.display(ref, t) == "The Planner", ref
    for ref in ("okrbot", "OKRbot", SID2[:8]):
        assert D.display(ref, t) == "The Taskmaster", ref
    assert D.display("OP TECH", t) == "OPERATOR SUPPORT"
    assert D.display("Nobody", t) == "Nobody" and D.display("", t) == ""


def test_known_renames_match_the_fleet_constants():
    assert D.KNOWN_RENAMES == {n: fleet.SYSTEM_AGENT_NAME for n in fleet.SYSTEM_AGENT_OLD_NAMES}


def test_a_persona_name_never_renamed_is_not_a_former_name():
    """ProChat (title AntiChat) has no rename record: composed lines resolve it, free text keeps
    it (it is also the app's name)."""
    t = D.build([{"name": "ProChat", "title": "AntiChat"}], {}, {})
    assert D.display("ProChat", t) == "AntiChat"
    assert D.scrub("ProChat stays on Expo.", t) == ("ProChat stays on Expo.", [])


# ---------------------------------------------------------------- the boundary replacement

@pytest.mark.parametrize("text,want", [
    ("Waiting on you: PlanBot (12m): Want me to redraft?", "Waiting on you: The Planner (12m): Want me to redraft?"),
    ("Approval needed: let okrbot clear its context.", "Approval needed: let The Taskmaster clear its context."),
    ("PlanBot's draft is ready.", "The Planner's draft is ready."),
    ("Ask the PlanBot agent.", "Ask the Planner agent."),
    ("planbot and OKRBOT both wait.", "The Planner and The Taskmaster both wait."),
])
def test_former_names_are_replaced_as_whole_words(text, want):
    out, done = D.scrub(text, table())
    assert out == want and done


@pytest.mark.parametrize("text", [
    "See `PlanBot` in the code.",
    "```\nmsg PlanBot hi\n```",
    "Its folder is ~/code/PlanBot/notes and /Users/x/PlanBot/a.md, and PlanBot/OPEN_LOOPS.md.",
    "Open https://example.com/PlanBot or www.planbot.dev now.",
    "Mail planbot@example.com or @PlanBot.",
    'The draft says "Hi, this is PlanBot from the shop".',
    "> PlanBot wrote this line",
    "That was OKRbot, which is now the Taskmaster.",
    "PlanBot was renamed The Planner today.",
    "Its former name PlanBot still routes.",
    "PlanBots and XPlanBot and PlanBot-2 and PlanBot.py stay.",
])
def test_what_is_never_changed(text):
    assert D.scrub(text, table()) == (text, [])


def test_rename_talk_is_per_sentence():
    out, _ = D.scrub("PlanBot was renamed The Planner. PlanBot is waiting.", table())
    assert out == "PlanBot was renamed The Planner. The Planner is waiting."


def test_ordinary_words_and_exact_case():
    t = D.build([], {"profit": "CoinBot", "OP TECH": "OPERATOR SUPPORT"}, {})
    assert D.scrub("Our profit grew.", t)[0] == "Our profit grew."  # a plain word: never a name in text
    assert D.scrub("op tech is ordinary words.", t)[0] == "op tech is ordinary words."
    assert D.scrub("OP TECH answered.", t)[0] == "OPERATOR SUPPORT answered."
    assert D.display("profit", t) == "CoinBot"  # composed lines still resolve it


# ---------------------------------------------------------------- renames record former names

def test_with_former_backfills_from_the_name_map_and_the_old_title():
    e = {"name": "PlanBot", "title": "The Planner"}
    assert D.with_former(e, "The Planner", NAMES_MAP) == ["PlanBot"]
    e2 = {"name": "OperatorLab", "title": "OperatorLab"}
    assert D.with_former(e2, "The Surveyor", {"OperatorLab": "The Surveyor"}) == ["OperatorLab"]
    assert D.with_former({"name": "x", "title": "Old", "former_names": ["Old"]}, "Old", {}) == []  # renamed back
    assert D.with_former({"name": "x", "title": "Same"}, "Same", {}) is None
    assert D.with_former({"name": "x", "title": "[fleet] You have 1 unread"}, "New", {},
                         garbled=lambda t: t.startswith("[fleet]")) is None


def test_revive_pass_records_former_names(renamed, monkeypatch):
    reg = {SID: {"name": "PlanBot", "title": "PlanBot", "cwd": "/x/PlanBot"}}
    (renamed / "personas.json").write_text(json.dumps(reg))
    monkeypatch.setattr(fleet, "AGENT_NAMES_LOG", renamed / "agent-names.jsonl")
    monkeypatch.setattr(fleet, "_note_launch_records", lambda reg: None)

    class IO:
        def procs(self):
            return [(11, 1, "claude --remote-control PlanBot")]

        def records(self):
            return {11: {"pid": 11, "sessionId": SID, "tmux": "so-PlanBot:@1.%1", "name": "PlanBot",
                         "nameSource": "user"}}

    changes = fleet._agent_titles(records={}, io=IO(), by="revive")
    assert [c["to"] for c in changes] == ["The Planner"]
    saved = json.loads((renamed / "personas.json").read_text())[SID]
    assert saved["former_names"] == ["PlanBot"] and saved["name"] == "PlanBot"
    rows = [json.loads(x) for x in (renamed / "agent-names.jsonl").read_text().splitlines()]
    assert {r["action"] for r in rows} == {"expected_name", "former_names"}
    assert fleet._agent_titles(records={}, io=IO(), by="revive") == []  # stable


# ---------------------------------------------------------------- every composer, driven with a renamed agent

def test_the_waiting_on_you_escalation_names_the_current_name(renamed, monkeypatch):
    sent = []
    monkeypatch.setattr(fleet, "_alert_owner", lambda msg, *a, **kw: sent.append(msg) or {})
    monkeypatch.setattr(fleet, "_triage_state", lambda: {"alerted": {}})
    monkeypatch.setattr(fleet, "_alerted_about", lambda name, first: False)
    now = 10_000.0
    ask = "Shall I rewrite the summary with that change?"
    items = {SID: {"waiting": True, "cls": "owner", "ask": ask, "machine": "", "name": "PlanBot",
                   "since": now - 720, "told": [{"id": fleet._ask_id(SID, "", ask), "first": now - 720}]}}
    cfg = {"alert": True, "quiet": [0, 0], "alert_min": 5, "alert_priority": 2}
    assert fleet._owner_wait_escalate(items, cfg, now) == ["PlanBot"]  # identity kept for the caller
    assert sent and sent[0].startswith("Waiting on you: The Planner (") and no_old(sent[0])


def test_composed_lines_never_carry_a_former_name(renamed, monkeypatch):
    out = [fleet._prompt_alert_text("PlanBot", "", "Claude needs your permission to use Bash"),
           fleet._prompt_alert_text("okrbot", "", "a menu")]
    told = []
    monkeypatch.setattr(fleet, "_self_clear_is_operator", lambda req: False)
    monkeypatch.setattr(fleet, "_revive_tell_operator", lambda note, *a, **kw: told.append(note) or {"sent": True})
    monkeypatch.setattr(fleet, "SELF_CLEAR_LOG", renamed / "self-clear.jsonl")
    for line in (selfclear.owner_cleared("okrbot", 300), selfclear.owner_timed_out("okrbot", [], 20),
                 selfclear.owner_held("okrbot", [], 60)):
        fleet._self_clear_tell_owner({"name": "okrbot", "id": "r1", "sid": SID2}, line)
    out += told
    assert len(out) == 5
    for line in out:
        assert no_old(line), line


def test_every_alert_is_written_with_current_names(renamed):
    fleet._alert_owner("Waiting on you: PlanBot (3m): a question about okrbot", priority=0,
                       ask="PlanBot asks this")
    row = json.loads((renamed / "alerts.jsonl").read_text().splitlines()[-1])
    assert row["message"] == "Waiting on you: The Planner (3m): a question about The Taskmaster"
    assert no_old(json.dumps(row))
    log = [json.loads(x) for x in (renamed / "shown-names.jsonl").read_text().splitlines()]
    assert log[0]["where"] == "alert" and {"from": "PlanBot", "to": "The Planner"} in log[0]["replaced"]


def test_alerted_about_matches_the_shown_name(renamed):
    fleet._alert_owner("Waiting on you: PlanBot (3m): hi", priority=0)
    assert fleet._alerted_about("PlanBot", 0)


def test_approval_cards_name_the_current_name(renamed, monkeypatch):
    """The card's title and question (no dialog: screen_dialog=False, the bridge refuses)."""
    sent = []
    monkeypatch.setattr(fleet, "_approvals_url", lambda: "http://bridge.invalid")

    def http(base, method, path, body=None, *a, **kw):
        sent.append(body)
        raise OSError("bridge down in tests")
    monkeypatch.setattr(fleet, "_approval_http", http)
    r = fleet._ask_approval(selfclear.question("okrbot", "", "", "goldmac"), 5, kind="self_clear",
                            title=selfclear.title("okrbot"), requested_by="okrbot", screen_dialog=False)
    assert r["outcome"] == "error"
    assert sent and sent[0]["title"] == "let The Taskmaster clear its context"
    assert no_old(sent[0]["question"]) and sent[0]["requested_by"] == "okrbot"  # identity kept


def test_status_carries_title_and_former_names_for_other_macs(renamed):
    machines = [{"machine": "othermac", "personas": [
        {"name": "OperatorLab", "session_id": "e5e6c75d-0000-4000-8000-000000000003",
         "title": "The Surveyor", "former_names": ["OperatorLab"]}], "sessions": []}]
    fleet._note_seen_names(machines)
    fleet._NAME_TABLE.clear()
    assert fleet._display_name("OperatorLab") == "The Surveyor"
    assert fleet._shown_text("OperatorLab cleared.") == "The Surveyor cleared."
