"""The weekly review's two lists (Dec 12, 2026): someday items come back to the owner on the days his
somedayReview setting picks (monthly by default, weekly, never), each with the steps held behind it
(F-165); every review lists the outcomes with no step in motion (F-166). Review days are pinned; the
roll-up is a fake: nothing reaches a session, the bridge or another Mac."""
from datetime import datetime

import pytest

import fleet
import loops as L
import reviewlists as R
import weeklyreview as W

FIRST_FRI = "2026-12-04"     # the first Friday of December: the monthly look
LATER_FRI = "2026-12-11"
FRI = datetime(2026, 12, 11, 14, 0).timestamp()


def _no_dash(text):
    assert chr(0x2014) not in text and chr(0x2013) not in text


# ---- the setting and the schedule

@pytest.mark.parametrize("setting,day,due", [
    ("monthly", FIRST_FRI, True), ("monthly", LATER_FRI, False),
    ("weekly", FIRST_FRI, True), ("weekly", LATER_FRI, True),
    ("never", FIRST_FRI, False), ("never", LATER_FRI, False),
    (None, FIRST_FRI, True), ("sometimes", LATER_FRI, False),   # unknown: the default, monthly
])
def test_someday_due_follows_the_setting(setting, day, due):
    assert R.someday_due(setting, W.monthly(day)) is due


def test_choice_is_lenient():
    assert R.choice(" Weekly ") == "weekly" and R.choice("") == "monthly" and R.choice(3) == "monthly"


# ---- someday items with the steps held behind them

SOMEDAY = [{"ref": "GardenBot/L-4", "title": "Rebuild the potting bench", "waits_on": "Casey",
            "status": "someday"},
           {"ref": "LedgerBot/L-9", "title": "Move the seed library shelf", "waits_on": "Casey",
            "status": "someday"}]
GRAPH = {"someday": ["gardenbot/L-4", "ledgerbot/L-9", "farbot/L-2"], "alias": {}}


def test_held_step_appears_with_its_someday_parent():
    rows = [{"ref": "GardenBot/L-7", "title": "Order the cedar boards", "next": "GardenBot orders",
             "blocked_by": "L-4", "after": ["gardenbot/L-4"], "after_waiting": ["gardenbot/L-4"]},
            {"ref": "GardenBot/L-8", "title": "Water the beds", "next": "GardenBot waters"},
            {"ref": "SleepyBot/L-1", "title": "Behind a far Mac", "after_waiting": ["farbot/L-2"]}]
    items = R.someday_items(SOMEDAY, rows, GRAPH)
    by = {i["ref"]: i for i in items}
    assert by["GardenBot/L-4"]["held"] == [{"ref": "GardenBot/L-7", "title": "Order the cedar boards"}]
    assert by["LedgerBot/L-9"]["held"] == []
    assert by["farbot/L-2"]["held"][0]["ref"] == "SleepyBot/L-1"   # never dropped
    text = "\n".join(R.someday_lines(items, "monthly", "Casey"))
    _no_dash(text)
    assert "GardenBot/L-4: Rebuild the potting bench; held behind it: GardenBot/L-7 Order the cedar boards" in text
    assert "\"still someday\", \"do it now\" or \"drop it\"" in text and "once a month" in text
    assert "3 put off with no date, and 2 steps held behind them" in text


def test_many_someday_items_are_grouped_by_agent():
    many = [{"ref": f"{a}/L-{n}", "title": f"Thing {n}"} for n, a in
            enumerate(["A", "A", "A", "B", "B", "C", "C", "C", "C"])]
    text = "\n".join(R.someday_lines(R.someday_items(many, [], {}), "weekly"))
    assert "by agent: C 4, A 3, B 2" in text and "Thing 1" not in text and "every week" in text


def test_no_items_no_lines():
    assert R.someday_lines([], "monthly") == [] and R.stalled_lines([]) == []


# ---- stalled outcomes

def _row(ref, outcome="Garden lights installed", **k):
    return dict({"ref": ref, "title": ref, "outcome": outcome, "waits_on": "self"}, **k)


def test_stalled_outcome_appears_live_and_deferred_do_not():
    rows = [
        # stalled: its one step names nothing to do
        _row("GardenBot/L-1", since="2026-11-20", last_note="2026-12-02 GardenBot: checked the wire"),
        # live: a Next line
        _row("GardenBot/L-2", "Fence painted", next="GardenBot buys the paint"),
        _row("GardenBot/L-3", "Fence painted"),
        # deferred to a date: put off on purpose, not stalled
        _row("LedgerBot/L-5", "Taxes filed", deferred=True, next="LedgerBot files"),
        # held only behind a someday loop: put off on purpose
        _row("LedgerBot/L-6", "Savings moved", after_waiting=["ledgerbot/L-9"]),
        # waits on a live loop elsewhere: something is in motion
        _row("SleepyBot/L-2", "Sleep log kept", after_waiting=["gardenbot/L-2"]),
        # waits on him with no Next line: it is in front of him
        _row("SleepyBot/L-3", "Bed fixed", waits_on="Casey"),
        # deferred plus a step with nothing named: stalled
        _row("SleepyBot/L-4", "Lamp rewired", deferred=True, since="2026-12-01"),
        _row("SleepyBot/L-5", "Lamp rewired", since="2026-11-28"),
        # no Outcome line: not an outcome
        {"ref": "SleepyBot/L-9", "title": "plain", "waits_on": "self"},
    ]
    out = R.stalled_outcomes(rows, SOMEDAY, GRAPH)
    assert [(o["agent"], o["outcome"]) for o in out] == [
        ("SleepyBot", "Lamp rewired"), ("GardenBot", "Garden lights installed")]
    assert out[1]["since"] == "2026-12-02" and out[0]["since"] == "2026-12-01"
    text = "\n".join(R.stalled_lines(out, "Casey"))
    _no_dash(text)
    assert "- GardenBot: Garden lights installed (no step in motion since Dec 2)." in text
    assert "Outcomes with no step in motion: 2" in text


def test_outcome_with_every_step_deferred_or_someday_is_not_stalled():
    rows = [_row("A/L-1", "Shed built", deferred=True), _row("A/L-2", "Shed built",
                                                             after_waiting=["ledgerbot/L-9"])]
    assert R.stalled_outcomes(rows, SOMEDAY, GRAPH) == []


def test_step_state_reads_a_block_on_him_as_no_block():
    assert R.step_state({"ref": "A/L-1", "blocked_by": "Casey", "blocked_kind": "owner",
                         "next": "A does it"}) == "live"
    assert R.step_state({"ref": "A/L-1", "blocked_by": "the courier"}) == "waiting"


def test_outcomes_from_real_loop_rows_match_the_parser():
    text = """## Open

### L-1 Order parts
- Waits on: self
- Since: 2026-12-01
- Outcome: Bench rebuilt
- Status: open

### L-2 Cut the boards
- Waits on: self
- Since: 2026-12-03
- Outcome: Bench rebuilt
- Next: GardenBot cuts the boards
- Deferred until: 2099-01-01 (by GardenBot, 2026-12-03; waiting for spring)
- Status: open
"""
    p = L.parse(text, owner="Casey", me="GardenBot", agents=["GardenBot"])
    rows = [dict(lp, ref=f"GardenBot/{lp['id']}", waits_on="self") for lp in p["loops"]]
    out = R.stalled_outcomes(rows)
    assert [o["outcome"] for o in out] == ["Bench rebuilt"] and out[0]["since"] == "2026-12-03"


# ---- the glue: the operator's weekly message

@pytest.fixture
def G(tmp_path, monkeypatch):
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "LOOP_GATE_LOG", tmp_path / "loop-gate.jsonl")
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: False)
    monkeypatch.setattr(fleet, "_owner_name_known", lambda: "Casey")
    monkeypatch.setattr(fleet, "_closed_by_agents", lambda *a, **k: {})
    monkeypatch.setattr(fleet, "_importance_corrections", lambda *a, **k: {})
    open_rows = [_row("GardenBot/L-1", "Garden lights installed", since="2026-11-20"),
                 _row("GardenBot/L-7", "Bench rebuilt", next="GardenBot orders",
                      after_waiting=["gardenbot/L-4"]),
                 _row("GardenBot/L-8", "Fence painted", next="GardenBot paints")]
    calls = []

    def rollup(waits_on="", blocked="", machine="all", deferred="no", cap=None, someday="no",
               sort="", keep_graph=False):
        calls.append(someday)
        if someday == "yes":
            return {"loops": [dict(r) for r in SOMEDAY]}
        return dict({"loops": [dict(r) for r in open_rows]}, **({"graph": GRAPH} if keep_graph else {}))
    monkeypatch.setattr(fleet, "_loops_rollup", rollup)
    setting = {"v": None}
    monkeypatch.setattr(fleet, "_someday_review_fetch", lambda: setting["v"])
    return setting


def _summary(day):
    return fleet._weekly_summary(day, {"asked": {"X@redmac": {"at": FRI}}, "reports": {}, "macs": {}},
                                 "waited", now=FRI)


@pytest.mark.parametrize("setting,day,shown", [
    (None, FIRST_FRI, True), ("monthly", LATER_FRI, False), ("weekly", LATER_FRI, True),
    ("never", FIRST_FRI, False)])
def test_operator_message_brings_someday_back_per_setting(G, setting, day, shown):
    G["v"] = setting
    text = _summary(day)
    _no_dash(text)
    assert ("Someday items to bring back to Casey" in text) is shown
    if shown:
        assert "GardenBot/L-4: Rebuild the potting bench; held behind it: GardenBot/L-7" in text
    # stalled outcomes every week, whatever the setting
    assert "- GardenBot: Garden lights installed (no step in motion since Nov 20)." in text
    assert "Fence painted" not in text
    assert text.index("Outcomes with no step in motion") < text.index("At a natural moment")
    assert text.rstrip().endswith("[quiet].")


def test_never_keeps_someday_listed(G):
    """never stops bringing them to him; the someday listing itself is untouched."""
    G["v"] = "never"
    assert "Someday items" not in _summary(FIRST_FRI)
    assert fleet._review_lists_mod().choice("never") == "never"


def test_a_failed_read_never_stops_the_message(G, monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("no answer")
    monkeypatch.setattr(fleet, "_loops_rollup", boom)
    text = _summary(FIRST_FRI)
    assert "Someday items" not in text and "At a natural moment" in text
    log = (fleet.LOOP_GATE_LOG).read_text()
    assert "weekly-review-lists" in log and "no answer" in log


def test_setting_unknown_to_the_bridge_falls_back_to_monthly(monkeypatch):
    def boom():
        raise OSError("down")
    monkeypatch.setattr(fleet, "_someday_review_fetch", boom)
    assert fleet._someday_review_choice() == "monthly"
