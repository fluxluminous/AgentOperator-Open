"""The ask ledger's front door (Job 2): ask_owner, owner_asks, owner_answered, the operator's
per-turn hook (fleet.py operator-next), the hard-block mirror and the status-notice filter.

Why (the owner, 2026-12-02): agents kept asking him things he had already answered or put off.
A question now goes in through ask_owner with what was checked, is refused when he already
answered it (with his words), and the operator raises only what owner_asks() lists. Every
test runs on temp files with fake wakes; nothing reaches a session, a phone or another Mac."""
import io
import json

import pytest

import fleet

T0 = 1_800_000_000.0
ASK = "Should I push the LED fix to main and deploy it tonight?"
ME = {"trust": "verified", "session_id": "s1", "name": "sketch2cnc", "machine": "redmac"}
OPERATOR = {"trust": "verified", "session_id": "OP", "name": "operator", "machine": "redmac"}


@pytest.fixture
def L(tmp_path, monkeypatch):
    """The operator host with temp state, a fake wake and a recorder for agent messages."""
    monkeypatch.setattr(fleet, "FLEET_DIR", tmp_path)
    monkeypatch.setattr(fleet, "INBOX_DIR", tmp_path / "inbox")
    monkeypatch.setattr(fleet, "MESSAGES_LOG", tmp_path / "messages.jsonl")
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "redmac",
                                                         "persona": "operator"})
    monkeypatch.setattr(fleet, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fleet, "_operator_sid", lambda: "OP")
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: True)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    monkeypatch.setenv("FLEET_CLARIFY_FILTER", "off")  # pass-1 behaviour; the filter: test_clarify_filter.py

    class O:
        pass
    o = O()
    o.tmp, o.wakes, o.told = tmp_path, [], []
    monkeypatch.setattr(fleet, "_auto_wake", lambda sid, reason="", driven="": (
        o.wakes.append(sid) or {"status": "woken"}))
    monkeypatch.setattr(fleet, "_asks_tell_agent", lambda sid, machine, text, wake: (
        o.told.append((sid, machine, text, wake))))
    monkeypatch.setattr(fleet, "_sender_is_operator",
                        lambda s, mode="local": (s or {}).get("session_id") == "OP")

    def inbox():
        p = tmp_path / "inbox" / "OP.jsonl"
        return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []
    o.inbox = inbox
    o.ledger = lambda: json.loads((tmp_path / "asks.json").read_text())["asks"]
    o.log = lambda: [json.loads(x) for x in (tmp_path / "asks.jsonl").read_text().splitlines()]

    def ask(text=ASK, checked=("memory", "OPEN_LOOPS.md L-7"), who=ME, now=T0, **kw):
        return fleet._ask_owner_local(dict(who), text, list(checked), now=now, **kw)
    o.ask = ask

    def answer(rid, words, state="answered", until="", now=T0 + 300, grade="confirmed"):
        return fleet._owner_answered_local(dict(OPERATOR), rid, words, state, until, now=now,
                                           check={"status": grade})
    o.answer = answer
    return o


# ---------------------------------------------------------------- ask_owner

def test_an_ask_needs_what_was_checked(L):
    out = L.ask(checked=())
    assert out["ok"] is False and out["refused"] == "not_checked"
    assert "OPEN_LOOPS.md" in out["why"] and L.inbox() == []
    assert L.ask(checked=["none"])["refused"] == "not_checked"
    assert L.ask(text="  ")["refused"] == "empty"
    assert L.ask(text="x " * 200)["refused"] == "too_long"
    out = L.ask(who={"trust": "unverified", "claimed": "sketch2cnc"})
    assert out["refused"] == "no_session"


def test_an_accepted_ask_is_recorded_checked_and_delivered_to_the_operator(L):
    out = L.ask(loop_id="L-7")
    assert out["ok"] and out["recorded"] and out["delivered"] and out["id"] == "A-1"
    rec = L.ledger()["A-1"]
    assert rec["source"] == "ask_owner" and rec["verified_at"] == T0 and rec["persona"] is True
    assert rec["checked"] == ["memory", "OPEN_LOOPS.md L-7"] and rec["loop_id"] == "L-7"
    row = L.inbox()[0]
    assert row["ask_ids"] == ["A-1"] and row["priority"] == 1
    assert row["text"].startswith("[ask for the owner] A-1 from sketch2cnc on redmac: '" + ASK)
    assert "checked: memory; OPEN_LOOPS.md L-7" in row["text"] and "Loop L-7" in row["text"]
    assert L.wakes == ["OP"] and "—" not in row["text"]


def test_an_open_fresh_ask_is_not_asked_twice_a_stale_one_is_checked_again(L):
    L.ask()
    out = L.ask(text="Push the LED fix to main and deploy it tonight?", now=T0 + 600)
    assert out["refused"] == "open" and out["id"] == "A-1" and "10 minutes ago" in out["why"]
    assert len(L.inbox()) == 1
    out = L.ask(now=T0 + 31 * 60)  # past fresh_min: this call verifies it again
    assert out["ok"] and out["id"] == "A-1" and "now checked" in out["note"]
    assert L.ledger()["A-1"]["verified_at"] == T0 + 31 * 60 and len(L.inbox()) == 2


def test_an_ask_detected_in_a_reply_is_registered_by_ask_owner(L):
    def put(d):
        d["asks"]["A-1"] = fleet._asks_mod().new_record("A-1", "s1", ASK, T0 - 60,
                                                        agent="sketch2cnc", machine="redmac")
    fleet._asks_edit(put)
    out = L.ask()
    assert out["ok"] and out["id"] == "A-1"
    rec = L.ledger()["A-1"]
    assert rec["registered"] == "ask_owner" and rec["checked"] and rec["verified_at"] == T0


def _answered_by_prompt(L, words="yes push it and deploy"):
    def put(d):
        d["asks"]["A-1"] = fleet._asks_mod().new_record(
            "A-1", "s1", ASK, T0 - 600, agent="sketch2cnc", machine="redmac",
            state="answered", answer={"words": words, "at": T0 - 300, "by": "prompt",
                                      "where": "sketch2cnc"})
        d["next"] = 2
    fleet._asks_edit(put)


def test_a_repeat_of_an_answered_ask_is_refused_with_his_words(L):
    _answered_by_prompt(L)
    out = L.ask(text="Push the LED fix to main and deploy it tonight?")
    assert out["ok"] is False and out["refused"] == "answered"
    assert out["earlier"]["his_words"] == "yes push it and deploy" and out["earlier"]["at"]
    assert "'yes push it and deploy'" in out["why"] and "reason" in out["why"]
    assert L.inbox() == [] and any(r["event"] == "refused" for r in L.log())
    out = L.ask(reason="the fix changed since; it now touches the power board")
    assert out["ok"] and out["reopened_from"] == "A-1" and len(L.inbox()) == 1


def test_an_answer_the_operator_recorded_is_not_reopened_by_a_reason(L):
    L.ask()
    assert L.answer("A-1", "no, wait until the board is tested")["hard"] is True
    out = L.ask(reason="it changed", now=T0 + 3600)
    assert out["refused"] == "answered" and "does not reopen it" in out["why"]
    assert out["earlier"]["recorded"] == "from his own words"


def test_a_deferred_or_someday_ask_is_refused_with_until_when(L):
    L.ask()
    L.answer("A-1", "not tonight, do it saturday", state="deferred", until="saturday")
    out = L.ask(now=T0 + 3600)
    assert out["refused"] == "deferred" and out["earlier"]["until"]
    other = "Should I order the walnut frame for the gallery piece now?"
    L.ask(text=other, now=T0 + 3700)
    L.answer("A-2", "someday, no rush on the frame", state="someday", now=T0 + 3800)
    assert L.ask(text=other, now=T0 + 4000)["refused"] == "someday"


def test_priority_3_is_never_refused(L):
    _answered_by_prompt(L)
    out = L.ask(priority=3)
    assert out["ok"] and "priority 3" in out["similar"]
    assert L.inbox()[-1]["priority"] == 3
    out = L.ask(text="The board is smoking, cut power now?", checked=(), priority=3)
    assert out["ok"] and out["recorded"]


def test_log_mode_records_and_delivers_and_says_what_it_would_refuse(L, monkeypatch):
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"asks": {"mode": "log"}})
    _answered_by_prompt(L)
    out = L.ask()
    assert out["ok"] and out["recorded"] and out["would_refuse"].startswith("answered: repeats A-1")
    assert "log mode" in out["note"] and len(L.inbox()) == 1
    out = L.ask(now=T0 + 60)
    assert out["ok"] and out["would_refuse"].startswith("open: repeats")
    assert any(r["event"] == "would_refuse" for r in L.log())


def test_off_mode_only_delivers(L, monkeypatch):
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"asks": {"mode": "off"}})
    out = L.ask()
    assert out["ok"] and out["recorded"] is False and len(L.inbox()) == 1
    assert not (L.tmp / "asks.json").exists()


def test_a_broken_ledger_fails_open(L):
    (L.tmp / "asks.json").write_text("{not json")
    out = L.ask()
    assert out["ok"] and out["recorded"] is False and out["delivered"]
    assert ASK in L.inbox()[0]["text"] and "ask_ids" not in L.inbox()[0]
    assert (L.tmp / "asks.json").read_text() == "{not json"  # never overwritten


def test_another_mac_carries_the_ask_to_the_operator_host(L, monkeypatch):
    monkeypatch.setattr(fleet, "_is_operator_host", lambda: False)
    monkeypatch.setattr(fleet, "_operator_cfg", lambda: {"machine": "bluemac"})
    monkeypatch.setattr(fleet, "_hosts", lambda: {"bluemac": {"ssh": "casey@bluemac"}})
    calls = []
    monkeypatch.setattr(fleet, "_remote", lambda entry, args, timeout=30, cached=True: (
        calls.append(args) or {"ok": True, "id": "A-7", "recorded": True}))
    out = fleet._ask_owner(dict(ME), ASK, "memory; logs", "L-7", "", 1)
    assert out["id"] == "A-7"
    args = calls[0]
    assert args[:3] == ["ask", "add", ASK] and json.loads(args[args.index("--checked") + 1]) == [
        "memory", "logs"]
    assert json.loads(args[args.index("--from-json") + 1])["session_id"] == "s1"
    assert args[args.index("--loop") + 1] == "L-7"
    assert fleet._ask_owner(dict(ME), ASK, "", "", "", 1)["refused"] == "not_checked"
    assert len(calls) == 1  # refused here, before any ssh
    monkeypatch.setattr(fleet, "_remote", lambda *a, **k: {"error": "ssh timeout"})
    out = fleet._ask_owner(dict(ME), ASK, "memory", "", "", 1)
    assert out["ok"] is False and "could not be reached" in out["why"]


def test_cli_ask_add_on_the_operator_host_takes_the_carried_sender(L, monkeypatch, capsys):
    carried = {"trust": "remote", "session_id": "r9", "name": "2DBot", "machine": "bluemac",
               "from_host": "bluemac"}
    monkeypatch.setattr(fleet, "_arriving_sender", lambda label, c: dict(carried))
    fleet.cmd_ask(["add", ASK, "--checked", '["memory", "OPEN_LOOPS.md"]', "--loop", "L-2",
                   "--from-json", "{}"])
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] and out["id"] == "A-1"
    rec = L.ledger()["A-1"]
    assert rec["sid"] == "r9" and rec["agent"] == "2DBot" and rec["machine"] == "bluemac"
    assert rec["checked"] == ["memory", "OPEN_LOOPS.md"] and rec["loop_id"] == "L-2"


# ---------------------------------------------------------------- owner_answered

def test_owner_answered_is_the_operators_alone(L):
    L.ask()
    out = fleet._owner_answered_local(dict(ME), "A-1", "yes go ahead", check={"status": "confirmed"})
    assert out["refused"] == "not_operator" and L.ledger()["A-1"]["state"] == "open"
    assert L.answer("A-99", "yes")["refused"] == "unknown_id"
    assert L.answer("A-1", "yes", state="maybe")["refused"] == "bad_state"
    assert L.answer("A-1", "  ")["refused"] == "no_words"


def test_owner_answered_keeps_his_words_and_tells_the_agent(L):
    L.ask()
    out = L.answer("a-1", "yes, push it after the tests pass")
    assert out["ok"] and out["hard"] and out["id"] == "A-1"
    rec = L.ledger()["A-1"]
    assert rec["state"] == "answered" and rec["answer"]["by"] == "voice"
    assert rec["answer"]["words"] == "yes, push it after the tests pass"
    sid, machine, text, wake = L.told[-1]
    assert sid == "s1" and machine == "redmac" and wake is True
    assert "'yes, push it after the tests pass'" in text and "A-1" in text
    assert "his own words" in text and "—" not in text


def test_words_not_found_in_his_turns_make_a_soft_answer(L):
    L.ask()
    out = L.answer("A-1", "he said yes", grade="not_found")
    assert out["ok"] and out["hard"] is False and "soft" in out["note"]
    assert L.ledger()["A-1"]["answer"]["by"] == "relay"
    assert L.ask(reason="the fix changed", now=T0 + 3600)["ok"]  # soft: a reason reopens it


def test_owner_answered_deferral_with_a_date_or_a_condition(L):
    L.ask()
    out = L.answer("A-1", "after the board arrives", state="deferred",
                   until="after the board arrives")
    rec = L.ledger()["A-1"]
    assert out["until"] == "after the board arrives" and rec["deferred_until"] is None
    assert rec["deferral"]["condition"] == "after the board arrives"
    assert "until after the board arrives" in L.told[-1][2] and L.told[-1][3] is False
    out = L.answer("A-1", "do it on 2027-02-05", state="deferred", until="2027-02-05")
    rec = L.ledger()["A-1"]
    assert rec["deferred_until"] > T0 and "condition" not in rec["deferral"]
    # the fleet clock (Dec 8): a past date or unclear time words are refused, never guessed
    for bad in ("2027-01-05", "next friday"):
        out = L.answer("A-1", "whenever", state="deferred", until=bad)
        assert out["refused"] == "bad_until" and out["examples"]


def test_cli_ask_answered_records_through_the_same_path(L, monkeypatch, capsys):
    L.ask()
    monkeypatch.setattr(fleet, "_calling_sender", lambda claimed="": dict(OPERATOR))
    monkeypatch.setattr(fleet, "_owner_quote_check", lambda who, q, now=None: {"status": "confirmed"})
    fleet.cmd_ask(["answered", "A-1", "yes go ahead and push it", "--state", "answered"])
    out = json.loads(capsys.readouterr().out)
    assert out["ok"] and "_thread" not in out and L.ledger()["A-1"]["state"] == "answered"


# ---------------------------------------------------------------- owner_asks and the hook

def test_owner_asks_lists_only_checked_fresh_asks(L):
    L.ask()
    L.ask(text="Which walnut frame should I order for the gallery piece?",
          who=dict(ME, session_id="s2", name="ArtBot"), now=T0 + 60)
    L.answer("A-2", "the dark one", now=T0 + 120)
    out = fleet._owner_asks_local(now=T0 + 600)
    assert [r["id"] for r in out["asks"]] == ["A-1"] and out["next"]["agent"] == "sketch2cnc"
    assert out["asks"][0]["checked"] == ["memory", "OPEN_LOOPS.md L-7"]
    assert out["counts"]["answered_today"] == 1
    later = fleet._owner_asks_local(now=T0 + 31 * 60)
    assert later["asks"] == [] and later["counts"]["stale"] == 1 and "do not raise" in later["note"]


def _hook(capsys, prompt="what's next?"):
    import sys
    old = sys.stdin
    sys.stdin = io.StringIO(json.dumps({"hook_event_name": "UserPromptSubmit", "prompt": prompt}))
    try:
        fleet.cmd_operator_next([])
    finally:
        sys.stdin = old
    return capsys.readouterr().out


def test_operator_next_prints_nothing_when_nothing_waits(L, capsys, monkeypatch):
    monkeypatch.setattr(fleet.time, "time", lambda: T0 + 60)
    assert _hook(capsys) == ""  # no ledger at all
    L.ask(checked=())  # refused: never recorded
    assert _hook(capsys) == ""
    L.ask()
    out = json.loads(_hook(capsys))["hookSpecificOutput"]
    assert out["hookEventName"] == "UserPromptSubmit"
    # Since Dec 17 (L-299) the line names who waits, never the question to carry to him.
    assert out["additionalContext"].startswith("[operator queue] 1 ask waits on the owner, from sketch2cnc.")
    assert ASK not in out["additionalContext"]
    assert _hook(capsys, "[fleet inbox] 2 unread") == ""  # a fleet-started turn
    monkeypatch.setattr(fleet.time, "time", lambda: T0 + 31 * 60)
    assert _hook(capsys) == ""  # stale: nothing pushed at him
    (L.tmp / "asks.json").write_text("{broken")
    monkeypatch.setattr(fleet.time, "time", lambda: T0 + 60)
    assert _hook(capsys) == ""  # any error prints nothing


def test_operator_next_runs_isolated_as_the_hook_line_does():
    """The operator's hook runs `python3 -I .../fleet.py operator-next`: it must import and
    exit quietly (no ledger in the test HOME: nothing printed, exit 0)."""
    import subprocess
    import sys
    from pathlib import Path
    script = Path(fleet.__file__).resolve()
    r = subprocess.run([sys.executable, "-I", str(script), "operator-next"],
                       input='{"prompt": "what next?"}', capture_output=True, text=True,
                       timeout=60)
    assert r.returncode == 0 and r.stdout == ""


# ---------------------------------------------------------------- the heartbeat parts

def _v(name="sketch2cnc", **kw):
    return dict({"name": name, "machine": "redmac", "state": "idle", "summary": "", "hint": "",
                 "since": T0 - 600, "waiting_on_owner": False, "ask": "", "waiting_since": None,
                 "last_human_ts": None, "persona": True}, **kw)


def test_a_status_notice_is_never_recorded_as_an_ask(L):
    """Live 2026-12-02: the auth_success Notification left a session needs_attention with
    "Claude Code login successful" as its summary, and the ledger recorded it as A-4."""
    view = {"s1": _v(state="needs_attention", summary="Claude Code login successful")}
    assert fleet._asks_pass(view, set(), now=T0) == {}
    assert not (L.tmp / "asks.json").exists() or L.ledger() == {}
    # Dec 7: only a sentence that asks him (ends in "?") is a detected ask; a permission notice
    # is not (the app's permission card carries it), a real question is
    view = {"s1": _v(state="needs_attention", summary="Claude needs your permission to use Bash")}
    assert fleet._asks_pass(view, set(), now=T0) == {}
    view = {"s1": _v(state="needs_attention", summary="May I run the deploy script now?")}
    assert fleet._asks_pass(view, set(), now=T0)["s1"]["id"] == "A-1"


def test_a_detected_statement_is_never_recorded_and_an_old_one_is_withdrawn(L):
    """A statement like "Five drafts are open, and the team covers them in Thursday's
    session." was recorded as A-157 and became an Unanswered loop read to him."""
    said = "Five drafts are open, and the team covers them in Thursday's session."
    view = {"s1": _v(waiting_on_owner=True, ask=said, waiting_since=T0 - 600)}
    assert fleet._asks_pass(view, set(), now=T0) == {}
    asked = "Five drafts are open: shall the team cover them in Thursday's session?"
    view = {"s1": _v(waiting_on_owner=True, ask=asked, waiting_since=T0 - 600)}
    assert fleet._asks_pass(view, set(), now=T0)["s1"]["id"] == "A-1"  # the same, asked: an ask

    def put(d):
        d["asks"]["A-157"] = fleet._asks_mod().new_record(
            "A-157", "s2", said, T0 - 600, agent="CoinBot", machine="redmac")
    fleet._asks_edit(put)
    fleet._asks_pass({}, set(), now=T0)
    rec = L.ledger()["A-157"]
    assert rec["state"] == "withdrawn" and "not a question to the owner" in rec["why"]


def test_a_status_notice_already_recorded_is_withdrawn(L):
    def put(d):
        d["asks"]["A-4"] = fleet._asks_mod().new_record(
            "A-4", "s1", "Claude Code login successful", T0 - 600, agent="sketch2cnc",
            machine="redmac", kind="approval")
    fleet._asks_edit(put)
    fleet._asks_pass({}, set(), now=T0)
    rec = L.ledger()["A-4"]
    assert rec["state"] == "withdrawn" and "status notice" in rec["why"]


def test_an_open_hard_block_leads_owner_asks_until_it_clears(L):
    L.ask()
    hb = {"ask": "Join the test board to the shop Wi-Fi", "since_ts": T0 - 120,
          "what_unblocks": "the board online"}
    fleet._asks_pass({"s9": _v("2DBot", hard_block=hb)}, set(), now=T0 + 60)
    rows = fleet._owner_asks_local(now=T0 + 120)["asks"]
    assert [r["id"] for r in rows] == ["A-2", "A-1"] and rows[0]["hard_block"]
    fleet._asks_pass({"s9": _v("2DBot", hard_block=hb)}, set(), now=T0 + 3000)
    assert len(L.ledger()) == 2 and L.ledger()["A-2"]["verified_at"] == T0 + 3000
    fleet._asks_pass({"s9": _v("2DBot")}, set(), now=T0 + 3100)
    assert L.ledger()["A-2"]["state"] == "withdrawn"


def test_a_hard_block_answered_by_his_prompt_closes_with_his_words(L):
    hb = {"ask": "Join the test board to the shop Wi-Fi", "since_ts": T0 - 120}
    fleet._asks_pass({"s9": _v("2DBot", hard_block=hb)}, set(), now=T0)
    fleet._asks_pass({"s9": _v("2DBot", last_human_ts=T0 + 30,
                               owner_said={"ts": T0 + 30, "text": "done, it is on the Wi-Fi"})},
                     set(), now=T0 + 60)
    rec = L.ledger()["A-1"]
    assert rec["state"] == "answered" and rec["answer"]["words"] == "done, it is on the Wi-Fi"


def test_the_mcp_tools_exist_with_their_parameters():
    pytest.importorskip("mcp")
    import asyncio
    tools = {t.name: t for t in asyncio.run(fleet.build_mcp().list_tools())}
    assert set(tools["ask_owner"].inputSchema["properties"]) >= {"ask", "checked", "loop_id",
                                                                   "reason"}
    assert set(tools["ask_owner"].inputSchema["required"]) == {"ask", "checked"}
    said = " ".join(tools["ask_owner"].description.split())
    assert "Use it instead of writing the question in a message to the operator" in said
    assert set(tools["owner_answered"].inputSchema["properties"]) == {"ask_id", "words", "state",
                                                                        "until"}
    assert "owner_asks" in tools and "ask_owner" in tools["message_session"].description



# ---------------------------------------------------------------- unanswered asks become loops (A19)

AGENT_LOOPS = "# Open loops: sketch2cnc\nReviewed: 2026-12-05\n\n## Open\n\n## Closed\n"


def _agent_folder(L, monkeypatch, text=AGENT_LOOPS):
    folder = L.tmp / "sketch2cnc"
    folder.mkdir()
    (folder / "OPEN_LOOPS.md").write_text(text)
    monkeypatch.setattr(fleet, "_personas", lambda: {"sketch2cnc": {"name": "sketch2cnc", "cwd": str(folder)}})
    monkeypatch.setattr(fleet, "_owner_name", lambda: "Casey")
    monkeypatch.setattr(fleet, "LOOP_NOTE_LOCKS", L.tmp / "locks")
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"asks": {"auto_loops": "on"}})  # off by default
    return folder


def test_an_ask_he_never_answers_becomes_a_loop_in_its_agents_file(L, monkeypatch):
    folder = _agent_folder(L, monkeypatch)
    assert L.ask()["id"] == "A-1"  # ask_owner with no loop id
    fleet._asks_pass({}, set(), now=T0 + 60 * 60)
    assert "L-1" not in (folder / "OPEN_LOOPS.md").read_text()  # an hour: not yet
    fleet._asks_pass({}, set(), now=T0 + 121 * 60)
    text = (folder / "OPEN_LOOPS.md").read_text()
    lp = fleet._loops_mod().parse(text, owner="Casey")["loops"][0]
    assert lp["id"] == "L-1" and lp["question"] == ASK and lp["waits_on"]["kind"] == "owner"
    assert lp["section"] == "Open" and lp["closes_when"] == "he answers it (fleet ask A-1)"
    rec = L.ledger()["A-1"]
    assert rec["loop_id"] == "L-1" and rec["auto_loop"]["loop"] == "L-1"
    assert any(r["event"] == "auto_loop" and r["loop"] == "L-1" for r in L.log())
    (sid, machine, text_told, wake) = L.told[-1]
    assert sid == "s1" and not wake and "added it to your OPEN_LOOPS.md as L-1" in text_told
    fleet._asks_pass({}, set(), now=T0 + 200 * 60)  # once only
    assert (folder / "OPEN_LOOPS.md").read_text() == text


def test_an_open_loop_already_holding_the_question_is_linked_not_duplicated(L, monkeypatch):
    held = AGENT_LOOPS.replace("## Open\n", "## Open\n\n### L-7 Boards\n- Waits on: Casey\n"
                                            f"- Question: {ASK}\n- Status: open\n")
    folder = _agent_folder(L, monkeypatch, held)
    L.ask()
    fleet._asks_pass({}, set(), now=T0 + 121 * 60)
    assert (folder / "OPEN_LOOPS.md").read_text() == held
    assert L.ledger()["A-1"]["loop_id"] == "L-7" and "Your open loop L-7 holds it" in L.told[-1][2]


def test_by_default_nothing_is_written_or_told(L, monkeypatch):
    """Merge safety review, 2026-12-06: with no auto_loops setting the fleet neither writes a
    loop into the agent's file nor tells the agent."""
    folder = _agent_folder(L, monkeypatch)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {})
    monkeypatch.setenv("FLEET_CLARIFY_FILTER", "off")  # pass-1 behaviour; the filter: test_clarify_filter.py
    L.ask()
    told = len(L.told)
    fleet._asks_pass({}, set(), now=T0 + 121 * 60)
    assert (folder / "OPEN_LOOPS.md").read_text() == AGENT_LOOPS and len(L.told) == told
    assert not any(r["event"] in ("auto_loop", "would_add_loop") for r in L.log())


def test_log_mode_writes_nothing(L, monkeypatch):
    folder = _agent_folder(L, monkeypatch)
    monkeypatch.setattr(fleet, "_fleet_config", lambda: {"asks": {"auto_loops": "log"}})
    L.ask()
    fleet._asks_pass({}, set(), now=T0 + 121 * 60)
    assert (folder / "OPEN_LOOPS.md").read_text() == AGENT_LOOPS
    assert any(r["event"] == "would_add_loop" for r in L.log())
