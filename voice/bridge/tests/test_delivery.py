"""Delivery truth (delivery.py): a message is queued, waits for the terminal as long as it
takes (never dropped for waiting), is typed once, and is delivered only when the input box
let go of it. Persisted: a restart resumes undelivered messages in order and never types
one twice. Fake tmux only; no real terminal is touched."""

import asyncio

from app import panesend as ps
import json
import time

from fastapi.testclient import TestClient

from app import main
from app.delivery import DeliveryLedger
from tests.test_relay import BUSY as BUSY_SCREEN, EMPTY, MENU, TYPED, FakeTmux, _a, _u, collect, make_mgr


def reply_script(prompt):
    return [_u(prompt, promptSource="typed", origin={"kind": "human"}),
            _a("m-" + prompt[:8], [{"type": "text", "text": f"Reply to {prompt}."}], "end_turn"),
            {"type": "system", "subtype": "turn_duration"}]


def typed_texts(tmux):
    return [x[2] for x in tmux.log if x[0] == "text"]


async def wait_for(cond, timeout=5.0, step=0.05):
    t0 = time.monotonic()
    while time.monotonic() - t0 < timeout:
        if cond():
            return True
        await asyncio.sleep(step)
    return False


def state_of(m, ref):
    return (m.delivery_view([ref]).get(ref) or {}).get("state")


async def test_lifecycle_queued_typing_delivered(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    tid = await m.send("relay-1", "hello there", message_id="msg-1")
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end")
    deliv = [e for e in evs if e["type"] == "delivery"]
    assert [e["state"] for e in deliv] == ["queued", "typing", "delivered"]
    assert all(e["id"] == "msg-1" and e["turn_id"] == tid for e in deliv)
    types = [e["type"] for e in evs]
    # "typed" (old pages) comes with the delivered confirmation, never before it
    assert types.index("typed") > max(i for i, e in enumerate(evs) if e["type"] == "delivery")
    v = m.delivery_view(["msg-1", tid])
    assert v["msg-1"]["state"] == "delivered" and v[tid]["turn_id"] == tid
    assert "text" not in v["msg-1"]  # the words never leave through the query
    await m.shutdown()


async def test_typed_comes_with_delivery_even_when_the_box_poll_is_late(tmp_path, monkeypatch):
    """The follower saw the prompt (delivered) and streamed the whole reply before the box
    poll ran (a busy event loop, a quick reply): "typed" used to come after turn_end then."""
    from app import relay
    confirm = relay.RelaySession._confirm

    async def late(self, turn_id, line, *a, **kw):
        await asyncio.sleep(1.0)
        return await confirm(self, turn_id, line, *a, **kw)
    monkeypatch.setattr(relay.RelaySession, "_confirm", late)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    await m.send("relay-1", "hello there", message_id="msg-1")
    evs = await collect(q, lambda ev, _: ev["type"] == "turn_end")
    types = [e["type"] for e in evs]
    delivered = next(i for i, e in enumerate(evs) if e["type"] == "delivery" and e["state"] == "delivered")
    assert "typed" in types and delivered < types.index("typed") < types.index("delta"), types
    await asyncio.sleep(1.2)  # the late box poll confirms too: still one "typed"
    while not q.empty():
        types.append(q.get_nowait()["type"])
    assert types.count("typed") == 1, types
    await m.shutdown()


async def test_waits_past_the_old_limit_then_types_when_clear(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script, screen=TYPED)  # someone's unsent text in the box
    m = make_mgr(tmp_path, tmux, busy_wait=0.3)  # the old code gave up after busy_wait
    q = m.subscribe("relay-1")
    await m.send("relay-1", "please check the build", message_id="w1")
    assert await wait_for(lambda: m.delivery_view(["w1"])["w1"].get("code") == "unsent_text", timeout=20)
    # text that will not clear: only the line-kill keys were tried (Dec 15), never typed over
    assert not [x for x in tmux.log if x[0] == "text"]
    assert {x[2] for x in tmux.log if x[0] == "key"} <= {"C-u", "C-k"}
    v = m.delivery_view(["w1"])["w1"]
    assert v["state"] == "typing" and v["code"] == "unsent_text"
    assert v["reason"] == "the terminal has unsent text"
    assert m.busy_sessions() == []  # a blocked relay does not hold a deploy
    errs = []
    while not q.empty():
        ev = q.get_nowait()
        if ev["type"] == "error":
            errs.append(ev)
    assert errs == []  # nothing was discarded
    tmux.screen = MENU  # now a menu: still waiting, the reason changes
    assert await wait_for(lambda: m.delivery_view(["w1"])["w1"]["code"] == "menu")
    tmux.screen = EMPTY
    assert await wait_for(lambda: state_of(m, "w1") == "delivered")
    assert typed_texts(tmux) == ["please check the build"]
    await m.shutdown()


async def test_order_holds_behind_a_stuck_first_message(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script, screen=TYPED)
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "one", message_id="o1")
    await m.send("relay-1", "two", message_id="o2")
    await m.send("relay-1", "three", message_id="o3")
    assert await wait_for(lambda: m.delivery_view(["o1"])["o1"]["code"] == "unsent_text")
    v = m.delivery_view(["o2", "o3"])
    assert v["o2"]["state"] == "queued" and v["o2"]["ahead"] == 1 and v["o2"]["code"] == "behind"
    assert v["o3"]["ahead"] == 2 and "unsent text" in v["o3"]["reason"]
    tmux.screen = EMPTY
    assert await wait_for(lambda: state_of(m, "o3") == "delivered", timeout=15)
    assert typed_texts(tmux) == ["one", "two", "three"]
    await m.shutdown()


async def test_same_message_id_is_typed_once_across_retry_and_restart(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    m = make_mgr(tmp_path, tmux)
    t1 = await m.send("relay-1", "the same words", message_id="dup-1")
    t2 = await m.send("relay-1", "the same words", message_id="dup-1")  # a client retry
    assert t1 == t2
    assert await wait_for(lambda: state_of(m, "dup-1") == "delivered")
    await m.shutdown()
    # A new bridge process on the same config dir: the id is remembered on disk.
    m2 = make_mgr(tmp_path, tmux)
    t3 = await m2.send("relay-1", "the same words", message_id="dup-1")
    assert t3 == t1
    await asyncio.sleep(0.5)
    assert typed_texts(tmux) == ["the same words"]
    await m2.shutdown()


async def test_http_send_reports_state_and_repeat(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script, screen=TYPED)
    m = make_mgr(tmp_path, tmux)
    main.app.state.mgr = m
    try:
        with TestClient(main.app) as c:
            r = c.post("/api/sessions/relay-1/send", json={"text": "hi there", "message_id": "h1"})
            assert r.status_code == 202
            body = r.json()
            assert body["state"] in ("queued", "typing") and body["turn_id"]
            r2 = c.post("/api/sessions/relay-1/send", json={"text": "hi there", "message_id": "h1"})
            assert r2.json()["turn_id"] == body["turn_id"] and r2.json()["duplicate"] is True
            for _ in range(40):
                d = c.get("/api/delivery", params={"ids": "h1,nope"}).json()["items"]
                if d["h1"].get("code") == "unsent_text":
                    break
                time.sleep(0.05)
            assert d["h1"]["state"] == "typing" and d["h1"]["code"] == "unsent_text" and "nope" not in d
    finally:
        del main.app.state.mgr


async def test_retry_while_the_first_post_is_still_handled_is_never_handled_twice(tmp_path, monkeypatch):
    """Dec 10, 2026 (Casey)
    the phone now gives up on a post after 8 s and posts again, same id. A
    retry that arrives while the first post is still being handled (here: a slow copy of its
    attachments to another Mac, before the ledger has it) is answered from it: one copy, one
    message typed, and a later retry gets the ledger's answer as before."""
    import httpx
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    monkeypatch.setenv("FLEETVOICE_FAST_ACK", "0")
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    m = make_mgr(tmp_path, tmux)
    main.app.state.mgr = m
    gate = asyncio.Event()
    copies = []
    real_deliver = main.farfiles.deliver

    async def slow_deliver(mgr, sid, paths, *a, **k):
        copies.append(sid)
        await gate.wait()
        return await real_deliver(mgr, sid, [], *a, **k)

    monkeypatch.setattr(main.farfiles, "deliver", slow_deliver)
    try:
        transport = httpx.ASGITransport(app=main.app)
        async with httpx.AsyncClient(transport=transport, base_url="http://bridge") as c:
            body = {"text": "the same words", "message_id": "slow-1"}
            first = asyncio.create_task(c.post("/api/sessions/relay-1/send", json=body))
            assert await wait_for(lambda: copies, timeout=2)
            r2 = await c.post("/api/sessions/relay-1/send", json=body)  # the phone's retry, 8 s later
            assert r2.status_code == 202
            assert r2.json()["duplicate"] is True and r2.json()["in_hand"] is True
            gate.set()
            r1 = await first
            assert r1.status_code == 202 and r1.json()["turn_id"]
            r3 = await c.post("/api/sessions/relay-1/send", json=body)  # one more retry: the ledger answers
            assert r3.json()["turn_id"] == r1.json()["turn_id"] and r3.json()["duplicate"] is True
        assert copies == ["relay-1"], "handled once"
        assert await wait_for(lambda: state_of(m, "slow-1") == "delivered")
        await asyncio.sleep(0.3)
        assert typed_texts(tmux) == ["the same words"]
        assert "slow-1" not in main._SENDS_IN_HAND
    finally:
        del main.app.state.mgr
        await m.shutdown()


async def test_restart_resumes_undelivered_in_order(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script, screen=TYPED)
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "first after restart", message_id="r1")
    await m.send("relay-1", "second after restart", message_id="r2")
    assert await wait_for(lambda: m.delivery_view(["r1"])["r1"].get("code") == "unsent_text")
    await m.shutdown()  # a deploy: the bridge stops with both undelivered
    saved = json.loads((tmp_path / "cfg" / "delivery.json").read_text())
    assert [e["state"] for e in saved["items"]] == ["typing", "queued"]
    tmux.screen = EMPTY  # meanwhile he sent his own text
    m2 = make_mgr(tmp_path, tmux)
    await m2.resume_pending()
    assert await wait_for(lambda: state_of(m2, "r2") == "delivered", timeout=15)
    assert typed_texts(tmux) == ["first after restart", "second after restart"]
    await m2.shutdown()


async def test_new_send_after_restart_goes_behind_older_undelivered(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script, screen=TYPED)
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "older", message_id="a1")
    await asyncio.sleep(0.3)
    await m.shutdown()
    tmux.screen = EMPTY
    m2 = make_mgr(tmp_path, tmux)  # no resume task yet: a page sends first
    await m2.send("relay-1", "newer", message_id="a2")
    assert await wait_for(lambda: state_of(m2, "a2") == "delivered", timeout=15)
    assert typed_texts(tmux) == ["older", "newer"]
    await m2.shutdown()


async def test_typed_before_restart_is_never_typed_again(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    cfg = tmp_path / "cfg"
    led = DeliveryLedger(cfg / "delivery.json")
    # killed after the keys went in: once with the box already submitted, once still in the box
    led.add("relay-1", "t-gone", "went in already", "k1")
    led.update("t-gone", state="typing", typed_at=time.time(), entered_at=time.time())
    led.add("relay-1", "t-box", "still sitting in the box", "k2")
    led.update("t-box", state="typing", typed_at=time.time())
    m = make_mgr(tmp_path, tmux)
    tmux.box = "still sitting in the box"
    await m.resume_pending()
    assert await wait_for(lambda: state_of(m, "k2") == "delivered", timeout=10)
    assert state_of(m, "k1") == "delivered"
    assert typed_texts(tmux) == []  # nothing typed twice
    assert ("key", "%9", "Enter") in tmux.log and tmux.box == ""  # the one in the box was submitted
    await m.shutdown()


async def test_pane_gone_fails_permanently_with_reason(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script, screen=TYPED)
    m = make_mgr(tmp_path, tmux)
    m.GONE_RETRY_FOR_S = 0  # past the background retry window (tests/test_gone_retry_1212.py): fails as before
    await m.send("relay-1", "one", message_id="g1")
    await m.send("relay-1", "two", message_id="g2")
    assert await wait_for(lambda: m.delivery_view(["g1"])["g1"].get("code") == "unsent_text")

    async def dead(pane):
        return False
    tmux.alive = dead

    async def no_pane(agents_list, own):  # and the roster agrees: gone, not a missed check
        return {}
    m.pane_finder = no_pane
    assert await wait_for(lambda: state_of(m, "g2") == "failed", timeout=5)
    v = m.delivery_view(["g1", "g2"])
    assert v["g1"]["state"] == "failed" and v["g1"]["code"] == "gone"
    assert "has stopped" in v["g1"]["reason"]
    assert not [x for x in tmux.log if x[0] == "text"]
    await m.shutdown()


async def test_waited_24_hours_fails_and_says_so(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    led = DeliveryLedger(tmp_path / "cfg" / "delivery.json")
    e = led.add("relay-1", "t-old", "from yesterday", "old-1")
    e["created"] -= 25 * 3600
    led.save()
    m = make_mgr(tmp_path, tmux)
    await m.resume_pending()
    v = m.delivery_view(["old-1"])["old-1"]
    assert v["state"] == "failed" and "24 hours" in v["reason"]
    await asyncio.sleep(0.3)
    assert tmux.log == []
    await m.shutdown()


async def test_not_submitted_text_is_pressed_again_then_reported(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    eaten = {"n": 0}
    real_key = tmux.send_key

    async def key(pane, k):
        if k == "Enter" and eaten["n"] < 1:  # the first Enter lands as a newline (paste burst)
            eaten["n"] += 1
            tmux.log.append(("key", pane, k))
            return
        await real_key(pane, k)
    tmux.send_key = key
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "a long message that arrived in a paste burst", message_id="p1")
    assert await wait_for(lambda: state_of(m, "p1") == "delivered", timeout=6)
    assert [x for x in tmux.log if x[0] == "key"].count(("key", "%9", "Enter")) == 2
    assert typed_texts(tmux) == ["a long message that arrived in a paste burst"]
    await m.shutdown()


async def test_interrupt_never_presses_escape_while_waiting_on_his_text(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script, screen=TYPED)
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "x", message_id="i1")
    assert await wait_for(lambda: m.delivery_view(["i1"])["i1"].get("code") == "unsent_text")
    assert await m.interrupt("relay-1") is False
    assert not any(x[0] == "key" and x[2] == "Escape" for x in tmux.log)
    await m.shutdown()


async def test_sdk_session_delivered_when_the_sdk_accepts(tmp_path, monkeypatch):
    import claude_agent_sdk
    from app.policy import Policy
    from app.sessions import SessionManager
    from app.voices import VoiceStore

    queries = []

    class FakeClient:
        def __init__(self, opts):
            self._transport = None
            self._msgs = asyncio.Queue()

        async def connect(self):
            pass

        async def query(self, text):
            queries.append(text)

        async def receive_messages(self):
            while True:
                yield await self._msgs.get()

        async def disconnect(self):
            pass

    monkeypatch.setattr(claude_agent_sdk, "ClaudeSDKClient", FakeClient)
    scratch = tmp_path / "scratch"
    (scratch / "s1").mkdir(parents=True)

    async def agents():
        return []
    pol = Policy(protected=[], orchestrator_yaml=None)
    m = SessionManager(VoiceStore(tmp_path / "v.json"), tmp_path / "cfg", scratch_root=scratch,
                       agents_fetcher=agents, sdk_lister=lambda: [], policy=pol)
    created = m.create(str(scratch / "s1"), "sdk test", allow_any_cwd=True)
    sid = created["session_id"]
    await m.send(sid, "hello sdk", message_id="s-1")
    assert await wait_for(lambda: state_of(m, "s-1") == "delivered")
    assert queries == ["hello sdk"]
    await m.shutdown()


# -- stuck paste (2026-11-11): Enter that did not submit, a slow screen, a held queue -------
import sys  # noqa: E402

PS = sys.modules["agentoperator_fleet_panesend"]  # fleet/panesend.py, as the bridge loads it


def quick_policy(monkeypatch, stuck_after=2.0, retry_at=(0.6, 1.2), quiet=1.5, not_seen=4.0,
                 patient=(1.8, 2.4, 3.0), give_up=3.6):
    monkeypatch.setattr(PS, "RETRY_AT", retry_at)
    monkeypatch.setattr(PS, "PATIENT_RETRY_AT", patient)
    monkeypatch.setattr(PS, "GIVE_UP_AFTER", give_up)
    monkeypatch.setattr(PS, "STUCK_AFTER", stuck_after)
    monkeypatch.setattr(PS, "NOT_SUBMITTED_AT", 0.9)
    monkeypatch.setattr(PS, "QUIET_LET_GO", quiet)
    monkeypatch.setattr(PS, "NOT_SEEN_AFTER", not_seen)


def eat_enters(tmux, n):
    """The terminal ignores the first n Enter presses (the text stays in the box)."""
    real_key = tmux.send_key
    left = {"n": n}

    async def key(pane, k):
        if k == "Enter" and left["n"] > 0:
            left["n"] -= 1
            tmux.log.append(("key", pane, k))
            return
        await real_key(pane, k)
    tmux.send_key = key
    return left


def enters(tmux):
    return [x for x in tmux.log if x[:3] == ("key", "%9", "Enter")]


async def test_slow_screen_is_not_delivered_until_the_terminal_takes_it(tmp_path):
    """Today's 11:08 case: the terminal was too slow to draw the words, the first Enter did
    not submit, and the old relay said "delivered" 1.5 s later. Now: nothing until the box
    shows our words, Enter again, delivered when the transcript has it; typed once."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    real_capture = tmux.capture
    lag = {"until": 0.0}
    real_text = tmux.send_text

    async def send_text(pane, text):
        lag["until"] = time.monotonic() + 2.5
        await real_text(pane, text)

    async def capture(pane):
        if time.monotonic() < lag["until"]:
            return EMPTY  # the screen has not caught up with the keys yet
        return await real_capture(pane)
    tmux.send_text, tmux.capture = send_text, capture
    eat_enters(tmux, 1)
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "so do more of a deep dive into it", message_id="lag1")
    await asyncio.sleep(2.2)
    assert state_of(m, "lag1") == "typing"  # the old code had it "delivered" here
    assert await wait_for(lambda: state_of(m, "lag1") == "delivered", timeout=8)
    assert len(enters(tmux)) == 2 and typed_texts(tmux) == ["so do more of a deep dive into it"]
    await m.shutdown()


def delivery_codes(q, ref):
    out = []
    while not q.empty():
        ev = q.get_nowait()
        if ev["type"] == "delivery" and ev.get("id") == ref:
            out.append(ev.get("code"))
    return out


ASKS_HIM = {"stuck", "unsent_text", "menu"}  # codes that put a question to him on the page


async def test_enter_swallowed_once_is_pressed_again_with_no_question(tmp_path, monkeypatch):
    quick_policy(monkeypatch)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    eat_enters(tmux, 1)
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    await m.send("relay-1", "anything we should be doing right now", message_id="e1")
    assert await wait_for(lambda: state_of(m, "e1") == "delivered", timeout=60)
    assert len(enters(tmux)) == 2 and typed_texts(tmux) == ["anything we should be doing right now"]
    assert not ASKS_HIM & set(delivery_codes(q, "e1"))
    await m.shutdown()


async def test_enter_swallowed_three_times_is_still_just_sending(tmp_path, monkeypatch):
    """OperatorLab, 2026-11-19 2:21 AM: Claude Code took about 50 s to take an Enter. The old
    relay stopped pressing at 15 s and put a "Send it / Clear it" card over the app. Now it
    keeps pressing Enter (the box holds exactly his words), the bubble says it is sending,
    and nothing asks him."""
    quick_policy(monkeypatch)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    eat_enters(tmux, 3)
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    await m.send("relay-1", "I'm about to go to bed, put you on some tasks", message_id="e3")
    assert await wait_for(lambda: state_of(m, "e3") == "delivered", timeout=60)
    codes = delivery_codes(q, "e3")
    assert "not_submitted" in codes and not ASKS_HIM & set(codes), codes
    assert len(enters(tmux)) == 4  # the first and three more, each only on his words
    assert typed_texts(tmux) == ["I'm about to go to bed, put you on some tasks"]  # typed once
    await m.shutdown()


async def test_enter_that_never_takes_fails_with_his_words_and_the_next_waits(tmp_path, monkeypatch):
    """Every Enter swallowed: after the patient retries the message is not sent, said plainly
    (the page keeps his words with Put back); nothing asked of him for it. The next message
    is never typed on top of the words left in the box."""
    quick_policy(monkeypatch)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    eat_enters(tmux, 99)
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    await m.send("relay-1", "first message that sticks", message_id="s1")
    await m.send("relay-1", "second message", message_id="s2")
    assert await wait_for(lambda: state_of(m, "s1") == "failed", timeout=60)
    v = m.delivery_view(["s1", "s2"])
    assert v["s1"]["code"] == "not_taken" and "Enter did not send it" in v["s1"]["reason"]
    codes = delivery_codes(q, "s1")
    assert "not_submitted" in codes and not ASKS_HIM & set(codes), codes
    # first, RETRY_AT, PATIENT_RETRY_AT, none skipped (the next message may already have tried Enter
    # on the words left there: they are ours, Dec 15)
    assert 1 + 2 + 3 <= len(enters(tmux)) <= 1 + 2 + 3 + ps.LEFTOVER_ACTS_MAX
    assert await wait_for(lambda: m.delivery_view(["s2"])["s2"].get("code") == "unsent_text", timeout=60)
    await asyncio.sleep(0.8)
    assert typed_texts(tmux) == ["first message that sticks"]  # never typed on top
    # the words left in the box are ours: Enter is tried on them first (Dec 15 reversal), a bounded
    # number of times, then it waits
    assert len(enters(tmux)) == 6 + ps.LEFTOVER_ACTS_MAX
    # He clears the box at the Mac: the second one goes, once
    tmux.send_key = FakeTmux.send_key.__get__(tmux)
    tmux.box = ""
    assert await wait_for(lambda: state_of(m, "s2") == "delivered", timeout=60)
    assert typed_texts(tmux) == ["first message that sticks", "second message"]
    await m.shutdown()


async def test_his_own_words_left_in_the_box_are_sent_with_enter_not_typed_again(tmp_path, monkeypatch):
    """The box holds exactly the words of the message he sends (put back and sent again),
    after whitespace and case: Enter only, never a second copy."""
    quick_policy(monkeypatch)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    tmux.box = "Anything we should be doing\n  right now?"
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    await m.send("relay-1", "anything we should be  doing right now?", message_id="a1")
    assert await wait_for(lambda: state_of(m, "a1") == "delivered", timeout=60)
    assert typed_texts(tmux) == [] and len(enters(tmux)) == 1
    assert not ASKS_HIM & set(delivery_codes(q, "a1"))
    await m.shutdown()


async def test_unrelated_text_in_the_box_is_never_sent_or_typed_over(tmp_path, monkeypatch):
    quick_policy(monkeypatch)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    tmux.box = "half a thought someone typed at the Mac"
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "a message from the phone", message_id="u1")
    assert await wait_for(lambda: m.delivery_view(["u1"])["u1"].get("code") == "unsent_text", timeout=60)
    await asyncio.sleep(1.0)
    assert typed_texts(tmux) == [] and enters(tmux) == []
    assert state_of(m, "u1") == "typing"
    await m.shutdown()


async def test_words_added_to_ours_are_never_sent_for_him(tmp_path, monkeypatch):
    """Our words with more typed after them (at the Mac): no more Enter on that box; it is
    his call (the page's note), never pressed by the app."""
    quick_policy(monkeypatch)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    real_key = tmux.send_key

    async def key(pane, k):  # the first Enter is eaten and someone adds words to the box
        if k == "Enter" and not tmux.log.count(("key", pane, "Enter")):
            tmux.log.append(("key", pane, k))
            tmux.box += " and also delete the old branch"
            return
        await real_key(pane, k)
    tmux.send_key = key
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "please check the build", message_id="w1")
    assert await wait_for(lambda: m.delivery_view(["w1"])["w1"].get("code") == "unsent_text", timeout=60)
    assert len(enters(tmux)) == 1 and state_of(m, "w1") == "typing"
    await m.shutdown()


class WrappingTmux(FakeTmux):
    """A narrow pane: the box wraps its text every 14 columns, mid-word."""

    async def capture(self, pane):
        if self.box:
            rows = [self.box[i:i + 14] for i in range(0, len(self.box), 14)]
            return "\n".join(["", RULE_LINE, "❯ " + rows[0], *["  " + r for r in rows[1:]], RULE_LINE])
        return self.screen


RULE_LINE = "─" * 40


async def test_multi_line_message_is_typed_once_and_pressed_again_when_wrapped(tmp_path, monkeypatch):
    quick_policy(monkeypatch)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = WrappingTmux(jsonl, reply_script)
    eat_enters(tmux, 2)
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "first line of it\nsecond line\n\nthird, after a gap", message_id="ml1")
    assert await wait_for(lambda: state_of(m, "ml1") == "delivered", timeout=60)
    assert typed_texts(tmux) == ["first line of it second line third, after a gap"]
    assert len(enters(tmux)) == 3
    await m.shutdown()


async def test_words_cleared_by_hand_after_many_enters_fail_with_reason_and_the_queue_moves(tmp_path, monkeypatch):
    quick_policy(monkeypatch, give_up=30.0)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    eat_enters(tmux, 99)
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "words he deletes", message_id="c1")
    await m.send("relay-1", "next one", message_id="c2")
    assert await wait_for(lambda: len(enters(tmux)) >= 4, timeout=60)  # into the patient tail
    tmux.send_key = FakeTmux.send_key.__get__(tmux)
    tmux.box = ""  # cleared at the Mac, not submitted
    assert await wait_for(lambda: state_of(m, "c1") == "failed", timeout=60)
    assert m.delivery_view(["c1"])["c1"]["code"] == "cleared"
    assert await wait_for(lambda: state_of(m, "c2") == "delivered", timeout=60)
    assert typed_texts(tmux) == ["words he deletes", "next one"]
    await m.shutdown()


async def test_words_the_terminal_never_showed_fail_instead_of_counting_as_sent(tmp_path, monkeypatch):
    quick_policy(monkeypatch)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)

    async def lost(pane, text):  # the keys never arrive
        tmux.log.append(("text", pane, text, tmux.screen))
    tmux.send_text = lost
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "into the void", message_id="v1")
    assert await wait_for(lambda: state_of(m, "v1") == "failed", timeout=8)
    assert m.delivery_view(["v1"])["v1"]["code"] == "not_seen"
    assert enters(tmux) == [("key", "%9", "Enter")]  # never Enter on an empty box again
    await m.shutdown()


async def test_queued_while_busy_is_delivered_from_the_queue_record(tmp_path):
    """Typed mid-turn: Claude Code queues it and writes a queue-operation record; the user
    record comes only when it runs. Delivered at the queue record, reply still followed."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")

    def script(prompt):
        return [{"type": "queue-operation", "operation": "enqueue", "content": prompt}]
    tmux = FakeTmux(jsonl, script, screen=BUSY_SCREEN)
    m = make_mgr(tmp_path, tmux, status="busy")
    await m.send("relay-1", "a message while you work", message_id="b1")
    assert await wait_for(lambda: state_of(m, "b1") == "delivered", timeout=4)
    await m.shutdown()


async def test_text_reaches_tmux_as_one_bracketed_paste():
    from app.relay import Tmux
    calls = []

    class Rec(Tmux):
        async def _run(self, *args, timeout=5):
            calls.append(args)
            return 0, ""
    await Rec().send_text("%9", "x" * 3000)
    assert [c[0] for c in calls] == ["set-buffer", "paste-buffer"]
    assert calls[0][-1] == "x" * 3000 and "-p" in calls[1]


# -- a step to the other Mac fails mid-type (TideOS, 2026-11-18) ------------------------
# 13:28:06 the relay recorded typed_at and ran `tmux set-buffer` over ssh to bluemac; ssh
# timed out after 8 s (the buffer did land there, the paste never ran). The runner read
# "typed already, only following failed" and moved on: the message sat in "typing" with no
# reason, the page said "Sending" for 14 minutes, and a restart would have called it
# delivered without its words ever reaching TideOS.

def fail_once(tmux, exc, land=False):
    """tmux.send_text raises `exc` on its first call (after putting the words in the box when
    `land`: the other Mac ran the paste, the ssh reply timed out)."""
    from app import relay
    real = tmux.send_text
    left = {"n": 1}

    async def send_text(pane, text):
        if left["n"]:
            left["n"] -= 1
            if land:
                await real(pane, text)
            raise getattr(relay, exc, RuntimeError)(f"tmux {'set-buffer' if exc == 'NotTyped' else 'paste-buffer'} to {pane} failed")
        await real(pane, text)
    tmux.send_text = send_text


def codes_for(q, mid):
    out = []
    while not q.empty():
        ev = q.get_nowait()
        if ev["type"] == "delivery" and ev.get("id") == mid:
            out.append((ev["state"], ev.get("code")))
    return out


async def test_set_buffer_timeout_is_retried_and_delivered_once(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    fail_once(tmux, "NotTyped")
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    await m.send("relay-1", "dragging the pane should be easier", message_id="sb1")
    assert await wait_for(lambda: state_of(m, "sb1") == "delivered", timeout=8)  # old code: "typing" for good
    assert ("typing", "retrying") in codes_for(q, "sb1")  # said why it waited
    assert typed_texts(tmux) == ["dragging the pane should be easier"]
    assert len(enters(tmux)) == 1
    await m.shutdown()


async def test_paste_that_ran_despite_the_timeout_is_submitted_not_typed_again(tmp_path, monkeypatch):
    from app import relay
    monkeypatch.setattr(relay, "PASTE_SETTLE", 0.2)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    fail_once(tmux, "PasteUnsure", land=True)
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "the paste ran on the other Mac", message_id="pu1")
    assert await wait_for(lambda: state_of(m, "pu1") == "delivered", timeout=8)
    assert typed_texts(tmux) == ["the paste ran on the other Mac"]  # landed once, never again
    assert len(enters(tmux)) == 1
    await m.shutdown()


async def test_paste_that_never_landed_is_typed_again_once(tmp_path, monkeypatch):
    from app import relay
    monkeypatch.setattr(relay, "PASTE_SETTLE", 0.2)
    monkeypatch.setattr(relay, "PASTE_LOOK", 0.6)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    fail_once(tmux, "PasteUnsure", land=False)
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "the paste never ran", message_id="pu2")
    assert await wait_for(lambda: state_of(m, "pu2") == "delivered", timeout=10)
    assert typed_texts(tmux) == ["the paste never ran"]  # the one that landed
    assert len(enters(tmux)) == 1  # never Enter on a box without our words
    await m.shutdown()


async def test_failed_enter_is_pressed_again_not_left_sending(tmp_path, monkeypatch):
    quick_policy(monkeypatch)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    real_key = tmux.send_key
    left = {"n": 1}

    async def key(pane, k):
        if k == "Enter" and left["n"]:
            left["n"] -= 1
            raise RuntimeError(f"tmux send-keys Enter to {pane} failed")
        await real_key(pane, k)
    tmux.send_key = key
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "enter timed out over ssh", message_id="en1")
    assert await wait_for(lambda: state_of(m, "en1") == "delivered", timeout=8)
    assert typed_texts(tmux) == ["enter timed out over ssh"]
    await m.shutdown()


async def test_typed_but_never_entered_before_restart_is_typed_again(tmp_path):
    """The stuck TideOS message as the ledger kept it: typed_at set, Enter never pressed, the
    words nowhere on the screen. After a restart it is typed (once) and delivered; the old
    resume called it delivered without its words ever reaching the terminal."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    led = DeliveryLedger(tmp_path / "cfg" / "delivery.json")
    led.add("relay-1", "t-lost", "the words that never arrived", "k3")
    led.update("t-lost", state="typing", typed_at=time.time())
    m = make_mgr(tmp_path, tmux)
    await m.resume_pending()
    assert await wait_for(lambda: state_of(m, "k3") == "delivered", timeout=10)
    assert typed_texts(tmux) == ["the words that never arrived"]
    assert len(enters(tmux)) == 1
    await m.shutdown()


async def test_resume_never_guesses_from_a_screen_it_could_not_read(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    led = DeliveryLedger(tmp_path / "cfg" / "delivery.json")
    led.add("relay-1", "t-dark", "typed while the Mac was away", "k4")
    led.update("t-dark", state="typing", typed_at=time.time(), entered_at=time.time())
    real_capture = tmux.capture
    dark = {"on": True}

    async def capture(pane):
        return "" if dark["on"] else await real_capture(pane)
    tmux.capture = capture
    m = make_mgr(tmp_path, tmux)
    await m.resume_pending()
    assert await wait_for(lambda: m.delivery_view(["k4"])["k4"].get("code") == "retrying", timeout=8)
    assert state_of(m, "k4") == "typing"  # the old resume said "delivered" here
    tmux.box = "typed while the Mac was away"
    dark["on"] = False
    assert await wait_for(lambda: state_of(m, "k4") == "delivered", timeout=10)
    assert typed_texts(tmux) == []  # submitted from the box, never typed twice
    await m.shutdown()


async def test_a_slow_mac_says_so_instead_of_a_bare_sending(tmp_path, monkeypatch):
    from app import relay
    monkeypatch.setattr(relay, "SLOW_AFTER", 0.5)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    real_capture = tmux.capture

    async def capture(pane):  # every look at the other Mac takes a while, none fails
        await asyncio.sleep(0.4)
        return await real_capture(pane)
    tmux.capture = capture
    real_text = tmux.send_text

    async def send_text(pane, text):
        await asyncio.sleep(1.0)
        await real_text(pane, text)
    tmux.send_text = send_text
    m = make_mgr(tmp_path, tmux)
    q = m.subscribe("relay-1")
    await m.send("relay-1", "through a slow link", message_id="sl1")
    assert await wait_for(lambda: state_of(m, "sl1") == "delivered", timeout=10)
    assert ("typing", "slow") in codes_for(q, "sl1")
    assert typed_texts(tmux) == ["through a slow link"]
    await m.shutdown()


async def test_tmux_says_which_step_failed():
    from app.relay import NotTyped, PasteUnsure, Tmux

    class Rec(Tmux):
        def __init__(self, fail):
            super().__init__()
            self.fail = fail

        async def _run(self, *args, timeout=5):
            return (124, "ssh timeout") if args[0] == self.fail else (0, "")
    for fail, exc in (("set-buffer", NotTyped), ("paste-buffer", PasteUnsure)):
        try:
            await Rec(fail).send_text("%0", "words")
        except exc:
            continue
        raise AssertionError(f"{fail} failure did not raise {exc.__name__}")


async def test_held_by_a_menu_for_a_day_fails_as_expired_not_gone(tmp_path, monkeypatch):
    """Dec 12 report: three sends held behind a question on the agent's screen hit the 24-hour
    cap and were reported "gone" (the page: "has stopped running"). The agent was alive: the cap
    is "expired", and the ledger keeps what held it ("menu") so the page can say so. A message
    queued behind it expires with the same cause."""
    from app import relay
    monkeypatch.setattr(relay, "MAX_PENDING_S", 1.0)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script, screen=MENU)
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "one", message_id="x1")
    await m.send("relay-1", "two", message_id="x2")
    assert await wait_for(lambda: m.delivery_view(["x1"])["x1"].get("code") == "menu")
    assert await wait_for(lambda: state_of(m, "x2") == "failed", timeout=6)
    v = m.delivery_view(["x1", "x2"])
    for ref in ("x1", "x2"):
        assert v[ref]["state"] == "failed" and v[ref]["code"] == "expired", v[ref]
        assert v[ref]["waited"] == "menu", v[ref]
        assert "24 hours" in v[ref]["reason"]
    assert typed_texts(tmux) == []  # nothing typed into the menu
    await m.shutdown()


def test_ledger_expiry_names_the_question_that_held_it(tmp_path):
    """The ledger's own expiry (a restart, a page asking) gives a message queued behind one held
    by a menu the same cause, so the page says it waited behind a question."""
    import types
    from app.delivery import DeliveryLedger, FAILED, TYPING
    from app.sessions import SessionManager
    led = DeliveryLedger(tmp_path / "d.json")
    a = led.add("sid-1", "t1", "one", mid="a")
    b = led.add("sid-1", "t2", "two", mid="b")
    led.update("t1", state=TYPING, code="menu")
    old = time.time() - 25 * 3600
    a["created"] = b["created"] = old
    calls = []
    ns = types.SimpleNamespace(delivery=led)
    ns.set_delivery = lambda tid, state=None, code=None, **kw: calls.append((tid, state, code, kw))
    SessionManager.expire_pending(ns)
    got = {tid: (st, code, kw.get("waited")) for tid, st, code, kw in calls}
    assert got == {"t1": (FAILED, "expired", "menu"), "t2": (FAILED, "expired", "menu")}



async def test_leftover_text_not_ours_is_cleared_then_the_message_goes(tmp_path):
    """Casey, Dec 15, about 10:20 PM: leftover text in the box is overwritten, never a wait for him."""
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    tmux.box = "half a thought someone left"
    real = tmux.send_key

    async def key(pane, k):
        if k == "C-u":
            tmux.log.append(("key", pane, k))
            tmux.box = ""
            return
        await real(pane, k)
    tmux.send_key = key
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "please check the build", message_id="c1")
    assert await wait_for(lambda: state_of(m, "c1") == "delivered", timeout=20)
    assert typed_texts(tmux) == ["please check the build"]
    assert ("key", "%9", "C-u") in tmux.log
    assert "half a thought" not in " ".join(str(x) for x in tmux.log if x[0] == "text")
    await m.shutdown()


async def test_our_own_unsent_message_left_in_the_box_is_sent_first(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)
    m = make_mgr(tmp_path, tmux)
    m.delivery.add("relay-1", "old-turn", "the earlier message", mid="o0")  # sent by us before
    m.delivery.update("old-turn", state="failed", code="not_taken")
    tmux.box = "the earlier message"
    await m.send("relay-1", "the new message", message_id="n1")
    assert await wait_for(lambda: state_of(m, "n1") == "delivered", timeout=20)
    assert typed_texts(tmux) == ["the new message"]
    assert not any(x[0] == "key" and x[2] in ("C-u", "C-k") for x in tmux.log)  # never cleared
    assert enters(tmux)[0] == ("key", "%9", "Enter")  # ours went first
    await m.shutdown()


class ClearingTmux(FakeTmux):
    """A box whose line-kill key clears it, as Claude Code's does."""

    async def send_key(self, pane, key):
        if key in ("C-u", "C-k"):
            self.log.append(("key", pane, key))
            self.box = ""
            return
        await super().send_key(pane, key)


async def test_leftover_text_not_ours_is_cleared_then_his_message_goes(tmp_path):
    # Casey, Dec 15, about 10:20 PM (F-021): leftover text is overwritten, never a wait on him.
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = ClearingTmux(jsonl, reply_script)
    tmux.box = "half a thought"
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "please check the build", message_id="c1")
    assert await wait_for(lambda: state_of(m, "c1") == "delivered")
    keys = [x[2] for x in tmux.log if x[0] == "key"]
    assert keys[0] == "C-u" and typed_texts(tmux) == ["please check the build"]
    await m.shutdown()


async def test_leftover_that_is_our_own_message_is_sent_first(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = ClearingTmux(jsonl, reply_script)
    tmux.box = "[fleet] an earlier note"
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "the new one", message_id="c2")
    assert await wait_for(lambda: state_of(m, "c2") == "delivered")
    acts = [x for x in tmux.log if x[0] in ("key", "text")]
    assert acts[0][0] == "key" and acts[0][2] == "Enter"
    assert "C-u" not in [x[2] for x in acts] and typed_texts(tmux) == ["the new one"]
    await m.shutdown()


async def test_leftover_of_unknown_origin_is_set_aside_before_it_is_cleared(tmp_path, monkeypatch):
    # Dec 17 (L-299): text nobody recorded typing is never sent and never lost: saved for the
    # fleet's unsent-text pass to tell him, then cleared so his message goes.
    monkeypatch.setenv("AO_SET_ASIDE_LOG", str(tmp_path / "set-aside.jsonl"))
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = ClearingTmux(jsonl, reply_script)
    tmux.box = "Hand it to Nora."
    m = make_mgr(tmp_path, tmux)
    await m.send("relay-1", "please check the build", message_id="c3")
    assert await wait_for(lambda: state_of(m, "c3") == "delivered")
    rows = ps.set_aside_rows()
    assert [(r["sid"], r["text"], r["by"]) for r in rows] == [("relay-1", "Hand it to Nora.", "bridge")]
    assert typed_texts(tmux) == ["please check the build"]
    await m.shutdown()


async def test_leftover_copy_of_a_delivered_turn_is_cleared_not_sent_again(tmp_path, monkeypatch):
    monkeypatch.setenv("AO_SET_ASIDE_LOG", str(tmp_path / "set-aside.jsonl"))
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text(json.dumps({"type": "user", "message": {"content": "the earlier message"}}) + "\n")
    tmux = ClearingTmux(jsonl, reply_script)
    m = make_mgr(tmp_path, tmux)
    m.delivery.add("relay-1", "old-turn", "the earlier message", mid="o0")
    m.delivery.update("old-turn", state="delivered")  # it went; the box shows a copy
    tmux.box = "the earlier message"
    await m.send("relay-1", "the new message", message_id="n2")
    assert await wait_for(lambda: state_of(m, "n2") == "delivered")
    keys = [x[2] for x in tmux.log if x[0] == "key"]
    assert keys[0] == "C-u" and typed_texts(tmux) == ["the new message"]
    assert ps.set_aside_rows() == []
    await m.shutdown()
