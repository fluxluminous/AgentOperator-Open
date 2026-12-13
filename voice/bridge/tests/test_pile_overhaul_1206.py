"""The summary overhaul (Dec 6, 2026; .agent/handoff/summary-overhaul-design-2026-12-06.md part 3,
Casey's decisions about 6:25 PM): one unheard set per session, made ahead, delivered with the session
list and the round's scan; the question check; the answer to his last message leads.
    cd voice/bridge && python -m pytest tests/test_pile_overhaul_1206.py -q
"""

import asyncio
import json

from fastapi.testclient import TestClient

from app import main, pilesum
from app.pilesum import PileSummarizer, ensure_question, unheard, build_prompt, detect
from app.receipts import ReceiptStore
from test_pilesum import FakeRunner, reply, three
from test_relay import FakeTmux, make_mgr


import pytest as _pytest


@_pytest.fixture(autouse=True)
def _short_replies_pile(monkeypatch):
    """These fixtures use short replies; the word floor (PILE_MIN_WORDS, Dec 6, 6:17 PM)
    and the summary share (SUMMARY_SHARE) are tested with their real values in test_pile_condense_1206.py."""
    monkeypatch.setattr(pilesum, "PILE_MIN_WORDS", 0)
    monkeypatch.setattr(pilesum, "SUMMARY_SHARE", 100)



def summarizer(tmp_path, runner, **kw):
    st = ReceiptStore(tmp_path / "r.json")
    return st, PileSummarizer(st, tmp_path, runner=runner, agent_name=lambda sid: "OperatorLab",
                              last_message=lambda sid: "Ship the fix.", debounce=0.05, **kw)


# A8 (8bb51037, 5:32:44 PM) and A13 (b98b29a6, 5:37:47 PM): one news reply and two quiet ones. The
# phone counted 2 in A8 and played the raw reply; the bridge counted 3 and made a summary, so A13 said
# a summary. Now both are one reply, played in full, never a pile, on the bridge and the phone alike.
def test_a8_and_a13_one_spoken_reply_and_two_quiet_ones_are_one_reply(tmp_path):
    for sid in ("8bb51037", "b98b29a6"):
        st = ReceiptStore(tmp_path / f"{sid}.json")
        reply(st, sid, "ext-q1", ["Quiet result one."], quiet=True, t0=1)
        reply(st, sid, "ext-1790831637", ["The page is live.", "Nothing failed."], t0=2)
        reply(st, sid, "ext-q2", ["Quiet result two."], quiet=True, t0=3)
        u = unheard(st.raw(sid))
        assert u["count"] == 1 and [t["turn_id"] for t in u["turns"]] == ["ext-1790831637"]
        assert detect(st.raw(sid)) is None


# A5 (867ec1ca) and A11 (c0534d48): a pile with needs-you replies got a summary with no question.
def test_a5_a11_a_needs_you_pile_always_ends_with_its_question(tmp_path):
    runner = FakeRunner(answer={"changed": "I fixed the build and deployed it.", "needs": ""})
    st, ps = summarizer(tmp_path, runner)
    reply(st, "s", "ext-a", ["The build passed."], t0=1)
    reply(st, "s", "ext-b", ["I looked at the logs.", "Should I turn on the stricter lint rule?"], t0=2)
    reply(st, "s", "ext-c", ["Deployed."], t0=3)
    asyncio.run(ps.check("s"))
    s = ps.state("s")["pile"]["summary"]
    assert s["text"] == "I fixed the build and deployed it. Should I turn on the stricter lint rule?"
    assert s["text"].endswith("?") and s["needs"] == "Should I turn on the stricter lint rule?"
    built = [json.loads(x) for x in (tmp_path / "pile_summary_calls.jsonl").read_text().splitlines()]
    assert [x for x in built if x["kind"] == "summary-built"][0]["question_added"] is True
    # a summary cached before the check (no question) gets it on the way out too
    h = ps.pile("s")["hash"]
    ps.cache.done[h] = {"changed": "Old summary.", "needs": "", "text": "Old summary.", "spoken": "Old summary."}
    assert ps.state("s")["pile"]["summary"]["text"].endswith("Should I turn on the stricter lint rule?")
    # nothing needs him: nothing added
    assert ensure_question({"changed": "x.", "needs": "", "text": "x."}, {"turns": [{"needs": False, "text": "y?"}]})[1] is False


def test_the_answer_to_his_last_message_is_marked_to_lead(tmp_path):
    st = ReceiptStore(tmp_path / "r.json")
    # Replies before his message are history (Dec 6, 6:12 PM), so his answer leads the pile.
    reply(st, "s", "ext-a", ["Background result."], t0=1)
    reply(st, "s", "9e5c01", ["Yes, the fix is in."], origin=None, t0=2)  # his message from the app
    reply(st, "s", "ext-c", ["Another result."], t0=3)
    reply(st, "s", "ext-d", ["A third result."], t0=4)
    p = detect(st.raw("s"))
    assert [t["turn_id"] for t in p["turns"]] == ["9e5c01", "ext-c", "ext-d"]
    prompt = build_prompt(p, "Is the fix in?")
    assert '<data reply="1" answer="last">' in prompt and prompt.count('answer="last"') == 1
    assert 'answer="last"' in pilesum.system_prompt()


def test_a15_a_busy_session_is_summarized_from_its_last_turn_end_not_each_sentence(tmp_path):
    runner = FakeRunner()
    st, ps = summarizer(tmp_path, runner)

    async def go():
        three(st)
        for tid in ("ext-a", "ext-b", "ext-c"):
            ps("s", {"type": "turn_end", "turn_id": tid})
        # a later turn keeps talking: sentence after sentence, never restarting the wait
        reply(st, "s", "ext-d", ["Working."], end=False, t0=9)
        for _ in range(10):
            ps("s", {"type": "sentence", "turn_id": "ext-d"})
            await asyncio.sleep(0.01)
        await asyncio.sleep(0.15)
        return ps.state("s")["pile"]
    p = asyncio.run(go())
    assert len(runner.calls) == 1 and p["state"] == "ready", "summarized while ext-d still runs"


def test_a_receipt_change_recomputes_at_once(tmp_path):
    runner = FakeRunner()
    st, ps = summarizer(tmp_path, runner)
    three(st)
    reply(st, "s", "ext-d", ["Four."], t0=4)

    async def go():
        await ps.check("s")
        st.report("s", "ext-d", heard=[0])  # the fourth heard to its end: U is the first three
        assert "s" in ps.timers
        await asyncio.sleep(0.15)
    asyncio.run(go())
    assert len(runner.calls) == 2


def test_prior_summary_plus_newer_replies_while_the_new_one_is_made(tmp_path):
    runner = FakeRunner()
    st, ps = summarizer(tmp_path, runner)
    three(st)
    asyncio.run(ps.check("s"))
    reply(st, "s", "ext-d", ["The second deploy finished."], t0=9)
    p = ps.state("s")["pile"]
    assert p["state"] == "making" and p["prior"]["covers"] == ["ext-a", "ext-b", "ext-c"]
    assert p["prior"]["changed"] and p["prior"]["needs"] == "Should I deploy to greenmac too?"


def test_brief_carries_u_for_every_count(tmp_path):
    st, ps = summarizer(tmp_path, FakeRunner())
    assert ps.brief("s") == {"count": 0, "seen": 0, "hash": "", "words": 0, "before": 0, "turns": [], "pile": None}
    reply(st, "s", "ext-a", ["One.", "Two."], t0=1)
    b = ps.brief("s")
    assert b["count"] == 1 and b["pile"] is None and b["turns"][0]["texts"] == ["One.", "Two."]
    st.report("s", "ext-a", seen=True)
    assert ps.brief("s")["seen"] == 1 and ps.brief("s")["count"] == 1, "seen stays in U (pileSkipSeen off)"
    reply(st, "s", "ext-b", ["Three."], t0=2)
    reply(st, "s", "ext-c", ["Four?"], t0=3)
    b = ps.brief("s")
    assert b["count"] == 3 and b["pile"]["count"] == 3 and "texts" not in b["turns"][0]
    assert b["pile"]["turns"][0]["seen"] is True and len(b["pile"]["turns"][0]["text"]) <= pilesum.BRIEF_TEXT_CHARS


def test_session_list_and_scan_carry_the_unheard_set(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    m = make_mgr(tmp_path, FakeTmux(tmp_path / "x.jsonl", lambda p: []))
    # The summaries are off by default since Dec 10, 2026 (test_reply_summaries_off_1210.py): on here.
    from pathlib import Path
    from app.settings import SettingsStore
    SettingsStore(Path(m.config_dir) / "settings.json").put("global", {"replySummaries": True}, "test")
    three(m.receipts, "relay-1")
    main.app.state.mgr = m
    with TestClient(main.app) as c:
        taps = [t for t in m.taps if getattr(t, "pile_tap", False)]
        taps[0].runner = FakeRunner()
        rows = c.get("/api/sessions").json()
        mine = [r for r in rows if r.get("session_id") == "relay-1"]
        if mine:
            assert mine[0]["unheard"]["count"] == 3
        r1 = c.get("/api/receipts/latest")
        body = r1.json()
        assert body["unheard"]["relay-1"]["pile"]["state"] == "making"
        tag = r1.headers["etag"]
        assert c.get("/api/receipts/latest", headers={"If-None-Match": tag}).status_code == 304
        asyncio.run(taps[0].check("relay-1"))  # the summary is made: the scan's token moves
        r2 = c.get("/api/receipts/latest", headers={"If-None-Match": tag})
        assert r2.status_code == 200 and r2.json()["unheard"]["relay-1"]["pile"]["state"] == "ready"


def test_partly_heard_unheard_replies_survive_the_trim(tmp_path):
    from app.receipts import KEEP_TURNS
    st = ReceiptStore(tmp_path / "r.json")
    reply(st, "s", "ext-partly", ["One.", "Two.", "Three."])
    st.report("s", "ext-partly", heard=[0])
    for i in range(KEEP_TURNS + 5):
        reply(st, "s", f"ext-h{i}", ["Heard."])
        st.report("s", f"ext-h{i}", heard=[0])
    assert "ext-partly" in [t["turn_id"] for t in st.raw("s")]
