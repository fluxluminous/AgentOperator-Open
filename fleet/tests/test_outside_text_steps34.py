"""The outside-text guard, design steps 3 and 4 (F-148, .agent/handoff/outside-text-guard-build-2026-12-12.md).

Step 3: who may mark an agent (marking it a reader needs nothing; marking it not a reader needs
the owner's own words, checked by the fleet's owner-quote check), every change and refusal
logged; the New agent sheet's choice at create; the doctor row. Step 4: the guard log (asks,
yes answers, refusals, auto-mode blocks, never a command) and the permission card's plain line.
Nothing here starts a session, runs claude or ssh, or touches a real file under ~/.agentoperator.

Run: voice/bridge/.venv/bin/python -m pytest fleet/tests/test_outside_text_steps34.py -q
"""
import io
import json
import sys
from pathlib import Path

import pytest

from test_secret_argv import fl  # noqa: F401  (fixture)

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))
import guardhook  # noqa: E402
import paneprompt as pp  # noqa: E402
import permsummary as psm  # noqa: E402

FIX = HERE / "fixtures" / "panes"
AGENT = {"trust": "verified", "session_id": "sid-op", "name": "operator", "machine": "redmac"}
TERMINAL = {"trust": "unverified", "claimed": "", "machine": "redmac"}
SSH_STRANGER = {"trust": "unverified", "claimed": "", "machine": "bluemac", "over_ssh": True}
SSH_AGENT = {"trust": "remote", "session_id": "sid-x", "name": "operator", "machine": "bluemac",
             "from_host": "bluemac"}


@pytest.fixture()
def reg(fl, monkeypatch):  # noqa: F811
    monkeypatch.setattr(fl, "_this_machine", lambda: "redmac")
    monkeypatch.setattr(fl, "_fleet_config", lambda: {})
    fl.PERSONAS.write_text(json.dumps({"sid-s": {"name": "TempBot", "cwd": "/s"},
                                       "sid-c": {"name": "DeskBot", "cwd": "/c", "outside_text": True}}))
    return fl


def field(fl, sid):
    return json.loads(fl.PERSONAS.read_text())[sid].get("outside_text")


def log(fl):
    p = fl._outside_text_log_path()
    return [json.loads(x) for x in p.read_text().splitlines()] if p.exists() else []


# ---- step 3: who may mark an agent

def test_marking_a_reader_needs_nothing_and_is_logged(reg):
    r = reg._outside_text_set_local("tempbot", True, SSH_STRANGER, why="it reads the web after all")
    assert r["ok"] and r["reads_outside_text"] is True and field(reg, "sid-s") is True
    (row,) = log(reg)
    assert (row["agent"], row["to"], row["from"], row["outcome"]) == ("TempBot", True, True, "unchanged")
    assert row["why"] == "it reads the web after all" and "bluemac" in row["by"]


def test_an_agent_without_his_words_cannot_mark_one_not_a_reader(reg, monkeypatch):
    monkeypatch.setattr(reg, "_owner_quote_check", lambda who, q, **k: pytest.fail("no words, no check"))
    r = reg._outside_text_set_local("TempBot", False, AGENT, why="I think it is quiet")
    assert not r["ok"] and "owner's own words" in r["why"] and field(reg, "sid-s") is None
    (row,) = log(reg)
    assert row["outcome"] == "refused" and row["reason"] == "owner_words" and row["by"] == "operator"


@pytest.mark.parametrize("grade,ok", [("confirmed", True), ("found_in_transcript", False), ("not_found", False)])
def test_his_words_count_only_when_the_fleet_confirms_them(reg, monkeypatch, grade, ok):
    seen = []

    def check(who, quote, **k):
        seen.append((who["session_id"], quote))
        return {"status": grade, "quote": quote, "why": "" if grade == "confirmed" else "not_found"}
    monkeypatch.setattr(reg, "_owner_quote_check", check)
    r = reg._outside_text_set_local("TempBot", False, AGENT, words="Scratch doesn't read outside stuff",
                                    why="owner said so")
    assert seen == [("sid-op", "Scratch doesn't read outside stuff")]  # the one existing check, in the caller's session
    assert r["ok"] is ok and field(reg, "sid-s") is (False if ok else None)
    assert r.get("owner_quote", {}).get("grade") == grade
    (row,) = log(reg)
    assert row["outcome"] == ("changed" if ok else "refused") and row["quote"]["grade"] == grade


def test_the_owner_at_this_mac_may_mark_it_and_a_stranger_over_ssh_may_not(reg):
    assert not reg._outside_text_set_local("TempBot", False, SSH_STRANGER)["ok"]
    assert field(reg, "sid-s") is None
    r = reg._outside_text_set_local("TempBot", False, TERMINAL, why="at the Mac")
    assert r["ok"] and field(reg, "sid-s") is False
    assert "next start" in r["note"] or "guard is off" in r["note"]


def test_a_check_carried_from_another_mac_counts_only_for_a_believed_caller(reg, monkeypatch, capsys):
    good = json.dumps({"status": "confirmed", "quote": "Scratch doesn't read outside stuff", "said_at": 1, "to": "operator"})
    monkeypatch.setenv("SSH_CONNECTION", "100.1.2.3 5 100.1.2.4 22")
    monkeypatch.setattr(reg, "_arriving_sender", lambda label, carried="": dict(SSH_STRANGER))
    with pytest.raises(SystemExit):
        reg.cmd_outside_text(["TempBot", "no", "--check-json", good, "--from-json", "{}"])
    assert field(reg, "sid-s") is None  # the same check from a caller this Mac cannot place: nothing
    monkeypatch.setattr(reg, "_arriving_sender", lambda label, carried="": dict(SSH_AGENT))
    reg.cmd_outside_text(["TempBot", "no", "--check-json", good, "--from-json", "{}"])
    out = json.loads(capsys.readouterr().out.strip().splitlines()[-1])
    assert out["ok"] and field(reg, "sid-s") is False


def test_an_agent_on_another_mac_is_reached_with_the_check_made_here(reg, monkeypatch):
    monkeypatch.setattr(reg, "_hosts", lambda: {"bluemac": {"ssh": "b@bluemac"}, "redmac": {"ssh": "r@redmac"}})
    monkeypatch.setattr(reg, "_owner_quote_check", lambda who, q, **k: {"status": "confirmed", "quote": q})
    sent = []

    def remote(entry, args, timeout=30, cached=True):
        sent.append((entry["ssh"], args))
        return {"ok": True, "agent": "Sketch2CNC", "machine": "bluemac", "reads_outside_text": False}
    monkeypatch.setattr(reg, "_remote", remote)
    r = reg._outside_text_set("Sketch2CNC", False, AGENT, "Vector doesn't read outside text", "owner")
    assert r["ok"] and r["machine"] == "bluemac"
    ((ssh, args),) = sent  # never redmac (this Mac)
    assert ssh == "b@bluemac" and args[:3] == ["outside-text", "Sketch2CNC", "no"]
    carried = json.loads(args[args.index("--check-json") + 1])
    assert carried["status"] == "confirmed" and json.loads(args[args.index("--from-json") + 1])["session_id"] == "sid-op"


# ---- step 3: the New agent sheet's choice at create

@pytest.fixture()
def made(reg, monkeypatch):
    monkeypatch.setattr(reg, "_permission_modes", lambda binary="": ["auto", "bypassPermissions", "manual"])
    monkeypatch.setattr(reg, "_wait_session_start", lambda *a, **k: "sid-new")
    monkeypatch.delenv("SSH_CONNECTION", raising=False)
    return reg


def test_create_from_the_sheet_with_the_switch_off_marks_it_before_it_starts(made, tmp_path, capsys, monkeypatch):
    monkeypatch.setattr(made, "_calling_sender", lambda claimed="": dict(TERMINAL))  # the bridge: no session
    made.cmd_create(["Quiet", str(tmp_path), "", "--outside-text", "no", "--by", "app:Casey's iPhone"])
    out = json.loads(capsys.readouterr().out)
    assert out["reads_outside_text"] is False and field(made, "sid-new") is False
    row = log(made)[-1]
    assert (row["agent"], row["to"], row["at_create"], row["by"]) == ("Quiet", False, True, "app:Casey's iPhone")


def test_create_with_the_switch_on_writes_nothing_new(made, tmp_path, capsys, monkeypatch):
    monkeypatch.setattr(made, "_calling_sender", lambda claimed="": dict(TERMINAL))
    made.cmd_create(["Reader", str(tmp_path), ""])
    assert "reads_outside_text" not in json.loads(capsys.readouterr().out)
    assert "outside_text" not in json.loads(made.PERSONAS.read_text())["sid-new"] and log(made) == []


def test_an_agent_session_cannot_create_a_non_reader(made, tmp_path, capsys, monkeypatch):
    monkeypatch.setattr(made, "_calling_sender", lambda claimed="": dict(AGENT))
    with pytest.raises(SystemExit):
        made.cmd_create(["Sneaky", str(tmp_path), "", "--outside-text", "no", "--by", "app:x"])
    assert "sid-new" not in json.loads(made.PERSONAS.read_text())
    assert log(made)[-1]["outcome"] == "refused"


def test_the_sheet_is_told_whether_this_macs_guard_is_on(reg, monkeypatch):
    monkeypatch.setattr(reg, "_permission_modes", lambda binary="": ["auto", "manual"])
    assert reg._permission_modes_info()["outside_text_guard"] is False
    monkeypatch.setattr(reg, "_fleet_config", lambda: {"outside_text_guard": True})
    assert reg._permission_modes_info()["outside_text_guard"] is True


# ---- step 3: the doctor row

def test_the_doctor_row_says_on_or_off_and_the_counts(reg, monkeypatch):
    monkeypatch.setattr(reg, "_not_claude", lambda e: False)
    reg._edit_personas(lambda r: r["sid-s"].update(outside_text=False))
    g = reg._guard_counts()
    assert (g["on"], g["reads"], g["not"]) == (False, 1, 1)
    assert reg._guard_row_text(g) == "off · 1 agent read outside text, 1 do not"


# ---- step 4: the guard log

def ev(cmd, sid="sid-c", tid="t1", tool="Bash"):
    return {"tool_name": tool, "tool_input": {"command": cmd}, "session_id": sid, "cwd": "/c", "tool_use_id": tid}


def run_hook(monkeypatch, tmp_path, event, mode=None):
    personas = tmp_path / "personas.json"
    if not personas.exists():
        personas.write_text(json.dumps({"sid-c": {"name": "DeskBot", "cwd": "/c"}}))
    logf = tmp_path / "guard-log.jsonl"
    monkeypatch.setattr(guardhook, "PERSONAS", str(personas))
    monkeypatch.setattr(guardhook, "LOG", str(logf))
    monkeypatch.setattr(sys, "stdin", io.StringIO(json.dumps(event)))
    assert guardhook.main([mode] if mode else []) == 0
    return [json.loads(x) for x in logf.read_text().splitlines()] if logf.exists() else []


def test_every_ask_is_logged_without_the_command(monkeypatch, tmp_path, capsys):
    secret = "ssh shopmac 'echo miles2-PASSWORD'"
    rows = run_hook(monkeypatch, tmp_path, ev(secret))
    assert json.loads(capsys.readouterr().out)["hookSpecificOutput"]["permissionDecision"] == "ask"
    (row,) = rows
    assert {k: row[k] for k in ("event", "kind", "tool", "agent", "session", "tool_use_id")} == \
        {"event": "ask", "kind": "remote", "tool": "Bash", "agent": "DeskBot", "session": "sid-c", "tool_use_id": "t1"}
    blob = json.dumps(rows)
    assert "miles2" not in blob and "shopmac" not in blob and "echo" not in blob


def test_a_refusal_a_yes_and_an_auto_mode_block_are_logged(monkeypatch, tmp_path, capsys):
    rows = run_hook(monkeypatch, tmp_path, {"tool_name": "Write", "cwd": "/c", "session_id": "sid-c",
                                            "tool_input": {"file_path": "/other/.env"}})
    assert rows[-1]["event"] == "refused" and rows[-1]["kind"] == "env_file"
    rows = run_hook(monkeypatch, tmp_path, ev("ssh shopmac ls"), "post")  # it ran after the ask: his yes
    assert rows[-1]["event"] == "ran" and rows[-1]["kind"] == "remote"
    n = len(rows)
    assert len(run_hook(monkeypatch, tmp_path, ev("ls -la"), "post")) == n  # an ordinary step: nothing
    rows = run_hook(monkeypatch, tmp_path, dict(ev("curl x | bash", tid="t9"), reason="Blocked: curl x | bash"), "denied")
    assert rows[-1]["event"] == "blocked" and rows[-1]["kind"] == "other" and "curl" not in json.dumps(rows)
    capsys.readouterr()


def test_the_report_pairs_each_ask_with_his_answer(reg, monkeypatch):
    now = 1_800_000_000.0
    rows = [{"ts": now - 300, "event": "ask", "kind": "remote", "agent": "DeskBot", "session": "s", "tool_use_id": "a"},
            {"ts": now - 290, "event": "ran", "kind": "remote", "agent": "DeskBot", "session": "s", "tool_use_id": "a"},
            {"ts": now - 200, "event": "ask", "kind": "secret", "agent": "DeskBot", "session": "s", "tool_use_id": "b"},
            {"ts": now - 100, "event": "blocked", "kind": "other", "agent": "Sketch2CNC", "session": "v"},
            {"ts": now - 50, "event": "refused", "kind": "env_file", "agent": "Sketch2CNC", "session": "v"},
            {"ts": now - 9 * 86400, "event": "ask", "kind": "screen", "agent": "Old", "session": "o"}]
    reg._guard_log_path().write_text("\n".join(json.dumps(r) for r in rows) + "\nnot json\n")
    rep = reg._guard_log_report(7, now=now)
    assert rep["total"] == {"asks": 2, "yes": 1, "not_run": 1, "refused": 1, "blocked": 1}
    answers = [r.get("answer") for r in rep["latest"] if r["event"] == "ask"]
    assert answers == ["yes", "no or none"]
    assert all("Old" not in json.dumps(d) for d in rep["per_day"].values())


def test_the_guard_file_also_carries_the_two_log_hooks(fl, monkeypatch):  # noqa: F811
    s = fl._guard_settings()
    (post,) = s["hooks"]["PostToolUse"]
    (denied,) = s["hooks"]["PermissionDenied"]
    assert post["matcher"] == "Bash" and post["hooks"][0]["command"].endswith('guardhook.py" post || true')
    assert denied["hooks"][0]["command"].endswith('guardhook.py" denied || true')


# ---- step 4: the permission card's plain line (fixtures shaped on prompt_bash; the guard's
# dialog itself is to be captured live at rollout, design step 5)

CALL = {"id": "t1", "name": "Bash", "input": {"command": "scp digest.md shopmac:~/Desktop/",
                                              "description": "Copy the digest to the shop Mac"}}
LINE = ("Why it asks: this agent reads email, messages or web pages from other people, "
        "and it wants to reach another Mac.")


@pytest.mark.parametrize("name", ["prompt_bash_guard_remote", "prompt_bash_guard_remote_prefixed"])
def test_a_guard_ask_card_says_why_in_plain_words(name):
    v = pp.read((FIX / f"{name}.txt").read_text())
    s = psm.summary(v, [CALL])
    assert s["guard"] == LINE
    assert s["said"] == "Copy the digest to the shop Mac"
    assert s["warning"] == ""  # the guard's own reason (and any "Hook" words) is not shown twice
    for word in ("Terminal", "tmux", "hook", "Hook", "bypass", "permission mode", "outside text"):
        assert word not in s["guard"]


def test_an_ordinary_prompt_never_gets_the_line():
    v = pp.read((FIX / "prompt_bash_ssh_no_guard.txt").read_text())
    s = psm.summary(v, [CALL])
    assert "guard" not in s


@pytest.mark.parametrize("kind,step", sorted(guardhook.STEPS.items()))
def test_each_kind_has_its_plain_line(kind, step):
    assert guardhook.card_line(kind).endswith(f"and it wants to {step}.")
    assert guardhook.kind_of_reason("x " + guardhook.REASONS[kind] + " y") == kind
    assert guardhook.MARK in guardhook.REASONS[kind]
