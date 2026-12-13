"""menuscreens: Claude Code's own selection screens by name, and what each means in plain words.

Pure (stdlib only, no I/O). paneprompt.read() asks recognise() which known screen a menu is,
then help_for() for its plain-words explanation. The phone card (voice/web/needsyou.js) shows
the explanation above the buttons and an option's own line under its button; the buttons
always keep the terminal's option text word for word, so an explanation never changes what a
tap picks.

Two tables, kept apart on purpose:
- SCREENS: how a screen is recognised (its title, or words in its options) and whether only
  the owner may answer it (owner_only: an agent's answer_terminal_prompt is refused). Safe to
  grow: recognising a screen changes no wording the owner sees.
- HELP: the plain words for a recognised screen. Visible text, so every entry needs the owner's
  yes on the exact words first (the owner's validation rule in CLAUDE.md, locked-in design rule).
  The owner approved the words block by block on 2026-12-07 (about 7:05 to 7:20 PM, by voice,
  "keep" for each; switch_model changed in his words), recorded in
  .agent/handoff/terminal-menu-card-wording-2026-12-07.md. Each entry is
  {"text": ..., "options": [(label regex, sentence), ...], "usual": label regex}; "usual" marks
  the option that is usually right ("Usually this one" on its button, 2026-12-09). A recognised
  screen without an entry (model_picker, theme) shows exactly what it showed before.
- MAC_SAY: the approved one-line reasons for something left at the Mac (a sign-in, a password
  or code, a menu the app could not read for sure).

Matching is by the screen's own words, never by a model. A wording change in a Claude Code
release only means the screen is no longer recognised: the card falls back to the screen's
own text and options, never to wrong help.
"""

from __future__ import annotations

import re

# id -> how to know it. "title": the dialog's first line; "text": anywhere in the dialog
# (title, body, question); "option": any option's label. A screen matches when every key it
# gives matches. owner_only: never answered by an agent (the owner's tap on the card only).
# permission: False when it is not a permission request, so the card never calls it one.
SCREENS = (
    # Matched on any line of the dialog, not only the line read as its title (Dec 9: a wake nudge
    # above the dialog was read as the title, so the account menu was not recognised and its card
    # said "is asking for permission" with no plain words).
    {"id": "account_mismatch", "text": re.compile(r"^This session belongs to another account\b", re.I),
     "owner_only": True, "permission": False},
    {"id": "copy_session", "text": re.compile(r"^Copy this session to\b", re.I),
     "owner_only": True, "permission": False},
    # The account menu's second screen after "Continue, and don't ask again" (seen live 2026-12-09):
    # "Continue this session as <account>?" with Continue and Go Back.
    {"id": "continue_session", "text": re.compile(r"^Continue this session as\b", re.I),
     "owner_only": True, "permission": False},
    # Claude Code's offer to study the project for auto mode (seen live on graymac, Dec 9, 4:45 AM):
    # switches toggled with Space, then Continue; Esc cancels.
    {"id": "auto_mode_teach", "text": re.compile(r"^Teach auto mode about your environment\b", re.I),
     "owner_only": True, "permission": False},
    {"id": "trust_folder", "text": re.compile(r"trust this folder|Quick safety check", re.I),
     "owner_only": True, "permission": True},
    {"id": "dev_channels", "text": re.compile(r"loading development channels|dangerously-load-development-channels", re.I),
     "owner_only": True, "permission": True},
    {"id": "remote_control", "option": re.compile(r"^Disconnect this session$", re.I),
     "owner_only": True, "permission": False},
    {"id": "login_method", "text": re.compile(r"^Select login method", re.I),
     "owner_only": True, "permission": False},
    {"id": "usage_limit", "text": re.compile(r"hit your (?:usage |session |weekly )?limit|usage limit reached|"
                                             r"rate[- ]limit options|limit (?:will )?reset", re.I),
     "owner_only": True, "permission": False},
    {"id": "switch_model", "title": re.compile(r"^Switch model\?", re.I), "permission": False},
    {"id": "model_picker", "text": re.compile(r"^Select model\b", re.I), "permission": False},
    {"id": "theme", "text": re.compile(r"^Choose the text style\b", re.I), "permission": False},
    {"id": "update", "text": re.compile(r"\bupdate (?:is )?available\b|new version of Claude Code", re.I),
     "owner_only": True, "permission": False},
)
_BY_ID = {s["id"]: s for s in SCREENS}

# Approved plain words only (see the module note), the owner 2026-12-07. Option patterns match the
# terminal's own label; the first that matches gives the line under that button.
_PAID = re.compile(r"extra usage|\bupgrade\b|switch to (?:api|console|extra)|\bbuy\b|add (?:funds|credits?)|\bpay", re.I)
HELP: dict = {
    # Option lines rewritten 2026-12-09 from the owner's own description (relayed by OperatorLab, about
    # 3:36 AM), after he pressed Copy several times thinking it was the way on: [the owner's words, omitted]
    #
    # "usual" marks the option that is usually right.
    # The owner, 4:43 AM Dec 9, at this menu on OTTERS: [the owner's words, omitted] The card's title,
    # one sentence of facts from the screen (never its raw lines) and these option lines (pending his
    # yes; the older approved paragraph stays as the fallback when the accounts cannot be read).
    "account_mismatch": {
        "title": "this agent was started under a different Claude account",
        "say": "was started under a different Claude account",
        "facts": "account",
        "text": "This conversation was started under a different Claude account than the one this Mac "
                "is signed in to now. Pick how to go on.",
        "options": [
            (re.compile(r"^Exit Claude Code\b", re.I), "Stops this agent."),
            (re.compile(r"^Change login\b", re.I), "Signs this Mac in to a different account."),
            (re.compile(r"^Copy to\b", re.I), "Makes a new copy of this agent. It loses its name and voice. Avoid."),
            (re.compile(r"^Continue, and don.t ask again\b", re.I), "Keeps this agent as it is."),
        ],
        "usual": re.compile(r"^Continue, and don.t ask again\b", re.I)},
    "copy_session": {
        "text": "Copying lets the new account see this whole conversation, including the files Claude read. "
                "Continue to copy, or Go Back to choose again.",
        "options": [
            (re.compile(r"^Continue$", re.I), "Makes the copy. It loses this agent's name and voice."),
            (re.compile(r"^Go Back$", re.I), "Returns to the previous choice. Nothing is copied."),
        ],
        "usual": re.compile(r"^Go Back$", re.I),
        "say": "asks whether to copy itself to the new account"},
    # New 2026-12-09 (review fix, pending his yes on the words): option lines only, no screen line,
    # so no new paragraph is put in front of him before he approves it.
    "continue_session": {
        "text": "",
        "options": [
            (re.compile(r"^Continue$", re.I), "Keeps this agent as it is, under the account you are signed in to now."),
            (re.compile(r"^Go Back$", re.I), "Returns to the previous choices."),
        ],
        "usual": re.compile(r"^Continue$", re.I),
        "say": "asks whether to keep going under the account this Mac is signed in to"},
    # New 2026-12-09, 4:45 AM (the owner at this screen on HouseKit: [the owner's words, omitted]
    # ). The screen line is OperatorLab's relay of what he needs; pending his yes.
    "auto_mode_teach": {
        "text": "Claude offers to study this project and your recent sessions to make its automatic mode smarter. "
                "Optional. Cancel skips it.",
        "say": "offers to study this project to make its automatic mode smarter",
        "options": [
            (re.compile(r"^Continue$", re.I), "Starts the study with the switches as shown."),
        ]},
    "trust_folder": {
        "text": "Claude is opening a folder for the first time and asks whether you trust it. "
                "Trusting lets it read, edit and run files there.",
        "options": [
            (re.compile(r"^Yes\b", re.I), "Lets it work in this folder."),
            (re.compile(r"^No\b", re.I), "Closes the session without touching anything."),
        ],
        "usual": re.compile(r"^Yes\b", re.I)},
    # New 2026-12-09 (pending his yes on the words): the warning a persona started with its own
    # channel plugins shows at every launch (fleet/devchannels.py).
    "dev_channels": {
        "text": "This agent starts with its own chat connection (for example Discord). Claude Code warns about "
                "that each time it starts.",
        "options": [
            (re.compile(r"^I am using this for local development", re.I), "Starts the agent with its connection."),
            (re.compile(r"^Exit$", re.I), "Stops this agent."),
        ],
        "usual": re.compile(r"^I am using this for local development", re.I)},
    "remote_control": {
        "text": "This controls whether you can reach this session from the Claude app on your phone or the web.",
        "options": [
            (re.compile(r"^Disconnect this session$", re.I),
             "Stops reaching it from the Claude app. The session keeps running on the Mac."),
            (re.compile(r"^Show QR code$", re.I), "Shows a code on the Mac's screen to connect a phone. Only useful at the Mac."),
            (re.compile(r"^Continue$", re.I), "Leaves it as it is."),
        ],
        "usual": re.compile(r"^Continue$", re.I)},
    "usage_limit": {
        "text": "This account has used up its allowance for now. Claude will not answer until the limit resets, "
                "unless you choose another way.",
        "options": [
            (re.compile(r"^Stop and wait\b", re.I), "Pauses until the limit resets, at no extra cost."),
            (_PAID, "Uses paid usage or changes your plan. This can cost money."),
        ],
        "usual": re.compile(r"^Stop and wait\b", re.I)},
    "update": {
        "text": "A newer version of Claude Code is ready.",
        "options": [
            (re.compile(r"^(?:yes,? )?(?:update|install)\b", re.I), "Updates Claude Code. The session may restart."),
            (re.compile(r"^(?:later|skip|not now|no\b|remind me)", re.I), "Keeps the current version for now."),
        ]},
    # Answered from the phone since 2026-12-09 (was "... Signing in needs the Mac's browser, so
    # answer it at the Mac.", 2026-12-07): the next screen gives a sign-in link and asks for a code.
    "login_method": {
        "text": "This session wants to sign in. Pick how; the next screen gives a sign-in link.",
        "options": [
            (re.compile(r"^Claude account with subscription\b", re.I), "Signs in with your Claude plan."),
            (re.compile(r"^Anthropic Console account\b", re.I), "Signs in with a paid API account. This can cost money."),
            (re.compile(r"^3rd-party platform\b", re.I), "For company cloud accounts. Not for you."),
        ],
        "usual": re.compile(r"^Claude account with subscription\b", re.I)},
    # Changed by the owner, 2026-12-07: [the owner's words, omitted]
    # 
    "switch_model": {
        "text": "Changing the model uses more of your allowance, because it rereads the conversation."},
}

# What a sign-in, a secret or an unsure menu needs, in plain words. Approved 2026-12-07 as reasons
# for leaving it at the Mac ("Signing in needs the Mac.", "This asks for a password or code. Type it
# at the Mac.", "The app could not read this one clearly. Answer it at the Mac."). Since 2026-12-09
# each is answered from the phone (the owner: [the owner's words, omitted]
# ), so the words say what
# he does here. The new words wait for his yes (handoff phone-prompts-2026-12-09).
# Keys: sign_in (an option or screen that signs in), secret (a password or code to type), unclear
# (a menu not read for sure).
MAC_SAY = {
    "sign_in": "This signs in to an account.",
    "secret": "This asks for a password or code. Type it here; it goes straight to the terminal and is never saved.",
    "unclear": "The app could not read this menu for sure. Use the keys below to answer it.",
}
_SIGN_IN = re.compile(r"sign[- ]?in|log[- ]?in|login", re.I)


def mac_say(why: str | None, words: str = "") -> str:
    """The approved line for something kept at the Mac. why: "secret" (a sign-in or a secret:
    words, the option label or the question, say which), "unsure_*" or "unclear"; "" otherwise."""
    why = why or ""
    if why == "secret":
        return MAC_SAY["sign_in"] if _SIGN_IN.search(words or "") else MAC_SAY["secret"]
    if why == "unclear" or why.startswith("unsure"):
        return MAC_SAY["unclear"]
    return ""


def recognise(title: str, text_lines, labels) -> str | None:
    """The id of the known screen this menu is, or None. title: the dialog's first line;
    text_lines: its lines (title, body, question); labels: the options' labels."""
    title = (title or "").strip()
    lines = [str(x or "").strip() for x in (text_lines or [])]
    labels = [str(x or "").strip() for x in (labels or [])]
    for s in SCREENS:
        if "title" in s and not s["title"].search(title):
            continue
        if "text" in s and not any(s["text"].search(x) for x in [title, *lines]):
            continue
        if "option" in s and not any(s["option"].search(x) for x in labels):
            continue
        return s["id"]
    return None


def owner_only(screen_id: str | None) -> bool:
    return bool(screen_id and _BY_ID.get(screen_id, {}).get("owner_only"))


def is_permission(screen_id: str | None) -> bool | None:
    """True / False for a known screen, None when unknown."""
    if not screen_id or screen_id not in _BY_ID:
        return None
    return bool(_BY_ID[screen_id].get("permission"))


_STARTED = re.compile(r"^Started as\s+(\S+@\S+)\s*$", re.I)
_LOGGED = re.compile(r"^Logged in as\s+(\S+@\S+)\s*$", re.I)


def facts(kind: str | None, lines) -> str:
    """One plain sentence built from values the screen shows, or "" when they cannot be read.
    "account": "It was started as a@x.com; this Mac is now signed in as b@y.com." (Dec 9)."""
    if kind != "account":
        return ""
    rows = [str(x or "").strip() for x in (lines or [])]
    a = next((m.group(1) for r in rows if (m := _STARTED.match(r))), "")
    b = next((m.group(1) for r in rows if (m := _LOGGED.match(r))), "")
    return f"It was started as {a}; this Mac is now signed in as {b}." if a and b else ""


def help_for(screen_id: str | None, labels, table: dict | None = None, lines=None) -> dict | None:
    """{"text", "options": [sentence or "" per label], "usual": [True for the option that is
    usually right, per label], "title", "say"} from HELP, or None. lines: the dialog's own lines,
    for an entry whose text is built from the values it shows ("facts")."""
    h = (HELP if table is None else table).get(screen_id or "")
    if not h:
        return None
    per, usual = [], []
    for lab in labels or []:
        lab = str(lab or "").strip()
        per.append(next((say for rx, say in h.get("options") or () if rx.search(lab)), ""))
        usual.append(bool(h.get("usual") and h["usual"].search(lab)))
    if sum(usual) != 1:
        usual = [False] * len(per)  # never two "usually" marks, and none when it is not on screen
    text = facts(h.get("facts"), lines) or str(h.get("text") or "")
    return {"text": text, "options": per, "usual": usual, "title": str(h.get("title") or ""),
            "say": str(h.get("say") or "")}
