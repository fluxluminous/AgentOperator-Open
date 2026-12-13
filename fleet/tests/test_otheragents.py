"""Working with other agents (fleet standard, Dec 10, 2026): the CLAUDE.md block, its place in
standard-rules, and the Tracks loop line it names (loops.parse, loopfeed.classify).

Casey, about 4:10 PM, after one subject reached him from three agents in one Lightning round: [the owner's words, omitted]
To the three
rules: "Those all sound correct. Please have all of the related agents save this to their Claude MD
files."

Run: cd fleet && nice -n 19 python -m pytest -q tests/test_otheragents.py
"""
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import fleet  # noqa: E402
import handoff  # noqa: E402
import loopfeed  # noqa: E402
import loops  # noqa: E402
import otheragents as O  # noqa: E402

ANNOUNCED = O.block("Casey")
# Agents of his fleet the block must never name (it is the same text for every agent, and a
# generic version goes to the public template).
NAMES = ("CoinBot", "OKRbot", "DeskBot", "PromoBot", "Surveyor", "sketch2cnc",
         "TideOS", "FitBot")


def test_block_carries_the_three_rules_and_the_two_extras():
    b = ANNOUNCED
    assert b.startswith(O.RULE_HEADING + "\n") and b.endswith("\n")
    assert b.count("\n- ") == 8 and "\u2014" not in b and "OWNER" not in b and "Q1" not in b
    for must in (
            # 1. one owner per subject
            "One owner per subject", "is the only one that asks Casey about it",
            "`Waits on:` the owning agent", "`- Tracks: <agent> L-<n>`", "no `Question:` line",
            "`Chase after:` date", "asks the owning agent by fleet message, never Casey",
            "`open_loops`, `agent_loops`", "same person, company, amount, object or decision",
            "settle it by fleet message at once", "the one with the older loop",
            "turns its loop into a tracking loop",
            # 2. doing a job for another agent
            "report back to that agent by fleet message", "`[quiet]`",
            "hears the outcome once, from the agent he was talking to", "the job failed",
            "requires his approval of the exact thing", "approval rules stand unchanged",
            "what Casey already knows and has approved", "tell him the result yourself, in one sentence",
            "Never re-tell or re-ask in a Lightning round", "your opening is only something new",
            # 3. passing his answers on
            "send each of them his answer by fleet message in the same turn",
            "his exact words quoted", "take it as his answer",
            "never approve a send, a spend or a publish",
            # extras
            "One remark of his answers the question it was given to",
            "something another agent told him today, do not"):
        assert must in b, must
    # No one's quotes in the product's block, owner named or not: a fleet's extension adds its
    # owner's words (extensions/house/tests/fleet/test_owner_quotes_house.py).
    assert "2026-12-10: \"" not in b and "OWNER" not in b
    for n in NAMES:
        assert n.casefold() not in b.casefold(), n
    assert "the operator" in b


def test_generic_block_names_nobody_and_quotes_nobody():
    g = O.block("")
    assert "Casey" not in g and "2026-12-10" not in g and "the owner" in g
    assert g.count("\n- ") == 8 and "asks the owner about it. Every other agent" in g


def test_standard_rules_add_it_once_and_stay_put(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    (tmp_path / "CLAUDE.md").write_text("# Mine\nkept\n")
    assert fleet._ensure_standard_rules(str(tmp_path))["other_agents"] == "added"
    once = (tmp_path / "CLAUDE.md").read_text()
    r = fleet._ensure_standard_rules(str(tmp_path))
    assert r["other_agents"] == "present" and "backups" not in r
    assert (tmp_path / "CLAUDE.md").read_text() == once  # the rollout is idempotent
    assert once.startswith("# Mine\nkept\n") and once.count(O.RULE_HEADING) == 1
    assert ANNOUNCED in once and handoff.ensure_block(tmp_path, ANNOUNCED) == "present"


def test_standard_rules_without_an_owner_name_add_the_generic_block(tmp_path, monkeypatch):
    monkeypatch.delenv("FLEET_OWNER_NAME", raising=False)
    monkeypatch.setattr(fleet, "_owner_name", lambda: "")
    assert fleet._ensure_standard_rules(str(tmp_path))["other_agents"] in ("added", "created")
    assert O.block("") in (tmp_path / "CLAUDE.md").read_text()


def test_operator_and_bot_templates_carry_the_block():
    root = Path(__file__).resolve().parents[2]
    docs = [d for d in ("docs/OPERATOR.md", "docs/BOT-TEMPLATE.md") if (root / d).exists()]
    if not docs:  # the public tree ships neither (its templates are its own)
        import pytest
        pytest.skip("no operator or bot template in this tree")
    for doc in docs:
        # A fleet's extension may add its owner's dated words to three rules: compare without them.
        text = re.sub(r' \([A-Z][a-z]+, \d{4}-\d{2}-\d{2}: "[^"]*"\)', "", (root / doc).read_text())
        assert ANNOUNCED in text, doc
        assert "optional `Tracks: <agent> L-<n>`" in text, doc


def test_open_loops_block_documents_tracks():
    for b in (loops.block("Casey"), loops.block("Casey", gtd=True)):
        assert "optional `Tracks: <agent> L-<n>` on a loop that only follows another agent's loop" in b


TRACKING = """# Open loops: okrbot

## Open

### L-108 Comets 2026 take-home
- Waits on: coinbot
- Tracks: coinbot L-88
- Since: 2026-12-10
- Closes when: CoinBot has the net figure and Casey picked his take-home
- Chase after: 2026-12-12
- Status: open
- Notes:
  - 2026-12-10 okrbot: Tracks: in a note stays a note

### L-109 Tracks a loop badly
- Waits on: Casey
- Tracks: soon
- Since: 2026-12-10
- Closes when: done
- Status: open
"""


def test_parse_reads_tracks_and_keeps_every_other_line():
    p = loops.parse(TRACKING, owner="Casey", me="okrbot", agents=["coinbot"])
    a, b = p["loops"]
    assert (a["tracks"], a["tracks_agent"], a["tracks_loop"]) == ("coinbot L-88", "coinbot", "L-88")
    assert a["waits_on"]["kind"] == "agent" and a["chase_after"] == "2026-12-12"
    assert a["closes_when"].startswith("CoinBot has") and a["status"] == "open"
    assert a["notes"] == ["2026-12-10 okrbot: Tracks: in a note stays a note"]
    assert a["problems"] == []
    g = loops.gtd_fields(a)
    assert g["tracks"] == "coinbot L-88" and g["tracks_loop"] == "L-88"
    assert b["tracks"] == "soon" and b["tracks_invalid"] and not b["tracks_loop"]
    assert any("Tracks: <agent> L-<n>" in x for x in b["problems"])
    plain = loops.parse("## Open\n\n### L-1 x\n- Waits on: Casey\n- Status: open\n")["loops"][0]
    assert plain["tracks"] == "" and "tracks" not in loops.gtd_fields(plain)


def _row(n, **kw):
    return dict({"ref": f"okrbot/L-{n}", "agent": "okrbot", "machine": "goldmac",
                 "id": f"L-{n}", "title": f"loop {n}", "waits_on": "Casey", "since": "2026-12-10",
                 "closes_when": "done", "status": "open"}, **kw)


def test_feed_never_counts_a_tracking_loop_on_him():
    now = 1797000000.0  # Dec 2026
    rows = [_row(1, tracks="coinbot L-88"),                          # tracking: out of everything
            _row(2, tracks="coinbot L-88", question="Did they pay the full amount?"),  # asks: item
            _row(3, question="Ship the boards now?")]
    res = loopfeed.classify(rows, now=now)
    refs = [it["ref"] for it in res["items"]]
    assert "okrbot@goldmac/L-1" not in refs
    assert {"okrbot@goldmac/L-2", "okrbot@goldmac/L-3"} <= set(refs)
    assert all(x["ref"] != "okrbot@goldmac/L-1" for x in res["all"])
    assert res["by_agent"]["okrbot@goldmac"]["waiting"] == 2
    assert res["tracking"] == [{"ref": "okrbot@goldmac/L-1", "agent": "okrbot",
                                "machine": "goldmac", "id": "L-1", "title": "loop 1",
                                "tracks": "coinbot L-88"}]
    assert "tracking" not in loopfeed.classify(rows[1:], now=now)
