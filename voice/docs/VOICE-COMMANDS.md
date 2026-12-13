# Voice commands

Spoken (or typed) commands the page handles itself. Code: `web/commands.js` (parsing),
`web/wake.js` (wake words), `bridge/app/wake.py` (wake matching).

**Handled entirely by the app.** Every wake phrase, conversation opener, end phrase, leave
phrase, cancel phrase and session-switch command below is recognised and acted on by the
page and the bridge. None of them is ever sent to a session: no agent sees them, no agent
needs to know they exist, and no bot's CLAUDE.md is involved. Only the words of the message
itself are sent (the text after "Hey FitBot," or before "send it"). The code paths that
could carry an utterance to a session all check first: a wake check returns no text at all;
every spoken final utterance (hands-free, hold, dictated part) is wake-checked on the
bridge and a match is never sent; dictated parts never go to the outbox on their own; and
the outbox replay after a reconnect drops anything that is a wake phrase or a command.

## The command wake word: "Hey Command" (2026-11-22)
The owner: "you should need to use a wake word in order to trigger system stuff." A message is a
command only when it starts with **"Hey Command"** (any case and punctuation; "Hey, command.",
"Hay command", "Hi command", "Hey commands" too; nothing else is fuzzy-matched). The words
after it use the grammar below: "Hey Command, switch to FitBot", "Hey Command, tell operator
the build failed", "Hey Command, driving mode on". Every other message goes to the agent on
screen word for word: no switch, no voice command, no "tell X" relay ("I need to tell operator
about this" is just a message). It works the same from Waiting for Hey, hands-free, a hold, typed
text and the background page. "Hey Command" is never a "Hey <agent>" wake or a near miss.

"Hey Command" and words that are no command: nothing is sent, the cancel note plays, the app says
"Didn't catch a command.", and a "Not sent, didn't catch a command" line keeps the words with
Send (sent word for word). On a locked phone (the phone's own Push to Talk, page not running) a
"Hey Command" recording is never typed to an agent: the bridge refuses it (422, code "command"),
the phone plays its failure note and keeps it as not sent.

The phrase is one setting, `commandWake` (global, default "Hey Command"; bridge settings.py,
page commands.js `DEFAULT_COMMAND_WAKE`). Matchers: `commandWakeRest` in web/commands.js and
`command_wake_rest` in bridge/app/wake.py (keep their variant lists in step).

Not behind the wake word (they end a message, so they cannot come first): the end phrases
("send it", "over", "that's all", "end message"), "cancel that" / "scratch that" at the end, the
leave phrases in a conversation ("standby", "that's all for now"), the "Send or cancel?" and
"Did you mean A or B?" answers, and the "Hey <agent>" / "Quietly <agent>" wakes themselves.

## Everyday commands (after "Hey Command")
| Say | Does |
|---|---|
| "connect me to X", "switch to X", "talk to X", "go to X", "back to X" (also "X on bluemac") | switch session; "Connected to X" |
| "speak faster" / "speed up", "speak slower" / "slow down", "normal speed" | reply speed for this session |
| "use voice Nova", "use the Nova voice", "change voice to Nova" | voice for this session |
| "wait longer", "wait less", "set pause to 3 seconds" | hands-free send pause |
| "mute", "unmute" | talk-back |
| "say that again", "repeat that", "repeat the last sentence" | replay |
| "usage", "how much usage is left" | plan usage |
| "sort by attention / recent / name / machine" | roster order |
| "voice off", "mic off" | Mic off: the mic is released (replies are still spoken); the closing cue, no words |
| "standby", "go to standby" | back to Waiting for Hey (never Mic off) |
| "cancel that", "scratch that" (at the end) | drop the utterance |

## Wake words (2026-11-09, reworked: no standby mode)
Wake words are always listened for while voice is on. There is no standby mode, no menu entry and no Settings row for it.

- **Waiting for Hey** (the idle state, also the state after a reload; it used to be labelled "Off"): the mic is warm and the label says "Waiting for Hey". Nothing is sent, nothing is shown and nothing is spoken until a wake phrase matches; clips that do not match are transcribed on the bridge and thrown away.
- **Hands-free** (only on purpose: say "hands-free", "Hey X, let's talk", or "Hands-free for now" in the session "..." menu or Settings, or a double tap on the mic; never a single tap): every pause sends, and wake phrases work here too. An utterance that is just a wake phrase (plus optional opener and message) is never sent to the session you were in: it plays the wake tone, switches to that session, stays hands-free there, and the words after the name are the first message to the new session. "Hey operator" from a bot returns to the operator.
- **Mic off** (a tap in Waiting for Hey, or "voice off"): the mic is released and wake words do nothing. Replies are still spoken (Talk-back owns that).
- Hands-free announces itself: the wake cue and "Hands-free on."; ending it plays the closing cue, and says "Hands-free off." only when it ends by itself (the 3 minute lapse with nothing sent, a reload; it never survives one).

A tap on the mic toggles Mic off and Waiting for Hey (from hands-free it goes back to Waiting for Hey). A double tap (second tap within 350 ms; Space too) from Mic off or Waiting for Hey is hands-free, announced as usual; with no session open it stays Waiting for Hey and shows "Pick a session first."; in hands-free a double tap only stops it. Hold to talk works in every state: release sends, swipe down puts the words in the text field, swipe up cancels, swipe left or right sends "confirm only" (the reply is not spoken; a tone when it is done; it stays outlined unheard).

**A wake phrase counts only at the very beginning** of the utterance (filler such as "um" or "so" may come before it), the same way "over" counts only as the last word. "I told him hey operator what is up" is ordinary text. In hands-free the utterance also needs the detector evidence used in Waiting for Hey (speech-like, above the noise floor); otherwise the words are ordinary text.

| Say | Does |
|---|---|
| "hands-free", "hands-free mode" | hands-free (every pause sends) |
| "stop hands-free", "hands-free off" | back to Waiting for Hey |
| "Hey operator" | wake tone, switch to the operator session; from Waiting for Hey it starts a message, from hands-free the words after it are sent there |
| "Hey FitBot", "Hey SproutBot", "Hey OKRbot", "Hey CoinBot", "Hey Sketch", "Hey DeskBot", "Hey ZestFX", ... | the same for that session (any live or relayed session in the roster, by name, alias or folder) |
| "Hey FitBot on graymac" | narrow by machine |
| "Hey operator, what's open" | the words after the name start the message ("what's open") |
| "Hey FitBot" and nothing after the name (or only "um", "uh", "ok so") | switch, say its name in that session's own voice ("FitBot."; a greeting of its own if it has one), play the listening start tone, mic open: from Waiting for Hey an open dictation window (back to Waiting for Hey if he says nothing), hands-free stays hands-free. With words after the name there is no greeting, they are the message. Silent while he holds the mic, or on a device that is not the active one |
| "connect me to FitBot" | switch and say "FitBot." (spoken only for a blind switch: voice, button, hidden page; a tap or swipe is silent, web/blindname.js) |

The greeting text is per session: `PUT /api/sessions/<id>/voice {"greeting": "Ready, {name}."}` (empty clears it, `{name}` is his name; also kept per folder like the voice). The name is Settings, "Your name" (default: `owner_name` in voice/config/site.json), on this device; the voice preview line uses it too.
| a pause of 2.5 s (Settings, "Hey messages: send after a pause of") | send the message, whole, with a soft tick; shorter pauses never split it |
| speaking again within 5 s of the tick | a follow-up message to the same agent, ended the same way |
| "send it", "over", "that's all", "end message" (at the end of what you say) | optional: send at once, without the pause; the phrase is not sent (list editable in Settings) |
| "cancel that", "never mind", "scratch that" | drop the message |
| manual policy only (no spoken path uses it today): after a long silence the app asks "Send or cancel?": "send", "yes" / "cancel", "no" | send or drop; no answer in 5 s puts the words in the text field, unsent |

### Conversations
A wake phrase followed by an opener switches to that session and turns hands-free on, and
it stays on (every pause sends) until you leave it:

| Say | Does |
|---|---|
| "Hey FitBot, let's talk", "Hey operator, open a conversation", "Hey SproutBot, conversation mode", "Hey Sketch, go hands-free" (also "let us talk"; "ok", "can we", "please" are fine) | switch, hands-free conversation; nothing sent |
| "Hey FitBot, let's talk, how did I sleep?" | the same, and "how did I sleep?" is sent as the first message |
| "standby", "that's all for now" (Settings, "Leave hands-free"; "go to standby" works too) | back to Waiting for Hey |
| "..., over" and then about 2 s more of silence (any hands-free) | the words before "over" are sent, then back to Waiting for Hey; speaking again within those 2 s keeps hands-free |

Voice off and the mic tap work as always. Without an opener a wake phrase opens the
single-message window above.

### Control words count only at the very end
"over", "send it", "that's all", "end message", "standby", "that's all for now" and the
cancel phrases act only when they are the final words of what you said, with nothing after
them: "Check the logs, over." ends the turn, "Game over is the title" is an ordinary
message; "Put the server on standby" in a conversation sends "Put the server on" and goes
back to Waiting for Hey, "standby mode is broken" is sent as is. The check runs on the final transcript
of the utterance (live partials never trigger anything).

Tolerated transcriptions: "hey fit bot", "a fit bot", "hey coin bought", "hey sprout
bots", "hay operator", "hey fit spot" (FitBot), "hey desk pot" (DeskBot). "Hey" can also be heard as hi, hello, ok, okay or yo; "a", "eh", "he", "high", "k", "Yale"
work too but need the whole name (no partial name after them). The live list of phrases is in Settings,
Wake words.

**Mishearings and aliases (2026-11-09).** The bridge folds sound-alikes before matching (bot,
bought, boat, but, button; operate her, opera tor, operator; and per-name ones, shown here with
sample names: coin, coined; fit but, fid bot, fit bot; sprout but, sprout bot; oh kay are, o k r,
OKR; sketchy, Sketch). Extra names
per session live in `bridge/config/wake_aliases.example.json` (seeded from real mishearings,
committed) and `bridge/config/wake_aliases.json` (local tuning, same shape, merged; no restart
needed). A folder such as CoinProjects answers to "CoinBot".

**Safety net: a failed wake is never sent.** A short utterance (at most 4 words, filler aside)
that is close to "Hey <name>" but under the match bar, or "hey" plus one or two words, never
reaches the session:
- exactly one plausible session: it is treated as the wake (`wake-fuzzy` in client.log);
- two or more: soft failure tone and a chip "Did you mean FitBot or CoinBot?" with a
  button per session and Send (the words as a message); hands-free also says "Which one?"
  and takes a spoken answer (a name, or "one" / "two");
- "hey" and a word with no name close ("Hey guys"): tone and a "Not sent" chip with Send.

A sentence that merely contains a name ("the coin bot said no", "operator doesn't seem to
work") is ordinary text. Every near miss is logged (`wake-nearmiss` with the words, best
target and score); `GET /api/admin/wake-misses` (local only) lists the last 50 and
`scripts/app-events.sh` shows them by default. In Waiting for Hey nothing is ever sent: one plausible
session wakes, several get the chip (no speech), the rest is only logged.

How a message ends (2026-11-10, the owner: [the owner's words, omitted]
): after "Hey X", everything he says is one message to X until a real
pause. 2.5 s of silence (`SEND_PAUSE_MS` in `web/voicemode.js`, Settings "Send after a
pause of", 1.5 to 6 s) sends it whole with a soft tick (the "received" sound, played even
with wait sounds off). Pauses shorter than that never split it: the parts are joined and
sent once. An end phrase or a tap still sends at once; the phrase itself is never sent.
For 5 s after the tick (`FOLLOW_UP_MS`) new speech is a follow-up to the same agent
(mic label "Follow-up to X?"), ended by the same pause; after that the app is back to Waiting for Hey
(or hands-free with the session on screen) until the next "Hey ...". Picking another
session on screen ends the window early. In hands-free a wake already sends on the
hands-free pause, so there is no follow-up window there.

A long first breath in Waiting for Hey ("Hey FitBot, <more than 4 s of speech>") is wake-checked on
its first 5 s; on a match the whole clip is checked again so every word after the name is
the message (before 2026-11-10 such a clip was skipped and nothing happened).

The seam for other voice modes: `messagePolicy(kind)` in `web/app.js` returns the policy
object from `web/voicemode.js` that decides when a dictated message ends (`decide()` is
called every 250 ms). Today wakes, follow-ups and "Tell X what?" use `pauseToSend`; a tap
to talk (no spoken path) uses `manualSend` (end phrase, tap, or the "Send or cancel?"
question). A "listen until I say send it" mode is `manualSend` for wakes too; a headphone
button mode is a policy that waits plus a button handler that calls `finishDictation`.

Other ways in and out: a tap on the mic toggles Mic off and Waiting for Hey; "Hands-free for now" in the session menu or Settings; Settings, Wake words, lists the phrases.

## Relay a note: "Hey Command, tell FitBot ..."

Say "Hey Command, " and then "tell / send / message / ask <name> ...", "let <name> know ...", or
"pass to <name> ..." , in any session. Without "Hey Command" these words are an ordinary message
(and so is "FitBot. I just had spinach." in hands-free, which used to be relayed). The name matches like a wake word (sound-alikes, aliases:
"tell fit but", "tell coin bought"). The rest is the note, sent verbatim to that session
without switching and without sending anything to the current session (no turn, no note). The
target receives "[relayed by voice from the <current> session, <date time>] <note>". You get the
send tone, a local "Sent to <name>" chip (tap to open that session), and the delivered tick when
that terminal has it (nothing spoken: sends are sounds, 2026-11-11). The reply is held behind that session's chip, no speech
and no chime (unless the fleet priority is 3). "Tell me ...", "send it", "let me know" are ordinary
text. Two plausible names: "Did you mean ...?" chip, nothing sent. Name only: "Tell <name> what?"
and a normal dictation window in the current session; the note is relayed when it ends (nothing said: dropped). Target is the current session: the note is sent normally.
Telemetry: client.log "relay-send" {target, chars, uid}; near misses use wake-nearmiss (why relay).
