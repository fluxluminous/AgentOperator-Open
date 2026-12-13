"""Background retry of his message to a session that was not there (Casey, Dec 12, about 5:24 PM:
[the owner's words, omitted]
). Only class (a), proven never typed ("gone" before typing) is tried again, under the
same id and turn; class (b) (typed) and (c) (maybe in the box: not_seen, not_taken, cleared) fail
as before; it gives up GONE_RETRY_FOR_S after he sent it."""

import asyncio
import time

from app.delivery import DELIVERED, FAILED
from tests.test_delivery import enters, quick_policy, reply_script, state_of, typed_texts, wait_for
from tests.test_relay import EMPTY, TYPED, FakeTmux, make_mgr


def view(m, ref):
    return m.delivery_view([ref]).get(ref) or {}


def gone(tmux, m):
    async def dead(pane):
        return False
    tmux.alive = dead

    async def no_pane(agents_list, own):
        return {}
    m.pane_finder = no_pane


def back(tmux, m, real_finder):
    async def alive(pane):
        return pane == "%9"
    tmux.alive = alive
    m.pane_finder = real_finder


async def test_gone_before_typing_is_retried_and_delivered_once(tmp_path):
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script, screen=TYPED)  # held: not typed yet
    m = make_mgr(tmp_path, tmux)
    m.GONE_RETRY_S = (0.3, 0.3)
    finder = m.pane_finder
    tid = await m.send("relay-1", "hello again there", message_id="a1")
    assert await wait_for(lambda: view(m, "a1").get("code") == "unsent_text")
    gone(tmux, m)
    assert await wait_for(lambda: view(m, "a1").get("code") == "retrying", timeout=5)
    v = view(m, "a1")
    assert v["state"] == "typing" and v.get("again") is True and v["turn_id"] == tid
    await asyncio.sleep(0.8)  # tries while it is still gone: still trying, never failed
    assert view(m, "a1")["state"] == "typing"
    assert m.delivery.find("a1")["gone_retries"] >= 2
    tmux.screen = EMPTY
    back(tmux, m, finder)
    # A new send of his races the timer: order holds and the first is typed once.
    await m.send("relay-1", "second one", message_id="a2")
    assert await wait_for(lambda: state_of(m, "a1") == DELIVERED and state_of(m, "a2") == DELIVERED, timeout=8)
    assert typed_texts(tmux) == ["hello again there", "second one"]
    assert "again" not in view(m, "a1")
    await asyncio.sleep(0.8)  # a late timer types nothing more
    assert typed_texts(tmux) == ["hello again there", "second one"]
    await m.shutdown()


async def test_not_seen_is_never_retried(tmp_path, monkeypatch):
    quick_policy(monkeypatch)
    jsonl = tmp_path / "relay-1.jsonl"
    jsonl.write_text("")
    tmux = FakeTmux(jsonl, reply_script)

    async def lost(pane, text):  # the keys never arrive: maybe in the box, maybe not
        tmux.log.append(("text", pane, text, tmux.screen))
    tmux.send_text = lost
    m = make_mgr(tmp_path, tmux)
    m.GONE_RETRY_S = (0.2,)
    await m.send("relay-1", "into the void", message_id="c1")
    assert await wait_for(lambda: state_of(m, "c1") == FAILED, timeout=8)
    await asyncio.sleep(0.6)
    v = view(m, "c1")
    assert v["state"] == FAILED and v["code"] == "not_seen" and "again" not in v
    assert typed_texts(tmux) == ["into the void"]
    assert enters(tmux) == [("key", "%9", "Enter")]
    await m.shutdown()


async def test_typed_or_entered_gone_is_never_retried(tmp_path):
    tmux = FakeTmux(tmp_path / "x.jsonl", reply_script)
    m = make_mgr(tmp_path, tmux)
    for mid, field in (("b1", "typed_at"), ("b2", "entered_at")):
        e = m.delivery.add("relay-1", "t-" + mid, "words he said", mid)
        m.delivery.update(e["turn_id"], state="typing", **{field: time.time()})
        m.set_delivery(e["turn_id"], FAILED, "gone", reason="its terminal window closed")
        assert view(m, mid)["state"] == FAILED and view(m, mid)["code"] == "gone"
    e = m.delivery.add("relay-1", "t-b3", "already there", "b3")
    m.set_delivery("t-b3", DELIVERED)
    m.set_delivery("t-b3", FAILED, "gone", reason="following failed")
    assert not m.delivery.find("b3").get("gone_retries")
    await m.shutdown()


async def test_retry_due_after_a_late_success_types_nothing(tmp_path):
    tmux = FakeTmux(tmp_path / "x.jsonl", reply_script)
    m = make_mgr(tmp_path, tmux)
    m.GONE_RETRY_S = (0.2,)
    m.delivery.add("relay-1", "t-r1", "late one", "r1")
    m.set_delivery("t-r1", FAILED, "gone", reason="pane gone")
    assert view(m, "r1")["code"] == "retrying"
    m.set_delivery("t-r1", DELIVERED, resumed=True)  # it turned out to have gone after all
    await asyncio.sleep(0.5)
    assert state_of(m, "r1") == DELIVERED and typed_texts(tmux) == []
    await m.shutdown()


async def test_gives_up_after_the_limit_and_fleet_messages_fail_at_once(tmp_path):
    tmux = FakeTmux(tmp_path / "x.jsonl", reply_script)
    m = make_mgr(tmp_path, tmux)
    e = m.delivery.add("relay-1", "t-o1", "said a while ago", "o1")
    m.delivery.update(e["turn_id"], created=time.time() - m.GONE_RETRY_FOR_S - 1, gone_retries=9)
    m.set_delivery("t-o1", FAILED, "gone", reason="still gone")
    assert view(m, "o1")["state"] == FAILED and view(m, "o1")["code"] == "gone"
    m.delivery.add("relay-1", "t-f1", "[fleet from Bot] hello", "f1")
    m.set_delivery("t-f1", FAILED, "gone", reason="gone")
    assert view(m, "f1")["state"] == FAILED
    await m.shutdown()
