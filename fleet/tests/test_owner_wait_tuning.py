"""Waiting-on-Casey tuning (2026-11-25, the night after it shipped).

The operator reported three kinds of noise: helper sessions an agent spawned (asking
their lead, not Casey) listed as waiting on Casey; a reply cut off mid-report listed as an
ask; and one stale ask sent three times in an hour (max_reraise 2 at 30 minutes). Now an
ask is told once plus one "still waiting", helpers and vague asks are listed in
waiting_on_owner() but never pushed, and a batch is capped. All synthetic: temp files, a
fake wake, paraphrased examples."""
import json
import time

import pytest

import fleet
from test_owner_wait import T0, _v, ow  # noqa: F401  (ow is a fixture)


# ------------------------------------------------------------- dedupe key (B)

def test_ask_id_is_stable_across_trivial_changes():
    a = fleet._ask_id("s1", "bluemac", "Pick FABCO or CUTWay for the board? (5m)")
    assert a == fleet._ask_id("s1", "bluemac", "pick FABCO  or CUTWay for the board (12m)")
    assert a == fleet._ask_id("s1", "bluemac", "Pick FABCO or CUTWay for the board? 3 hours")
    assert a != fleet._ask_id("s2", "bluemac", "Pick FABCO or CUTWay for the board?")
    assert a != fleet._ask_id("s1", "redmac", "Pick FABCO or CUTWay for the board?")


def test_retruncated_ask_is_the_same_ask():
    full = "decide how to make room for the ID chip on the battery card before the order"
    t = {"id": "x", "key": fleet._ask_norm(full)}
    cut = fleet._one_line(full, 40)
    assert fleet._same_ask(fleet._ask_norm(cut), "y", t)


def test_dedupe_survives_a_restart_and_a_changed_age(ow):
    view = {"a": _v("ZestFX", machine="bluemac", ask="pick FABCO or CUTWay? (4m)")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    # a dashboard restart or deploy: nothing in memory, only owner-waits.json on disk
    saved = json.loads(ow.tmp.joinpath("owner-waits.json").read_text())
    assert saved["items"]["a"]["told"][0]["id"]
    view = {"a": _v("ZestFX", machine="bluemac", ask="pick FABCO or CUTWay? (9m)")}
    for k in range(1, 20):
        fleet._owner_wait_pass(view, set(), "OP", now=T0 + k * 60)
    assert len(ow.inbox()) == 1


def test_materially_changed_ask_is_new(ow):
    view = {"a": _v("coinbot", ask="should the fleet time go on PB General?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    view = {"a": _v("coinbot", ask="was the portals time design or firmware?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 60)
    msgs = ow.inbox()
    assert len(msgs) == 2 and "new ask" in msgs[1]["text"]


def test_one_reraise_labelled_in_hours_then_silence_for_hours(ow):
    view = {"a": _v("ZestFX", ask="pick FABCO or CUTWay?", age_s=int(4.5 * 3600))}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    for k in range(1, 9 * 60, 5):  # nine hours of heartbeats (past the old 6 h prune)
        fleet._owner_wait_pass(view, set(), "OP", now=T0 + k * 60)
    msgs = ow.inbox()
    assert len(msgs) == 2
    assert "still waiting, 5 hours" in msgs[1]["text"]


def test_classifier_flap_does_not_resend(ow):
    """blocked -> done -> blocked on the same turn (the 60 s idle notice re-runs the
    classifier) is the same ask, not a new one."""
    view = {"a": _v("ZestFX", ask="pick FABCO or CUTWay?")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    fleet._owner_wait_pass({"a": _v("ZestFX", state="done")}, set(), "OP", now=T0 + 60)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 120)
    assert len(ow.inbox()) == 1


def test_reraise_config_is_clamped_to_one(ow):
    ow.cfg["owner_wait"]["max_reraise"] = 5
    assert fleet._owner_wait_cfg()["max_reraise"] == 1
    assert fleet.OWNER_WAIT_DEFAULTS["reraise_min"] == fleet.OPERATOR_RERAISE_MIN == 30


# ----------------------------------------------------------- helper sessions (C)

def _helper_view():
    lead = _v("ZestFX", machine="bluemac", state="done", cwd="/u/code/ZestFX", persona=True,
              human_known=True, last_human_ts=T0 - 3000)
    helper = _v("ZestFX", machine="bluemac", cwd="/u/code/ZestFX", human_known=True,
                ask="choose whether to relax the path guard for the audio rig run")
    return {"lead": lead, "h1": helper}


def test_helper_detected_and_routed_to_its_lead(ow):
    view = _helper_view()
    assert fleet._wait_helpers(view) == {"h1": "ZestFX"}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    assert ow.inbox() == []
    items = json.loads(ow.tmp.joinpath("owner-waits.json").read_text())["items"]
    assert items["h1"]["cls"] == "agent" and items["h1"]["lead"] == "ZestFX"


def test_helper_in_a_worktree_under_the_lead_folder():
    view = _helper_view()
    view["h1"]["cwd"] = "/u/code/ZestFX/.claude/worktrees/agent-1"
    assert fleet._wait_helpers(view) == {"h1": "ZestFX"}


def test_lead_can_be_a_human_prompted_non_persona():
    view = _helper_view()
    view["lead"]["persona"] = False
    assert fleet._wait_helpers(view) == {"h1": "ZestFX"}


@pytest.mark.parametrize("change", [
    {"persona": True},                 # a registered persona is never a helper
    {"last_human_ts": T0 - 100},       # Casey has prompted it: his session
    {"human_known": False},            # the Mac's code does not report last_human_ts
    {"cwd": "/u/code/Other"},          # no lead in its folder
    {"machine": "redmac"},          # the lead is on another Mac
])
def test_helper_fallbacks_fail_toward_owner(change):
    view = _helper_view()
    view["h1"].update(change)
    assert fleet._wait_helpers(view) == {}
    assert fleet._owner_wait_class(view["h1"], {}, "h1") == "owner"


def test_waiting_view_lists_helpers_apart(ow, monkeypatch):
    now = time.time()
    m = [{"machine": "bluemac", "personas": [{"session_id": "L", "name": "ZestFX"}], "sessions": [
        {"session_id": "L", "cwd": "/u/code/ZestFX", "state": "done", "last_event_ts": now - 60,
         "last_human_ts": now - 900},
        {"session_id": "H", "cwd": "/u/code/ZestFX", "state": "blocked",
         "summary": "lead/Casey must decide whether to relax the path guard",
         "last_event_ts": now - 600},
        {"session_id": "H2", "cwd": "/u/code/Solo", "state": "blocked",
         "summary": "agent: the lead must approve the rig run", "last_event_ts": now - 300},
        {"session_id": "V", "cwd": "/u/code/Ske", "state": "blocked",
         "summary": "message truncated mid-report; unclear whether any input is needed",
         "last_event_ts": now - 300, "last_human_ts": now - 5000}]}]
    monkeypatch.setattr(fleet, "_all_machines", lambda hours=24, owned_only=False: m)
    monkeypatch.setattr(fleet, "NAG_MUTES", ow.tmp / "nag-mutes.json")
    fleet._owner_wait_pass(fleet._fleet_view(m, "OP", {})[0], set(), "OP")
    assert ow.inbox() == []  # nothing here is a clear ask for Casey
    d = fleet._waiting_on_owner()
    agents = {w["session_id"]: w["lead"] for w in d["waiting_on_agent"]}
    assert agents == {"H": "ZestFX", "H2": None}
    assert [(w["session_id"], w["unsure"]) for w in d["waiting"]] == [("V", True)]
    text = fleet._waiting_text(d)
    assert "Waiting on another agent" in text and "waits on ZestFX" in text
    assert "its lead (unknown)" in text and "unsure, not sent" in text


# --------------------------------------------------------------- classifier (D)

@pytest.mark.parametrize("text,verdict", [
    # true positives stay
    ("Built both. Which vendor do you want, FABCO or CUTWay?", "yes"),
    ("Options:\n1. Ship tonight\n2. Hold for review\n\nWhich one should I take?", "yes"),
    ("Ready to push. Need your OK to spend $11 on the boards.", "yes"),
    ("I am blocked until you approve the DNS change.", "yes"),
    ("Can you confirm the new API key is in the Keychain?", "yes"),
    # cut off mid-sentence or mid-report: not an ask
    ("Review findings:\n\n1. The path guard rejects the rig folder, and", "no"),
    ("Here is the overnight report.\n\n## Findings", "no"),
    ("Checked the logs. The second failure comes from the", "no"),
    ("Summary of the run so far:", "no"),
    ("Pick A or B? Meanwhile I started on the parser, which", "unsure"),
    # no question, no request
    ("Finished the review. Three findings, all fixed and pushed.", "no"),
    # addressed to the lead or another agent
    ("Lead/Casey must decide whether to relax the path guard for the audio rig run.", "agent"),
    ("Done with the sweep. Should the lead approve the rig run before I continue?", "agent"),
    ("Waiting for the lead agent to confirm the folder.", "no"),  # not asking Casey
])
def test_owner_ask_tuning_cases(text, verdict):
    assert fleet._owner_ask(text)[0] == verdict


def test_lead_time_is_not_an_agent():
    v, _ = fleet._owner_ask("The CNC lead time is 9 days. Should I order the boards?")
    assert v == "yes"
    v, _ = fleet._owner_ask("Do you want lead-free solder on the order?")
    assert v == "yes"


@pytest.mark.parametrize("v,cls", [
    (dict(state="blocked", summary="message truncated mid-report; unclear whether input is needed"),
     "unsure"),
    (dict(state="blocked", summary="no question asked; review cut off mid-finding"), "unsure"),
    (dict(state="blocked", summary="pick FABCO or CUTWay", last_wait="no"), "unsure"),
    (dict(state="blocked", summary="pick FABCO or CUTWay"), "owner"),
    (dict(state="idle", waiting_on_owner=True, ask="ok to pay $11?"), "owner"),
    (dict(state="needs_attention", summary="Claude needs your permission to use Bash", persona=True),
     "owner"),
    # Dec 12: a session he opened himself outside Agent Operator (no persona) is never pushed
    (dict(state="needs_attention", summary="Claude Code login successful", persona=False), "unsure"),
    (dict(state="blocked", summary="agent: the lead must pick the rig folder"), "agent"),
    (dict(state="done", last_wait="agent", agent_ask="should the lead approve it?"), "agent"),
    (dict(state="done", summary="shipped it"), None),
])
def test_owner_wait_class(v, cls):
    assert fleet._owner_wait_class(dict(_v("x", **{}), **v), {}, "s") == cls


def test_stop_records_agent_and_no_verdicts(tmp_path, monkeypatch):
    info = {}
    fleet._fold_wait(info, {"event": "Stop", "wait": "agent", "ask": "ask the lead?"})
    assert info["last_wait"] == "agent" and info["agent_ask"] == "ask the lead?"
    assert "waiting_on_owner" not in info
    fleet._fold_wait(info, {"event": "UserPromptSubmit", "hint": "[fleet] go"})
    assert "last_wait" not in info and "agent_ask" not in info


def test_unsure_items_are_listed_not_pushed(ow):
    view = {"a": _v("ZestFX", ask="message truncated mid-report; unclear whether input needed")}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 3 * 3600)
    assert ow.inbox() == [] and ow.alerts == []


# ----------------------------------------------------------------- batch (E)

def test_batch_oldest_first_capped_with_more_line(ow):
    view = {f"s{i}": _v(f"bot{i}", ask=f"question number {i} about topic {'abcdefgh'[i]}?",
                        age_s=600 + i * 60) for i in range(8)}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    msgs = ow.inbox()
    assert len(msgs) == 1
    text = msgs[0]["text"]
    lines = [ln for ln in text.splitlines() if ln.startswith("- ")]
    assert len(lines) == 7 and lines[-1] == "- and 2 more, see waiting_on_owner()"
    assert lines[0].startswith("- bot7 on redmac, waiting 17 minutes (since ")  # oldest
    assert text.startswith("[waiting on Casey] 8 sessions")
    # the two past the cap were counted as told: not sent again next pass
    fleet._owner_wait_pass(view, set(), "OP", now=T0 + 60)
    assert len(ow.inbox()) == 1


def test_batch_cap_is_configurable(ow):
    ow.cfg["owner_wait"]["batch_max"] = 2
    view = {f"s{i}": _v(f"bot{i}", ask=f"question {i} on {'abcd'[i]} topic?") for i in range(4)}
    fleet._owner_wait_pass(view, set(), "OP", now=T0)
    assert "and 2 more" in ow.inbox()[0]["text"]


def test_age_words():
    assert fleet._age_words(1) == "1 minute" and fleet._age_words(45) == "45 minutes"
    assert fleet._age_words(60) == "60 minutes" and fleet._age_words(95) == "2 hours"
    assert fleet._age_words(300) == "5 hours" and fleet._age_words(61 * 60 / 60) == "61 minutes"
