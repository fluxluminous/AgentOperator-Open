"""Product code holds no personal name: every line that named the owner takes the name from
settings (fleet/ownername.py, the same reading as fleet.py _owner_name). On a Mac configured
with an owner name, each line is exactly what it was, with that name. These tests configure the
owner as "Casey" and compare against the old wording with that name (2026-12-12, mirror scrub).
"""
import importlib
import json

import pytest

import account
import apptools
import clearstart
import consult  # noqa: F401  (its texts are proven in test_consult.py)
import devchannels
import handoff
import loops
import move
import ownername
import repos
import selfclear
import updater


@pytest.fixture()
def casey(monkeypatch):
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    return "Casey"


@pytest.fixture()
def nobody(monkeypatch, tmp_path):
    monkeypatch.delenv("FLEET_OWNER_NAME", raising=False)
    monkeypatch.setattr(ownername, "CONFIG", tmp_path / "none.json")
    monkeypatch.setattr(ownername, "SITE", tmp_path / "none-site.json")


# ---------------------------------------------------------------- ownername

def test_ownername_reads_like_fleet_py(monkeypatch, tmp_path):
    import fleet
    monkeypatch.setenv("FLEET_OWNER_NAME", "  Casey   Ashby ")
    assert ownername.name() == fleet._owner_name() == "Casey Ashby"
    monkeypatch.delenv("FLEET_OWNER_NAME")
    cfg, site = tmp_path / "config.json", tmp_path / "site.json"
    monkeypatch.setattr(ownername, "CONFIG", cfg)
    monkeypatch.setattr(ownername, "SITE", site)
    assert ownername.name() == "" and ownername.called() == "the owner"
    site.write_text(json.dumps({"owner_name": "Sam"}))
    assert ownername.name() == "Sam"
    cfg.write_text(json.dumps({"owner_name": "Alex"}))
    assert ownername.name() == "Alex" and ownername.called("x") == "Alex"


# ---------------------------------------------------------------- account

def test_account_lists_name_the_owner(casey):
    assert account.after_list() == [
        "[Casey] Phone and desktop Claude apps: sign in to the new account to see the sessions.",
        "[Casey] claude.ai connectors (Gmail, Drive, Calendar, Asana, Fireflies): connect again on the new account.",
        "[Casey] Claude in Chrome extension: pair again with the new account.",
        account._ext_text("account.timed_jobs", "[agent] Timed claude jobs (agent timers, 8 AM audit, "
                          "pile summaries): watch their next run's log for an auth error."),
        "[Casey] Check once in the Claude app that the sessions show under their proper names.",
    ]
    assert account.rollback() == [
        "Rollback is the same switch the other way: `fleet.py account switch --host <Mac> --expect <old email>`.",
        "Casey signs in to the OLD account in the browser when the link comes; nothing else differs.",
        "Afterwards every session is reconnected with /remote-control <Name> (never bare), as in a switch.",
    ]


def test_account_lists_without_an_owner_name(nobody):
    assert account.after_list()[0].startswith("[the owner] Phone")
    assert account.rollback()[1].startswith("The owner signs in")


def test_account_handoff_text_names_the_owner(casey, monkeypatch):
    t = account.handoff_text({"tmux": "ops", "name": "OperatorLab"})
    assert t.endswith("fleet message with what the pane printed.")  # the owner's words: an extension's
    words = "the helper agent runs the last step"
    monkeypatch.setattr(account, "_ext_text", lambda key, default: words)
    t = account.handoff_text({"tmux": "ops", "name": "OperatorLab"})
    assert t.endswith(f'fleet message with what the pane printed. Casey, Dec 6, 2026: "{words}".')


def test_account_preflight_warning_names_the_owner(casey):
    st = {"sessions": [{"tmux": "ops", "name": "OperatorLab", "last_rc": "Ops", "busy": False,
                        "self": False, "input": "empty", "needs": "named_differently"}]}
    w = account.preflight(st)["warnings"][0]
    assert w == ("ops runs as Ops but comes back as /remote-control OperatorLab; add it to "
                 'fleet/config.json "account": {"names": {...}} first if the typed name is the one Casey uses')


# ---------------------------------------------------------------- clearstart, handoff, devchannels

def test_module_constants_read_at_import_name_the_owner(monkeypatch):
    """TEXT, RULE_BLOCK, WAIT_STATUS, AFTER_LIST and ROLLBACK are read once, at import: a Mac
    with the owner set gets the old wording with his name."""
    mods = (clearstart, handoff, devchannels, account)
    monkeypatch.setenv("FLEET_OWNER_NAME", "Casey")
    try:
        for m in mods:
            importlib.reload(m)
        assert clearstart.TEXT == clearstart.text("Casey") and "not from Casey." in clearstart.TEXT
        assert handoff.RULE_BLOCK == handoff.block("Casey")
        assert "`Start: WAIT_FOR_OWNER` tell Casey in one sentence" in handoff.RULE_BLOCK
        assert devchannels.WAIT_STATUS == "waiting at the development channels warning for Casey"
        assert account.AFTER_LIST == account.after_list("Casey")
        assert account.ROLLBACK == account.rollback("Casey")
    finally:
        monkeypatch.undo()
        for m in mods:
            importlib.reload(m)


def test_handoff_decide_names_the_owner(casey):
    d = handoff.decide({"status": "PENDING", "start": "WAIT_FOR_OWNER"}, "h")
    assert d["why"] == "Start: WAIT_FOR_OWNER (the session tells Casey)"


# ---------------------------------------------------------------- selfclear

def test_selfclear_lines_name_the_owner(casey):
    assert selfclear.owner_note("x", "r1") == (
        '[fleet] For Casey, once, as [news], in these words: "x" (self clear r1). Nothing waits on '
        "him; do not ask him anything about it.")
    assert selfclear.agent_approved_note("r1", "5 PM", "", "").startswith(
        "[fleet] Casey approved your clear (request r1) at 5 PM. Nothing more is needed from ")
    assert selfclear.agent_jobs_note("r1", "a job", "6 PM").endswith(
        "It goes ahead by itself once that has ended, at the latest by 6 PM. Casey already "
        "approved it; nothing is needed from him.")
    assert ("If Casey answers by voice, " in selfclear.operator_note("Bot", "redmac", "big", 150000, "r1"))


def test_selfclear_scheduled_tasks_refusal_names_the_owner(casey):
    f = {"trust": "verified", "sid": "s1", "persona": {"name": "Bot"}, "pane": "%1",
         "handoff": {"status": "PENDING"}, "mtime": 1000.0, "tasks": ["nightly"]}
    assert selfclear.request_refusal(f, 1001.0) == (
        "it holds scheduled tasks (nightly) that a clear could stop; delete them first or ask "
        "Casey to clear it himself")


# ---------------------------------------------------------------- repos, move, updater, loops

def test_repos_refusals_name_the_owner(casey):
    pol = repos.policy({"repos": {"create": "off", "public": "off"}})
    assert repos.decide(pol, "Bot", False, False)["why"].startswith(
        "creating repositories is turned off for you on this Mac. Only Casey can turn it on")
    pol = repos.policy({"repos": {"create": "ask", "public": "ask"}})
    assert repos.decide(pol, "Bot", False, False)["why"].startswith(
        "creating a repository needs Casey's yes for you on this Mac.")
    pol = repos.policy({"repos": {"create": "allow", "public": "ask"}})
    assert repos.decide(pol, "Bot", True, False)["why"].startswith(
        "a public repository publishes in Casey's name, so it needs his yes.")
    pol = repos.policy({"repos": {"create": "allow", "public": "off"}})
    assert repos.decide(pol, "Bot", True, False)["why"].endswith(
        "Create it private (the default), or ask Casey through ask_owner.")
    assert "operator; Casey may need to refresh gh's scopes" in repos._gh_error("HTTP 403", "m", "", "x")["why"]


def test_move_trust_warning_names_the_owner(casey):
    plan = move.build_plan({}, {"trusted": False, "cwd": "/x"})
    w = [x["why"] for x in plan.get("warnings", []) if x.get("code") == "trust"]
    assert w and w[0].endswith("shows as the session's prompt card on Casey's phone, and his press answers it")


def test_updater_deferred_line_names_the_owner(casey, monkeypatch):
    class P:
        returncode, stdout, stderr = 3, "", ""
    monkeypatch.setattr(updater.subprocess, "run", lambda *a, **k: P())
    seen = []
    monkeypatch.setattr(updater, "log_event", lambda **k: seen.append(k))
    monkeypatch.setattr(updater, "update_status", lambda **k: None)
    assert updater.voice_deploy({"repo": "/nowhere"}, "0123456789abcdef") == 3
    assert seen[-1]["message"] == "deferred: Casey was talking the whole time; will try again"


def test_loops_parked_words_name_the_owner():
    old = (r"(?i)\b(?:park(?:ed|ing)?|defer(?:red|ring|s)?|on\s+hold|hold(?:ing)?\s+off|"
           r"put\s+(?:it\s+|this\s+)?(?:aside|off)|until\s+after|"
           r"(?:wait|waiting|revisit|come\s+back(?:\s+to\s+it)?|decide|look\s+at\s+it)\s+(?:until|till|after)\b|"
           r"(?:casey|he|the\s+owner|owner)\s+(?:said|says|wants|asked)\b[^.;]*\b(?:after|later|until)\b)")
    assert loops._parked_re("Casey").pattern == old
    assert loops._parked_re("Casey").search("Casey said it can come later")
    assert "casey" not in loops._parked_re("").pattern  # no name built in: only the one given


# ---------------------------------------------------------------- apptools

class _MCP:
    def __init__(self):
        self.tools = {}

    def tool(self):
        def deco(fn):
            self.tools[fn.__name__] = fn
            return fn
        return deco


def _tools(http, **kw):
    m = _MCP()
    apptools.register(m, http, **kw)
    return m.tools


def test_apptools_refusals_name_the_owner(casey, tmp_path):
    t = _tools(lambda *a, **k: {}, log_path=tmp_path / "log.jsonl", is_operator=lambda s: False,
               owner_words_check=lambda s, q: {"status": "confirmed"})
    r = json.loads(t["update_now"]("Bot"))
    assert r["message"] == ("Update now goes only on Casey's word: pass owner_quote with his exact words "
                            "from the last 30 minutes, said through the voice app. Not released: "
                            "no owner_quote was given.")
    r = json.loads(t["session_receipts"]("Bot"))
    assert r["message"] == ("Casey has turned off telling agents what he has seen or heard "
                            "(app setting shareSeenStateWithAgents).")
    r = json.loads(t["open_needs_you"]("Bot", "Bot"))
    assert r["message"] == "Only the operator session may open a Needs you card on Casey's phone."
    r = json.loads(t["save_place_note"]("", "a note", "Bot", owner_words="save it"))
    assert r["message"] == ("Not saved: no place name. Ask Casey what to call this place, then call again with "
                            "his words that name it.")
    r = json.loads(t["save_place_note"]("Shop", "a note", "Bot"))
    assert r["message"] == ("Not saved: pass owner_words, Casey's exact words in this conversation asking you to "
                            "save this place or its note.")


def test_apptools_named_without_an_owner(nobody):
    assert apptools._named("{Owner} adds one; ask {owner}") == "The owner adds one; ask the owner"
