"""Loop timers (Casey, Dec 6): the Kind answer/conversation line, the ledger read
(fleet/looptimes.py), `fleet.py loop-times` and the loop_times tool's data, and the timesheet's
day read. Everything runs in temp folders.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_looptimes.py -q
"""
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import loopfeed as F  # noqa: E402
import loops  # noqa: E402
import looptimes as T  # noqa: E402


def visit(agent, lid, actual, kind="", est=None, reason="answered", day="2026-12-06",
          hour=9, title="Pick the finish", machine="redmac"):
    return {"v": 1, "start": f"{day}T{hour:02d}:00:00-08:00", "end": f"{day}T{hour:02d}:30:00-08:00",
            "day": day, "agent": agent, "machine": machine, "loop_id": lid, "kind": kind,
            "estimate_min": est, "actual_min": actual, "active_s": int(actual * 60),
            "title": title, "reason": reason, "source": "list"}


@pytest.mark.parametrize("value,kind", [
    ("answer", "answer"), ("Quick", "answer"), ("one-liner", "answer"),
    ("conversation", "conversation"), ("Talk", "conversation"), ("back-and-forth", "conversation"), ("lunch", "lunch"),
    ("dialogue", "conversation"), ("to-do", "to-do"), ("message", "message"), ("", "")])
def test_kind_line_values(value, kind):
    text = f"## Open\n\n### L-1 A loop\n- Waits on: Casey\n- Kind: {value}\n"
    assert loops.parse(text, owner="Casey")["loops"][0]["kind"] == kind


def test_block_tells_agents_to_read_their_history_before_an_estimate():
    b = loops.block("Casey")
    assert "`Kind: conversation`" in b and "`loop_times` before you write an `Estimate:`" in b
    assert "\u2014" not in b


def test_answer_and_conversation_loops_stay_in_lightning_round_and_carry_kind_title():
    rows = [{"ref": "A/L-1", "machine": "m", "title": "Talk pricing", "waits_on": "Casey",
             "kind": "conversation", "estimate_min": 20},
            {"ref": "B/L-2", "machine": "m", "title": "Yes or no", "waits_on": "Casey",
             "kind": "answer"},
            {"ref": "C/L-3", "machine": "m", "title": "To-do: water", "waits_on": "Casey"}]
    res = F.classify(rows, now=1.0)
    assert [i["agent"] for i in res["items"]] == ["A", "B"]
    by = {i["agent"]: i for i in res["all"]}
    assert by["A"]["loop_kind"] == "conversation" and by["A"]["title"] == "Talk pricing"
    assert by["B"]["loop_kind"] == "answer" and by["C"]["loop_kind"] == ""
    assert {i["agent"]: i["estimate_min"] for i in res["items"]} == {"A": 20, "B": None}


def test_rollup_row_carries_the_estimate():
    lp = loops.parse("## Open\n\n### L-4 X\n- Waits on: Casey\n- Estimate: 15\n- Kind: talk\n",
                     owner="Casey")["loops"][0]
    row = fleet._loops_brief(lp, "DeskBot")
    assert row["estimate_min"] == 15 and row["kind"] == "conversation"
    lp2 = loops.parse("## Open\n\n### L-5 Y\n- Waits on: Casey\n", owner="Casey")["loops"][0]
    assert "estimate_min" not in fleet._loops_brief(lp2, "DeskBot")


def test_read_skips_bad_lines(tmp_path):
    p = tmp_path / "loop-times.jsonl"
    p.write_text(json.dumps(visit("A", "L-1", 2.0)) + "\nnot json\n[1]\n{\"agent\": \"\"}\n")
    assert len(T.read(p)) == 1
    assert T.read(tmp_path / "missing.jsonl") == []


def test_visits_sum_per_loop_and_median_error_by_kind():
    e = [visit("A", "L-1", 3.0, "answer", 2, reason="left"),
         visit("A", "L-1", 1.0, "answer", 2, reason="answered", hour=10),   # loop total 4, est 2
         visit("A", "L-2", 1.0, "answer", 2),                               # 1 vs 2
         visit("A", "L-3", 25.0, "conversation", 10, reason="closed"),      # 25 vs 10
         visit("A", "L-4", 7.0, "conversation", 10, reason="left"),         # not finished
         visit("A", "L-5", 2.5),                                            # unset, no estimate
         visit("B", "L-1", 9.0, "answer", 1)]
    s = T.summary(e, "a")
    assert s["visits"] == 6 and s["total_min"] == 39.5
    k = s["by_kind"]
    assert (k["answer"]["loops"], k["answer"]["done"], k["answer"]["with_estimate"]) == (2, 2, 2)
    assert k["answer"]["median_actual_min"] == 2.5
    assert k["answer"]["median_error_min"] == 0.5      # errors +2 and -1
    assert k["answer"]["median_ratio"] == 1.25         # 2.0 and 0.5
    assert (k["conversation"]["loops"], k["conversation"]["done"]) == (2, 1)
    assert k["conversation"]["median_error_min"] == 15.0
    assert k["unset"]["median_error_min"] is None and k["unset"]["median_actual_min"] == 2.5
    l1 = next(r for r in s["loops"] if r["loop_id"] == "L-1")
    assert (l1["visits"], l1["actual_min"], l1["done"]) == (2, 4.0, True)
    text = T.report_text(s)
    assert "answer: 2 of 2 loops finished" in text and "median error +0.5 min" in text
    assert "(not finished)" in text and "\u2014" not in text
    assert T.report_text(T.summary([], "Z")) == "No measured loop time yet for Z."


def test_day_entries_for_the_timesheet_hold_no_message_text():
    e = [visit("A", "L-1", 3.0, hour=11), visit("B", "L-2", 1.0, hour=8),
         visit("A", "L-3", 1.0, day="2026-12-05")]
    rows = T.day_entries(e, "2026-12-06")
    assert [r["agent"] for r in rows] == ["B", "A"]
    assert set(rows[0]) == {"start", "end", "agent", "machine", "loop_id", "kind", "title",
                            "estimate_min", "actual_min", "reason"}
    assert T.day_entries(e, "2026-12-06", "b")[0]["loop_id"] == "L-2"


def test_cli_reads_the_local_ledger(tmp_path, monkeypatch, capsys):
    p = tmp_path / "loop-times.jsonl"
    p.write_text("\n".join(json.dumps(x) for x in [
        visit("DeskBot", "L-1", 3.0, "answer", 2), visit("ZestFX", "L-9", 12.0, "conversation")]) + "\n")
    monkeypatch.setattr(fleet, "LOOP_TIMES", p)
    monkeypatch.setattr(fleet, "_ble_hub", lambda: ("redmac", None))
    fleet.cmd_loop_times(["--day", "2026-12-06", "--all", "--json"])
    out = json.loads(capsys.readouterr().out)
    assert out["day"] == "2026-12-06" and [r["agent"] for r in out["entries"]] == ["DeskBot", "ZestFX"]
    fleet.cmd_loop_times(["DeskBot"])
    text = capsys.readouterr().out
    assert "DeskBot L-1 [answer] est 2 min, actual 3.0 min" in text
    fleet.cmd_loop_times(["--day", "Dec 6", "--json"])
    assert "error" in json.loads(capsys.readouterr().out)


def test_another_mac_reads_the_bridge_macs_ledger_over_ssh(monkeypatch):
    calls = []
    monkeypatch.setattr(fleet, "_ble_hub", lambda: ("redmac", {"ssh": "lm"}))
    monkeypatch.setattr(fleet, "_remote", lambda entry, args, timeout=30: calls.append(args) or {"agent": "A"})
    assert fleet._loop_times("A", "2026-12-06") == {"agent": "A"}
    assert calls == [["loop-times", "A", "--day", "2026-12-06", "--json", "--local"]]
    assert "loop-times" in fleet._REMOTE_READS



def test_the_rollup_row_carries_the_latest_note():
    # Dec 9: the loop's latest note reaches the page for the app note with his words at its stop.
    import loops as LP
    text = ("# Open loops: CoinBot\n\n## Open\n\n### L-14 Timer location\n- Waits on: Casey\n"
            "- Since: 2026-11-21\n- Closes when: tests pass\n- Status: open\n- Notes:\n"
            "  - 2026-11-21 CoinBot: by cable.\n  - 2026-12-02 CoinBot: re-vet: cable install.\n")
    lp = LP.parse(text, owner="Casey")["loops"][0]
    assert fleet._loops_brief(lp, "coinbot")["last_note"] == "2026-12-02 CoinBot: re-vet: cable install."
    lp["notes"] = []
    assert "last_note" not in fleet._loops_brief(lp, "coinbot")
