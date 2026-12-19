"""Named sounds (app/playsounds.py, L-192): an agent plays the owner app sounds with spoken labels.

Only the session he is with may; the page of his device answers when it starts, waits or refuses,
and when it is done; nothing plays without a page that answers."""
import asyncio

from app.playsounds import SOUND_NAMES, SoundBook, check_items, setting_of

from test_sessions import client  # noqa: F401  (fixture)

THREE = [{"sound": "round_end_a", "label": "Option A"}, {"sound": "round_end_b", "label": "Option B"},
         {"sound": "round_end_c", "label": "Option C"}]


def book(active="dev-phone", with_him="viewing", pages=1, answer=None, wait=0.3, done_wait=0.5):
    """A book whose broadcast records the event and (answer) has the page answer right away."""
    sent = []
    holder = {}

    def broadcast(ev):
        sent.append(ev)
        if answer:
            asyncio.get_running_loop().call_soon(lambda: [holder["b"].ack(ev["id"], ev["device"], a) for a in answer])
        return pages

    b = SoundBook(broadcast, lambda: {"id": active} if active else {}, lambda sid, dev: with_him, wait=wait,
                  done_wait=done_wait)
    holder["b"] = b
    return b, sent


def run(coro):
    return asyncio.run(coro)


def test_plays_the_three_round_end_sounds_on_his_device():
    b, sent = book(answer=[{"status": "playing", "ms": 9000},
                           {"status": "done", "played": ["round_end_a", "round_end_b", "round_end_c"]}])
    code, out = run(b.play(THREE, sid="s-arch", by="agent:The Surveyor", name="The Surveyor"))
    assert code == 200 and out == {"ok": True, "status": "done", "played": ["round_end_a", "round_end_b", "round_end_c"],
                                   "waited": False, "device": "dev-phone"}
    ev = sent[0]
    assert ev["type"] == "play_sounds" and ev["device"] == "dev-phone" and ev["sid"] == "s-arch"
    assert ev["items"] == THREE and ev["by"] == "agent:The Surveyor" and ev["at"] > 0
    assert not b.cmds  # forgotten once answered


def test_waits_for_a_reply_to_end_then_plays():
    b, _ = book(answer=[{"status": "waiting"}, {"status": "done", "played": ["round_end_a"]}])
    code, out = run(b.play(THREE[:1], sid="s1"))
    assert code == 200 and out["waited"] is True and out["played"] == ["round_end_a"]


def test_page_refusals_come_back_in_plain_words():
    for why, word in (("talking", "talking"), ("muted", "muted"), ("away", "not in front"), ("busy", "Another")):
        b, _ = book(answer=[{"status": "refused", "why": why}])
        code, out = run(b.play(THREE, sid="s1"))
        assert code == 409 and out["code"] == why and word in out["message"], (why, out)


def test_no_answer_means_background_and_never_later():
    b, _ = book(answer=None)
    code, out = run(b.play(THREE, sid="s1"))
    assert code == 409 and out["code"] == "no_answer" and "background" in out["message"]
    assert not b.cmds


def test_stopped_when_he_starts_talking():
    b, _ = book(answer=[{"status": "playing"}, {"status": "done", "played": ["round_end_a"], "stopped": "talking"}])
    code, out = run(b.play(THREE, sid="s1"))
    assert code == 200 and out["played"] == ["round_end_a"] and out["stopped"] == "talking"
    assert "started talking" in out["message"]


def test_only_the_session_he_is_with():
    b, sent = book(with_him="")
    code, out = run(b.play(THREE, sid="s-other"))
    assert code == 403 and out["code"] == "not_with_him" and not sent
    code, out = run(b.play(THREE, sid=""))
    assert code == 403 and out["code"] == "not_with_him"


def test_no_device_no_page():
    b, sent = book(active="")
    code, out = run(b.play(THREE, sid="s1"))
    assert code == 409 and out["code"] == "no_device" and not sent
    b, _ = book(pages=0)
    code, out = run(b.play(THREE, sid="s1"))
    assert code == 409 and out["code"] == "no_page"


def test_items_checked_before_any_page_hears_of_it():
    b, sent = book()
    for items, code in (([], "bad_args"), (None, "bad_args"), ([{"sound": "round_end_z"}], "unknown_sound"),
                        ([{"sound": "cancel"}] * 7, "too_many")):
        c, out = run(b.play(items, sid="s1"))
        assert c == 400 and out["code"] == code, (items, out)
    assert not sent
    clean, err = check_items([{"sound": "cancel", "label": "  A\nlabel " + "x" * 60}, "sending"])
    assert err is None and clean[0]["label"].startswith("A label") and len(clean[0]["label"]) == 40
    assert clean[1] == {"sound": "sending", "label": ""}


def test_ack_only_from_the_named_device():
    b, _ = book()

    async def go():
        task = asyncio.create_task(b.play(THREE, sid="s1"))
        await asyncio.sleep(0.01)
        cid = next(iter(b.cmds))
        assert b.ack(cid, "dev-mac", {"status": "playing"}) is False
        assert b.ack("nope", "dev-phone", {"status": "playing"}) is False
        assert b.ack(cid, "dev-phone", {"status": "done", "played": ["round_end_a", "bogus"]}) is True
        return await task

    code, out = run(go())
    assert code == 200 and out["played"] == ["round_end_a"]  # names it does not know are dropped


def test_names_and_settings():
    assert len(SOUND_NAMES) == len(set(SOUND_NAMES))
    assert {"round_end_a", "round_end_b", "round_end_c", "listen_start"} <= set(SOUND_NAMES)
    assert setting_of("round_end_b") == {"setting": "roundEndSound", "value": "b"}
    assert setting_of("round_toggle_j") == {"setting": "roundToggleSound", "value": "j"}
    assert setting_of("cancel") == {}


def test_routes(client):  # noqa: F811
    client, _ = client
    r = client.get("/api/play_sounds/names")
    assert r.status_code == 200
    names = [x["sound"] for x in r.json()["names"]]
    assert names == list(SOUND_NAMES)
    r = client.post("/api/play_sounds", json={"items": [{"sound": "nope"}], "session_id": "s1"})
    assert r.status_code == 400 and r.json()["code"] == "unknown_sound"
    r = client.post("/api/play_sounds/ack/nope", json={"device": "d", "status": "done"})
    assert r.status_code == 200 and r.json() == {"ok": False}


# play_sound (L-299, Dec 16): one named sound on the agent's own event, no label, no "with him" check,
# rate limited per agent, an event id plays once.

def test_cue_plays_one_sound_without_label_on_a_turn_he_did_not_start():
    b, sent = book(with_him="", answer=[{"status": "playing", "ms": 260}])
    code, out = run(b.cue("message_sent", by="The Mailman", event_id="m1"))
    assert code == 200 and out == {"ok": True, "status": "playing", "sound": "message_sent", "device": "dev-phone"}
    ev = sent[0]
    assert ev["type"] == "play_sounds" and ev["cue"] is True and ev["items"] == [{"sound": "message_sent", "label": ""}]
    assert ev["by"] == "The Mailman" and not b.cmds


def test_cue_event_id_never_plays_twice_and_agents_are_rate_limited():
    from app import playsounds
    b, sent = book(answer=[{"status": "playing"}])
    t = [100.0]
    b.clock = lambda: t[0]
    assert run(b.cue("message_sent", by="The Mailman", event_id="m1"))[0] == 200
    t[0] += playsounds.CUE_GAP_S + 1
    code, out = run(b.cue("message_sent", by="the mailman", event_id="m1"))
    assert code == 200 and out["code"] == "already_played" and len(sent) == 1
    code, out = run(b.cue("message_sent", by="The Mailman", event_id="m2"))
    assert code == 200 and out["ok"] and len(sent) == 2
    code, out = run(b.cue("message_sent", by="The Mailman", event_id="m3"))
    assert code == 429 and out["code"] == "too_soon" and len(sent) == 2
    assert run(b.cue("message_sent", by="The Surveyor"))[0] == 200  # another agent has its own limit


def test_cue_refusals_and_bad_calls():
    b, _ = book(answer=[{"status": "refused", "why": "muted"}])
    code, out = run(b.cue("message_sent", by="a"))
    assert code == 409 and out["code"] == "muted"
    b, _ = book()
    assert run(b.cue("message_sent", by="a"))[1]["code"] == "no_answer"
    assert run(b.cue("nope", by="a"))[1]["code"] == "unknown_sound"
    assert run(b.cue("message_sent", by=""))[1]["code"] == "bad_args"
    b, _ = book(active="")
    assert run(b.cue("message_sent", by="a"))[1]["code"] == "no_device"


def test_cue_route(client):  # noqa: F811
    client, _ = client
    r = client.post("/api/play_sound", json={"sound": "nope", "by": "x"})
    assert r.status_code == 400 and r.json()["code"] == "unknown_sound"
