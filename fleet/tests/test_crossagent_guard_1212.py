"""The cross-agent duplicate guard and the tracker notice (Dec 12, 2026).

Casey, Dec 10, relayed by the to-do agent: [the owner's words, omitted]

The to-do agent asked for (1) a guard: another agent's loop with `- List item: <slug>` covers
the to-do loop with the same slug, so only the other agent's loop reaches him; (2) when he answers a loop
with a List item line, or one another agent's loop Tracks, the fleet tells each tracking agent his words.

Neutral names only (owner Sam; agents OKRbot the to-do agent, CoinBot, DeskBot).
Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_crossagent_guard_1212.py -q
"""
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import loopfeed as F  # noqa: E402
import loops  # noqa: E402

NOW = time.mktime((2026, 12, 12, 14, 0, 0, 0, 0, -1))
OWNER = "Sam"


def row(agent, lid, kind="", shape="", **kw):
    r = {"ref": f"{agent}/{lid}", "machine": "mac1", "title": f"{agent} {lid}", "waits_on": OWNER,
         "since": "2026-12-10", "closes_when": "he answers", "question": f"What about {lid}?",
         "kind": kind, "shape": shape, "status": "open",
         "fresh": {"touched": "2026-12-11", "confirmed": "", "parked": False, "parked_on": "", "covered_by": None}}
    r.update(kw)
    return r


def classify(rows):
    return F.classify(rows, [], [], {}, NOW, owner=OWNER)


def test_list_item_line_parses():
    text = ("# Open loops: CoinBot\n\n## Open\n\n### L-88 Otters 2026 profit share\n- Waits on: Sam\n"
            "- Since: 2026-12-10\n- Closes when: he confirms\n- List item: otters-profit-share\n- Status: open\n")
    lp = loops.parse(text, owner="Sam")["loops"][0]
    assert lp["list_item"] == "otters-profit-share"
    assert loops.gtd_fields(lp)["list_item"] == "otters-profit-share"
    assert F.list_item_of({"list_item": " `Otters-Profit-Share` "}) == "otters-profit-share"


def test_only_the_other_agents_loop_reaches_him():
    todo = row("OKRbot", "L-108", kind="to-do", shape="quick", list_item="otters-profit-share")
    owner_loop = row("CoinBot", "L-88", list_item="Otters-Profit-Share")
    res = classify([todo, owner_loop])
    assert [i["ref"] for i in res["items"]] == ["CoinBot@mac1/L-88"]
    t = next(x for x in res["all"] if x["id"] == "L-108")
    assert t["why"] == "covered-by" and t["covered_other"]["agent"] == "CoinBot" and t["covered_other"]["id"] == "L-88"
    a = F.audit(res, now=NOW)
    assert any(x["why"] == "covered by CoinBot L-88" for x in a["groups"]["to-do"])


def test_no_cover_without_another_agents_loop():
    todo = row("OKRbot", "L-108", kind="to-do", shape="quick", list_item="otters")
    # the same agent's loop, a tracking loop, a someday loop, a closed loop, another to-do: no cover
    others = [row("OKRbot", "L-9", list_item="otters"),
              row("CoinBot", "L-1", list_item="otters", tracks="OKRbot L-108", question=""),
              row("CoinBot", "L-2", list_item="otters", status="someday"),
              row("CoinBot", "L-3", list_item="otters", status="closed"),
              row("DeskBot", "L-4", kind="to-do", list_item="otters")]
    res = classify([todo] + others)
    assert "OKRbot@mac1/L-108" in [i["ref"] for i in res["items"]]
    # an ordinary loop is never held by the guard
    assert F.covered_by(row("DeskBot", "L-5", list_item="otters"), F.covering_loops(others)) == {}


def test_trackers_of_tracks_and_list_items():
    rows = [row("CoinBot", "L-88", list_item="otters"),
            row("OKRbot", "L-108", kind="to-do", list_item="otters", waits_on="CoinBot"),
            row("DeskBot", "L-7", tracks="CoinBot L-88", tracks_agent="CoinBot", tracks_loop="L-88", question=""),
            row("DeskBot", "L-8", tracks="coinbot/L-88", tracks_agent="coinbot", tracks_loop="L-88", question=""),
            row("PromoBot", "L-1", tracks="CoinBot L-9", tracks_agent="CoinBot", tracks_loop="L-9"),
            row("PromoBot", "L-2", list_item="otters", status="closed")]
    got = F.trackers_of(rows, "coinbot", "L-88", list_owner="OKRbot")
    assert got["slug"] == "otters" and got["loop"]["ref"] == "CoinBot/L-88"
    by = {t["agent"]: t for t in got["trackers"]}
    assert set(by) == {"OKRbot", "DeskBot"}
    assert by["DeskBot"]["ids"] == ["L-7", "L-8"] and by["DeskBot"]["why"] == "tracks"
    assert by["OKRbot"]["ids"] == ["L-108"] and by["OKRbot"]["why"] == "list item"


def test_the_list_owner_hears_a_list_item_answer_even_with_no_loop():
    rows = [row("CoinBot", "L-88", list_item="otters")]
    got = F.trackers_of(rows, "CoinBot", "L-88", list_owner="OKRbot")
    assert got["trackers"] == [{"agent": "OKRbot", "machine": "", "ids": [], "why": "list owner"}]
    # no slug: nobody
    assert F.trackers_of([row("CoinBot", "L-88")], "CoinBot", "L-88", list_owner="OKRbot")["trackers"] == []
    # the list owner answering its own loop does not hear itself
    assert F.trackers_of([row("OKRbot", "L-1", list_item="x")], "OKRbot", "L-1", list_owner="OKRbot")["trackers"] == []


def test_the_tracker_message_quotes_his_exact_words():
    t = {"agent": "DeskBot", "ids": ["L-7"], "why": "tracks"}
    text = F.tracked_text(OWNER, "CoinBot", "L-88", "Yes, they paid the full 35k", t, "Otters profit share",
                          "otters", "2:35 PM")
    assert text.startswith("[tracked loop answered] Sam answered CoinBot L-88 (Otters profit share) at 2:35 PM: "
                           "\"Yes, they paid the full 35k\" Your L-7 tracks it.")
    assert "do not ask him again" in text and "never approve a send" in text and text.endswith("Reply [quiet].")
    lo = F.tracked_text(OWNER, "CoinBot", "L-88", "ok", {"agent": "OKRbot", "ids": [], "why": "list owner"}, slug="otters")
    assert "It is about your list item otters." in lo


def test_notify_trackers_sends_once_per_answer(tmp_path, monkeypatch):
    import fleet
    monkeypatch.setattr(fleet, "LOOP_TRACKED", tmp_path / "loop-tracked.json")
    monkeypatch.setattr(fleet, "_loop_gate_log", lambda row: None)
    monkeypatch.setattr(fleet, "_owner_name_known", lambda: OWNER)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"todo_agent": "OKRbot"})
    sent = []

    def tell(agent, machine, text, wake, kind):
        sent.append((agent, machine, wake, kind, text))
        return {"ok": True}
    rows = [row("CoinBot", "L-88", list_item="otters"),
            row("DeskBot", "L-7", tracks="CoinBot L-88", tracks_agent="CoinBot", tracks_loop="L-88", question="")]
    out = fleet._notify_trackers("CoinBot", "mac1", "L-88", "They paid it all.", "round", NOW, rows, tell)
    assert sorted(out["told"]) == ["DeskBot", "OKRbot"]
    assert all(s[2] is True and s[3] == "loop-tracked" for s in sent)  # the safe wake: idle now, busy later
    assert "\"They paid it all.\"" in sent[0][4]
    again = fleet._notify_trackers("CoinBot", "mac1", "L-88", "They paid it all.", "loop-stop", NOW + 5, rows, tell)
    assert again["skipped"] == "already told" and len(sent) == 2
    # a question back or empty words are no answer: nobody is told
    assert fleet._notify_trackers("CoinBot", "mac1", "L-88", "Which one?", "round", NOW, rows, tell)["told"] == []
    assert fleet._notify_trackers("CoinBot", "mac1", "L-88", "  ", "round", NOW, rows, tell)["told"] == []
