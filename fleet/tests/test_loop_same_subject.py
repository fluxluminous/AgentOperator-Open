"""The F-051 subject rule (Dec 9, OKRbot's report at about 3:00 PM): [the owner's words, omitted]





Since commit 163bdc4e (Dec 9) list loops (to-dos) pass the freshness gate, so the rule that
had only produced unused facts for them began to hold them. The fixture has the shape of
OKRbot's file (one loop per list item, titles sharing people's names and days); the item titles
are made up. Dates are relative to today.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_loop_same_subject.py -q
"""
import sys
from datetime import date, timedelta
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import loopfeed as F  # noqa: E402
import loops  # noqa: E402

T = date.today()


def d(n):
    return (T - timedelta(days=n)).isoformat()


def todo(n, title, slug, since=3, note=None, confirmed=None):
    out = (f"### L-{n} To-do: {title}\n- Waits on: Casey\n- Since: {d(since)}\n"
           f"- Closes when: list item {slug} is done or dropped (a new date keeps it open)\n"
           f"- Kind: to-do\n- Question: {title}: done, a date, or drop it?\n")
    if confirmed is not None:
        out += f"- Confirmed: {d(confirmed)} (by okrbot; checked: list item still open)\n"
    out += "- Status: open\n- Notes:\n"
    out += f"  - {d(since)} okrbot: from his to-do list\n"
    if note is not None:
        out += f"  - {d(note)} okrbot: due date moved\n"
    return out + "\n"


AIMS = "# Open loops: okrbot\n\n## Open\n\n" + "".join([
    todo(25, "Owen licensing conversation (Spintoys)", "spintoys-work-out-the"),
    todo(92, "Spintoys testing for Owen: rescue a prop and check OSC", "spintoys-testing-for-owen", note=1),
    todo(28, "Pocket Portals splits with Stephen and Nora", "black-friday-decisions-lock"),
    todo(36, "Black Friday launch: Nora's Mini Flower", "black-friday-launch-nora", note=1),
    todo(40, "Send Owen the Comets show preview", "send-owen-the-comets"),
    todo(61, "Comets Blue Mac: review the parked post-game fixes", "comets-blue-mac-review", note=0),
    todo(82, "Sit down with CoinBot, Friday noon", "sit-down-with-coinbot", note=1),
    todo(38, "Second brain: sit down with an agent and design it", "second-brain-sit-down"),
    todo(31, "Tidebot: connect it to the TideOS agent", "tidebot-connect-it"),
    todo(41, "App Store Connect for CompanionApp", "app-store-connect", note=0),
])


def facts_of(text, today=None):
    return loops.freshness_facts(loops.parse(text, owner="Casey", me="okrbot")["loops"],
                                 today=today or T.isoformat(), ignore=("Casey", "okrbot"))


def held(text):
    out = {}
    for lp in loops.parse(text, owner="Casey", me="okrbot")["loops"]:
        f = facts_of(text)[lp["id"]]
        why, _ = F.held_reason({"fresh": f, "kind": lp.get("kind"), "title": lp["title"]}, [], T.isoformat())
        out[lp["id"]] = why
    return out


def test_okrbots_to_dos_on_one_shared_word_and_different_items_never_pair():
    facts = facts_of(AIMS)
    assert {k: v["covered_by"] for k, v in facts.items() if v["covered_by"]} == {}
    assert "covered" not in held(AIMS).values()
    # what 163bdc4e was for stays: a stale to-do is still held, its agent asked to recheck it
    stale = AIMS + todo(103, "Order the notebooks", "order-notebooks", since=9)
    assert held(stale)["L-103"] == "stale"


def test_two_to_dos_on_the_same_list_item_are_one_subject():
    text = AIMS + todo(101, "Book the bookkeeper", "book-a-session-with") + \
        todo(102, "Bookkeeping call, pick a slot", "book-a-session-with", note=0)
    f = facts_of(text)["L-101"]["covered_by"]
    assert f["id"] == "L-102" and f["words"] == ["book-a-session-with"]


def test_other_loops_need_a_real_overlap_never_one_shared_word():
    one = ("## Open\n### L-1 Send Owen the licensing terms\n- Waits on: Casey\n- Since: " + d(9) +
           "\n- Status: open\n\n### L-2 Owen's prop arrived broken\n- Waits on: Casey\n- Since: " + d(0) +
           "\n- Status: open\n\n### L-3 Friday dinner plan\n- Waits on: Casey\n- Since: " + d(9) +
           "\n- Status: open\n\n### L-4 Friday shop clean-up\n- Waits on: Casey\n- Since: " + d(0) +
           "\n- Status: open\n")
    f = facts_of(one)
    assert f["L-1"]["covered_by"] is None and f["L-3"]["covered_by"] is None
    # two people's own copies of one kind of task are two subjects
    two = ("## Open\n### L-5 Nora credit details\n- Waits on: Casey\n- Since: " + d(9) +
           "\n- Status: open\n\n### L-6 Theo credit details\n- Waits on: Casey\n- Since: " + d(0) +
           "\n- Status: open\n")
    assert facts_of(two)["L-5"]["covered_by"] is None
    real = ("## Open\n### L-7 Divider sheet material and thickness\n- Waits on: Casey\n- Since: " + d(9) +
            "\n- Status: open\n\n### L-8 Container Store dividers: box measurements and sheet material\n"
            "- Waits on: Casey\n- Since: " + d(0) + "\n- Status: open\n")
    assert facts_of(real)["L-7"]["covered_by"]["words"] == ["divider", "material", "sheet"]


PAIR = ("## Open\n### L-1 Pogo jig: buy pins and screws, print plate 1\n- Waits on: Casey\n- Since: " + d(9) +
        "\n{conf}- Status: open\n\n### L-2 Pogo jig questions\n- Waits on: Casey\n- Since: " + d(2) +
        "\n- Status: open\n")


def test_confirming_one_of_a_pair_never_holds_the_other():
    before = PAIR.format(conf="")
    f = facts_of(before)
    assert f["L-1"]["covered_by"]["id"] == "L-2" and f["L-2"]["covered_by"] is None
    after = PAIR.format(conf=f"- Confirmed: {d(0)} (by sketch2cnc; checked: two subjects)\n")
    f = facts_of(after)
    assert f["L-2"]["covered_by"] is None  # before Dec 9: covered by L-1, newer by its Confirmed line
    assert held(after) == {"L-1": "", "L-2": ""}
    # and still free once the 3-day window has passed: a confirmation is no news about its subject
    later = (T + timedelta(days=5)).isoformat()
    f = facts_of(after, today=later)
    assert f["L-1"]["covered_by"] is None and f["L-2"]["covered_by"] is None


def test_okrbots_ping_pong_replayed_ends_with_nothing_held():
    """Confirm every held loop, read again, as OKRbot did at 2:50 PM: nothing is held either time."""
    text = AIMS
    for _ in range(3):
        h = [k for k, v in held(text).items() if v == "covered"]
        assert h == []
        text = text.replace("- Status: open", f"- Confirmed: {d(0)} (by okrbot; checked: list)\n- Status: open")


def test_list_item_ids_read_only_list_loops():
    lp = loops.parse(todo(1, "Owen licensing", "spintoys-work-out-the"))["loops"][0]
    assert loops.list_item_ids(lp) == {"spintoys-work-out-the"}
    plain = loops.parse("## Open\n### L-2 Tasks for others\n- Waits on: Casey\n- Since: 2026-12-01\n"
                        "- Closes when: list item foo is done\n- Status: open\n")["loops"][0]
    assert loops.list_item_ids(plain) == set()
