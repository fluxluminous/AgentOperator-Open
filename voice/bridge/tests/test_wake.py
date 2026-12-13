"""Wake phrases: matching, and the purpose=wake STT path (no sample stored, no text out)."""

import json
import logging

import httpx
import pytest
from fastapi.testclient import TestClient

from app import main, proxy, samples, uploads
from app.wake import match_relay, match_wake, near_wake, load_aliases, with_aliases

from test_samples import wav

TARGETS = [
    {"id": "op", "names": ["operator", "Agent Operator"], "label": "Operator", "machine": "redmac"},
    {"id": "hb", "names": ["FitBot", "fitbot"], "label": "FitBot", "machine": "redmac"},
    {"id": "pp", "names": ["CoinProjects"], "label": "CoinProjects", "machine": "redmac"},
    {"id": "gb", "names": ["SproutBot", "sproutbot-b4"], "label": "SproutBot", "machine": "redmac"},
    {"id": "aims", "names": ["OKRbot"], "label": "OKRbot", "machine": "redmac"},
    {"id": "v2", "names": ["Sketch2CNC", "Sketch-to-CNC"], "label": "Sketch2CNC", "machine": "redmac"},
    {"id": "v2h", "names": ["s2cnc graymac", "Sketch-to-CNC"], "label": "s2cnc graymac", "machine": "graymac"},
    {"id": "code", "names": ["code"], "label": "code", "machine": "graymac"},
    {"id": "biz", "names": ["DeskBot"], "label": "DeskBot", "machine": "redmac"},
    {"id": "ha", "names": ["HouseKit", "housekit"], "label": "HouseKit", "machine": "graymac"},
]


@pytest.mark.parametrize("said,want,rest", [
    ("Hey operator.", "op", ""),
    ("Hey operator, what's open?", "op", "what's open?"),
    ("hey Operator what is open", "op", "what is open"),
    ("Hey FitBot.", "hb", ""),
    ("Hey fit bot, log my walk", "hb", "log my walk"),
    ("A fit bot.", "hb", ""),
    ("Hey CoinBot, how are sales?", "pp", "how are sales?"),
    ("Hey SproutBot", "gb", ""),
    ("Hey sprout bots", "gb", ""),
    ("Hey OKR bot", "aims", ""),
    ("Okay, hey FitBot", "hb", ""),
    # Parakeet on macOS say clips (2026-11-09)
    ("Hey Coin Bot.", "pp", ""),
    ("Hey the operator, status", "op", "status"),
    ("Um, hey operator, what's open", "op", "what's open"),
    # mishearings of "hey" (2026-11-09: the phone transcriber wrote "he operator")
    ("He operator.", "op", ""),
    ("He operator, what's open?", "op", "what's open?"),
    ("Hei operator", "op", ""),
    ("Hate operator, status", "op", "status"),
    ("Eh operator", "op", ""),
    ("Ay fit bot, log my walk", "hb", "log my walk"),
    ("Hey there operator, status", "op", "status"),
    ("Hay FitBot", "hb", ""),
    # a clipped "Hey": only the name
    ("Operator.", "op", ""),
    ("operator", "op", ""),
    ("Fit Bot.", "hb", ""),
    ("Operator please", "op", ""),
])
def test_matches_seed(said, want, rest):
    m = match_wake(said, TARGETS)
    assert m and m["id"] == want, (said, m)
    assert m["rest"] == rest


# Real mishearings, 2026-11-09 (uploads/samples, session transcripts, and Casey's report).
# Each landed as a message in some session (or was dropped as noise) instead of switching.
MINED = [
    ("The operator.", "op"),        # sent to FitBot 11:31
    ("A agent.", "op"),             # sent to OKRbot 12:22
    ("K operator.", "op"),          # sent to OKRbot 12:22
    ("Yale FitBot.", "hb"),      # dropped as noise 04:35
    ("Hey, fit bot.", "hb"),     # dropped as noise 04:36
    ("A fit bot.", "hb"),        # dropped as noise 11:30, matched on the retry
    ("A operator.", "op"),
    ("A OKR bot.", "aims"),
    ("A coin bot.", "pp"),
    ("Hey, OKR bot.", "aims"),
    ("Hey, operator.", "op"),
    ("high coin bot", "pp"),
    ("he operator", "op"),
    ("Hi, CoinBot.", "pp"),
    # sound folding (this fleet's own folds and their cases are in the house extension)
    ("Hey operate her", "op"),
    ("Hey opera tor", "op"),
    ("Hey house kit", "ha"),
    ("High fit bot.", "hb"),
    ("Hey OKR bot", "aims"),
]


@pytest.mark.parametrize("said,want", MINED)
def test_mined_mishearings_wake(said, want):
    m = match_wake(said, TARGETS)
    assert m and m["id"] == want, (said, m)
    assert m["rest"] == ""


def test_wake_said_twice_is_one_wake():
    # 2026-11-12: "Hey operator" twice, heard as "A operator A operator": no "A operator" message.
    for said, rest in [("Hey operator, hey operator", ""), ("Hey operator hey operator, what's open", "what's open"),
                       ("A operator A operator", ""), ("He operator. He operator. Status?", "Status?")]:
        m = match_wake(said, TARGETS)
        assert m and m["id"] == "op" and m["rest"] == rest, (said, m)
    assert "_after" not in match_wake("Quietly FitBot, log it", TARGETS)
    # A different name after the first is the message (the page wakes the first).
    assert match_wake("Hey operator, hey FitBot", TARGETS)["rest"] == "hey FitBot"


def test_mined_with_message_after():
    m = match_wake("High coin bot, how are sales?", TARGETS)
    assert m["id"] == "pp" and m["rest"] == "how are sales?"
    m = match_wake("Hey, fit bot, log my walk", TARGETS)
    assert m["id"] == "hb" and m["rest"] == "log my walk"


@pytest.mark.parametrize("said", [
    "", "Hey.", "Code.", "What is open?", "Hey there, how are you?", "Hey, could you check",
    "A healthy breakfast", "Hey grow the tomatoes", "The fit bot is fine", "Hey guys",
    "I think the operator is busy", "Hey, what's the plan for today?", "Hey, how about lunch",
    "Hey listen to this", "I told him hey operator what is up", "Please tell them hey FitBot is down", "Check the logs. Hey operator", "Hey, so the code is broken", "Hey, the order came", "Hey honey", "Hey Siri",
    "Operator doesn't seem to work", "operator is busy", "Fit Bot is down again", "He said the operator is busy",
    "He is going to the store", "A healthy breakfast", "Eh, whatever", "Hate to say it",
    # ordinary sentences that merely contain a name (2026-11-09)
    "operator doesn't seem to work", "the coin bot said no", "a healthy breakfast", "I hate operators",
    "What was the coin bot reminder?", "Send fit bot 10 cashews", "Put fit bot on the line.",
    "A profit of ten dollars came in", "A health check failed", "High profit margins are great",
    "Hey, help me with this", "Okay, for CoinBot, I think I don't want to trust the rules",
    "Tell FitBot hi", "Thanks FitBot", "Good bot", "Help me", "Fit Bot is down", "Stay there again.",
])
def test_no_match(said):
    assert match_wake(said, TARGETS) is None


@pytest.mark.parametrize("said", [
    "operator doesn't seem to work", "the coin bot said no", "a healthy breakfast", "I hate operators",
    "What was the coin bot reminder?", "Send fit bot 10 cashews", "Put fit bot on the line.",
    "Tell FitBot hi", "Thanks FitBot", "Good bot", "Help me", "Health.", "Okay.", "Sounds good.",
    "Yes, to sauna.", "The likely culprit.", "agent finisher.", "Found the cause.", "Just had whipped cream.",
    "Hey there, how are you?", "Hey, could you check", "Hey, what's the plan for today?", "Say that again.",
])
def test_ordinary_sentences_are_not_near_misses(said):
    assert near_wake(said, TARGETS) is None


def test_near_miss_one_plausible_target():
    lamp = {"id": "lamp", "names": ["LampBot"], "label": "LampBot", "machine": "redmac"}  # made up
    n = near_wake("hey lamb bat", TARGETS + [lamp])
    assert [c["id"] for c in n["candidates"]] == ["lamp"]
    n = near_wake("eh operat", TARGETS)
    assert [c["id"] for c in n["candidates"]] == ["op"] and n["best"]["id"] == "op"
    assert n["text"] == "eh operat" and n["words"] == 2


def test_near_miss_several_targets():
    two = [{"id": "a", "names": ["BrowBot"], "label": "BrowBot"}, {"id": "b", "names": ["GlowBot"], "label": "GlowBot"}]
    n = near_wake("hey crow bat", two)
    assert n and {c["id"] for c in n["candidates"]} == {"a", "b"}


def test_hey_and_a_word_is_never_a_message():
    for said in ("Hey guys", "Hey honey", "Hey, help.", "hey profet"):
        n = near_wake(said, TARGETS)
        assert n and n["prefix"] is True, said
    assert near_wake("Hey, could you check", TARGETS) is None  # three words after "hey": a message


def test_long_utterance_is_never_a_near_miss():
    assert near_wake("Hey profet, what are the sales numbers today", TARGETS) is None


def test_aliases_merge_seed_and_local(tmp_path):
    (tmp_path / "wake_aliases.example.json").write_text(json.dumps({"aliases": {"FitBot": ["fit bought"]}}))
    (tmp_path / "wake_aliases.json").write_text(json.dumps({"aliases": {"FitBot": ["medic"], "code": ["kode"]}}))
    amap = load_aliases(tmp_path)
    assert amap["fitbot"] == ["fit bought", "medic"]
    t = with_aliases([{"id": "hb", "names": ["FitBot"]}], amap)
    assert t[0]["names"] == ["FitBot", "fit bought", "medic"]
    assert match_wake("hey medic", [{"id": "hb", "names": ["FitBot"]}], aliases=amap)["id"] == "hb"
    assert match_wake("hey medic", [{"id": "hb", "names": ["FitBot"]}], aliases={}) is None


@pytest.fixture
def client(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    monkeypatch.setattr(uploads, "UPLOAD_ROOT", tmp_path / "uploads")
    heard = {"text": ""}

    class FakeVoice:
        async def post(self, path, files=None, data=None, **kw):
            return httpx.Response(200, json={"text": heard["text"]})

    monkeypatch.setattr(proxy, "client", lambda: FakeVoice())
    stored = []

    async def no_store(*a, **kw):
        stored.append(a)

    monkeypatch.setattr(samples, "store", no_store)
    sends = []

    async def no_send(self, *a, **kw):
        sends.append(a)
        return "t"

    async def no_type(self, *a, **kw):
        sends.append(a)

    from app import relay, sessions
    monkeypatch.setattr(sessions.SessionManager, "send", no_send, raising=False)
    monkeypatch.setattr(relay.Tmux, "send_text", no_type, raising=False)
    with TestClient(main.app) as c:
        c.heard, c.stored, c.sends = heard, stored, sends
        yield c


def post_wake(c, uid="u-wake1"):
    meta = {"uid": uid, "session_id": "s1", "mode": "standby"}
    return c.post("/api/stt", files={"file": ("speech.wav", wav(1.2, 0.1), "audio/wav")},
                  data={"purpose": "wake", "wake": json.dumps(TARGETS), "meta": json.dumps(meta)})


def test_wake_no_match_returns_nothing_and_stores_nothing(client, caplog, monkeypatch):
    monkeypatch.setattr(proxy, "_wake_log", {"no_match": 0, "since": 0.0})
    client.heard["text"] = "I was telling her about the private thing"
    with caplog.at_level(logging.INFO, logger="fleetvoice.wake"):
        r = post_wake(client)
    assert r.status_code == 200
    body = r.json()
    assert body["wake"] is None and set(body) == {"wake", "trace"}
    assert "w3" not in body["trace"] and body["trace"]["stage"] == "no-hey"  # no words of a non-wake clip
    assert "private" not in json.dumps(body) and "telling" not in json.dumps(body)  # no transcript leaves the bridge
    assert client.stored == [] and client.sends == []
    assert not (uploads.UPLOAD_ROOT / "samples").exists()
    logged = " ".join(rec.getMessage() for rec in caplog.records)
    assert "wake-check: no match" in logged and "private" not in logged


def test_wake_match_returns_only_target_and_rest(client):
    client.heard["text"] = "Hey operator, what's open?"
    r = post_wake(client).json()
    assert set(r) == {"wake", "trace"}
    assert r["wake"]["id"] == "op" and r["wake"]["rest"] == "what's open?"
    assert r["trace"]["w3"] == "Hey operator what's" and r["trace"]["stage"] == "match"
    assert client.stored == [] and client.sends == []  # matching never sends anything


def test_wake_targets_on_a_normal_final_clip(client):
    client.heard["text"] = "Hey FitBot, log my walk"
    meta = {"uid": "u-hf1", "session_id": "s1", "mode": "hands-free"}
    r = client.post("/api/stt", files={"file": ("speech.wav", wav(1.0, 0.1), "audio/wav")},
                    data={"meta": json.dumps(meta), "wake": json.dumps(TARGETS)}).json()
    assert r["text"] == "Hey FitBot, log my walk" and r["wake"]["id"] == "hb"
    client.heard["text"] = "Just a normal message"
    r = client.post("/api/stt", files={"file": ("speech.wav", wav(1.0, 0.1), "audio/wav")},
                    data={"wake": json.dumps(TARGETS)}).json()
    assert r == {"text": "Just a normal message", "wake": None}
    r = client.post("/api/stt", files={"file": ("speech.wav", wav(1.0, 0.1), "audio/wav")}).json()
    assert r == {"text": "Just a normal message"}  # no targets: unchanged contract


def test_near_miss_comes_back_with_its_words(client):
    client.heard["text"] = "eh operat"
    r = post_wake(client).json()
    assert r["wake"] is None and r["near"]["candidates"][0]["id"] == "op" and r["near"]["text"] == "eh operat"
    client.heard["text"] = "eh operat"
    r = client.post("/api/stt", files={"file": ("speech.wav", wav(1.0, 0.1), "audio/wav")},
                    data={"wake": json.dumps(TARGETS)}).json()
    assert r["text"] == "eh operat" and r["wake"] is None and r["near"]["best"]["id"] == "op"
    assert client.sends == []


def test_admin_wake_misses(client, tmp_path, monkeypatch):
    import time as _t
    logs = tmp_path / "logs"
    logs.mkdir()
    now = _t.time()
    rec = {"ts": now, "ip": "1.2.3.4", "ua": "iPhone", "events": [
        {"t": int(now * 1000) - 2000, "ev": "wake-nearmiss", "text": "hey a d bot", "best": "OKRbot", "score": 0.95, "action": "wake"},
        {"t": int(now * 1000) - 1000, "ev": "wake-fuzzy", "text": "hey a d bot", "id": "aims"},
        {"t": int(now * 1000) - 500, "ev": "wake", "id": "aims"},
    ]}
    (logs / "client.log").write_text(json.dumps(rec) + "\n")
    monkeypatch.setattr(main, "BRIDGE_DIR", tmp_path)
    r = client.get("/api/admin/wake-misses").json()
    assert r["count"] == 2 and r["misses"][0]["ev"] == "wake-fuzzy" and r["misses"][1]["text"] == "hey a d bot"


def test_bad_targets_are_ignored(client):
    client.heard["text"] = "Hey operator"
    r = client.post("/api/stt", files={"file": ("speech.wav", wav(1.0, 0.1), "audio/wav")},
                    data={"purpose": "wake", "wake": "not json"}).json()
    assert r["wake"] is None and r["trace"]["nt"] == 0  # the trace says no agent was offered


@pytest.mark.parametrize("said,want,note", [
    ("Tell fit bot the build failed", "hb", "the build failed"),
    ("send operator logs", "op", "logs"),
    ("let fitbot know the run is done", "hb", "the run is done"),
    ("Ask operator whether it's done", "op", "whether it's done"),
    ("pass to sprout bot: check sales", "gb", "check sales"),
    ("send a note to fit bot call me", "hb", "call me"),
    ("Tell the operator, I'm back", "op", "I'm back"),
    ("message fit bot, lunch?", "hb", "lunch?"),
])
def test_relay_positive(said, want, note):
    r = match_relay(said, TARGETS)
    assert r and r["id"] == want and r["note"] == note and not r["need_note"], r


@pytest.mark.parametrize("said", [
    "tell me what's open", "send it", "let me know", "tell me about fit bot", "ask me later",
    "tell everyone hi", "send health report to the team", "let me know when it is done",
])
def test_relay_negative(said):
    assert match_relay(said, TARGETS) is None


def test_relay_missing_note_and_ambiguous():
    assert match_relay("tell fitbot", TARGETS)["need_note"] is True
    two = [{"id": "a", "names": ["FitBot"], "label": "FitBot"}, {"id": "b", "names": ["FitBot"], "label": "FitBot graymac"}]
    r = match_relay("tell fit bot hi", two)
    assert r and r["id"] is None and len(r["ambiguous"]) == 2


# A name first, then a written break, then the message: "tell" or "hey" lost at the start of
# the clip (2026-11-10, [the owner's words, omitted] heard as [the owner's words, omitted]
# ). via="name": the page relays it in hands-free and ignores it mid-message.
@pytest.mark.parametrize("said,want,rest", [
    ("Fit Bot. I just had spinach.", "hb", "I just had spinach."),
    ("FitBot, I just had spinach.", "hb", "I just had spinach."),
    ("Operator, what's open?", "op", "what's open?"),
    ("Sprout Bot: post the update.", "gb", "post the update."),
    ("So FitBot, what do you think?", "hb", "what do you think?"),
])
def test_name_first_with_a_break(said, want, rest):
    m = match_wake(said, TARGETS)
    assert m and m["id"] == want and m["rest"] == rest and m["via"] == "name"


@pytest.mark.parametrize("said", [
    "fit bot and just had C muted.", "FitBot is down, can you check?", "Health check. The build failed.",
    "The operator, he said, was fine.", "Healthy, but tired today.", "Profit, that is what matters.",
    "Code, then tests.", "Operator is busy, try later.", "Fit Bot", "but I just had spinach.",
])
def test_name_first_needs_an_exact_name_and_a_break(said):
    m = match_wake(said, TARGETS)
    assert m is None or m.get("via") == "bare", m


def test_via_marks_how_it_matched():
    assert match_wake("Hey operator, status", TARGETS)["via"] == "hey"
    assert match_wake("Operator.", TARGETS)["via"] == "bare"


def test_partial_is_marked_and_answered(client):
    client.heard["text"] = "so far"
    r = client.post("/api/stt", files={"file": ("speech.wav", wav(1.0, 0.1), "audio/wav")},
                    data={"purpose": "partial"}).json()
    assert r == {"text": "so far"}
    assert client.stored == []  # a partial is never kept as a sample


def test_stt_gate_final_never_waits_behind_partials():
    """The voice service is serial: finals go first, partials are skipped while one waits."""
    import asyncio

    async def scenario():
        gate = proxy.SttGate()
        order = []
        release = asyncio.Event()

        async def slow(tag):
            order.append(("start", tag))
            if tag == "p1":
                await release.wait()
            order.append(("end", tag))
            return tag

        p1 = asyncio.create_task(gate.run(False, lambda: slow("p1")))  # a partial in flight
        await asyncio.sleep(0)
        p2 = asyncio.create_task(gate.run(False, lambda: slow("p2")))  # a partial queued behind it
        await asyncio.sleep(0)
        f = asyncio.create_task(gate.run(True, lambda: slow("final")))  # the send arrives
        await asyncio.sleep(0)
        p3 = await gate.run(False, lambda: slow("p3"))  # a partial while a final waits: skipped
        release.set()
        assert await p1 == "p1" and await f == "final"
        assert await p2 is None and p3 is None
        assert ("start", "p2") not in order and ("start", "p3") not in order
        assert gate.finals == 0 and gate.skipped == 2

    asyncio.run(scenario())


# ---------- "Quietly": a second wake word, the message sent confirm only (2026-11-11) ----------
@pytest.mark.parametrize("said,want,rest", [
    ("Quietly FitBot log two eggs", "hb", "log two eggs"),
    ("Quietly, FitBot, log two eggs.", "hb", "log two eggs."),
    ("Um, quietly operator, what's open?", "op", "what's open?"),
    ("quiet lee fit bot log two eggs", "hb", "log two eggs"),
    ("Quite lee, FitBot, log two eggs", "hb", "log two eggs"),
    ("Quietly FitBot", "hb", ""),
])
def test_quietly_wakes_quiet(said, want, rest):
    m = match_wake(said, TARGETS, aliases={})
    assert m and m["id"] == want and m["rest"] == rest
    assert m["quiet"] is True and m["word"] == "quietly" and m["via"] == "word"


@pytest.mark.parametrize("said,rest", [
    ("Quietly, check the logs", "check the logs"),
    ("Quietly.", ""),
    ("so quietly, run the tests", "run the tests"),
])
def test_quietly_without_a_name_is_for_the_session_on_screen(said, rest):
    m = match_wake(said, TARGETS, aliases={})
    assert m and m["id"] is None and m["quiet"] is True and m["rest"] == rest


@pytest.mark.parametrize("said", [
    "speak quietly to FitBot",
    "I said it quietly, FitBot heard",
    "Please do this quietly",
    "Quiet FitBot",  # "quiet" alone is not the wake word
])
def test_quietly_mid_sentence_is_ordinary_text(said):
    m = match_wake(said, TARGETS, aliases={})
    assert not m or not m.get("quiet")


def test_hey_is_not_quiet():
    m = match_wake("Hey FitBot, log two eggs", TARGETS, aliases={})
    assert m["id"] == "hb" and m["via"] == "hey" and not m.get("quiet")


# ---------- "Silently": a synonym of "Quietly", one table entry (2026-11-11) ----------
@pytest.mark.parametrize("said,want,rest", [
    ("Silently FitBot, log two eggs", "hb", "log two eggs"),
    ("silently, FitBot, log two eggs.", "hb", "log two eggs."),
    ("Um, silently operator, what's open?", "op", "what's open?"),
    ("silent lee fit bot log two eggs", "hb", "log two eggs"),
    ("Silence lee, FitBot, log two eggs", "hb", "log two eggs"),
    ("Silently FitBot", "hb", ""),
])
def test_silently_wakes_quiet(said, want, rest):
    m = match_wake(said, TARGETS, aliases={})
    assert m and m["id"] == want and m["rest"] == rest
    assert m["quiet"] is True and m["word"] == "silently" and m["via"] == "word"


@pytest.mark.parametrize("said,rest", [
    ("Silently, check the logs", "check the logs"),
    ("Silently.", ""),
])
def test_silently_without_a_name_is_for_the_session_on_screen(said, rest):
    m = match_wake(said, TARGETS, aliases={})
    assert m and m["id"] is None and m["quiet"] is True and m["word"] == "silently" and m["rest"] == rest


@pytest.mark.parametrize("said", [
    "he left silently",
    "do it silently, FitBot",
    "Silent FitBot",  # "silent" alone is not the wake word
    "Silence FitBot",
    "Silence is golden",
])
def test_silently_mid_sentence_is_ordinary_text(said):
    m = match_wake(said, TARGETS, aliases={})
    assert not m or not m.get("quiet")


def test_wake_words_match_the_page():
    """The page's WAKE_WORDS (web/wake.js) is the same words with the same quiet and brief flags."""
    import re
    from pathlib import Path

    from app.wake import WAKE_WORDS
    js = (Path(__file__).resolve().parents[2] / "web" / "wake.js").read_text()
    line = re.search(r"^export const WAKE_WORDS = (\{.*\});$", js, re.M)
    assert line, "web/wake.js: WAKE_WORDS must stay one line of JSON"
    page = json.loads(line.group(1))
    flags = lambda spec: {k: bool(spec.get(k)) for k in ("quiet", "brief")}  # noqa: E731
    assert {w: flags(v) for w, v in page.items()} == {w: flags(spec) for w, spec in WAKE_WORDS.items()}


def test_a_hidden_agent_is_never_a_wake_target():
    """The fleet's hidden support agent (roster row hidden_agent) cannot be woken by name, and
    "hey operator support" never reaches it (ported from the public repo, 4dd7f64)."""
    from app.wake import match_wake, roster_targets
    rows = [{"session_id": "op1", "name": "OPERATOR", "cwd": "/Users/alex/.agentoperator/operator",
             "attachable": True, "live": True},
            {"session_id": "sys1", "name": "OPERATOR SUPPORT", "cwd": "/Users/alex/.agentoperator/system-agent",
             "attachable": True, "live": True, "hidden_agent": True}]
    t = roster_targets(rows)
    assert [x["id"] for x in t] == ["op1"]
    assert (match_wake("hey operator, what is open", t, aliases={}) or {}).get("id") == "op1"
    for said in ("hey operator support", "hey system agent", "hey op helper"):
        got = match_wake(said, t, aliases={})
        assert not got or got.get("id") != "sys1"
