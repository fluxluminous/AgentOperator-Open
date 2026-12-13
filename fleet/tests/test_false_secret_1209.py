"""An idle Claude Code pane is never a password prompt (OperatorLab, 2026-12-09, 3:05 AM).

The session was copied to a new id, so Claude Code titled it from its first prompt, the fleet's
wake nudge, and drew that long title on the input box's top rule ("─ [fleet] You have 1 unread
... (Branch) ─", one rule character before it). The box was not found, the idle pane read as
"a menu is open" (state none), the fleet held every wake to it for hours, and the word "tokens"
in the task rows under the box ("↓ 121.5k tokens") made the phone show "This asks for a password
or code. Type it at the Mac." with no buttons. The fixture idle_titled_rule_task_rows.txt is
shaped on that pane a few minutes later (Claude Code's rows kept, the words synthetic)."""
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import panesend as ps  # noqa: E402
import paneprompt as pp  # noqa: E402

FIX = Path(__file__).parent / "fixtures" / "panes"
W = 112
TITLE = "[fleet] You have 1 unread fleet inbox message; they arrive with this prompt. Please read and act on (Branch)"


def idle_pane(reply: list[str]) -> str:
    """An idle Claude pane: a reply, the titled box, the status lines and the task panel."""
    return "\n".join([
        *reply,
        "",
        f"─ {TITLE} ─",
        "❯ ",
        "─" * W,
        "  AgentOperator  main  Fable 5.2  ctx: 12%  7d used: 2% 6d22h",
        "  ⏵⏵ bypass permissions on · 8 background tasks · esc to interrupt · ↓ to manage",
        "",
        "  ⏺ main",
        "  ◯ general-purpose  Reading the relay logs                          2m 28s · ↓ 121.5k tokens",
        "  ◯ general-purpose  Fix false password prompt, nudge title             22s · ↓ 94.1k tokens",
        "  ↓ 1 more",
    ])


REPLY = [
    "⏺ To watch it from your Mac, run:",
    "",
    "    ssh -t goldmac@goldmac /opt/homebrew/bin/tmux attach -t so-2DBot",
    "",
    "  It may ask for your password or a passphrase for the key. Or, on goldmac itself:",
    "",
    "    tmux attach -t so-2DBot",
    "",
    "  Swap in any of these names: deskbot, zestfx, so-2DBot. To see the list live:",
    "",
    "    tmux ls",
]


def test_titled_top_rule_is_the_input_box():
    s = idle_pane(REPLY)
    assert ps.box_index(s.splitlines()) is not None
    assert ps.prompt_state(s) == "empty" and not ps.session_busy(s)


def test_a_title_of_any_length_cut_short_or_wrapped_is_still_the_box():
    for top in (["───── OperatorLab ─"], ["─ " + TITLE[:90] + "…"], ["─ " + TITLE[:60], TITLE[60:] + " ─"]):
        s = "\n".join(["⏺ done", "", *top, "❯ ", "─" * W, "  status"])
        assert ps.prompt_state(s) == "empty", top
    # A menu's own cursor row is never taken for the box.
    menu = "\n".join(["─" * W, " Do you want to proceed?", " ❯ 1. Yes", "   2. No", "", " Esc to cancel"])
    assert ps.prompt_state(menu) == "none"


def test_live_capture_reads_as_the_input_box_not_a_secret():
    s = (FIX / "idle_titled_rule_task_rows.txt").read_text()
    assert ps.prompt_state(s) == "empty"
    v = pp.read(s)
    assert (v["state"], v["kind"], v["secret"], v["mac_say"]) == ("empty", "box", False, "")


def test_reply_text_and_task_rows_never_make_a_secret_prompt():
    v = pp.read(idle_pane(REPLY))
    assert (v["state"], v["kind"], v["secret"]) == ("empty", "box", False)
    # Even with no input box found at all, words above the last line never count.
    bare = "\n".join(REPLY + ["", "  ◯ general-purpose  Reading            2m 28s · ↓ 121.5k tokens"])
    v = pp.read(bare)
    assert (v["state"], v["kind"], v["secret"]) == ("none", "text", False)


def test_real_secret_prompts_still_stay_at_the_mac():
    for line in ("Password:", "[sudo] password for casey:", "Enter passphrase for key '/Users/x/.ssh/id_ed25519': ",
                 "Verification code:", "Paste code here if prompted >", "Enter your API key:"):
        v = pp.read("\n".join(["some output", "", line]))
        assert (v["state"], v["kind"], v["secret"]) == ("none", "text", True), line
        assert v["ask"] == line.strip() and v["mac_say"], line
    # The login paste screen (a real capture) still does.
    assert pp.read((FIX / "prompt_login_paste.txt").read_text())["secret"]


def test_not_a_prompt_line_is_not_a_secret():
    for line in ("I will need the password later.", "  ◯ general-purpose  x  ↓ 5.0k tokens",
                 "⏺ Log in to the dashboard first", "Signed in as casey"):
        assert not pp.secret_ask(["ok", line]), line


def test_wake_is_not_held_as_a_menu(monkeypatch):
    import fleet
    screen = {"s": idle_pane(REPLY)}
    monkeypatch.setattr(subprocess, "run", lambda *a, **k: subprocess.CompletedProcess(a, 0, screen["s"], ""))
    assert fleet._pane_wake_state("%1")[0] != "menu"
    screen["s"] = screen["s"].replace(" · esc to interrupt", "")
    assert fleet._pane_wake_state("%1") == ("ready", "")


def test_a_title_as_wide_as_the_pane_still_marks_the_box():
    """Sketch2CNC on goldmac, 2026-12-09, about 4 AM (live capture): the title fills the whole
    80 columns, so the top rule is " [fleet] ... prompt.… ─" with no rule character before it.
    It read as a one-option menu holding the box's text (state none, human only). The text there
    is drawn dim: Claude's suggested next prompt, not typed text, exactly like
    idle_auto_mode_suggestion.txt, so the box is empty."""
    s = (FIX / "typed_title_full_width_s2cnc.txt").read_text()
    assert ps.prompt_state(s) == "empty"
    r = pp.read(s)
    assert r["state"] == "empty" and r["kind"] == "box" and not r["options"]
    # the same pane with real (not dim) typed text in the box: typed, never a menu
    typed = s.replace("\x1b[2mOpen CutShop", "Open CutShop")
    assert ps.prompt_state(typed) == "typed"
    assert pp.read(typed)["state"] == "typed"
    # a menu's own line above "❯ 1. Yes" never ends in rule characters: still a menu
    menu = "\n".join(["─" * 80, " Do you want to proceed?", "❯ 1. Yes", "  2. No", "", " Esc to cancel"])
    assert ps.prompt_state(menu) == "none"
