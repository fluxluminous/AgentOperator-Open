"""screencontrol: the fleet standard for seeing and driving a Mac's screen (2026-12-03).

Why this exists: the owner made fleet-helper (~/code/fleetHelper, docs/SETUP.md step 8) the
one screen-control tool on every Mac and retired the community computer-use MCP
(`cu-community`, `computer-use-mcp`). That MCP ran as node, which holds no privacy grant, so it
saw only the wallpaper (LESSONS 2026-11-24 and 2026-12-03). Browser work stays with Claude in
Chrome.

Page to the front (2026-12-10): before an agent asks the owner to do something on a web page
(a password, a sign-in, a click it may not make), it brings that page to the front first. The
Claude in Chrome extension (1.0.112) opens its tabs with active:false and none of its MCP tools
activates a tab (its `computer` screenshot uses CDP Page.captureScreenshot, which works in a
background tab), so the steps go through fleet-helper (`activate` is `open -a`, lease needed).

Pure: block() only fills in the owner's name (it lives in fleet settings).
"""

from __future__ import annotations

RULE_HEADING = "## Screen control (fleet standard)"

# OWNER is replaced by the owner's name from settings ("the owner" when none is set).
_BLOCK_TEMPLATE = (
    "## Screen control (fleet standard)\n"
    "- See or drive this Mac's screen only through `~/.local/bin/fleet-helper`, run with Bash "
    "(`fleet-helper help`; full guide `~/code/fleetHelper/AGENTS.md`). To look, no lease is "
    "needed: `fleet-helper screenshot --max-width 1400 --out FILE`, then read FILE; "
    "`fleet-helper windows` lists the windows.\n"
    "- To act: `fleet-helper acquire --who <your fleet name>` first, then the actions (click, "
    "type, key, scroll, drag), then always `fleet-helper release --who <your fleet name>`, "
    "also when something failed. Acting or posting as OWNER (Send, Post, anything in OWNER's "
    "name) needs OWNER's yes each time.\n"
    "- Browser work goes through Claude in Chrome. Never use the community computer-use MCP "
    "(`cu-community`, `computer-use-mcp`) or raw `screencapture`: they hold no privacy grant "
    "and see only the wallpaper.\n"
    "- If `fleet-helper` is missing or `fleet-helper status` shows a grant `false`, report it "
    "to the operator and stop. Never run anything that could raise a permission prompt, never "
    "grant permissions or click permission dialogs, and never undo OWNER's "
    "`fleet-helper pause`.\n"
    "- Before you ask OWNER to do something on a web page you opened or work in (type a "
    "password, pass a sign-in, two-factor or captcha step, click what you cannot or may not "
    "click), first bring that exact page to the front on the Mac it is on, check with a "
    "screenshot that it is what OWNER will see, then ask, naming the Mac and what is on screen"
    + "QUOTE" + ". If OWNER is not at that Mac (the round's \"Where he is now\" line, the phone, or "
    "`ioreg -c IOHIDSystem | awk '/HIDIdleTime/ {print int($NF/1e9); exit}'` shows many "
    "seconds without input there), say so and offer it for when OWNER is there. If you cannot "
    "bring it forward, say exactly where it is: which Mac, which window, which tab title. Never "
    "type a password or pass a sign-in for OWNER.\n"
    "- Bringing a Chrome page forward: Claude in Chrome opens its tabs in the background and "
    "none of its tools selects a tab, so use fleet-helper with the lease: `fleet-helper "
    "activate \"Google Chrome\"` (fronts Chrome), then pick the tab with Chrome's tab search "
    "(`fleet-helper key cmd+shift+a`, `fleet-helper type \"<page title>\"`, `fleet-helper key "
    "return`; the title is in `tabs_context_mcp` or `document.title`) or click the tab in a "
    "screenshot; a minimized window comes back from Chrome's Window menu. Check that "
    "`fleet-helper windows` lists Google Chrome first with that page's title and look at a "
    "`fleet-helper screenshot`, then release the lease before you ask.\n"
)


# A fleet's own words for the rule (an extension's text "screencontrol.quote", OWNER filled in)
# go in only when the owner is named: the generic block (no owner set, the public template)
# carries the rule without anyone's quote. None in the product.
_QUOTE = ""


def _quote() -> str:
    try:
        import extensions
        return extensions.text("screencontrol.quote", _QUOTE)
    except Exception:  # noqa: BLE001
        return _QUOTE


def block(owner: str = "") -> str:
    """The CLAUDE.md block, naming the owner from settings ("the owner" when none is set)."""
    name = " ".join(str(owner or "").split())
    text = _BLOCK_TEMPLATE.replace("QUOTE", _quote() if name else "")
    return text.replace("OWNER", name or "the owner")
