"""App settings held on the bridge, so agents can read and set them for the owner (fleet MCP
app_settings / set_app_setting) and every device of his sees the same ones.

  GET /api/settings                 {schema, scopes: {"global": {...}, "device:<id>": {...},
                                     "session:<sid>": {...}}}; each key {value, updated, by}
  PUT /api/settings                 {scope, values: {key: value | null}, by?, device?}
                                     null takes the key back to the app's default (kept as
                                     {value: null, updated}, so devices follow the reset)
  PUT /api/settings/native          {device, status, result?}: the iPhone page's report of the
                                     shell's own settings (Connection screen, keep awake;
                                     voice/web/link.js). Answers {pending: {key: value}}: an
                                     agent's change for the page to apply and report back

The shell's own settings (NATIVE_KEYS: linkEnabled, linkMode, keepAwake) are the phone's truth:
the report keeps them and the read-only linkStatus (with the paired Macs); a change by anyone but
the page itself is checked by link_refusal (a route that could cut the phone off is refused, 409
unsafe) and kept pending until the phone applies it (applied, or error with what was asked).

Only the keys in SCHEMA exist, each in one kind of scope: "global" (every device), "device"
(one phone or Mac, by the page's device id) or "session" (one session). The page
(voice/web/settings.js) still keeps its own copy in localStorage: it works the same with an old
bridge or none, pushes what was changed on it, and takes what changed here.

Not settable here, ever: anything that gates safety (pairing, approvals, the Bluetooth write
allow list, permission modes, device trust). Those keys are refused with 403 by name, and no
other key outside SCHEMA is accepted. Voice and speed already live on the bridge
(/api/voices/defaults, /api/sessions/{id}/voice) and are not duplicated here.

Every change is logged to config/settings_log.jsonl: when, scope, key, old, new, and who
("agent:<sender>" from the fleet tools, the device id from the page).
"""

from __future__ import annotations

import json
import math
import os
import re
import threading
import time
from pathlib import Path

from . import site

# The page's own fallback (wake.js DEFAULT_USER_NAME): no one's real name, since the app ships to
# other people. This install's owner_name (voice/config/site.json) is the default when set, so the
# owner keeps hearing his own name without typing it in Settings.
NEUTRAL_USER_NAME = "there"
OWNER_NAME = str(site.SITE.get("owner_name") or "").strip()[:40] or NEUTRAL_USER_NAME

# backOnlineSay values saved before this moment (2026-12-06 11:00 UTC) were the old default or a
# choice made under it: migrate_back_online_off turns them off once.
BACK_ONLINE_OFF_AT = 1796554800000

SCHEMA: dict[str, dict] = {
    "rosterSort": {"scope": "global", "type": "enum",
                   "values": ["mine", "manual", "attention", "recent", "name", "machine", "loops"],
                   "default": "mine",
                   "label": "Sessions list order: mine (shown as Recent: his own last message, newest first), manual "
                            "(his dragged order, rosterOrder), attention, recent (the agents' own activity), name, "
                            "machine, loops. Applies inside each bucket when rosterGrouped is on, across the whole "
                            "list when off ({owner}, Dec 17)"},
    "rosterGrouped": {"scope": "global", "type": "bool", "default": False,
                      "label": "Sessions list grouped in buckets (projects with their members, code bases, "
                               "specialists, services, other); off: one flat list ({owner}, Dec 17)"},
    "rosterOrder": {"scope": "global", "type": "text", "max": 4000, "default": "",
                    "label": "Sessions list arranged by hand (asked for on Dec 17). Format: \"sections:project,specialist,service,other; "
                             "rows:<key>|<key>; flat:<key>|<key>\" (flat: the ungrouped list's own hand order) where a key is the agent's persona (else name) and Mac, lower case, "
                             "name@mac. A row's place counts among its siblings only (projects among projects, members "
                             "within their project, agents within their section); rows never placed keep the list's "
                             "sort after the placed ones. Only the list's order, never next or the line. Set by dragging "
                             "in the list or arrange_sessions_list (web/roster.js)"},
    "rosterCollapsed": {"scope": "global", "type": "text", "max": 2000, "default": "none",
                        "label": "Projects and sections collapsed in the Sessions list: \"name@mac|section:service\" "
                                 "or none. A collapsed one still shows what its hidden rows need from him "
                                 "(web/roster.js liftNeeds); set by its arrow or arrange_sessions_list"},
    "showTest": {"scope": "global", "type": "bool", "default": False,
                 "label": "Show test sessions (closed or finished scratch sessions) in the list"},
    "wakeEndPhrases": {"scope": "global", "type": "phrases", "default": ["send it", "over", "that's all", "end message"],
                       "label": "Wake words: phrases that end and send a spoken message"},
    "wakeLeavePhrases": {"scope": "global", "type": "phrases", "default": ["standby", "that's all for now"],
                         "label": "Wake words: phrases that end a conversation (back to Waiting for Hey)"},
    "commandWake": {"scope": "global", "type": "text", "max": 40, "default": "Hey Command",
                    "label": "Command wake word: only a message that starts with it is a command (tell, switch, "
                             "voice, mute ...); every other message goes to the agent word for word"},
    "userName": {"scope": "global", "type": "text", "max": 40, "default": OWNER_NAME,
                 "label": "His name, as agents' greetings say it ({name})"},
    "wakeSendPauseSec": {"scope": "global", "type": "number", "min": 1.5, "max": 6, "default": 2.5,
                         "label": "Wake words: seconds of silence that send an addressed message"},
    "wakeSilenceSec": {"scope": "global", "type": "number", "min": 2, "max": 120, "default": 20,
                       "label": "Wake words: seconds of silence before an empty dictation gives up"},
    "wakeNamePauseSec": {"scope": "global", "type": "number", "min": 0.5, "max": 2.5, "step": 0.1, "default": 1.0,
                         "label": "Wake words: seconds of silence after \"Hey <name>\" before the agent says its name "
                                  "(talk on sooner and it stays silent; the wake tone alone confirms the switch)"},
    "sttMode": {"scope": "device", "type": "enum", "values": ["mac", "parakeet", "apple"], "default": "mac",
                "label": "Transcription: on the Mac, or on the phone (parakeet, apple; iPhone app only)"},
    "pauseSec": {"scope": "device", "type": "number", "min": 1, "max": 5, "step": 0.5, "default": 2.5,
                 "label": "Hands-free: seconds of silence that end an utterance"},
    "viewReturnSec": {"scope": "global", "type": "number", "min": 3, "max": 120, "default": 20,
                      "label": "Reading along: seconds after his own scroll before the view returns to the spoken words"},
    # (web/scrubhold.js; Settings > Listening)
    "scrubHoldMs": {"scope": "device", "type": "number", "min": 0, "max": 600, "step": 50, "default": 250,
                    "label": "Hold before sliding between sentences: milliseconds a still finger on the playing "
                             "reply holds before the sentence scrub arms (a tick); 0: no hold, a clear sideways "
                             "swipe of about 48 px scrubs at once (web/scrubhold.js)"},
    # (web/scrubhold.js SCRUB_TICKS; Settings > Listening)
    "scrubBuzz": {"scope": "device", "type": "enum", "values": ["light", "medium", "strong"], "default": "strong",
                  "label": "Buzz per sentence while sliding between sentences: strong (a heavy tap per sentence, a "
                           "double one into another message), medium or light (iPhone app)"},
    "drivingMode": {"scope": "global", "type": "bool", "default": False,
                    "label": "Driving mode: every message from the app asks for spoken replies of at most two "
                             "sentences, and navigation phrases in his dictation are treated as background audio"},
    # (web/voicepace.js, bridge/app/voicepace.py; factors measured by
    # voice-service/pace/measure_pace.py).
    "voicePaceEven": {"scope": "global", "type": "bool", "default": True,
                      "label": "Same pace in every voice: the one speed sounds equally fast in every voice "
                               "(each voice's natural pace is evened out); off: each voice at its own natural pace"},
    "drivingAuto": {"scope": "global", "type": "bool", "default": True,
                    "label": "Driving mode follows the iPhone's motion (on by default): the phone turns drivingMode on "
                             "when it is sure the car is moving and off about 5 minutes after parking, or at once on "
                             "arriving at a saved place. Off: drivingMode "
                             "stays as set by hand (an agent or a Shortcut)"},
    "shareSeenStateWithAgents": {"scope": "global", "type": "bool", "default": False,
                                 "label": "Tell agents what the owner has seen or heard of their replies (the \"has not seen "
                                          "or heard\" flag on messages, and the session_receipts tool); off by default"},
    "showWorkTimer": {"scope": "global", "type": "bool", "default": False,
                      "label": "Show how long a working agent has been at it, and a sign when it looks "
                               "stalled or Anthropic seems to be having trouble (turnstate.py clock); off "
                               "by default until the wording is approved"},
    "developerMode": {"scope": "global", "type": "bool", "default": False,
                      "label": "Developer mode: shows the technical screens and settings (the Developer box in "
                               "Settings: tuning, test tools, builds and updates). Off for a new install; an install "
                               "that existed before it came up on (migrate_developer_mode). Presentation only: "
                               "logs and diagnostics keep recording either way"},
    "readAll": {"scope": "session", "type": "bool", "default": True,
                "label": "Read every reply of this session aloud"},
    "backgroundReplies": {"scope": "session", "type": "enum", "values": ["quiet", "normal"], "default": None,
                          "label": "Background replies (to turns he did not start, such as a fleet message): quiet "
                                   "(not spoken, no notice, folded into one line) or normal; unset: quiet. The first "
                                   "answer to his own exchange minutes after his turn is spoken. An agent's first "
                                   "line [quiet] or [attention] overrides it (quietmode.py)"},
    # the owner, Dec 18, 2026 (V-182): a blocked agent of his is a red card over whatever he is on, in every
    # mode and whatever his picked group (web/blockcard.js).
    "blockCard": {"scope": "global", "type": "bool", "default": True,
                  "label": "A blocked agent (a prompt on its terminal, a hard block) shows as a red card over "
                           "whatever session he is on, in every mode and whatever agents are picked; one press "
                           "answers it and he stays where he is (off: only its pill, as before)"},
    "blockCardSkip": {"scope": "global", "type": "text", "max": 400, "default": "TeamClip, FelixBot",
                      "label": "Agents that are not his (another person's), comma separated: they get no block "
                               "card and keep the pill only"},
    "blockedVoice": {"scope": "global", "type": "bool", "default": True,
                     "label": "Trial: when a session becomes blocked on a permission prompt, the system voice says "
                              "\"<name> is blocked and needs you.\" once, only when nothing else is being said "
                              "(never over a reply or while he talks); not in the Settings screen (web/blockedvoice.js)"},
    # the owner, Dec 17, 2026: a talk press right after the app moved him must not go into the new
    # session unannounced (web/namefirst.js).
    "moveTalkGuardMs": {"scope": "global", "type": "number", "min": 0, "max": 5000, "step": 100, "default": 1500,
                        "label": "Name before talk after a move: milliseconds after Flow or a round moves me in which "
                                 "a talk press says the new agent's name first (again if it was cut) before recording; "
                                 "0: off; not in the Settings screen (web/namefirst.js)"},
    # the owner, Dec 18, 2026: a talk press right as the app moves him to another agent is meant for the
    # agent he was on (web/moveback.js).
    "moveBackSec": {"scope": "global", "type": "number", "min": 0, "max": 10, "step": 0.5, "default": 2,
                    "label": "Back to my agent when I talk right after an automatic move: seconds after a round, "
                             "Flow or a handoff moves me in which pressing to talk takes me back to the agent I was "
                             "on, says its name, and records for it; 0: off"},
    "touchSwitchName": {"scope": "global", "type": "bool", "default": True,
                        "label": "Say the agent's name when I switch (trial): a switch by touch (a Sessions list row, "
                                 "a notice or chip, an edge swipe, a banner) says that agent's name once, in its own "
                                 "voice, before anything is read there, as a blind switch does (web/blindname.js)"},
    "updateAnnounce": {"scope": "global", "type": "bool", "default": True,
                       "label": "Say updates aloud: the system voice says \"Updating, one moment.\" before an update's "
                                "restart or reload and \"Updated.\" the moment it is back (over a talk or a reply too: "
                                "a reply pauses for it), only on headphones or a speaker replies play on, never "
                                "muted; not in the Settings screen "
                                "(web/updatevoice.js)"},
    "menuCardPlain": {"scope": "global", "type": "bool", "default": False,
                      "label": "Plain menu cards (trial, off until approved): a terminal menu on the Needs you card "
                               "shows the screen's own title and lines as plain text above its option buttons, "
                               "instead of the terminal text block (paneprompts.py); not in the Settings screen"},
    "explainPrompts": {"scope": "global", "type": "bool", "default": True,
                       "label": "Explain permission requests in plain words: when the app shows a permission prompt, a "
                                "fresh helper writes what it wants to do, why, and what could go wrong, under the card's "
                                "title. Advice only: it never answers, and the real command stays one tap away (explain.py)"},
    "macDialogCards": {"scope": "global", "type": "bool", "default": True,
                       "label": "A macOS system dialog waiting on a Mac (privacy, iCloud Drive, Keychain, "
                                "Accessibility, Local Network, downloaded app) shows as a card in the app with plain "
                                "words from fleet/macdialog-cards.json, an agent's description when one arrives, and "
                                "the stalled call it was seen under. The Macs look only when a fleet call stalls or an "
                                "agent asks (mac_dialogs), never on a timer. Off: no cards; not in the Settings screen "
                                "(macdialogs.py, web/macdialogs.js)"},
    "macDialogPress": {"scope": "global", "type": "bool", "default": True,
                       "label": "The dialog's own buttons on a Mac dialog card: a tap on a paired device makes Fleet "
                                "Helper press exactly that button on that Mac, after checking the same dialog is still "
                                "there. Never for password or Touch ID dialogs; no agent can press. Off: the cards are "
                                "show only; not in the Settings screen (macdialogs.py, fleet/macdialogs.py press)"},
    "attentionVoice": {"scope": "global", "type": "enum", "values": ["on", "urgent", "off"], "default": "on",
                       "label": "Spoken attention requests: when an agent asks for him (ask_owner, a hard block), the "
                                "operator's voice says \"<agent> would like to talk about <topic>.\" on: routine ones "
                                "once in a real pause, urgent ones right after the reply that is playing and at most "
                                "twice more; urgent: only urgent ones; off: never (attention.py, web/attention.js)"},
    "replySummaries": {"scope": "global", "type": "bool", "default": False,
                       "label": "Catch-up summaries: three or more unheard replies of a session fold into one "
                                "summary bubble (a Sonnet summary, or headlines while it is made), shown and said "
                                "on arrival instead of the replies. Off (the default since Dec 10, 2026, at his "
                                "request, temporary): no bubble and no model call; each reply is shown and said by "
                                "itself, in order (pilesum.py, web/pileview.js); not in the Settings screen"},
    "permissionSummary": {"scope": "global", "type": "bool", "default": True,
                          "label": "Summary on permission cards: the agent's own description of what it wants to "
                                   "do (from its tool call in the transcript) and Claude Code's reason for asking, at "
                                   "the top of the card, or a plain note that none is available. Information only; "
                                   "the details and buttons are unchanged (permsummary.py); not in the Settings screen"},
    "liveHandoff": {"scope": "global", "type": "bool", "default": True,
                    "label": "Trial: live handoff. An agent passes him to another session (fleet hand_to), which talks "
                             "with him itself until it calls hand_back or he says \"next\" or \"back to the operator\" "
                             "as the whole utterance; not in the Settings screen (livehandoff.py, web/livehandoff.js)"},
    "handoffAuto": {"scope": "global", "type": "bool", "default": False,
                    "label": "Agents can pass me to other agents on their own (live handoff). Off by default: an agent "
                             "puts me through to another agent only when I ask for it or say yes to its offer "
                             "(livehandoff.py ask_refusal, web Settings > Agents)"},
    # B-070 (docs/features/buttons-hardware.md, his words in docs/private/quotes/buttons-hardware.md): the pinned
    # lab phone. Routing only: the per phone stop switch and the write allow list stay on each phone.
    "bleLabDevice": {"scope": "global", "type": "text", "max": 64, "default": None,
                     "label": "Phone agents use for Bluetooth: a device id (or name) from app_devices. When set, every "
                              "ble_ command goes to that phone only, never to the phone he is using, and is refused "
                              "while its app is not open (app/ble.py route). Reset: the phone in use"},
    # F-182 (docs/features/fleet.md, his words in docs/private/quotes/fleet.md): the Grok experiment's
    # one off switch, asked for on 2026-12-17.
    "grokEnabled": {"scope": "global", "type": "bool", "default": False, "fleet": True,  # fleet.py _grok_enabled
                    "label": "Experiment: Grok. Agents can ask xAI's Grok through its own command line tool, signed in "
                             "with his account (fleet grok_ask, fleet/tools/grok_relay.py). Off by default: off, every "
                             "Grok call is refused and nothing starts; not in the Settings screen"},
    # F-182 voice pipe (his words 2026-12-17): his push to talk
    # carried live to Grok's own voice mode on this Mac (app/grokpipe.py, web grokvoice.js).
    "grokVoicePipe": {"scope": "global", "type": "bool", "default": False,
                      "label": "Experiment: Grok's own voice. The Grokbot stop sends his push to talk live to Grok's "
                               "voice mode on this Mac and plays Grok's voice back (app/grokpipe.py). Needs "
                               "grokEnabled too. Off by default; not in the Settings screen"},
    "grokVoiceIn": {"scope": "global", "type": "text", "max": 80, "default": "BlackHole 2ch",
                    "label": "Grok voice pipe: the audio device Grok listens to (his voice is played into it). "
                             "'loopback' tests the pipe with no device"},
    "grokVoiceOut": {"scope": "global", "type": "text", "max": 80, "default": "BlackHole 16ch",
                     "label": "Grok voice pipe: the audio device Grok speaks into (captured and sent to his phone; "
                              "the Mac's output is switched to it during a call)"},
    # F-183 (docs/features/fleet.md, his words in docs/private/quotes/fleet.md): Grok's read-only
    # window into the fleet (fleet/grokview.py, its own small MCP server).
    "grokFleetView": {"scope": "global", "type": "bool", "default": False, "fleet": True,  # fleet/grokview.py
                      "label": "Experiment: Grok sees the fleet. The Grok Bot app may read which agents exist, "
                               "their state and who is waiting on him (never send, answer or change anything; "
                               "what it sees goes to xAI). Needs grokEnabled too. Off by default; not in the "
                               "Settings screen"},
    "grokPrivateAgents": {"scope": "global", "type": "text", "max": 400, "fleet": True,
                          "default": "*",
                          "label": "Grok fleet view: agents Grok sees by name and state only, never their asks "
                                   "or summaries (comma list; * means every agent, the default)"},
    # (fleet/reviewlists.py; Settings > Agents and you)
    "somedayReview": {"scope": "global", "type": "enum", "values": ["monthly", "weekly", "never"],
                      "default": "monthly", "fleet": True,  # read by the fleet only (fleet.py _weekly_lists)
                      "label": "Someday items come back: how often the things he put off with no date, and the "
                               "steps waiting on them, are brought back to him in the weekly review (monthly: the "
                               "first review of the month; weekly; never: they stay listed, just not brought up)"},
    "feedbackSession": {"scope": "global", "type": "text", "max": 80, "default": "",
                        "label": "Feedback notes (Dec 7, 2026): the session (its name or session id) that gets the "
                                 "note he writes or dictates after pressing and holding the agent's name in the app's "
                                 "header, with what the app showed at that moment; empty (the default): the hold does "
                                 "nothing (bridge feedback.py, web/feedback.js); not in the Settings screen"},
    "noticeFreshSec": {"scope": "global", "type": "number", "min": 0, "max": 600, "default": 20,
                       "label": "Seconds a notice at the top (\"X has something\") with something new in it stays on "
                                "top of the others whatever their priority, then takes its place in the "
                                "priority order; 0: off, priority order only (web/noticemotion.js); not in the UI"},
    "noticeOrder": {"scope": "global", "type": "enum", "values": ["line", "recent", "priority"], "default": "line",
                    "label": "Order of the notices at the top (\"X has something\"). line (default, Dec 17): next's own order, "
                             "the top one is the agent next would take him to, blocked first (web/nextline.js). recent: newest first by each session's newest reply or question, whatever its "
                             "kind, and only the newest one is shown, the rest behind \"+N more\" in the same order. "
                             "priority: as before (needs first, a new one on top for noticeFreshSec, two shown) "
                             "(web/noticeorder.js); not in the UI"},
    "rapidFire": {"scope": "global", "type": "bool", "default": False,
                  "label": "Lightning round, first called rapid fire mode (the lightning bolt in the app's header): "
                           "the app itself takes him to each agent that has something for him (a permission prompt, a "
                           "hard block, an ask_owner ask, the fleet's blocked verdict, a last reply that asks him "
                           "something, then a last reply he has not seen, heard or answered, from the last 48 hours, "
                           "on any Mac), says its name, and he hears why; when that agent starts working on his answer "
                           "he goes to the next. Nobody waiting: nothing happens. Never while he talks or has unsent "
                           "text. Off by default (web/rapidfire.js)"},
    "flowDefault": {"scope": "global", "type": "bool", "default": True,
                    "label": "Flow is how the app behaves by default ({owner}, Dec 15): with no Lightning round running "
                             "the app follows whoever he talks to and whoever needs him, moves him only on his send or "
                             "skip, rings a soft bell once when another agent is ready while he is busy, and after a "
                             "minute of quiet takes him there. Nobody is asked to prepare anything. Off: the bolt as "
                             "before (off, on, the selected agents) (web/flow.js); not in the UI"},
    # Flow's timing and switches ({owner}, Dec 17, L-299: tune them live). web/flow.js TUNING and
    # SWITCHES hold the same defaults and ranges; Settings > Agents and you > Flow shows them.
    "flowStayWaitSec": {"scope": "global", "type": "number", "min": 0, "max": 60, "step": 1, "default": 8,
                        "label": "Flow: seconds it waits for the agent's answer after he speaks to it, before it "
                                 "may take him on (0: no wait)"},
    "flowStayQuietSec": {"scope": "global", "type": "number", "min": 0, "max": 15, "step": 0.5, "default": 2,
                         "label": "Flow: seconds of quiet after any answer ends before it takes him to the next agent"},
    "flowBellQuietSec": {"scope": "global", "type": "number", "min": 0, "max": 300, "step": 5, "default": 60,
                         "label": "Flow: seconds of silence while he only listens before the bell rings and before "
                                  "it takes him to the agent that is ready (0: as soon as he is quiet)"},
    "flowStartedMin": {"scope": "global", "type": "number", "min": 0, "max": 480, "step": 5, "default": 60,
                       "label": "Minutes after he starts with an agent that it may ring the bell or speak up to "
                                "interrupt him; other agents wait quietly as their names at the top unless they "
                                "mark something important (0: only important ones)"},
    "flowOlderEvery": {"scope": "global", "type": "number", "min": 0, "max": 50, "step": 1, "default": 10,
                       "label": "Flow: every this many moves to another agent, go instead to the agent that has "
                                "waited on him longest, so older ones get a turn (0: off)"},
    "flowBell": {"scope": "global", "type": "bool", "default": True,
                 "label": "Flow: the soft bell when another agent is ready (off: no bell; the names at the top "
                          "still show who is ready)"},
    "flowCarry": {"scope": "global", "type": "bool", "default": True,
                  "label": "Flow may take him to the next agent by itself (off: he is never moved on his own; "
                           "the names at the top and the bell still tell him)"},
    "flowHoldOnQuestion": {"scope": "global", "type": "bool", "default": True,
                           "label": "Flow: when the agent he is with asked him something, never move him by "
                                    "itself; he leaves by answering or by his own next (off: 30 s of silence "
                                    "as for any reply)"},
    "poolUnheardReplies": {"scope": "global", "type": "bool", "default": True,
                           "label": "A reply he moved away from with less than half heard still needs him "
                                    "(off: leaving a stop settles what it presented, the Dec 6 rule)"},
    "visitNeedsStay": {"scope": "global", "type": "bool", "default": True,
                       "label": "TRIAL: passing through an agent by a swipe, a tap or a wake name counts as a visit only "
                                "after visitStaySec there, half of its reply heard, or a message sent; his next always "
                                "counts (off: every leave counts, as before)"},
    "visitStaySec": {"scope": "global", "type": "number", "min": 0, "max": 300, "step": 1, "default": 20,
                     "label": "TRIAL: seconds with an agent that make a pass through it a visit (visitNeedsStay)"},
    "flowOneQuickSec": {"scope": "global", "type": "number", "min": 1, "max": 10, "step": 0.5, "default": 3,
                        "label": "One: seconds for the quick second tap on the mode button that goes on to the "
                                 "other mode"},
    "roundFace": {"scope": "global", "type": "enum", "values": ["flow", "one"], "default": "flow",
                  "label": "The button's face with no Lightning round running: flow (the wave, everyone or the picked "
                           "agents) or one (the 1: he stays with the agent he is on, nobody else rings or pulls him). "
                           "A tap cycles Flow, Lightning round, One. Back to flow after 30 minutes without him "
                           "(web/flow.js NARROW_IDLE_MS); not in the UI"},
    "rapidAgent": {"scope": "global", "type": "text", "max": 80, "default": "off",
                   "label": "The selected agents' Lightning round (the bolt's second state, {owner}, Dec 8; until then "
                            "the single-agent round, Dec 6): a session id while it runs over one agent (its loops "
                            "asked back to back with no wait, each loop's Question: line in its voice; his answers "
                            "go in the background as [loop L-n]; a reply that needs him comes next), \"pick\" "
                            "while it runs over more or fewer agents (roundPick), or off. Set by the bolt's second "
                            "press, the sheet the bolt's hold opens in that state, a row's bolt or the open loops "
                            "list's Start (one agent, the saved selection untouched); the bolt's bottom left shows "
                            "how many agents are in. Cleared when the round ends or the mode goes off "
                            "(web/agentround.js, web/roundpick.js); not in the UI"},
    "roundPick": {"scope": "global", "type": "text", "max": 2000, "default": "first",
                  "label": "Who is in the selected agents' Lightning round ({owner}, Dec 8): first (never chosen: "
                           "the agent on screen alone), all, only:<name>@<mac>|... or except:<name>@<mac>|... "
                           "(lower case). Fewer than half checked is stored as only (a new agent stays out), "
                           "else as except (a new agent joins). Set by the sheet the bolt's hold opens in that "
                           "state. The regular round is always everyone (web/roundpick.js)"},
    "rapidLoops": {"scope": "global", "type": "enum", "values": ["off", "due", "all"], "default": "all",
                   "from_bool": {"true": "all", "false": "off"},
                   "label": "Lightning round also brings the fleet's open loops that wait on him (one agent's loops "
                            "together; overdue, today, tomorrow, due within dueSoonDays, then priority, then oldest; "
                            "due ones after asks and replies, the rest (no date or a far one) only when nothing else "
                            "is left, 5 per round), read "
                            "as one line after the agent's name; his answer goes to the agent as [loop L-n] and the "
                            "loop is not offered again for 24 hours unless its text changes. all (default since "
                            "{owner}, Dec 6, 9:47 AM): every loop waiting on him; due: only loops due within "
                            "dueSoonDays (overdue included); "
                            "off: none. Never his to-dos or messages (Kind: to-do or message), never deferred or "
                            "blocked ones. The bolt counts the agents with a loop on him, on or off. A stored true "
                            "or false means all or off (bridge loopfeed.py, web/loopround.js)"},
    "afterthought": {"scope": "global", "type": "bool", "default": True,
                     "label": "Lightning round afterthoughts: a message he starts right after his send "
                              "moved him, before the new agent has been speaking for afterthoughtMs (or within 4 s of "
                              "the move when nothing is spoken there), goes to the agent he just answered and a chip "
                              "says so; he stays where the round put him. A talk started before the move always goes "
                              "to the agent he started it with. Off: only that last rule (web/afterthought.js); not "
                              "in the Settings screen"},
    "afterthoughtMs": {"scope": "global", "type": "number", "min": 0, "max": 10000, "default": 1000,
                       "label": "The afterthought buffer in milliseconds: how long after the new agent starts "
                                "speaking (its name or its opening, whichever sounds first) a message he starts still "
                                "goes to the agent he just answered (default 1000; web/afterthought.js); not in the "
                                "Settings screen"},
    "roundAutoNextAfterNews": {"scope": "global", "type": "bool", "default": True,
                               "label": "TRIAL: in Lightning round, a stop that only updates him (news, or an "
                                        "owed answer that asks nothing; no question, prompt, block, ask, loop or "
                                        "opening) moves on by itself roundAutoNextBeatMs after its last sentence "
                                        "has played. Never after any action of his there, a pause, a scroll, his "
                                        "talk or unsent text, with talk-back muted, or twice for the same stop. "
                                        "Off: every stop waits for his next as before (web/roundautonext.js); not "
                                        "in the Settings screen"},
    "roundAutoNextBeatMs": {"scope": "global", "type": "number", "min": 0, "max": 10000, "default": 700,
                            "label": "The beat in milliseconds between the end of an update's speech and the "
                                     "round's own move on (default 700; web/roundautonext.js); not in the "
                                     "Settings screen"},
    "longAckIsNews": {"scope": "global", "type": "bool", "default": True, "bridge": True,  # read by the bridge only
                      "label": "TRIAL (watch for false triggers): a reply "
                               "marked [ack] that runs past two sentences as heard (code left out, a list item one "
                               "sentence), or that ends by asking him something, is sent on as [news]: spoken, a "
                               "notice, unseen, a round stop, played on his visit. Each one is logged "
                               "reply-kind-upgraded. Off: an [ack] of any length is shown only, as before "
                               "(bridge quietmode.long_ack); not in the Settings screen"},
    "rapidExcludeOperator": {"scope": "global", "type": "bool", "default": False,
                             "label": "Leave the operator out of his line entirely: never a stop, never the next agent, "
                                      "not in the bolt's number (off by default since Dec 17, L-299). Off: the operator "
                                      "counts only with its own content (its own ask_owner ask, hard block, terminal prompt "
                                      "or loops), never with a stop made only of its replies, where a relay of another "
                                      "agent's need would show (asked by {owner} on Dec 17: the operator is heard when it "
                                      "brings its own content, not a relay of another session's). On was the default from Dec 6 to Dec 17. Its notices, prompt card, owed "
                                      "answers, its loops in the open loops list and a round for one agent on it stay "
                                      "(web/rapidfire.js withoutOperator)"},
    "roundCompleteSound": {"scope": "global", "type": "enum", "values": ["a", "b", "c", "d", "e", "f", "g", "h", "off"], "default": "off",
                           "label": "The sound when Lightning round is complete (back down to zero; he stays on the "
                                    "session and nothing is spoken, {owner}, Dec 6): off by default (\"not just yet\"), "
                                    "a a sparkle to a soft bell, b a crackle and a warm two-note resolve, c a zing with a shimmer "
                                    "tail, d three glittering ticks and a major chord; e to h a small friendly lightning bolt (\"None of them "
                                    "sound like a lightning bolt\", Dec 6): e a crack and a soft rumble, f a bzzt zap and a "
                                    "tiny grumble, g a cartoon double crack and an upward flick, h a crack, a rumble and one "
                                    "soft bell ping. Never when "
                                    "talk-back is muted (web/roundsound.js); not in the Settings screen"},
    "roundToggleSound": {"scope": "global", "type": "enum", "values": ["e", "i", "j", "k", "l", "m", "n", "o", "p", "off"], "default": "j",
                         "label": "The sound when he turns Lightning round on or off himself (the bolt, a button, the "
                                  "triple press, an agent at his word), never a bell or chime ({owner}, Dec 10: \"just the "
                                  "thunder clap, but not the chime\"; the round-cleared sound stays roundCompleteSound): "
                                  "e a crack and a soft rumble, i a clap (one sharp close crack alone), j a crack and a "
                                  "short roll (the round-cleared sound h without its bell; default), k a distant low roll "
                                  "of thunder, l a quick double crack and a short grumble; off silent. Never when talk-back "
                                  "is muted. Settings > Sounds has a Play and a Use button for each (web/roundsound.js)"},
    "roundToggleExit": {"scope": "global", "type": "enum", "values": ["same", "lower"], "default": "same",
                        "label": "The Lightning round switch sound on exit: same (default: the same sound both ways) or "
                                 "lower (the same sound about three semitones lower when leaving). Not asked for; not in "
                                 "the Settings screen (web/roundsound.js)"},
    "roundEndSound": {"scope": "global", "type": "enum", "values": ["a", "b", "c", "off"], "default": "a",
                      "label": "The short soft sound when he presses next in Lightning round while stops are still "
                               "counted but nobody can be gone to at that instant (no ready opening, no agent to wait "
                               "at). A next in a round that is truly cleared plays the round-cleared sound "
                               "(roundCompleteSound) instead, since Dec 10; with that set off, this one. Every press: "
                               "a a soft low double tap, b a short falling two-note, c a muted thunk; off gives the "
                               "press's old nothing thud. Silent when talk-back is muted (the thud then, as before); "
                               "not in the Settings screen (web/roundend.js)"},
    # Retired Dec 9, 2026, 7:55 PM (no list item is a Lightning round stop; its agent prepares): no
    # effect; kept so a page that still pushes it is not refused.
    "roundListWeave": {"scope": "global", "type": "bool", "default": True, "retired": True,
                       "label": "No effect since Dec 9, 7:55 PM (no list item is a round stop; its agent prepares). "
                                "Until then: Lightning round brings his lists too (H-047, Dec 8): after every two agent "
                                "questions one item, the lists alternating, most important first; a skipped item to the "
                                "bottom of its own list; once the questions are done, three at a time. Each list stop is "
                                "the list round for that one item (the same words and answers). Off: the round "
                                "brings agent questions only, as before. Not in the Settings screen (web/listweave.js)"},
    "listRound": {"scope": "global", "type": "enum", "values": ["off", "todos", "all"],
                  "default": "all",
                  "label": "The list round: his own lists (to-dos and any list an extension adds), one item at "
                           "a time, spoken, one answer each, started from the open loops list (the bolt held); "
                           "its own count, never on the bolt. all (default), one list by its name, or off; a "
                           "stored both reads as all (bridge listround.py, web/listround.js)"},
    "dueSoonDays": {"scope": "global", "type": "number", "min": 0, "max": 60, "default": 7,
                    "label": "A loop's due date means urgency only as it approaches (a date a year out is not "
                             "urgent now): overdue, today, tomorrow and within this many days come first and count as due in "
                             "Lightning round; a date farther out sorts with the loops that have none (by "
                             "Priority, then oldest). Local calendar days (fleet/loopfeed.py due_tier, "
                             "web/loopslist.js dueTier); not in the UI"},
    "contextFilter": {"scope": "global", "type": "bool", "default": True,
                      "label": "Lightning round and the list round bring only the loop questions he can deal "
                               "with where he is now (GTD pass 1b, {owner}, Dec 8): a loop whose Context: is voice, "
                               "screen, desk or shop comes only when that context fits. Where he is: driving mode "
                               "means voice only; else voice and screen, plus desk and shop inside the saved place "
                               "named shop, desk inside the one named home, desk when he last used a Mac; his "
                               "location unknown means every context. Untagged loops always come; counts never "
                               "change. On by default; off brings every loop as before (bridge herenow.py, "
                               "web/loopround.js); not in the UI"},
    "loopsSort": {"scope": "global", "type": "enum", "values": ["priority", "agent", "time"],
                  "default": "priority",
                  "label": "The open loops list's order (the bolt held): priority (overdue and due within "
                           "dueSoonDays first, then "
                           "priority, then oldest), agent (grouped, the agent with the most urgent item first) or "
                           "time (shortest estimate first; none last). {owner}, Dec 6 (web/loopslist.js)"},
    "fastAck": {"scope": "global", "type": "bool", "default": True,
                "label": "Quick acknowledgement: the moment he sends a message, a small fast model kept warm on the "
                         "Mac says one short line in the agent's voice that he was heard and what it will look at "
                         "(no facts, never an answer); skipped for short or yes-type messages and when the agent "
                         "speaks first. On by default ({owner}, 2026-12-06; bridge fastack.py, web/fastack.js)"},
    "fastAckDelayMs": {"scope": "global", "type": "number", "min": 0, "max": 5000, "default": 1500,
                       "label": "Quick acknowledgement: the shortest time in milliseconds from his send to the "
                                "line being spoken (a long message adds a little, up to 2800 ms); 0 speaks it as "
                                "soon as it is ready; a floor keeps it from feeling too fast "
                                "(bridge fastack.py floor_ms); not in the UI"},
    "phoneAlerts": {"scope": "device", "type": "bool", "default": True,
                    "label": "Pop-ups for attention alerts (priority 2 and 3) on this device: who it is from and a short "
                             "line, a tap opens that session. Silent: never a sound or a voice. In quiet hours "
                             "only priority 3; priority 2 waits until 8 AM (phonealerts.py)"},
    # Demo mode (web/demotouch.js), per device; an agent may switch it on his word (Dec 16, 3:35 PM: an
    # agent could not turn it on for his demo).
    "demoTouches": {"scope": "device", "type": "bool", "default": False,
                    "label": "Demo mode: draws each touch on the screen (a dot, a comet trail for swipes, a line "
                             "for two fingers) so a recording or a shared screen shows what he does"},
    "pressSounds": {"scope": "device", "type": "bool", "default": True,
                    "label": "Remote buttons (Bluetooth, Flic): a short sound when a press and its release are taken, a soft thud when nothing came of it"},
    # Off by default since 2026-12-06 (the owner, Dec 3)
    # his Nov 30 choice, B-053).
    "doublePressNext": {"scope": "device", "type": "bool", "default": False,
                        "label": "Bluetooth talk button and on-screen mic: while an agent is speaking (playing, not paused), "
                                 "a double press goes to the next message, whatever the double press is set to; paused or "
                                 "nothing speaking, it does what the double press is set to. Off (the default): always what it is set to"},
    "pauseOtherMedia": {"scope": "device", "type": "bool", "default": True,
                        "label": "Bluetooth talk button outside the app (locked, or in another app): with nothing of ours "
                                 "speaking or paused, a single tap pauses music, a podcast or a video playing in another app. "
                                 "It never starts playback and never touches a call. iPhone app (2026-12-03 build and later)"},
    "buttonHoldBackSec": {"scope": "device", "type": "number", "min": 0, "max": 4, "step": 0.5, "default": 0.5,
                          "label": "Remote button: seconds a talk waits after release, so a tap can send it silently or two taps cancel it (0: send at once)"},
    "slipWindowSec": {"scope": "device", "type": "number", "min": 0, "max": 2, "step": 0.1, "default": 0.5,
                      "label": "Trial: after a talk of 3 s or more (any talk button, the screen's mic, the lock screen), "
                               "seconds after the release in which pressing and holding again continues the same message "
                               "instead of sending it; its end sound waits that long (0: off); not in the Settings screen "
                               "(web/holdback.js)"},
    "stuckHoldMin": {"scope": "device", "type": "number", "min": 1, "max": 120, "step": 1, "default": 30,
                     "label": "Bluetooth talk button: minutes it may stay held before it is taken as stuck and the "
                              "talk ends (what was said is sent; a hold silent all along is dropped). A hold never "
                              "ends on silence; his release ends it. Not in the Settings screen (web/stuckguard.js)"},
    "buttonMap": {"scope": "device", "type": "buttonmap", "default": None,
                  "label": "What each Bluetooth button does: per button a press and a hold action, and what 2 or more quick "
                           "presses do (presses; a talk button's default: n presses pick pinned agent n - 1, and while an agent is "
                           "speaking a double press goes to the next message only with doublePressNext on (off by default); a side button's: nothing; "
                           "iPhone app only)"},
    "lockTalkPath": {"scope": "global", "type": "bool", "default": True,
                     "label": "Internal: lock screen talk (Apple Push to Talk) for paired buttons on the phone; false turns "
                              "it off everywhere (a kill flag, not shown in the app)"},
    "talkMuted": {"scope": "device", "type": "bool", "default": False,
                  "label": "Muted: mic and voice off on this device. Nothing is spoken (replies show as text), and the "
                           "microphone is closed: wake word, hands-free and the always-on mic stop, and a talk press records "
                           "nothing. Unmuting brings back the mic state from before"},
    "outsideCapture": {"scope": "device", "type": "enum", "values": ["always", "ptt"], "default": "always",
                       "label": "Bluetooth button outside the app (iPhone): always (the always-on mic: once the app has "
                                "been opened it keeps the mic on, the orange dot stays lit and it uses some battery; a press "
                                "records at once with no Apple chimes; the audio is dropped on the phone unless a press or a "
                                "listening mode is on) or ptt (Apple Push to Talk for every press, as before)"},
    "alwaysOnMic": {"scope": "device", "type": "enum", "values": ["phone", "headset"], "default": "phone",
                    "label": "Which mic the always-on mic uses (iPhone): phone (the iPhone's own mic; AirPods stay in "
                             "high-quality music mode) or headset (the headset's mic; AirPods switch to call quality while it runs)"},
    "audioLock": {"scope": "device", "type": "enum", "values": ["call", "callPlain", "callSolo"],
                  "default": "call",
                  "label": "iPhone build 18 and later: the one audio setup the app holds steadily while it is on (never "
                           "changed by a press, a reply or the background). call (Standard, the default): AirPods mic, AirPods "
                           "in call quality, other apps' music keeps playing at call quality, echo cancelling. callPlain "
                           "(No echo cancelling): lets Maps speak directions; driving mode switches to it and back to the "
                           "mode before when it turns off (noisy places transcribe worse). "
                           "callSolo (Call mode, app audio only): like Standard, other apps' music stops"},
    "lockCueMode": {"scope": "global", "type": "enum", "values": ["vp", "standard", "begin"], "default": "standard",
                    "label": "Internal: how a locked Bluetooth press's recording engine plays the listening sound (vp: voice "
                             "processing on; standard: the thirteenth build's engine; begin: vp started at the begin of the "
                             "transmission). Fourteenth iPhone build and later; not shown in the app"},
    "lockListenGainDb": {"scope": "global", "type": "number", "min": 0, "max": 30, "default": 0,
                         "label": "Internal: plain gain in dB on the listening tone while a locked press transmits (iOS "
                                  "plays app audio about 30 dB quieter on the speaker then). Same samples and pitch, only "
                                  "louder; peak capped at -12 dBFS. 0 matches the in-app level. Sixteenth iPhone build and "
                                  "later; not shown in the app"},
    "lockThinkingGainDb": {"scope": "global", "type": "number", "min": 0, "max": 33, "default": 0,
                           "label": "Internal: plain gain in dB on the original thinking pad handed to the app while it "
                                    "is away (same pitch and sound, only louder; peak capped at -12 dBFS). 0 matches "
                                    "the in-app level; not shown in the app"},
    "cueLouderThinkingDb": {"scope": "global", "type": "number", "min": 0, "max": 30, "default": 6,
                            "label": "Internal: how much louder in dB the thinking sound plays on a loudspeaker (the "
                                     "phone's speaker, CarPlay, AirPlay) or in driving mode (same sound, peak capped at "
                                     "-12 dBFS; voice/web/cueplan.js); not shown in the app"},
    "cueLouderListeningDb": {"scope": "global", "type": "number", "min": 0, "max": 30, "default": 6,
                             "label": "Internal: how much louder in dB the listening sound plays on a headset in driving "
                                      "mode (on a loudspeaker it does not play at all; voice/web/cueplan.js); not shown "
                                      "in the app"},
    "pauseForNav": {"scope": "global", "type": "enum", "values": ["driving", "always", "off"], "default": "driving",
                    "label": "Internal: while a navigation app (Apple Maps) says a direction, the agent's spoken reply "
                             "pauses and, about a second after it ends, starts the interrupted sentence again "
                             "(the Action button's reply continues from the same spot) (iPhone app, "
                             "NavPause.swift). driving: only in driving mode; always; off. Any other app's audio "
                             "that starts during a reply counts; audio already playing when the reply starts "
                             "(music) is ignored, so a direction over music is not detected; not shown in the app"},
    "lockTalkHoldSec": {"scope": "global", "type": "number", "min": 0, "max": 3600, "default": 600,
                        "label": "Internal: after a lock screen talk transmission the agent stays the channel's speaker "
                                 "this many seconds past the last use, so iOS keeps the audio session and the headset "
                                 "with the phone; 0 turns it off (not shown in the app)"},
    # Page settings that were this device's own until 2026-11-26 (Settings > Listening, Thinking
    # sound, Connection lost sound): now synced like the others, so agents can read and set them.
    "speakHere": {"scope": "device", "type": "bool", "default": False,
                  "label": "Speak on this device always, even when he last used another"},
    "bargeIn": {"scope": "device", "type": "bool", "default": True,
                "label": "Barge-in: talking over a reply stops it"},
    "handedness": {"scope": "device", "type": "enum", "values": ["left", "right"], "default": "left",
                   "label": "Handedness (Dec 6, 2026): the playback row's order on this device, for the thumb of the "
                            "hand that holds the phone. left (default): speed, then the playback buttons, then the "
                            "status pill at the right edge; right: the status pill at the left, the speed at the right "
                            "(web/handedness.js)"},
    "interruptOnSpeak": {"scope": "device", "type": "bool", "default": False,
                         "label": "Barge-in also interrupts the session's turn"},
    "cuesOn": {"scope": "device", "type": "bool", "default": True,
               "label": "Play sounds while waiting (tick, chime and the thinking sound)"},
    "cuesDb": {"scope": "device", "type": "number", "min": -36, "max": -6, "step": 1, "default": -24,
               "label": "Volume of the app's short sounds, in dB"},
    "listenSound": {"scope": "device", "type": "bool", "default": True,
                    "label": "Soft listening sound while he is being recorded"},
    # The owner, 2026-12-08 (labels approved about 12:17 AM): one volume for both loops and a switch
    # that raises them in noisy places (voice/web/loopvolume.js).
    "thinkListenDb": {"scope": "device", "type": "number", "min": -30, "max": 12, "step": 1, "default": 0,
                      "label": "Thinking and listening sounds: their own volume in dB on top of the sound volume "
                               "(0 is the usual level, -30 is silent, up to +12; peaks stay capped)"},
    "thinkListenNoise": {"scope": "device", "type": "bool", "default": False,
                         "label": "Louder in noisy places: the thinking and listening sounds rise with the background "
                                  "noise heard in his own recent talks (the mic is never opened for it); off by default"},
    # Off by default since 2026-12-05 (the owner)
    # a device that had it on is turned off once
    # (SettingsStore.migrate_back_online_off, and the page's catchup.js migrateBackOnlineOff).
    "backOnlineSay": {"scope": "device", "type": "bool", "default": False,
                      "label": "After the Mac was out of reach, one short spoken line if something was waiting (off by default)"},
    "linkLostSec": {"scope": "device", "type": "number", "min": 5, "max": 60, "step": 5, "default": 10,
                    "label": "Connection lost sound: seconds out of reach before it plays"},
    # Speech detection: this device's own (localStorage only) until 2026-12-12, when their sliders left
    # the Settings page (the owner); synced from then
    # so agents can still read and set them. A device's own earlier value is pushed on its next sync.
    "speechThreshold": {"scope": "device", "type": "number", "min": 0.4, "max": 0.9, "step": 0.05, "default": 0.6,
                        "label": "Speech detection threshold: how sure the detector must be that it hears speech "
                                 "(higher ignores more background noise such as cars or a TV); web/vad.js"},
    "minSpeechMs": {"scope": "device", "type": "number", "min": 200, "max": 1000, "step": 50, "default": 400,
                    "label": "Minimum speech in milliseconds: shorter sounds are not taken as speech; web/vad.js"},
    # The iPhone shell's own Connection screen (LinkShell.swift). The phone is the truth: the page
    # reports these (PUT /api/settings/native, voice/web/link.js); an agent's change is kept
    # pending until the page applies it through Capacitor.Plugins.Link and reports back.
    "linkEnabled": {"scope": "device", "type": "bool", "default": False, "native": "link",
                    "label": "iPhone app, Connection screen: Connect without Tailscale. It takes effect the next "
                             "time the app starts. An agent's change is pending until the phone applies it; turning "
                             "it off is refused while the phone reports Tailscale not answering, and turning it on "
                             "with the route on link only follows linkMode's rule"},
    "linkMode": {"scope": "device", "type": "enum", "values": ["auto", "tailscale", "link"], "default": "auto",
                 "native": "link",
                 "label": "iPhone app, Connection screen: the route while Connect without Tailscale is on. auto "
                          "(Tailscale when it answers, else the link), tailscale (Tailscale only), link (the link "
                          "only, no fallback). Agents: link is refused unless a Mac is paired and the phone reported "
                          "the link connected in the last 5 minutes; tailscale is refused while the phone reports "
                          "Tailscale not answering. Pending until the phone applies it"},
    "linkStatus": {"scope": "device", "type": "report", "readonly": True, "default": None, "native": "link",
                   "label": "iPhone app, read only: the phone's own report of its connection: switch (stored), "
                            "enabled (running this launch), mode, state (link: off, connecting, direct, relayed, "
                            "refused, down), route (the last one used), tailscale (answering), line, and macs (the "
                            "paired Macs, the first in use), and from iPhone builds with AppControl.shellSettings: "
                            "keepAwake, lockProbe, bridgeURLSet (iOS Settings app). Pairing and removing a Mac and "
                            "the bridge URL stay his, on the phone"},
    "keepAwake": {"scope": "device", "type": "bool", "default": True, "native": "shell",
                  "label": "iPhone app (iOS Settings > Agent Operator): keep the screen awake while the app is open. "
                           "Needs an iPhone build with AppControl.setShellSetting (after build 2026-11-26); an older "
                           "build does not report it and the bridge refuses the change. Pending until applied"},
}


def fill_owner(schema: dict, owner: str) -> None:
    """The labels say whose word each setting is (a {owner} placeholder): his name from site.json
    owner_name, never a name in code. In place; a label with no {owner} is left as it is."""
    for v in schema.values():
        if "{owner}" in str(v.get("label") or ""):
            v["label"] = v["label"].replace("{owner}", owner)


fill_owner(SCHEMA, site.owner_name())

# Native keys the page applies (link.js) and reports; their entries may carry pending, applied, error.
NATIVE_KEYS = {"linkEnabled": "switch", "linkMode": "mode", "keepAwake": "keepAwake"}  # key -> report field
ROUTE_KEYS = ("linkEnabled", "linkMode")  # the ones that can cut the phone off (link_refusal)
LINK_UP = ("direct", "relayed")
LINK_FRESH_SEC = 300  # a "link connected" report older than this does not count
READONLY_TEXT = ("{key} is read only: the phone reports it. Pairing and removing a paired Mac stay in "
                 "{owner}'s hands, on the phone (the Connection screen).")

# The one button catalogue (voice/web/buttonactions.js, the same table as the app's
# ButtonActionsPure.swift): which action may go on a press or a hold. Read from the page's file
# between its catalogue markers, so the three never drift (web/tests/buttonactions.test.mjs).
BUTTON_TARGETS = ("screen", "operator", "last")
# The multi-press gap floor (buttonmap.js GAP_MIN_MS): his Pryme's presses reach the phone on a
# 390 ms grid, so a fast double press measures a 390 ms gap; under 450 it would split in two.
BUTTON_GAP_MIN = 450
_CATALOGUE_JS = Path(__file__).resolve().parents[2] / "web" / "buttonactions.js"


def load_button_catalogue(path: Path = _CATALOGUE_JS) -> dict | None:
    try:
        m = re.search(r"// catalogue:begin\nexport const CATALOGUE = (.*?);\n// catalogue:end", path.read_text(), re.S)
        cat = json.loads(m.group(1)) if m else None
    except (OSError, ValueError):
        return None
    return cat if isinstance(cat, dict) and isinstance(cat.get("actions"), list) else None


BUTTON_CATALOGUE = load_button_catalogue()
if BUTTON_CATALOGUE:
    # Agents read the choices from the schema (fleet app_buttons): id, words, where, locked.
    SCHEMA["buttonMap"]["actions"] = [
        {k: a.get(k) for k in ("id", "label", "group", "press", "hold", "locked", "note")}
        for a in BUTTON_CATALOGUE["actions"] if a.get("id") != "none" and (a.get("press") or a.get("hold"))]
    SCHEMA["buttonMap"]["targets"] = list(BUTTON_TARGETS)
    # Press counts on a talk button (buttonactions.js defaultPress): the defaults, and what else fits.
    SCHEMA["buttonMap"]["presses"] = {
        "counts": "2 to 10 quick presses of any button (a talk button's and a side button's defaults differ); "
                  "on a talk button also 1, its single press (unset: pause or resume the reply, else play the latest)",
        "values": "any press action id, agent:<session id> for one agent, or null for nothing; for 1 also "
                  "\"default\" (back to the built-in single press)",
    }

# Safety gates: never settable through the store, whatever the caller.
SAFETY = re.compile(r"pair|approv|permission|allow|trust|grant|token|secret|auth|^ble|bluetooth|^devices?$|unlock|"
                    r"skip|danger", re.I)
SAFETY_TEXT = ("{key} gates safety (pairing, approvals, the Bluetooth allow list, permission modes, "
               "device trust): only {owner} changes it, in the app or on the Mac. It is not a setting here.")
ELSEWHERE = {"voice": "set_default_voice or set_session_voice (/api/voices/defaults, /api/sessions/{id}/voice)",
             "speed": "set_default_voice or set_session_voice (/api/voices/defaults, /api/sessions/{id}/voice)",
             "systemVoice": "set_default_voice (/api/voices/defaults)",
             "greeting": "set_session_voice (/api/sessions/{id}/voice)",
             "pins": "pin_session (/api/roster/pins)",
             "nicknames": "set_session_nicknames"}

MAX_PHRASES = 12
MAX_PHRASE = 40
SCOPE_RE = re.compile(r"^(global|device:[A-Za-z0-9_.-]{1,64}|session:[A-Za-z0-9_-]{1,64})$")


class SettingError(Exception):
    def __init__(self, status: int, code: str, message: str, **extra):
        super().__init__(message)
        self.status, self.code, self.message, self.extra = status, code, message, extra

    def body(self) -> dict:
        return {"ok": False, "code": self.code, "message": self.message, "detail": self.message, **self.extra}


def scope_kind(scope: str) -> str:
    return scope.split(":", 1)[0]


def _norm_phrase(s: str) -> str:
    """As the page's wake.js norm: lower case, letters, digits, apostrophes, single spaces."""
    s = re.sub(r"[^a-z0-9' ]+", " ", str(s).lower().replace("’", "'"))
    return " ".join(s.split())


def check_value(key: str, value):
    """The value as stored, or raises SettingError (400) in plain words."""
    spec = SCHEMA[key]
    t = spec["type"]
    bad = lambda why: SettingError(400, "bad_value", f"{key}: {why}", key=key)  # noqa: E731
    if t == "bool":
        if not isinstance(value, bool):
            raise bad("true or false.")
        return value
    if t == "enum":
        if isinstance(value, bool) and spec.get("from_bool"):  # an older on/off form of the same setting
            value = spec["from_bool"]["true" if value else "false"]
        if value not in spec["values"]:
            raise bad(f"one of {', '.join(spec['values'])}.")
        return value
    if t == "number":
        if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
            raise bad(f"a number from {spec['min']} to {spec['max']}.")
        if not spec["min"] <= value <= spec["max"]:
            raise bad(f"from {spec['min']} to {spec['max']} (got {value}).")
        v = float(value)
        if spec.get("step"):
            # 0.7, not 0.7000000000000001. float() again: with a whole step (cuesDb, thinkListenDb,
            # linkLostSec) round() gives an int, which has no is_integer() before Python 3.12
            # (Dec 8: every phone save of its device settings failed with a 500).
            v = float(round(round(v / spec["step"]) * spec["step"], 6))
        return int(v) if isinstance(value, int) and v.is_integer() else v
    if t == "text":
        if not isinstance(value, str) or any(ord(c) < 32 or ord(c) == 127 for c in value):
            raise bad("one line of plain text.")
        v = " ".join(value.split())
        if not v or len(v) > spec["max"]:
            raise bad(f"1 to {spec['max']} characters.")
        return v
    if t == "phrases":
        if isinstance(value, str):
            value = re.split(r"[,;\n]", value)
        if not isinstance(value, list) or not all(isinstance(x, str) for x in value):
            raise bad("a list of short phrases.")
        out = []
        for x in value:
            n = _norm_phrase(x)
            if n and n not in out:
                out.append(n)
        if not out or len(out) > MAX_PHRASES or any(len(x) > MAX_PHRASE for x in out):
            raise bad(f"1 to {MAX_PHRASES} phrases, each up to {MAX_PHRASE} characters.")
        return out
    if t == "buttonmap":
        return check_button_map(value, bad)
    raise bad("unknown type")  # pragma: no cover


MAX_BUTTON_DEVICES = 8
MAX_BUTTONS = 16
_PLAIN = re.compile(r"^[A-Za-z0-9_.:|-]{1,80}$")


MAX_PRESSES = 10
_AGENT_PICK = re.compile(r"^agent:[A-Za-z0-9_.:-]{1,80}$")


# Press count defaults, version 2 (2026-11-19 evening; buttonmap.js PRESS_DEFAULTS_V): n >= 2
# presses pick pinned agent n - 1. Version 1 (a map without "pv": 2) meant a double press swaps to
# the previous agent where "2" was not stored; such a map keeps that, written out, as it comes in
# (check_button_map) or as the bridge starts (SettingsStore.migrate_press_defaults).
PRESS_DEFAULTS_V = 2
V1_PRESSES = {"2": "swap"}
TALK_HOLDS = {"talk", "quiet"}  # buttonactions.js TALK_IDS: a button whose hold talks counts presses


def default_press(n: int, role: str = "talk"):
    """What n quick presses do by default (buttonactions.js defaultPress): on a talk button a double
    press goes to the next agent (nextUrgent, Dec 17; the catalogue's defaults.presses), n >= 3
    picks pinned agent n - 1; on a side button
    (its hold does not talk) every count is nothing until set (2026-11-19)."""
    if role != "talk":
        return None
    d = ((BUTTON_CATALOGUE or {}).get("defaults") or {}).get("presses") or {}
    if str(n) in d:
        return d[str(n)]
    return f"pin{n - 1}" if 3 <= n <= MAX_PRESSES else None


if BUTTON_CATALOGUE:
    SCHEMA["buttonMap"]["presses"]["defaults"] = {str(n): default_press(n) for n in range(2, MAX_PRESSES + 1)}
    SCHEMA["buttonMap"]["presses"]["sideDefaults"] = {str(n): None for n in range(2, MAX_PRESSES + 1)}


def check_presses(value, allowed_press, bad, role: str = "talk"):
    """A talk button's press counts (buttonmap.js cleanPresses): {"2": id, ...} for 2 to 10
    presses; an id is a press action, "agent:<session id>", or None (Nothing). A count set to
    its default is not stored. None or {}: all default."""
    if value in (None, {}):
        return None
    if not isinstance(value, dict):
        raise bad('presses is {"2": action, "3": action, ...} (2 to 10 quick presses).')
    out = {}
    for k, v in value.items():
        if str(k) == "1" and role == "talk":
            # A talk button's single press (B-022, Dec 5: "Sure, might as well make single press be
            # configurable."; buttonmap.js cleanPresses): stored as chosen, None (Nothing) included;
            # "default" (the built-in pause, resume or play the latest) is not stored.
            if v == "default":
                continue
            if v in ("", "none"):
                v = None
            if v is not None and not (isinstance(v, str) and (v in allowed_press or _AGENT_PICK.match(v))):
                raise bad(f"'{v}' cannot go on a single press. Allowed: a press action ({', '.join(sorted(allowed_press))}), "
                          "agent:<session id>, none, or default.")
            out["1"] = v
            continue
        if not str(k).isdigit() or not 2 <= int(k) <= MAX_PRESSES or str(int(k)) != str(k):
            raise bad(f"presses: '{k}' is not a press count (2 to {MAX_PRESSES}).")
        if v in ("", "none"):
            v = None
        if v is not None and not (isinstance(v, str) and (v in allowed_press or _AGENT_PICK.match(v))):
            raise bad(f"'{v}' cannot go on {k} presses. Allowed: a press action ({', '.join(sorted(allowed_press))}), "
                      "agent:<session id>, or none.")
        if v != default_press(int(k), role):
            out[str(int(k))] = v
    return out or None


def check_button_map(value, bad):
    """The page's button map (buttonmap.js normalizeMap shape), checked against the catalogue:
    {target, gapMs, devices: {<device id>: {name, buttons: {<key>: {press, hold}}}}}. An action
    not allowed in its place is refused by name (the page would silently drop it)."""
    cat = BUTTON_CATALOGUE
    if not cat:
        raise bad("the bridge cannot read the button catalogue (voice/web/buttonactions.js), so it takes no change.")
    allowed = {w: {a["id"] for a in cat["actions"] if a.get(w) and a["id"] != "none"} for w in ("press", "hold")}
    if not isinstance(value, dict):
        raise bad("an object: {target, gapMs, devices: {<device id>: {name, buttons: {<key>: {press, hold}}}}}.")
    target = value.get("target", "screen")
    if target not in BUTTON_TARGETS:
        raise bad(f"target is one of {', '.join(BUTTON_TARGETS)}.")
    gap = value.get("gapMs", BUTTON_GAP_MIN)
    if isinstance(gap, bool) or not isinstance(gap, (int, float)) or not math.isfinite(gap):
        raise bad(f"gapMs is a number of milliseconds ({BUTTON_GAP_MIN} to 800).")
    devices = value.get("devices", {})
    if not isinstance(devices, dict) or len(devices) > MAX_BUTTON_DEVICES:
        raise bad(f"devices is an object of at most {MAX_BUTTON_DEVICES} devices.")
    out = {"target": target, "gapMs": int(min(800, max(BUTTON_GAP_MIN, round(gap)))), "pv": PRESS_DEFAULTS_V, "devices": {}}
    for did, d in devices.items():
        if not _PLAIN.match(str(did)) or not isinstance(d, dict):
            raise bad("a device is {<device id>: {name, buttons}}.")
        name = d.get("name", "")
        if not isinstance(name, str) or len(name) > 80 or any(ord(c) < 32 for c in name):
            raise bad("a device name is one line, up to 80 characters.")
        buttons = d.get("buttons", {})
        if not isinstance(buttons, dict) or len(buttons) > MAX_BUTTONS:
            raise bad(f"buttons is an object of at most {MAX_BUTTONS} buttons.")
        clean = {}
        for key, b in buttons.items():
            if not _PLAIN.match(str(key)) or not isinstance(b, dict):
                raise bad("a button is {<key>: {press, hold}}.")
            pair = {}
            for where in ("press", "hold"):
                a = b.get(where)
                if a in (None, "", "none"):
                    pair[where] = None
                elif not isinstance(a, str) or a not in allowed[where]:
                    raise bad(f"'{a}' cannot go on a button's {where}. Allowed: {', '.join(sorted(allowed[where]))}.")
                else:
                    pair[where] = a
            raw = b.get("presses")
            if value.get("pv") != PRESS_DEFAULTS_V and pair["hold"] in TALK_HOLDS:
                # Saved under version 1: its unstored counts meant version 1's defaults.
                raw = {**V1_PRESSES, **raw} if isinstance(raw, dict) else dict(V1_PRESSES) if raw in (None, {}) else raw
            presses = check_presses(raw, allowed["press"], bad, "talk" if pair["hold"] in TALK_HOLDS else "side")
            if presses:
                pair["presses"] = presses
            clean[str(key)] = pair
        out["devices"][str(did)] = {"name": name, "buttons": clean}
    return out


def clean_link_report(st) -> dict | None:
    """The phone's Link.status() (LinkShell.swift LinkPlugin.full) as stored: known fields only,
    short. None when it is not a report at all."""
    if not isinstance(st, dict):
        return None
    out = {}
    for k in ("switch", "enabled", "tailscale", "keepAwake", "lockProbe", "bridgeURLSet"):
        if isinstance(st.get(k), bool):
            out[k] = st[k]
    if st.get("mode") in SCHEMA["linkMode"]["values"]:
        out["mode"] = st["mode"]
    for k, n in (("state", 20), ("route", 20), ("line", 120)):
        if isinstance(st.get(k), str):
            out[k] = st[k][:n]
    if isinstance(st.get("rtt_ms"), (int, float)) and not isinstance(st.get("rtt_ms"), bool):
        out["rtt_ms"] = int(st["rtt_ms"])
    if isinstance(st.get("macs"), list):
        out["macs"] = [{"id": str(m.get("id", ""))[:80], "name": str(m.get("name", ""))[:80]}
                       for m in st["macs"][:8] if isinstance(m, dict)]
    return out if "switch" in out or "mode" in out else None


def link_refusal(key: str, value, report: dict | None, now_ms: int) -> str | None:
    """Why an agent may not make this Connection change now (one sentence), or None. The rule
    (voice/web/link.js linkRefusal says the same, checked again on the phone with its live state):
      - link only (the switch on and linkMode link) needs a paired Mac and the link reported
        connected (direct or relayed) in the last LINK_FRESH_SEC; link only has no fallback
      - the switch off, or Tailscale only, is refused while the phone reports Tailscale not answering
      - nothing is known until the phone has reported once
    A reset (value None) means the default (switch off, auto). A shell key (keepAwake) is refused
    only when the phone's report does not carry it (an iPhone build without the method)."""
    if key not in ROUTE_KEYS:
        if not report or key not in report:
            return "This phone's app does not report it yet (it needs a newer iPhone build)."
        return None
    if value is None:
        value = SCHEMA[key]["default"]
    if not report:
        return "The phone has not reported its Connection settings yet (the iPhone app reports them when it opens)."
    on = value if key == "linkEnabled" else bool(report.get("switch"))
    mode = value if key == "linkMode" else report.get("mode", "auto")
    if on and mode == "link":
        if not report.get("macs"):
            return "Link only needs a paired Mac, and this phone has none: it would lose the Mac."
        fresh = now_ms - int(report.get("at") or 0) <= LINK_FRESH_SEC * 1000
        if report.get("state") not in LINK_UP or not fresh:
            return (f"Link only has no fallback, and the phone has not reported the link connected in the last "
                    f"{LINK_FRESH_SEC // 60} minutes (state {report.get('state') or 'unknown'}).")
    if report.get("tailscale") is False and ((key == "linkEnabled" and value is False) or (on and mode == "tailscale")):
        return "The phone reports Tailscale not answering: this change would leave it only Tailscale, and cut it off."
    return None


def check_key(key: str, scope: str) -> None:
    if key in SCHEMA:
        if SCHEMA[key].get("readonly"):
            raise SettingError(403, "read_only", READONLY_TEXT.format(key=key, owner=site.owner_name()), key=key)
        want = SCHEMA[key]["scope"]
        if scope_kind(scope) != want:
            raise SettingError(400, "wrong_scope", f"{key} is a {want} setting"
                               + (f" (scope {want}:<id>)." if want != "global" else " (scope global)."), key=key)
        return
    if SAFETY.search(key):
        raise SettingError(403, "safety", SAFETY_TEXT.format(key=key, owner=site.owner_name()), key=key)
    if key in ELSEWHERE:
        raise SettingError(400, "elsewhere", f"{key} is not kept here; use {ELSEWHERE[key]}.", key=key)
    raise SettingError(400, "unknown_key", f"No setting '{key}'. Settable: {', '.join(SCHEMA)}.", key=key)


def _has_devices(path: Path) -> bool:
    """devices.json (paired devices) lists at least one: a sign this install was already in use."""
    try:
        d = json.loads(Path(path).read_text())
    except (OSError, ValueError):
        return False
    return bool(d) and isinstance(d, (list, dict))


# Settings renamed by an extension (extensions.py setting_alias): old key -> (new key, {old value:
# new value}). A value stored under the old key is read as the new one; a write to it goes to the new.
ALIASES: dict[str, tuple] = {}


def aliased(key: str, value=None) -> tuple:
    """(key, value) after any alias: the new key, and the value as the new key spells it."""
    if key in ALIASES and key not in SCHEMA:
        new, vals = ALIASES[key]
        return new, (vals.get(value, value) if isinstance(value, str) else value)
    return key, value


class SettingsStore:
    """config/settings.json: {scope: {key: {"value", "updated" (ms, this bridge's clock), "by"}}}."""

    def __init__(self, path: Path, log_path: Path | None = None, now=time.time):
        self.path = Path(path)
        self.log_path = Path(log_path) if log_path else self.path.with_name("settings_log.jsonl")
        self.now = now
        self._lock = threading.Lock()

    def _load(self) -> dict:
        try:
            d = json.loads(self.path.read_text())
        except (OSError, ValueError):
            return {}
        if not isinstance(d, dict):
            return {}
        return {s: v for s, v in d.items() if SCOPE_RE.match(str(s)) and isinstance(v, dict)}

    def _save(self, d: dict) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".tmp")
        tmp.write_text(json.dumps(d, indent=1, ensure_ascii=False))
        os.replace(tmp, self.path)

    def value(self, key: str, scope: str = "global"):
        """One key's value now: the stored one, else the schema's default (a reset is the default)."""
        d = self._load().get(scope) or {}
        v = d.get(key)
        if isinstance(v, dict) and v.get("value") is not None:
            return v["value"]
        if v is None:  # never stored under this key: a value stored under an old name of it (ALIASES)
            for o, (new, _) in ALIASES.items():
                ov = d.get(o)
                if new == key and isinstance(ov, dict) and ov.get("value") is not None:
                    return aliased(o, ov["value"])[1]
        return SCHEMA.get(key, {}).get("default")

    def get(self, scope: str | None = None) -> dict:
        d = self._load()
        if scope:
            d = {scope: d.get(scope, {})}
        return {"schema": SCHEMA, "scopes": d}

    def put(self, scope: str, values: dict, by: str, from_device: bool = False) -> dict:
        """All or nothing: every key is checked before anything is written. from_device: the
        page itself (its own device's values); anyone else's change to a native key (NATIVE_KEYS)
        is checked by link_refusal and kept pending until the phone applies it."""
        if not SCOPE_RE.match(str(scope or "")):
            raise SettingError(400, "bad_scope", "scope is global, device:<device id> or session:<session id>.")
        if not isinstance(values, dict) or not values:
            raise SettingError(400, "bad_args", "values: {key: value}, at least one.")
        values = dict(aliased(str(k), v) for k, v in values.items())
        clean = {}
        for k, v in values.items():
            check_key(str(k), scope)
            clean[k] = None if v is None else check_value(k, v)
        with self._lock:
            d = self._load()
            cur = d.setdefault(scope, {})
            ms = int(self.now() * 1000)
            report = (cur.get("linkStatus") or {}).get("value")
            for k, v in clean.items():
                if k in NATIVE_KEYS and not from_device and (cur.get(k) or {}).get("value") != v:
                    why = link_refusal(k, v, report, ms)
                    if why:
                        if not cur:
                            d.pop(scope, None)
                        raise SettingError(409, "unsafe", f"{k}: {why} Not changed.", key=k)
            changed, lines = [], []
            for k, v in clean.items():
                old = cur.get(k)
                if (old.get("value") == v) if old is not None else v is None:
                    continue  # no change: no stamp, no log line
                # A reset keeps its entry with value null (a tombstone with its own stamp), so a
                # device tells "reset to the default" from "the bridge lost it" (then it re-seeds).
                cur[k] = {"value": v, "updated": max(ms, int((old or {}).get("updated") or 0) + 1), "by": by}
                if k in NATIVE_KEYS and not from_device:
                    cur[k]["pending"] = True  # the phone applies it when next in contact (link.js)
                changed.append(k)
                lines.append({"ts": round(self.now(), 3), "scope": scope, "key": k,
                              "old": (old or {}).get("value"), "new": v, "by": by})
            if not cur:
                d.pop(scope, None)  # nothing was written to a new scope
            if changed:
                self._save(d)
                self._log(lines)
            return {"ok": True, "scope": scope, "changed": changed, "values": {k: cur.get(k) for k in clean}}

    def report_native(self, device: str, status, result=None) -> dict:
        """The phone's Connection report (PUT /api/settings/native from link.js): kept as the
        device's linkStatus, and each native key reconciled with it:
          - pending (an agent's change) and the phone now has that value: applied
          - pending and the phone says it could not apply it (result {key: {ok: false, error}}):
            the value goes back to what the phone has, with the error and who asked
          - not pending and the phone has another value: he changed it on the phone; taken
        Returns {ok, changed, pending: {key: value}} (what the page should apply now)."""
        scope = f"device:{device}"
        if not SCOPE_RE.match(scope):
            raise SettingError(400, "bad_scope", "device: the page's device id.")
        rep = clean_link_report(status)
        if rep is None:
            raise SettingError(400, "bad_value", "status: the phone's Link.status() (switch, mode, state, ...).")
        result = result if isinstance(result, dict) else {}
        with self._lock:
            d = self._load()
            cur = d.setdefault(scope, {})
            ms = int(self.now() * 1000)
            by = device[:80]
            rep["at"] = ms
            old_rep = (cur.get("linkStatus") or {}).get("value") or {}
            cur["linkStatus"] = {"value": rep, "updated": ms, "by": by}
            changed, lines = [], []
            same = {k: v for k, v in old_rep.items() if k not in ("at", "line", "rtt_ms")} == \
                {k: v for k, v in rep.items() if k not in ("at", "line", "rtt_ms")}
            if not same:
                changed.append("linkStatus")
            for key, field in NATIVE_KEYS.items():
                if field not in rep:
                    continue
                actual = rep[field]
                e = cur.get(key)
                want = SCHEMA[key]["default"] if not e or e.get("value") is None else e["value"]
                stamp = max(ms, int((e or {}).get("updated") or 0) + 1)
                res = result.get(key) if isinstance(result.get(key), dict) else {}
                if e and e.get("pending"):
                    if want == actual:
                        cur[key] = {**e, "applied": ms}
                        cur[key].pop("pending", None)
                        lines.append({"key": key, "old": e.get("value"), "new": actual, "by": by,
                                      "note": f"applied on the phone (asked by {e.get('by')})"})
                    elif res.get("ok") is False:
                        err = str(res.get("error") or "the phone did not apply it")[:200]
                        cur[key] = {"value": actual, "updated": stamp, "by": by, "error": err,
                                    "refused": {"value": e.get("value"), "by": e.get("by")}}
                        lines.append({"key": key, "old": e.get("value"), "new": actual, "by": by,
                                      "note": f"not applied on the phone: {err}"})
                    else:
                        continue  # still to be applied
                    changed.append(key)
                elif want != actual or not e:
                    cur[key] = {"value": actual, "updated": stamp, "by": by}
                    if e and want != actual:
                        lines.append({"key": key, "old": want, "new": actual, "by": by, "note": "changed on the phone"})
                    changed.append(key)
            self._save(d)
            if lines:
                self._log([{"ts": round(self.now(), 3), "scope": scope, **x} for x in lines])
            pending = {k: cur[k].get("value") for k in NATIVE_KEYS if (cur.get(k) or {}).get("pending")}
            pending = {k: (SCHEMA[k]["default"] if v is None else v) for k, v in pending.items()}
            return {"ok": True, "changed": changed, "pending": pending,
                    "values": {k: cur.get(k) for k in (*NATIVE_KEYS, "linkStatus")}}

    def migrate_press_defaults(self) -> list[str]:
        """Once per stored map: a button map saved under press defaults version 1 (no "pv") keeps
        its double press = swap, written out (check_button_map does it). Returns the scopes changed."""
        with self._lock:
            d = self._load()
            ms = int(self.now() * 1000)
            changed, lines = [], []
            for scope, keys in d.items():
                e = keys.get("buttonMap")
                v = e.get("value") if isinstance(e, dict) else None
                if not isinstance(v, dict) or v.get("pv") == PRESS_DEFAULTS_V:
                    continue
                try:
                    new = check_value("buttonMap", v)
                except SettingError:
                    continue
                keys["buttonMap"] = {"value": new, "updated": max(ms, int(e.get("updated") or 0) + 1), "by": "migration:press-defaults-v2"}
                changed.append(scope)
                lines.append({"ts": round(self.now(), 3), "scope": scope, "key": "buttonMap", "old": v, "new": new, "by": "migration:press-defaults-v2"})
            if changed:
                self._save(d)
                self._log(lines)
            return changed

    def migrate_audio_lock(self) -> list[str]:
        """The music audio locks (the iPhone's own mic) are gone (2026-11-21): a device that saved
        music or musicSolo comes up as call. Returns the scopes changed."""
        with self._lock:
            d = self._load()
            ms = int(self.now() * 1000)
            changed, lines = [], []
            for scope, keys in d.items():
                e = keys.get("audioLock")
                v = e.get("value") if isinstance(e, dict) else None
                if v not in ("music", "musicSolo"):
                    continue
                keys["audioLock"] = {"value": "call", "updated": max(ms, int(e.get("updated") or 0) + 1), "by": "migration:audio-lock-no-music"}
                changed.append(scope)
                lines.append({"ts": round(self.now(), 3), "scope": scope, "key": "audioLock", "old": v, "new": "call", "by": "migration:audio-lock-no-music"})
            if changed:
                self._save(d)
                self._log(lines)
            return changed

    def migrate_back_online_off(self) -> list[str]:
        """Once: a device that saved backOnlineSay on before it became off by default (2026-12-05)
        comes up off. Only values saved before BACK_ONLINE_OFF_AT, so turning it on again later
        stays on. Returns the scopes changed."""
        with self._lock:
            d = self._load()
            ms = int(self.now() * 1000)
            changed, lines = [], []
            for scope, keys in d.items():
                e = keys.get("backOnlineSay")
                if not isinstance(e, dict) or e.get("value") is not True or int(e.get("updated") or 0) >= BACK_ONLINE_OFF_AT:
                    continue
                keys["backOnlineSay"] = {"value": False, "updated": max(ms, BACK_ONLINE_OFF_AT, int(e.get("updated") or 0) + 1),
                                         "by": "migration:back-online-off"}
                changed.append(scope)
                lines.append({"ts": round(self.now(), 3), "scope": scope, "key": "backOnlineSay", "old": True, "new": False,
                              "by": "migration:back-online-off"})
            if changed:
                self._save(d)
                self._log(lines)
            return changed

    def migrate_developer_mode(self, existing: bool | None = None) -> bool | None:
        """Once per install (the owner, 2026-12-08): developerMode is off for a new install, but an
        install that already existed comes up on, so nothing its owner uses today disappears.
        Existing: this settings file already holds a scope, or devices.json next to it lists a
        device (pass existing to decide it in a test). The decision is written (on or off) with
        by "migration:developer-mode", so it is made only once and later changes stand.
        Returns the value written, or None when the key was already there."""
        with self._lock:
            d = self._load()
            g = d.get("global") or {}
            if "developerMode" in g:
                return None
            if existing is None:
                existing = bool(d) or _has_devices(self.path.with_name("devices.json"))
            ms = int(self.now() * 1000)
            by = "migration:developer-mode"
            d.setdefault("global", {})["developerMode"] = {"value": bool(existing), "updated": ms, "by": by}
            self._save(d)
            self._log([{"ts": round(self.now(), 3), "scope": "global", "key": "developerMode", "old": None,
                        "new": bool(existing), "by": by}])
            return bool(existing)

    def _log(self, lines: list[dict]) -> None:
        try:
            with self.log_path.open("a") as f:
                for x in lines:
                    f.write(json.dumps(x, ensure_ascii=False) + "\n")
        except OSError:
            pass


# ---------------------------------------------------------------------------------------
# Routes. The store above is stdlib only: the web mock server (voice/web/dev/mock_server.py)
# serves it from a Python without FastAPI.
try:
    from fastapi import APIRouter, Request
    from fastapi.responses import JSONResponse
    from pydantic import BaseModel, Field
except ImportError:  # pragma: no cover
    router = None
else:
    router = APIRouter()

    def _store(request: Request) -> SettingsStore:
        s = getattr(request.app.state, "settings", None)
        path = request.app.state.mgr.config_dir / "settings.json"
        if s is None or s.path != path:  # the file the manager reads (driving.is_on) too
            s = request.app.state.settings = SettingsStore(path)
            s.migrate_press_defaults()  # once per stored map (pv): maps saved before keep their double press
            s.migrate_audio_lock()  # music and musicSolo are gone: a saved one comes up as call
            s.migrate_back_online_off()  # "Back online" is off by default: a device saved on before comes up off, once
            s.migrate_developer_mode()  # once: on for an install that existed before, off for a new one
        return s

    class PutReq(BaseModel):
        scope: str = Field(max_length=80)
        values: dict
        by: str | None = Field(default=None, max_length=80)  # "agent:<sender>" from the fleet tools
        device: str | None = Field(default=None, max_length=80)  # the page's device id

    @router.get("/api/settings")
    async def get_settings(request: Request, scope: str | None = None):
        return JSONResponse(_store(request).get(scope), headers={"Cache-Control": "no-store"})

    @router.put("/api/settings")
    async def put_settings(req: PutReq, request: Request):
        by = (req.by or req.device or (request.client.host if request.client else "") or "?")[:80]
        try:
            # The page's own push (device, no by) is the device's truth; anyone else's change to a
            # native key is checked for safety and stays pending until the phone applies it.
            out = _store(request).put(req.scope, req.values, by,
                                      from_device=bool(req.device) and not req.by and req.scope == f"device:{req.device}")
        except SettingError as e:
            return JSONResponse(status_code=e.status, content=e.body())
        announce(request, out.get("changed") or [])
        return out

    class NativeReq(BaseModel):
        device: str = Field(max_length=80)
        status: dict
        result: dict | None = None  # {key: {ok, error}} after the page tried a pending change

    @router.put("/api/settings/native")
    async def put_native(req: NativeReq, request: Request):
        """The iPhone page's report of the shell's own Connection settings (voice/web/link.js)."""
        try:
            out = _store(request).report_native(req.device, req.status, req.result)
        except SettingError as e:
            return JSONResponse(status_code=e.status, content=e.body())
        # Is the phone directly on this Mac's own network (macplaces.py same_lan)? Read from the raw
        # report (path_ip, wifi), which clean_link_report does not store; only a yes or no is kept.
        from . import macplaces
        macplaces.note_phone_link(request, req.device, req.status)
        announce(request, [k for k in out.get("changed") or [] if k != "linkStatus"])
        return out

    def announce(request: Request, changed: list) -> None:
        """Pages sync at once (not at their next roster load) when a setting changed: an agent's,
        another device's or a Shortcut's change shows within a second."""
        m = getattr(request.app.state, "mgr", None)
        if changed and m is not None:
            try:
                m.broadcast_all({"type": "settings_changed", "keys": list(changed)})
            except Exception:  # never fail a saved setting over a page notice
                pass
