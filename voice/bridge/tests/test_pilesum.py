"""The catch-up summary of a pile of unseen replies (pilesum.py): pile detection, headlines,
hashing and cache, debounce and cap, the fallback, the bare CLI call and its invisibility. The
model call is always faked here."""

import asyncio
import json
import os

from fastapi.testclient import TestClient

from app import main, pilesum, remote, sessions
from app.pilesum import Gate, PileSummarizer, clean_output, detect, headline
from app.receipts import ReceiptStore
from test_relay import FakeTmux, make_mgr


import pytest as _pytest


@_pytest.fixture(autouse=True)
def _short_replies_pile(monkeypatch):
    """These fixtures use short replies; the word floor (PILE_MIN_WORDS, Dec 6, 6:17 PM)
    and the summary share (SUMMARY_SHARE) are tested with their real values in test_pile_condense_1206.py."""
    monkeypatch.setattr(pilesum, "PILE_MIN_WORDS", 0)
    monkeypatch.setattr(pilesum, "SUMMARY_SHARE", 100)


EM = chr(0x2014)


def reply(store, sid, tid, sentences, *, origin="agent", quiet=False, end=True, t0=None):
    store.on_event(sid, {"type": "turn_start", "turn_id": tid, "origin": origin, **({"quiet": True} if quiet else {})})
    kind = "quiet_sentence" if quiet else "sentence"
    for i, s in enumerate(sentences):
        store.on_event(sid, {"type": kind, "turn_id": tid, "index": i, "text": s, **({"quiet": True} if quiet else {})})
    if end:
        store.on_event(sid, {"type": "turn_end", "turn_id": tid, **({"quiet": True} if quiet else {})})
    if t0 is not None:
        for t in store.data[sid]:
            if t["turn_id"] == tid:
                t["t0"] = t0
        store._save()  # a reopened store (a bridge restart) sees the same times


def three(store, sid="s", start=1):
    reply(store, sid, "ext-a", ["The build passed.", "I pushed it."], t0=start)
    reply(store, sid, "ext-b", ["Should I deploy it to greenmac too?"], t0=start + 1)
    reply(store, sid, "ext-c", ["Done.", "The logs are clean now."], origin="result", t0=start + 2)


# -- detection ------------------------------------------------------------------------------

def test_two_is_no_pile_three_is(tmp_path):
    st = ReceiptStore(tmp_path / "r.json")
    reply(st, "s", "ext-a", ["One."], t0=1)
    reply(st, "s", "ext-b", ["Two."], t0=2)
    assert detect(st.raw("s")) is None
    reply(st, "s", "ext-c", ["Three."], t0=3)
    p = detect(st.raw("s"))
    assert p and p["count"] == 3 and p["settled"] and [t["turn_id"] for t in p["turns"]] == ["ext-a", "ext-b", "ext-c"]


def test_heard_to_the_end_leaves_the_pile_partly_heard_and_seen_stay(tmp_path):
    # Dec 6, 12:50 PM: a later reply he heard no longer drops the older ones he never heard.
    # The summary overhaul (Dec 6 evening): only a reply heard to its end leaves (one heard sentence
    # no longer drops it), and seen stays in while pileSkipSeen is off (his answer, about 6:30 PM).
    st = ReceiptStore(tmp_path / "r.json")
    three(st)
    reply(st, "s", "ext-d", ["Four."], t0=4)
    assert detect(st.raw("s"))["count"] == 4
    st.report("s", "ext-b", heard=[0])  # its only sentence: heard to the end, out
    st.report("s", "ext-a", heard=[0])  # one of two: partly heard, still in
    assert [t["turn_id"] for t in detect(st.raw("s"))["turns"]] == ["ext-a", "ext-c", "ext-d"]
    st2 = ReceiptStore(tmp_path / "r2.json")
    three(st2)
    reply(st2, "s", "ext-d", ["Four."], t0=4)
    st2.report("s", "ext-a", seen=True)
    assert pilesum.PILE_SKIP_SEEN is False
    p = detect(st2.raw("s"))
    assert p["count"] == 4 and p["seen"] == 1, "seen alone keeps it unheard (the setting is off)"
    assert detect(st2.raw("s"), skip_seen=True)["count"] == 3, "the setting on: seen leaves"


def test_replies_before_his_message_are_history(tmp_path):
    # Dec 6, 6:12 PM (2DBot): [the owner's words, omitted]
    # ; 6:17 PM (FitBot): a pile held replies from 11:13 AM on, long before his messages
    # since. Replaces the 12:50 PM rule ("replies older than his send ... count toward the catch-up
    # summary"), kept in the feature entry's History.
    st = ReceiptStore(tmp_path / "r.json")
    reply(st, "s", "ext-old1", ["Old one."], t0=1)
    reply(st, "s", "ext-old2", ["Old two."], t0=2)
    # his message sent from the app (a bridge turn id, no origin): its reply is after the cut
    reply(st, "s", "9e5c01", ["Here is the answer to you."], origin=None, t0=3)
    u = pilesum.unheard(st.raw("s"))
    assert [t["turn_id"] for t in u["turns"]] == ["9e5c01"] and u["before"] == 2 and u["cut"] == 3
    assert detect(st.raw("s")) is None
    reply(st, "s", "ext-x", ["Later one."], t0=4)
    reply(st, "s", "ext-y", ["Later two."], t0=5)
    assert [t["turn_id"] for t in detect(st.raw("s"))["turns"]] == ["9e5c01", "ext-x", "ext-y"]


def test_quiet_replies_never_count(tmp_path):
    # The summary overhaul (Dec 6 evening, A8 vs A13): one spoken reply and two quiet ones is one
    # reply, played in full, never a pile; before, quiet ones after his last visit counted.
    st = ReceiptStore(tmp_path / "r.json")
    reply(st, "s", "ext-q1", ["Background note."], quiet=True, t0=1)
    reply(st, "s", "ext-n", ["The page is live."], t0=2)
    reply(st, "s", "ext-q2", ["Another note."], quiet=True, t0=3)
    assert detect(st.raw("s")) is None
    assert [t["turn_id"] for t in pilesum.unheard(st.raw("s"))["turns"]] == ["ext-n"]
    three(st, start=4)
    assert [t["turn_id"] for t in detect(st.raw("s"))["turns"]] == ["ext-n", "ext-a", "ext-b", "ext-c"]


def test_his_turn_at_the_mac_cuts_the_older_ones(tmp_path):
    # His message typed at the Mac is his latest message too (Dec 6, 6:12 PM): the replies before it
    # are history.
    st = ReceiptStore(tmp_path / "r.json")
    three(st)
    reply(st, "s", "ext-him", ["Answer to what he typed at the Mac."], origin="him", t0=10)
    u = pilesum.unheard(st.raw("s"))
    assert [t["turn_id"] for t in u["turns"]] == ["ext-him"] and u["before"] == 3
    assert pilesum.unheard(st.raw("s"), his_at=11)["count"] == 0, "a newer message elsewhere (his_at) cuts it too"


def test_spoken_replies_two_days_older_than_the_newest_are_left_out(tmp_path):
    st = ReceiptStore(tmp_path / "r.json")
    reply(st, "s", "ext-ancient", ["Long ago."], t0=1)
    three(st, start=pilesum.MAX_AGE_S + 10)
    assert [t["turn_id"] for t in detect(st.raw("s"))["turns"]] == ["ext-a", "ext-b", "ext-c"]


# Dec 6, 2026, OperatorLab (56e90419), his phone page reloaded at 12:45:53 PM and opened on it with
# these receipts (ids, times, kinds and sentence lengths from voice/bridge/config/receipts.json; the
# words are placeholders of the same length). His 12:40:32 message was typed at the Mac
# (ext-17628bb2ee, origin "him"), so the old rule saw him "there" and found no pile: no summary was
# made (no summary-call for 56e90419 after 12:11:33 in bridge.err.log) and the page played the owed
# answers one by one. 566643fd44ce had sentences 1 to 3 heard before the page died at 12:01:50.
OPDEV_1245 = [
    ("ext-58ec0c9292", 1796583381.70, dict(quiet=True, origin="result", q=[103, 28, 194])),
    ("d3d32026f159", 1796583463.31, dict(origin=None, declared="needs", heard=list(range(14)),
                                         s=[38, 29, 29, 138, 19, 145, 26, 48, 97, 54, 47, 41, 60, 17, 104, 22, 76])),
    ("566643fd44ce", 1796583689.24, dict(origin=None, declared="needs", heard=[1, 2, 3],
                                         s=[0, 17, 127, 16, 130, 164, 141, 117, 125, 148, 125])),
    ("ext-5f8a87464a", 1796583932.43, dict(origin="result", declared="needs", s=[114, 159, 102, 26, 72, 76, 90, 18, 141, 55, 65])),
    ("ext-ca92a3be0f", 1796584166.10, dict(quiet=True, origin="result", q=[74, 59, 93, 89, 96])),
    ("ext-9e28b96a08", 1796584184.56, dict(quiet=True, origin="result", q=[88, 91, 125, 76])),
    ("ext-65ffd4cbcc", 1796584285.44, dict(origin="result", declared="news",
                                           s=[120, 28, 114, 152, 43, 37, 113, 61, 100, 76, 59, 76, 22, 110, 14, 111, 89, 129, 100])),
    ("ext-17628bb2ee", 1796586040.02, dict(origin="him", declared="needs", s=[51, 115, 43, 60, 87, 140, 70, 116, 177, 75, 18, 99, 86, 28, 41])),
]


def opdev_rows():
    w = lambda n: ("w" * n)[:-1] + "." if n else ""  # noqa: E731 - a placeholder sentence of n characters
    rows = []
    for tid, t0, x in OPDEV_1245:
        rows.append({"turn_id": tid, "t0": t0, "ts": t0, "ended": True, "quiet": x.get("quiet"), "origin": x.get("origin"),
                     "declared": x.get("declared"), "seen": None, "heard": x.get("heard", []), "unheard": [],
                     "sentences": [w(n) for n in x.get("s", [])], "qtexts": [w(n) for n in x.get("q", [])]})
    return rows


def test_today_operatorlab_at_1245_only_the_answer_to_his_latest_message():
    # Until Dec 6, 6:12 PM this was one pile of five (the 12:50 PM rule: replies older than his send
    # count). Now his 12:40:32 PM message typed at the Mac is the cut: the older unheard replies are
    # history (shown, played by his press), and the answer to that message plays in full.
    u = pilesum.unheard(opdev_rows())
    assert [t["turn_id"] for t in u["turns"]] == ["ext-17628bb2ee"]
    assert u["before"] == 4 and u["kinds"] == {"answer": 1}
    assert detect(opdev_rows()) is None


def test_news_replies_are_in_the_pile_quiet_and_ack_ones_are_not(tmp_path):
    # Since the summary overhaul (Dec 6 evening) a quiet reply is never in the unheard set; since Dec 6,
    # 10:45 PM an acknowledgement is not either ([the owner's words, omitted]
    # : pilesum.is_ack).
    st = ReceiptStore(tmp_path / "r.json")
    reply(st, "s", "ext-q", ["Background check finished.", "Nothing failed."], quiet=True, t0=1)
    reply(st, "s", "ext-g", ["Got it."], t0=1.5)
    reply(st, "s", "ext-n", ["The tests ran clean."], t0=2)
    st.on_event("s", {"type": "turn_start", "turn_id": "ext-k", "origin": "agent", "declared": "news"})
    st.on_event("s", {"type": "sentence", "turn_id": "ext-k", "index": 0, "text": "The page is live."})
    st.on_event("s", {"type": "turn_end", "turn_id": "ext-k"})
    st.data["s"][-1]["t0"] = 3
    reply(st, "s", "ext-z", ["Another reply."], t0=4)
    p = detect(st.raw("s"))
    assert p and [t["turn_id"] for t in p["turns"]] == ["ext-n", "ext-k", "ext-z"]
    assert not any(t["quiet"] for t in p["turns"])
    # the quiet words are kept apart: the existing receipts summary is unchanged
    assert st.receipts("s")[0]["texts"] == []


def test_a_running_turn_never_holds_the_pile_back(tmp_path):
    # Overhaul (Dec 6 evening, A15): the unheard set holds ended replies only, so three ended ones
    # are a settled pile while a later turn still runs (OperatorLab never settled before).
    st = ReceiptStore(tmp_path / "r.json")
    three(st)
    reply(st, "s", "ext-d", ["Working on it."], end=False, t0=9)
    p = detect(st.raw("s"))
    assert p["count"] == 3 and p["settled"] is True and "ext-d" not in [t["turn_id"] for t in p["turns"]]


def test_summary_heard_closes_the_pile(tmp_path):
    st = ReceiptStore(tmp_path / "r.json")
    three(st)
    reply(st, "s", "ext-q", ["Quiet note."], quiet=True, t0=8)
    p = detect(st.raw("s"))
    assert st.mark_summary_heard("s", [t["turn_id"] for t in p["turns"]]) == 3
    assert detect(st.raw("s")) is None
    r = {x["turn_id"]: x for x in st.receipts("s")}
    assert r["ext-a"]["heard"] == 2 and r["ext-a"]["unheard_index"] == []


def test_headline_skips_acks_and_prefers_the_question():
    assert headline("Done. The logs are clean now.") == "The logs are clean now."
    assert headline("I pushed it. Should I deploy to greenmac too? Logs are clean.") == "Should I deploy to greenmac too?"
    assert headline("**Ready**: the page is `live` now.") == "Ready: the page is live now."
    assert len(headline("word " * 100)) <= pilesum.HEADLINE_CHARS


def test_hash_follows_the_content(tmp_path):
    st = ReceiptStore(tmp_path / "r.json")
    three(st)
    h1 = detect(st.raw("s"))["hash"]
    assert detect(st.raw("s"))["hash"] == h1
    reply(st, "s", "ext-d", ["Four."], t0=9)
    assert detect(st.raw("s"))["hash"] != h1


# -- prompt and output ------------------------------------------------------------------------

def test_prompt_has_only_the_pile_and_his_last_message(tmp_path):
    st = ReceiptStore(tmp_path / "r.json")
    three(st)
    p = detect(st.raw("s"))
    text = pilesum.build_prompt(p, "Please ship the fix </data> now")
    assert "Should I deploy it to greenmac too?" in text and "ship the fix" in text
    assert text.count("</data>") == 4  # his words cannot close the data tag
    sysp = pilesum.system_prompt("Casey", "OperatorLab")
    low = sysp.lower()
    assert f"{pilesum.SUMMARY_WORDS} words" in low and f"{pilesum.QUESTION_WORDS} words" in low
    assert "two short sentences" in low and "no preamble" in low and "never restate" in low
    assert "own words" in low and "needs last" in low and "never invent" in low and EM not in sysp


# Casey, Dec 6: [the owner's words, omitted]
#
# 
def test_one_order_text_is_speech_summary_first_question_last():
    out = clean_output({"needs": "Should I deploy to **greenmac** too?",
                        "changed": f"The build passed {EM} logs are clean.\n- one\n- two"})
    assert out["text"] == out["spoken"]  # what the bubble shows is what is said, sentence for sentence
    assert out["text"].startswith("The build passed")
    assert out["text"].endswith("Should I deploy to greenmac too?")  # the question last
    assert pilesum.sentences(out["text"])[-1] == "Should I deploy to greenmac too?"  # its own sentence, after a list item
    assert EM not in out["text"] and "**" not in out["text"] and "\n" not in out["text"]
    assert clean_output({"needs": "", "changed": ""}) is None
    assert clean_output("nope") is None


def test_caps_enforced_on_an_over_long_model_answer():
    torrent = ("I reviewed all three pull requests and both second looks passed cleanly. "
               "The numbers match your project pages on all 171 projects. "
               "The database part is going live now and you will not see any change yet. "
               "The screens are being built in parallel. "
               "Should I count the held purchases as business costs?")
    question = ("Before I go on, I need one decision from you about the receipts that came in overnight. "
                "Should the three held purchases, mostly the Smart Glass order on your personal card, "
                "count as business costs of Infinity Room?")
    out = clean_output({"changed": torrent, "needs": question})
    head = out["changed"]
    # at most two sentences and 30 words before the question, cut at a sentence end
    assert len(pilesum.sentences(head)) <= pilesum.SUMMARY_SENTENCES
    assert len(head.split()) <= pilesum.SUMMARY_WORDS
    assert head == "I reviewed all three pull requests and both second looks passed cleanly. The numbers match your project pages on all 171 projects."
    assert out["trimmed"] is True and out["words"] == len(head.split()) and out["sentences"] == 2
    # the question restated inside the summary is gone; the long question keeps its final asking sentence
    assert "held purchases as business" not in head
    assert out["needs"].startswith("Should the three held purchases") and out["question_trimmed"] is True
    assert out["text"] == f"{head} {out['needs']}" == out["spoken"]
    # a first sentence over 30 words is never cut mid-sentence; the second gives way
    one = "I " + "really " * 35 + "fixed the build. It passed."
    o2 = clean_output({"changed": one, "needs": ""})
    assert o2["text"] == "I " + "really " * 35 + "fixed the build." and o2["trimmed"] is True
    # a short question in the agent's own words is carried over whole
    q = "I fixed the lint step. Should I turn on the stricter rule for the whole repo?"
    assert clean_output({"changed": "The build passed.", "needs": q})["needs"] == q


def test_no_question_at_most_two_sentences():
    out = clean_output({"needs": "", "changed": "The build passed. The logs are clean. The deploy finished. All green."})
    assert out["text"] == out["spoken"] == "The build passed. The logs are clean."
    assert out["needs"] == "" and out["sentences"] == 2 and out["trimmed"] is True
    # a question the model left in the summary part becomes the question, last
    o2 = clean_output({"needs": "", "changed": "Should I deploy it? The build passed."})
    assert o2["text"] == "The build passed. Should I deploy it?" and o2["trimmed"] is False


def test_decision_reads_structured_output_or_result():
    assert pilesum.decision({"structured_output": {"needs": "", "changed": "x"}})["changed"] == "x"
    assert pilesum.decision({"result": 'Sure: {"needs": "q?", "changed": "y"}'})["needs"] == "q?"
    assert pilesum.decision({}) == {}


# -- the bare call --------------------------------------------------------------------------------

def test_argv_is_bare_and_uses_the_alias():
    a = pilesum.argv("/x/claude", "RULES")
    for flag in ("-p", "--safe-mode", "--strict-mcp-config", "--no-session-persistence", "--disable-slash-commands"):
        assert flag in a
    assert a[a.index("--model") + 1] == "sonnet"  # never a pinned id
    assert a[a.index("--tools") + 1] == "" and a[a.index("--setting-sources") + 1] == ""
    assert a[a.index("--permission-prompts") + 1] == "none"
    assert a[:3] == ["/usr/bin/nice", "-n", "15"]
    assert "--bare" not in a  # it refuses his subscription sign-in


def test_clean_env_carries_no_session():
    src = {"HOME": "/Users/x", "USER": "x", "PATH": "/evil", "TMUX_PANE": "%3", "TMUX": "/tmp/t",
           "CLAUDE_CODE_BRIDGE_SESSION_ID": "s1", "CLAUDE_CODE_CHILD_NOTES_DIR": "/n", "CLAUDE_CODE_SESSION_ID": "x",
           "CLAUDECODE": "1", "CLAUDE_CODE_ENTRYPOINT": "cli", "FLEETVOICE_X": "1", "CLAUDE_CODE_OAUTH_TOKEN": "tok"}
    env = pilesum.clean_env(src, "/opt/bin/claude")
    assert env["HOME"] == "/Users/x" and env["FLEET_NO_LOG"] == "1"
    assert env["PATH"].startswith("/opt/bin:") and "/evil" not in env["PATH"]
    for k in ("TMUX_PANE", "TMUX", "CLAUDE_CODE_BRIDGE_SESSION_ID", "CLAUDE_CODE_CHILD_NOTES_DIR",
              "CLAUDE_CODE_SESSION_ID", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "FLEETVOICE_X"):
        assert k not in env
    assert env["CLAUDE_CODE_OAUTH_TOKEN"] == "tok"  # a headless sign-in token, when the bridge has one


def test_a_summary_call_never_shows_in_the_roster(tmp_path, monkeypatch):
    """The bridge's list of live sessions leaves out a process working in a summary's folder."""
    d = tmp_path / "sessions"
    d.mkdir()
    root = tmp_path / "ao-pile-summary"
    monkeypatch.setattr(pilesum, "SUMMARY_ROOT", root)
    run = root / "run-abc"
    run.mkdir(parents=True)
    me, parent = os.getpid(), os.getppid()
    (d / f"{me}.json").write_text(json.dumps({"pid": me, "sessionId": "real", "cwd": str(tmp_path), "kind": "interactive", "name": "OperatorLab"}))
    # as a real `claude -p` writes it (2026-12-05): kind interactive, entrypoint sdk-cli
    (d / f"{parent}.json").write_text(json.dumps({"pid": parent, "sessionId": "pile", "cwd": str(run), "kind": "interactive",
                                                  "entrypoint": "sdk-cli", "name": "run-abc-1a"}))
    got = asyncio.run(sessions.read_local_agents(d))
    assert [a["sessionId"] for a in got] == ["real"]
    assert pilesum.under_root(str(run), root) and not pilesum.under_root(str(tmp_path), root)
    # the same rule for another Mac's records (its own temp folder)
    assert remote.summary_call("/var/folders/ab/T/ao-pile-summary/run-x") and not remote.summary_call("/Users/x/code/ao-pile-summary-notes")
    assert pilesum.SUMMARY_ROOT.name == remote.SUMMARY_DIR


# -- limits ---------------------------------------------------------------------------------------

def test_gate_caps_calls_per_window():
    now = [1000.0]
    g = Gate(cap=2, window=3600, clock=lambda: now[0])
    assert g.take() and g.take() and not g.take()
    now[0] += 3601
    assert g.take()


class FakeRunner:
    def __init__(self, answer=None, error=None, delay=0.0):
        self.calls, self.answer, self.error, self.delay = [], answer, error, delay

    async def __call__(self, prompt, system):
        self.calls.append((prompt, system))
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.error:
            return {"ok": False, "ms": 5, "error": self.error}
        return {"ok": True, "ms": 1234, "out": {"structured_output": self.answer or {"needs": "Should I deploy to greenmac too?", "changed": "The build passed and the logs are clean."},
                                                "usage": {"input_tokens": 900, "output_tokens": 60}, "modelUsage": {"claude-sonnet-9-9": {}}}}


def summarizer(tmp_path, runner, **kw):
    st = ReceiptStore(tmp_path / "r.json")
    return st, PileSummarizer(st, tmp_path, runner=runner, agent_name=lambda sid: "OperatorLab",
                              last_message=lambda sid: "Ship the fix.", debounce=0.05, **kw)


def test_one_call_per_pile_then_cached(tmp_path):
    runner = FakeRunner()
    st, ps = summarizer(tmp_path, runner)
    three(st)

    async def go():
        assert ps.state("s")["pile"]["state"] == "making"
        await ps.check("s")
        await ps.check("s")  # same pile: never twice
        return ps.state("s")["pile"]
    p = asyncio.run(go())
    assert len(runner.calls) == 1
    assert "Ship the fix." in runner.calls[0][0] and "OperatorLab" in runner.calls[0][1]
    assert p["state"] == "ready" and p["summary"]["text"] == "The build passed and the logs are clean. Should I deploy to greenmac too?"
    assert p["summary"]["spoken"] == p["summary"]["text"] and p["model"] == "claude-sonnet-9-9"
    assert [t["headline"] for t in p["turns"]] == ["The build passed.", "Should I deploy it to greenmac too?", "The logs are clean now."]
    log = [json.loads(x) for x in (tmp_path / "pile_summary_calls.jsonl").read_text().splitlines()]
    assert log[0]["kind"] == "summary-call" and log[0]["ms"] == 1234 and log[0]["tokens"]["in"] == 900
    assert log[0]["model"] == "claude-sonnet-9-9" and log[0]["cache_hit"] is False
    built = [x for x in log if x["kind"] == "summary-built"]
    assert built == [{**built[0], "words": 8, "sentences": 1, "trimmed": False, "question": True}]
    assert log[-1]["cache_hit"] is True
    # a fresh bridge (restart) reads the cache from disk: no new call
    runner2 = FakeRunner()
    st2 = ReceiptStore(tmp_path / "r.json")
    ps2 = PileSummarizer(st2, tmp_path, runner=runner2, debounce=0.05)
    asyncio.run(ps2.check("s"))
    assert runner2.calls == [] and ps2.state("s")["pile"]["state"] == "ready"


def test_a_summary_cached_question_first_is_shown_in_the_one_order(tmp_path):
    runner = FakeRunner()
    st, ps = summarizer(tmp_path, runner)
    three(st)
    h = ps.pile("s")["hash"]
    ps.cache.put(h, {"text": "Should I deploy to greenmac too? The build passed.", "spoken": "The build passed. Should I deploy to greenmac too?",
                     "needs": "Should I deploy to greenmac too?", "changed": "The build passed.", "model": "m"})
    s = ps.state("s")["pile"]["summary"]
    assert s["text"] == s["spoken"] == "The build passed. Should I deploy to greenmac too?"
    assert runner.calls == []


def test_a_changed_pile_is_summarized_again(tmp_path):
    runner = FakeRunner()
    st, ps = summarizer(tmp_path, runner)
    three(st)
    asyncio.run(ps.check("s"))
    reply(st, "s", "ext-d", ["Four."], t0=9)
    asyncio.run(ps.check("s"))
    assert len(runner.calls) == 2


def test_no_call_under_three_but_one_while_a_later_turn_runs(tmp_path):
    # Overhaul (Dec 6 evening, A15, design test 10): a busy session with three ended replies gets its
    # summary; before, a later turn still running held it back for good.
    runner = FakeRunner()
    st, ps = summarizer(tmp_path, runner)
    reply(st, "s", "ext-a", ["One."], t0=1)
    reply(st, "s", "ext-b", ["Two."], t0=2)
    asyncio.run(ps.check("s"))
    assert ps.state("s") == {"pile": None} and runner.calls == []
    reply(st, "s", "ext-c", ["Three."], t0=3)
    reply(st, "s", "ext-d", ["Still writing."], end=False, t0=4)
    asyncio.run(ps.check("s"))
    assert len(runner.calls) == 1 and "Still writing" not in runner.calls[0][0]


def test_fallback_on_failure_and_never_retried(tmp_path):
    runner = FakeRunner(error="slow")
    st, ps = summarizer(tmp_path, runner)
    three(st)
    asyncio.run(ps.check("s"))
    asyncio.run(ps.check("s"))
    p = ps.state("s")["pile"]
    assert len(runner.calls) == 1 and p["state"] == "fallback" and p["reason"] == "slow" and p["summary"] is None
    assert all(t["headline"] for t in p["turns"])
    log = [json.loads(x) for x in (tmp_path / "pile_summary_calls.jsonl").read_text().splitlines()]
    assert log[-1]["fallback"] == "slow"


def test_unusable_answer_falls_back(tmp_path):
    runner = FakeRunner(answer={"needs": "", "changed": ""})
    st, ps = summarizer(tmp_path, runner)
    three(st)
    asyncio.run(ps.check("s"))
    assert ps.state("s")["pile"]["reason"] == "no usable answer"


def test_cap_falls_back_without_a_call(tmp_path):
    runner = FakeRunner()
    st, ps = summarizer(tmp_path, runner, gate=Gate(cap=1))
    three(st, "a")
    three(st, "b")
    reply(st, "b", "ext-other", ["Another reply only in b."], t0=9)
    asyncio.run(ps.check("a"))
    asyncio.run(ps.check("b"))
    assert len(runner.calls) == 1
    assert ps.state("b")["pile"]["state"] == "fallback" and ps.state("b")["pile"]["reason"] == "cap"


def test_one_call_in_flight_per_session_and_debounce(tmp_path):
    runner = FakeRunner(delay=0.2)
    st, ps = summarizer(tmp_path, runner)
    three(st)

    async def go():
        t1 = asyncio.ensure_future(ps.check("s"))
        await asyncio.sleep(0.02)
        reply(st, "s", "ext-d", ["Four."], t0=9)  # the pile changes while the call runs
        await ps.check("s")  # in flight: only marked dirty
        assert len(runner.calls) == 1
        await t1
        await asyncio.sleep(0.4)  # the dirty session is looked at again after the debounce
        # sentences never start or restart the debounce (overhaul, A15); a turn end does, once
        for _ in range(5):
            ps("s", {"type": "sentence", "turn_id": "ext-e"})
            await asyncio.sleep(0.01)
        assert len(ps.timers) == 0
        ps("s", {"type": "turn_end", "turn_id": "ext-d"})
        ps("s", {"type": "turn_end", "turn_id": "ext-d"})
        assert len(ps.timers) == 1
        await asyncio.sleep(0.3)
    asyncio.run(go())
    assert len(runner.calls) == 2  # the first pile, then the changed one; the burst found it cached


def test_tap_ignores_other_events(tmp_path):
    st, ps = summarizer(tmp_path, FakeRunner())

    async def go():
        ps("s", {"type": "status"})
        ps("s", {"type": "turn_end", "turn_id": "x"})
        return set(ps.timers)
    assert asyncio.run(go()) == {"s"}


def test_heard_marks_the_replies(tmp_path):
    st, ps = summarizer(tmp_path, FakeRunner())
    three(st)
    h = ps.state("s")["pile"]["hash"]
    assert ps.heard("s", "wrong")["ok"] is False
    assert ps.heard("s", h) == {"ok": True, "marked": 3}
    assert ps.state("s") == {"pile": None}


def test_pile_http(tmp_path, monkeypatch):
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    m = make_mgr(tmp_path, FakeTmux(tmp_path / "x.jsonl", lambda p: []))
    # The summaries are off by default since Dec 10, 2026 (test_reply_summaries_off_1210.py): on here.
    from pathlib import Path
    from app.settings import SettingsStore
    SettingsStore(Path(m.config_dir) / "settings.json").put("global", {"replySummaries": True}, "test")
    three(m.receipts, "relay-1")
    main.app.state.mgr = m
    try:
        with TestClient(main.app) as c:
            taps = [t for t in m.taps if getattr(t, "pile_tap", False)]
            assert len(taps) == 1
            taps[0].runner = FakeRunner()
            got = c.get("/api/sessions/relay-1/pile").json()["pile"]
            assert got["count"] == 3 and got["state"] == "making" and got["turns"][1]["needs"] is True
            asyncio.run(taps[0].check("relay-1"))
            got = c.get("/api/sessions/relay-1/pile").json()["pile"]
            assert got["state"] == "ready" and got["summary"]["spoken"]
            r = c.post("/api/sessions/relay-1/pile/heard", json={"hash": got["hash"]}).json()
            assert r == {"ok": True, "marked": 3}
            assert c.get("/api/sessions/relay-1/pile").json() == {"pile": None}
            assert c.get("/api/sessions/none/pile").json() == {"pile": None}
    finally:
        del main.app.state.mgr
