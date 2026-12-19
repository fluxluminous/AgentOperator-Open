# Fleet

Session status for Claude Code, as an extension. No app required. Read-only slice.

Setting up a new Mac (written for an agent): [`docs/SETUP.md`](../docs/SETUP.md).
Screen control for agents is `fleet-helper` (the separate `~/code/fleetHelper` repo), set up in
SETUP step 8; never the community computer-use MCP (`cu-community`, retired 2026-12-03) or
raw `screencapture`.

- `fleet.py log` · a global hook that records every session's state
  (working / idle / needs_attention / closed) to `~/.agentoperator/fleet/status.jsonl`.
- `fleet.py serve` · an MCP server any session can use: `list_sessions`,
  `session_status`, `read_recent`, `message_session`, `wake_session`,
  `create_persona`, `list_personas`, `request_grant`.
  App parity tools (`fleet/apptools.py`, through the voice bridge; what the owner can do in
  the app, agents can do here, each change logged with who asked in
  `~/.agentoperator/fleet/app-actions.jsonl`): `app_sessions`, `rename_session`,
  `remove_empty_session`, `create_scratch_session`, `set_session_nicknames`,
  `pin_session`, `set_pin_order`, `set_session_voice` (voice, speed, greeting),
  `app_voices` (every voice with notes from `fleet/voice_notes.json`, saved blends, who uses
  which), `save_voice_blend` (make, replace or delete a blend of up to 3 voices),
  `set_default_voice`, `archive_session`, `unarchive_session`, `app_machines`,
  `set_machine_name`, `app_updates`, `update_now` (his "Update now" in words: releases a voice deploy waiting for his quiet gap, only with his confirmed words), `session_receipts`, `hand_to` / `hand_back` / `hand_prepare` /
  `hand_ready` (trial: a live handoff, `fleet/livehandoff.py`; any agent puts the owner through to
  another, which talks with him itself until it hands him back or he says "next"; an agent
  prepared ahead has its opening spoken the instant he arrives; state on the bridge,
  `voice/bridge/app/livehandoff.py`, log `~/.agentoperator/fleet/live-handoffs.jsonl`,
  setting `liveHandoff`), `app_settings`, `set_app_setting`
  (the bridge's settings store, which the app follows). The iPhone shell's own settings
  ride the same store per device: the Connection screen (`linkEnabled`, `linkMode`,
  read-only `linkStatus` with the paired Macs) and `keepAwake`. The phone reports them
  (`PUT /api/settings/native`, `voice/web/link.js`); an agent's change shows `pending`
  until the phone applies it, then `applied` or `error`. A route change that could cut
  the phone off is refused (`unsafe`): link only without a paired Mac or a link
  reported connected in the last 5 minutes, Tailscale only or the switch off while the
  phone reports Tailscale not answering. Human only, on purpose: answering approvals,
  pairing and removing a paired Mac, the bridge URL, permission modes, the Bluetooth
  write allow list.
- `play_sounds` (`fleet/playsounds.py`, bridge `voice/bridge/app/playsounds.py`, page
  `voice/web/playsounds.js`; S-062): plays the owner up to 6 named app sounds (about 20 s)
  on the device he is using, each after a spoken label in the caller's voice, so he can
  choose a sound hands-free. `list_only=true` gives the names (`round_end_a/b/c` are the
  `roundEndSound` choices). Only the session he is with (or spoke to in the last 5
  minutes); refused with a reason when the app is not in front, he is talking or it is
  muted; waits for a reply being said to end. Changes no setting. CLI:
  `fleet.py play-sounds --list` and `fleet.py play-sounds round_end_a="Option A" ...`.
- `play_sound` (same files; S-063): one named sound, no label, on an event of the caller's
  own (The Mailman: `message_sent` per confirmed send), on a turn he did not start. Skipped
  when muted, sounds off, the app not in front or he is talking; one per agent every 5 s; an
  `event_id` plays once. CLI: `fleet.py play-sounds --cue message_sent --sender NAME --event ID`.
- `fleet.py wake <session_id|name> <message> [sender]` · same as wake_session,
  for cron and external triggers (Todoist, etc.). CLI = owner, not gated.
- `fleet.py create <name> <cwd> [prompt] [--model <id>]` ·
  spawn a persona: a long-lived claude CLI in a detached tmux, registered wakeable,
  seeded with an identity prompt. `--model` pins the claude `--model` to any live
  id (omit for the CLI's own newest default).
- `fleet.py models [--refresh]` · the models Anthropic offers **right now**,
  read live from `/v1/models` (id, display name, real context window), cached
  1h, never hardcoded. The dashboard create modal's model dropdown is populated
  from this, defaulting to the newest. Any valid OAuth token works (the list is
  auth-agnostic); falls back to the last good cache if offline.
- `fleet.py join [--dry-run] [--only NAME...] [--machine MAC] [--layout windows|tabs]
  [--app iterm|terminal]` · open a terminal view on every fleet agent, the list read from
  each Mac's `fleet.py join-rows` at run time (registry Macs, persona to tmux session by the
  pane guard). Local agents attach locally, others over ssh; not running ones are listed and
  skipped (the operator's tab brings it back). Operator first, then the app's pins, then by
  name. Each tab is titled with the agent's name as the voice app shows it (else that Mac's
  name map or registry title), plus " · <Mac>" for another Mac; the tab's own title and tmux's
  per-session `set-titles`/`set-titles-string` (set on every join) keep it while Claude
  changes its own title. `--dry-run` has a Title column. Config `"join"`: `skip`, `order`,
  `extra` (`"mac:session"`), `app`, `layout`, `ensure_operator`.
  `fleet/tools/join-orchestrator` is the thin wrapper each Mac links as
  `~/.local/bin/join-orchestrator` (old flags kept).
- `fleet.py revive [--plan]` · restart any persona whose tmux died, resuming the same
  conversation. Run at login / from cron for immortal personas. Each run then does the
  boot services pass (below). External personas come back from their launcher record
  (below). Two starts in one run are spaced 15 s apart (`"revive_stagger_seconds"` in
  `fleet/config.json`). Only one revive runs at a time (`revive.lock`). `--plan` prints
  what it would start (with each launcher session's line, env and channels) and a summary
  ("nothing to start", or "would start N: ..."), and changes nothing. A run that started
  anything ends with the roll call: `~/.agentoperator/fleet/revive-report.json` (and `.txt`)
  says who is up, who was started (resumed id, Remote Control, channels) and who is not up
  and why, and the same text goes to the operator's fleet inbox (priority 2 when something
  failed or a channel is down, else 1). A launcher record no persona matches (ZestFX) is
  listed, never started. Revive also gives the tmux server it may start `LANG=en_US.UTF-8`
  in place of Python's coerced `LC_CTYPE=C.UTF-8` (garbled panes otherwise).
- Keep a session down: `"revive": false` on its entry in `personas.json`, or on its record
  in `launch-records.json` (a re-import keeps that flag). Revive then reports "kept down"
  and starts nothing; an explicit `fleet.py restart` still works.
- `fleet.py restart <session_id|name> [--mode now|interrupt] [--plan] [--skip-task-check]
  [--stop-background]` · exit a live session's CLI with /exit (only at an empty, idle
  prompt; `interrupt` presses Escape first) and start it again on the same conversation
  (`restart.py`). A session holding scheduled tasks or background work is refused, and the
  CLI's "Background work is running" exit dialog is cancelled with Escape.
  `--skip-task-check` skips only the history check. `--stop-background`, only when the
  session's owner agreed its background work may stop (implies `--skip-task-check`): a quiet
  empty prompt (no spinner, no "esc to interrupt", the conversation unchanged over two reads
  2 s apart) counts as idle although background work keeps the session list "busy", and the
  exit dialog's "Exit and stop tasks" is confirmed (only that exact wording; else Escape).
  The answer then says `"stopped_background": true`: tell the session to start its watchers
  again. Unsent text, menus, the pane lock and the no-duplicate guard refuse as always.
- `fleet.py move <name|id> <host> [--plan] [--to PATH] [--accept CODE,...] [--skip PATH,...]
  [--stop-background]`
  · move a session to another Mac in hosts.json, resumed there on the same conversation, same
  name, Remote Control on (`move.py`). `--plan` changes nothing: sizes, inventory, blockers
  (an existing target folder, launchd jobs or tailnet clients tied to this Mac, iOS signing,
  Claude in Chrome use, helpers and other agents using the folder, outside git worktrees,
  this Mac's launcher, PATH dirs, MCP programs and secret names missing there, a busy
  session) and warnings. A run copies the folder and `~/.claude/projects/<re-encoded>` while
  it works, /exits it at a quiet prompt, copies again, verifies (file counts, rsync checksum
  pass), registers it there and starts it with that Mac's own `restart`, then marks the old
  folder `MOVED_TO_<host>.md` and keeps its record in `moved.json`; a failed start brings it
  back up here. Nothing is deleted on either side. Messages by name follow it (moved.json).
  `--accept` takes blocker codes a person decided stay behind (e.g. `launchd`). Moving back
  onto its own stale copy is allowed (the marker goes to `.agent/moves/`). `--skip .venv`
  leaves a named path inside the folder behind (shown in the plan, the answer and the marker).
- `fleet.py services [list] | start <name> [--skip-precheck] | boot [--dry-run]
  | skip-this-boot` · **boot services**: helper processes a persona needs (an app
  server, a send daemon, a poll loop) declared in
  `~/.agentoperator/fleet/boot-services.json`, one entry each with `name`,
  `persona` (the owner), `cwd`, `kind` (`tmux` session or detached `process`),
  `command`, `check` (exit 0 = running), optional `precheck` (must exit 0 or
  the service is held, not started), `wait_seconds`, `enabled`, `note`. The
  revive job starts each missing one ONCE per boot (boot time from
  `kern.boottime`, claimed before anything starts), no earlier than
  `after_boot_seconds` (default 300, so it stays out of the boot storm of
  persona launches), in file order, `stagger_seconds` apart (default 20), never
  a second copy (a passing check or an existing tmux session is left alone).
  Every decision goes to `boot-services.log`; a held or failed service is told
  to its persona by fleet message and is not retried. `boot --dry-run` prints
  what it would start and starts nothing. After adding services on a Mac that
  is already up and running them, `services skip-this-boot`. Code:
  `fleet/bootservices.py`. Register only services that send nothing to other
  people unapproved and raise no dialog when started unattended.
- `fleet.py adoptable` · read only: Claude Code sessions on this Mac (made in
  the Claude desktop app or a terminal, last 30 days, newest first) that are not
  personas, by their Claude name, each saying whether it can be added now or
  where it is open (the desktop app, a terminal, another program).
- `fleet.py adopt <session_id|prefix> [name]` · bring a CLOSED session in:
  resume it by id in a fleet pane with Remote Control on, under its own Claude
  name (name, the fleet handle, defaults to one made from it), in its own
  permission mode, folder pre-trusted; registered as a persona with `adopted`
  and `origin_session_id`. Refuses while any process runs the conversation, or
  when that cannot be checked (`claude agents --json` plus the process list,
  not the last hook event). It stays listed in the Claude desktop app: the
  sidebar is the desktop app's own record, and a resume keeps the same id. Do
  not open it there while it is in the fleet (a second process forks it).
  `fleet.py release <persona>` is the
  reverse baton pass: graceful /exit (fires SessionEnd, so it's adoptable and
  force-turnable again), kill pane, deregister; open it anywhere after.
- `fleet.py doctor [--json] [--no-hosts] [--login]` · every prerequisite (tmux, claude, git,
  python, the MCP python) and health item (hooks, LaunchAgents, dashboard, Claude login, the
  tmux server, ssh to each host) as ok / missing / warn / info, each with its fix. Exit 1 when
  a required piece is missing. On one Mac (no other host in `hosts.json`) ssh and perl are
  info, never a reason to exit 1; an https origin (a public clone) is ok. Read only. A command
  that needs a missing program (tmux for `create`) answers one sentence with the install
  command, never a traceback.
- `fleet.py system-agent` · add the operator's hidden support agent on this Mac when it is
  missing (persona `system-agent`, folder `~/.agentoperator/system-agent`, CLAUDE.md from
  `templates/system-agent/CLAUDE.md`, named `OPERATOR SUPPORT`); converts an older visible
  one (OP TECH, OP HELPER) in place. On by default only for a stock operator (no owner
  `OPERATOR.md` in `~/.agentoperator/owner/` or `docs/`); `fleet/config.json`
  `"support_agent": true|false` wins. Hidden personas (`hidden` in `personas.json`) get no
  Remote Control, stay out of the app's lists, wake names and live handoffs, and their waits
  go to the operator (`GET /api/sessions?hidden=1` on the bridge includes them).
  `fleet.py create ... --title <name>` stores a shown name (`shown_name`) for Claude's `--name`.
- `fleet.py operator workspace` · rewrite the operator's CLAUDE.md in place, no restart:
  `~/.agentoperator/owner/OPERATOR.md`, else `docs/OPERATOR.md`, else
  `templates/operator/CLAUDE.md` filled from config.
- `fleet.py permission-default set ask|bypass [--apply] [--restart]` and
  `permission-default restart-all` · `--restart` restarts the agents one at a time in the
  background (visible ones first, the operator next, a hidden support agent last), waiting on
  busy ones and on the person's one tap on Claude's bypass warning; state in
  `~/.agentoperator/fleet/permission-restart.json` and `.log`, a `[permission mode]` inbox line
  to the operator at the end. A stock operator with no `permission_mode` gets one
  `[setup question]` (`permission-question.json`); `"permission_question": true|false` in
  `fleet/config.json` wins.
- `fleet/quickstart.py [--dry-run]` · what the Desktop item **Agent Operator Start** runs: starts
  only the launchd jobs that are down (bootstrap or kickstart, never -k; the voice labels come
  from the plist templates in `voice/`), asks revive to bring back agents whose panes are gone,
  then opens the Mac app or the dashboard. One notification only when something could not
  start; log `~/.agentoperator/quickstart.log`. `quickstart.py install-desktop` makes the item
  (`install.sh` runs it on a fresh checkout; `AO_NO_DESKTOP=1` skips, and a checkout with its
  own `docs/OPERATOR.md` skips unless `AO_DESKTOP=1`).
- `fleet.py register <session_id> <name> [--pane %N] [--cwd DIR] [--external]` · mark an
  existing session wakeable. `--forget` to remove. `--external`: another launcher starts it,
  and revive brings it back from that launcher's record (below).
- `fleet.py grant <from> <to>` / `revoke` / `grants` · messaging permissions.

Messaging: open, blanket. Any session may `message_session` / `wake_session`
any session on this Mac or on a host in `hosts.json` (personas, scratch
sessions, sessions fleet did not launch), with no grant and no dialog. A target
name that is no session gets "no such session" with the closest names, never a
dialog, and `request_grant` asks nothing. `{"fleet_messaging": "grants"}` in
`policy.json` restores per-pair grants for everyone. Loop guard: at most 20 agent-driven
sends per hour from one session to one session (`pair_cap_per_hour` in `policy.json`).
Only sends from a turn the fleet started (an inbox nudge, a wake) or whose start is unknown
count. A turn a person started (typed, spoken through the bridge, the dashboard, the voice
sidecar) does not, nor the one turn its message starts in the recipient, so a relay the owner
drives is never blocked. When he says two may keep talking, the operator lifts the pair:
`pair_allow(sender, target, machine, hours)` (MCP, operator session only; default 2 hours,
max 12; both ways, the reverse set on the other Mac over ssh), or at a terminal
`fleet.py pair-allow <sender> <target|*> [--machine M] [--for 2h]`, `--list`, `--clear`.
Lifts live in `pair-allow.json`. Every send, lifted or human, stays under a ceiling of 200
per pair per hour (`pair_ceiling_per_hour`). A refusal says how to lift it and alerts the owner
once per block. Every
send and refusal goes to `messages.jsonl` (sender, target, machines, priority,
policy, outcome, `driven`: human / reply / fleet / unknown; no message text). Inbox messages are framed as information
from another session, not from the owner; a wake is never typed over a menu or a
question, so a message cannot answer a permission prompt.

Who sent it: the fleet establishes the sender, the caller does not type it. The
MCP server (and `fleet.py msg` / `wake` run from a session's shell) walks up its
own parent processes to the session's `claude` process and reads Claude Code's
record of it (`~/.claude/sessions/<pid>.json`: the live session id, which follows
`/clear`). The receiver sees `Name (session 1a2b3c4d on mac, verified by the
fleet)`. `sender` is optional and only a label: one that is not the caller's own
id or name shows as `it called itself "x", which is unverified`, and a label with
no session behind it (cron, a terminal) shows as `"x" (unverified label ...)`.
From another Mac the sending Mac's fleet carries what it established over ssh and
the receiver marks it `established by <mac>'s fleet and carried over ssh; not
checked on this Mac` (it checks only that the connection came from that Mac's
address). Limits: all sessions run as one macOS user, so this stops a mistyped or
confused sender, not a process that sets out to forge by writing inbox files;
subagents share their session's identity. `messages.jsonl` rows carry
`sender_sid`, `sender_trust` and `sender_claimed`.

Operator relay wording (off by default): `{"operator_relay": "local"}` in the
receiving Mac's `policy.json` gives messages the fleet verified as coming from
the operator session on that same Mac their own block and footer ("Relayed by the
operator session, verified by the fleet. Words it quotes from the owner are his.
Confirm with the owner directly before spending money or deleting anything that
cannot be restored."). `"fleet"` extends it to messages carried over ssh from the
Mac `operator.json` names, when that Mac's fleet said its operator session sent
them and the connection came from that Mac's address. Every other message keeps
the usual footer. It is wording only: it answers no permission prompt.

Owner quotes (2026-12-02): a clear yes from the owner to any agent counts. The agent
that heard it passes it on with `message_session(..., owner_quote="<his exact words>")`
(CLI: `fleet.py msg <to> <text> --owner-quote "<words>"`). The fleet looks for those
words, at least 2 words and 6 characters, in a genuine owner turn of the sender's own
transcript from the last 30 minutes (not fleet messages, hook context, tool results,
pasted blocks, agent replies, or any text the fleet itself typed into the pane, which it
records in `fleet_typed.jsonl`), then grades them: `confirmed` when the voice app's own
delivery record (`delivery.json` on the bridge's Mac) holds the same words sent to that
session at that time; `found_in_transcript` when only the transcript has them (likely
his, typed at the Mac, not enough on its own to send, spend or publish); `not_found`
otherwise (approves nothing). The receiver sees the message with an unindented
"(The fleet checked: ...)" line, including the rest of his message when the quote is
only part of it and what he was answering when it is short. A shorter answer, such as
"Yeah." or "No.", counts only when it was the owner's whole reply (case, spaces and
surrounding punctuation aside); the fleet then always shows the end of the session's
reply just before it, the question he answered, and grades it `not_found` when there is
no such reply. The newest such reply in the 30 minutes wins, with its time. The fleet
only grades that he said it; whether it means yes is for the receiver to read. Pass the
question you asked in `in_reply_to` (CLI `--in-reply-to`): the fleet says whether it is
in that reply (`question_matches`), without changing the grade. Over ssh the sending Mac's
check is carried and shown as "checked on <mac>, not on this Mac". Sending anything for
him still needs his explicit yes to that exact text; an agent that guards
sending, spending or publishing acts only on `confirmed`. Confirmed means the voice
app's record matches; a program on the same Mac could imitate that, so this is a check
against mistakes and loose talk between agents, not against a hostile program. The
operator relay rule above is unchanged.

Grants (`policy.json`; names or session ids, `*` wildcards) matter only in
"grants" mode: there agents can call `request_grant`, which pops a native
Allow/Deny dialog, and only a human click grants. Persona creation via MCP needs the same one-click approval. The CLI
is owner-trusted (your crontab is you). The dialog opens on the screen of the
machine running that MCP server; an alert (desktop, phone) says it is
waiting and where. It gives up after `FLEET_GRANT_TIMEOUT` seconds (default
300); a give-up is reported as "no answer", only a Deny click as "user
denied". Every dialog and its outcome goes to `approvals.jsonl`
(`answered_via` dialog or app, and the device).

The same request also shows in the Agent Operator app (phone, desktop app) when
the voice bridge is reachable: fleet registers it with the bridge holding a
per-request nonce in memory only, and the first answer wins (a dialog click or
a tap on a paired device; the other prompt closes). Only paired devices can
answer; pairing is itself an approval, asked at the Mac's dialog or on an
already-paired device (Settings, Approvals). Bridge URL: `FLEET_APPROVALS_URL`
or `approvals_url` in `config.json` ("off" disables); default the local bridge
on the operator's Mac, else `voice/config/site.json` `bridge_url`. Bridge
unreachable means the dialog alone, as before.

Wake routing, safest thing that can work in each case:
1. Registered with a live tmux pane → typed into the session (`send-keys`); if
   mid-turn the CLI queues it natively. Works while it's remote-controlled too.
2. Registered, no live pane → `claude --resume` fires a headless turn on the
   same thread; full multi-month context intact.
3. Not registered → inbox + a macOS notification. Never risks forking a session
   parked open in a GUI client.

External personas: an entry with `"external": true` in `personas.json` belongs to another
launcher (The Orchestrator, a manual tool that nothing runs after a reboot). Fleet never uses
its own launch builder for it: `revive` and `restart` use only the owner's recorded launch
line. `fleet.py launch-records import` copies the launcher's file (read only) into
`launch-records.json`, with each session's `env:` block (`~` expanded) and its `--channels`
values (read from its command, which still carries them to the relaunch); it is safe to run
again (a record from the file is refreshed, one the file dropped is removed, fleet's own
records stay), and revive and restart re-import by themselves when the file's mtime changed.
Revive starts an external persona only when its pane is dead, nothing runs its conversation,
a launcher record matches its folder (the name decides between two records in one folder;
never the pane number), the launcher's own tmux session name (zestfx, ink, s2cnc, ...) does
not exist, and nothing says `"revive": false`. It then goes through restart's plan: `tmux
new-session -d -s <launcher tmux name> -e KEY=value ... -c <cwd>` in the same tmux server,
the line typed in with `-c` replaced by `--resume <id>` and `nice -n 5` before the program
(never the operator), so the launcher's `--no-kill` attach still finds it. The row says
`"started_by": "launcher record"`, the resumed id, its Remote Control state and its channels
(up, missing). A channel plugin whose server did not come up (at boot a plugin can fail under
load and show "failed" until reconnected) gets one `/mcp reconnect plugin:<name>:<name>`,
typed through the same safe path a wake uses (never over unsent text or a menu), only once
the session's own record says idle (up to 60 s), once per plugin; the row then says whether
it came back. Otherwise the row and the roll call say the command to run in its pane. Turn
the reconnect off with `"revive_reconnect_channels": false` in `fleet/config.json`.
`restart` takes the same path when the pane is gone (no reconnect: it only reports). It does
not count for the next agent's default permission mode. Wake only types into its existing
live pane; with the pane gone it goes to the inbox + notification, never a headless
`--resume` (that would fork the thread and lose its channels). The flag is set by the owner
in `personas.json` or with `fleet.py register ... --external`.

One conversation, one owner, many windows: the owner of a session is the
process that hosts it, not a window. A persona's owning process is the CLI in
its tmux pane; tmux attach, fleet send-keys, and (with Remote Control) the
Claude mobile app / claude.ai/code are all just interfaces into that one
process, so their inputs interleave into a single transcript and nothing
forks. Fleet-spawned panes (create / revive / adopt / switch) arm Remote
Control automatically as `--remote-control <name>` (the persona name, or on a
resume the name someone chose; needs a subscription login, so a token launch
keeps the unnamed `rc-on.json` settings file; the pane shows `/rc active`). **Rule: Remote Control is always turned on with the name,
`/remote-control <PersonaName>` in a pane, never bare.** A bare one gets a
`<host>-<random>` title in the Claude app after an account change, and then
neither `/rename` nor `rename_session` reaches that title (the rename answer
says so in `remote_title_note`). Fix by hand, at an empty prompt in the pane:
`/remote-control`, choose "Disconnect this session", then
`/remote-control <PersonaName>`. Manually-opened
sessions stay RC-free by design — RC is a property of fleet birth, not a
machine default. The desktop app is
the one surface that is NOT a live window: it only *hosts* sessions itself,
never re-reads external turns; moving a conversation there is a baton pass
(kill the pane, open it in the app · or `/desktop` from an interactive CLI),
never open-alongside.

Messaging is cooperative: `message_session` drops a note in the target's inbox
(`~/.agentoperator/fleet/inbox/<session_id>.jsonl`); the target's
UserPromptSubmit hook folds it into context on its next turn. Nothing is interrupted.

His chat (F-172, stage 1, off by default): a message the owner sends from a claude.ai chat
reaches the same inbox. The cloud mailbox (`cloud/chat-relay`, a Cloudflare Worker) is the only
public door; the courier (`fleet/chatmail.py`) is a thread in `fleet.py dashboard` on the
operator's Mac that connects out to it, so no Mac opens a port. Each of his Claude accounts gets
a token only after he taps Allow on the app card (three at most). The row's sender is trust
"chat", made only by fleet code (`_chat_sender`; on another Mac only when carried from the
operator's Mac), shown in its own block: written by a chat model for him, ordinary work
may go ahead, it approves nothing (no owner quote, turns driven "chat", never "human", every
wake cap counts it, a wake never types over a menu). `fleet.py chat status|setup|on|off|accounts|revoke <label>`.
Stage 2 (Dec 16): an agent answers his chat with `message_session` to the reserved name `chat`
(or `fleet.py msg chat "<text>"`): only within 48 hours of a chat message reaching it, six an hour,
1,500 characters, else "use ask_owner". The answer goes to the operator's Mac (`chat reply-in`
over ssh from another Mac), waits in `chat/outbox.jsonl` (0600) and the courier puts it in the
mailbox, where the chat reads it with `read_inbox` or `get_thread`. A conversation he asks a
chat to pass on (`send_conversation`, 60,000 characters) is saved on the agent's Mac in
`~/.agentoperator/fleet/chat/conversations/` (0600, 30 days) and its inbox line points at the file.

Automatic wake (2026-11-24, default on): a message from one session to another also wakes
the recipient if it is idle. The recipient's own Mac decides (over ssh, `fleet.py msg ...
--wake`), so the Mac that hosts the recipient must run this code. It types the one-line inbox
nudge ("You have N unread fleet inbox messages...") into the recipient's live tmux pane with
the same typing wake_session uses; the hook then folds in every unread message, so a burst is
one wake. The pane is the persona's registered pane, or, for a session that is not a persona,
the pane Claude Code itself records (`~/.claude/sessions/<pid>.json`), used only when that
pane's shell is an ancestor of the session's claude process. Never: a relaunch, a headless
`--resume`, typing mid-turn, typing over unsent text or a menu. The sender's result carries
`wake.status` (and `delivery`, one sentence):
- `woken` · nudged now.
- `queued_busy` · mid-turn, a menu open, or woken seconds ago. The Stop hook starts
  `fleet.py autowake <sid>` when the turn ends.
- `queued_unsent_text` · the prompt holds someone's unsent text. Nothing is typed; the
  messages arrive with that prompt when it is sent. The dashboard row shows "blocked: unsent
  text in prompt".
- `queued_rate_limited` · more than `auto_wake_per_hour` (10) automatic wakes of that
  recipient this hour, or `auto_wake_chain_max` (8) in a row with no person writing to it
  (two agents replying to each other stop there until a person writes). A message sent in a
  turn a person started (or its one reply) is never held by these limits and does not count
  toward them, even when it waits for the turn to end; a lift involving the recipient raises
  both to the pair ceiling.
- `queued_cannot_wake` · with why: not running on that Mac, not in a tmux pane (the desktop
  app, a plain terminal), or an older fleet on that Mac. Escalate instead
  of waiting.
Opt out per message with `wake: false` (`--no-wake`), per session with
`"auto_wake_off": ["name or id"]` in the recipient Mac's `policy.json`, per Mac with
`"auto_wake": false`. A `fleet.py msg` from a bare label (cron, a terminal) does not wake
unless `--wake`. `wake_session` to a non-persona now nudges its pane the same way when the
sender is a session (it used to stop at the inbox). State: `autowake.json`.

Context note (2026-11-28): the Stop hook reads the transcript tail and, when a session is both large (context at or above 250,000 tokens) and busy (40+ main-chain API calls in 24 hours), leaves ONE quiet note from fleet service "context" in its own inbox, read with its next turn and never a wake; once per episode (re-armed when the context drops below half), at most once per 24 hours. Exempt a session with `fleet.py keep-long <session-or-persona> on|off` or the `set_keep_long` tool; thresholds in `config.json` `"context_nudge": {"tokens", "calls_24h", "enabled"}` or env `FLEET_CONTEXT_NUDGE_TOKENS` / `_CALLS`. State: `context-nudge/<sid>.json`, `keep-long.json`.

Sub-agent context rule (2026-12-01, "the 150K rule"): `subagentctx.py`, a PostToolUse hook on every tool (`python3 -I -S`, stdlib only, about 25 ms). For a tool call inside a sub-agent (hook input has `agent_id`) it reads the tail of that sub-agent's own transcript (`<parent transcript>/subagents/agent-<id>.jsonl`) and, once its context (input + cache read + cache creation tokens of the newest assistant message) reaches 150,000, adds ONE note next to the tool result: take on no new work, write a handoff (done, left, exact next step, files touched) where the brief said or in `.agent/handoffs/`, end the reply with its path. Once more, firmer, at 190,000. Nothing is blocked or killed (the tool has already run). The parent session gets one line on its next tool call (often the Agent call returning): continue with a fresh agent from that handoff, do not resume this one. Main sessions keep the context note above. Config: `config.json` `"subagent_context": {"enabled", "tokens", "firm_tokens"}`; per session, `"sessions": {"<session id or unique 8+ char prefix>": {"tokens", "firm_tokens", "enabled"}}` overrides those for that one session's sub-agents (bad or missing values fall through to the global keys, read on every call so no relaunch); env `FLEET_SUBAGENT_CONTEXT=off`, `FLEET_SUBAGENT_CONTEXT_TOKENS` / `_FIRM_TOKENS`. State: `subagent-context/<agent>.l1|.l2` (once-only markers), `subagent-context/parent/<sid>/` (pending parent lines). Any error means silence and exit 0. Wired by `install.sh` (a separate PostToolUse entry).

Load alarm (2026-11-28): the dashboard's minute loop divides the 1-minute load average by `os.cpu_count()`; above 2.5 per core (load 20 on an 8-core Mac) for 2 minutes, the operator persona on that Mac gets ONE message from fleet service "load" (the `fleet.py msg` path, priority 2, wake requested) with the load and the top 3 CPU processes (one `ps`, project = the folder after `/code/` in the command line). At most one per 30 minutes per Mac, no "back to normal". No operator on that Mac: nothing is sent. Settings in `config.json` `"load_alarm": {"enabled", "per_core", "sustain_min", "gap_min"}`; `FLEET_LOAD_ALARM=off` also turns it off. State: `load-alarm.json`.

Hard blocks (2026-12-02, `hardblock.py`): `blocked_on_owner(ask, what_unblocks="")` (CLI `fleet.py blocked "<ask>" [--unblocks "..."]`) marks the calling session (established by the fleet, never named) as fully stopped until the owner acts. Not for a question the agent can work around. `ask` is one standalone sentence, at most 300 characters (empty or longer is refused). The first call alerts the owner at once at priority 3 (`_alert_owner`: phone push with sound, Mac notification, chime and one spoken sentence on the operator's Mac), text "<session> is blocked: <ask>", with the session as the alert's source so a tap opens it; and the operator gets a priority-3 inbox message with the automatic wake (here, or `fleet.py msg` on the operator's Mac). One block per session: a second call replaces the ask and alerts again only if the last alert is 5 minutes old. The dashboard's 60 s loop on each Mac repeats the alert for its own sessions, 20 minutes after the first and then every 60 (held in quiet hours unless `quiet_repeats`); repeats go to the owner only. Cleared by the owner's next prompt to that session (the `last_human_ts` signal that clears waiting_on_owner), the session's end, or `unblocked()` / `fleet.py unblocked`. `waiting_on_owner()` lists hard blocks first with `hard_block: true`, the ask, since and `alerts_sent`; the dashboard row shows "Blocked since <time>: <ask>" and sorts it to the top. Settings in `config.json` `"hard_block": {"repeat" (false: the first alert only), "first_repeat_min", "repeat_min", "min_gap_min", "quiet_repeats"}`. State: `hard-blocks.json` on the session's Mac.

Ask ledger (2026-12-02, `asks.py`, stage 1 of `.agent/handoff/enforced-loops-plan-2026-12-02.md`): so the owner is never asked again what he already answered, put off or approved. (1) Capture, every Mac: the UserPromptSubmit hook keeps his own words (a turn `_prompt_origin` calls his, minus fleet-typed and "Operator:" text, via `_owner_turn_text`; voice and dashboard tags stripped) in `owner-said/<sid>.jsonl` (48 hours, 200 rows); the dump carries the newest as `owner_said`. (2) Ledger, operator host: `asks.json` (`{"next", "asks": {"A-<n>": record}}`), audit log `asks.jsonl`, old records to `asks-archive.jsonl` after 14 days. Each heartbeat (`_asks_pass`, before `_owner_wait_pass`) records every ask a session waits on the owner with (after the 60 s grace), closes it when he next prompts that session (the `last_human_ts` signal that clears waiting_on_owner) and keeps his words, time and session; words like "not now", "tomorrow", "next week" make it deferred (capped at 3 days without an ISO date; a decision word such as yes, no, go ahead wins), and when that time comes it reopens and the agent is told. A detected ask that repeats one he answered in that session (same session, at least 4 distinctive words, 0.6 word overlap) is not sent to the operator; the agent gets one message with his words, and may ask again with the reason in the same sentence ("Re-asking because ..."), which goes through. Never for a hard block or a permission prompt. (3) Delivery: `[waiting on <owner>]` lines carry their ids (row `ask_ids`, `ask_lines`), self-clear notes carry `ref.self_clear` and a ledger mirror; just before the operator's inbox is printed (`_asks_recheck`) an answered, deferred, approved or no-longer-asked item becomes one line "(fleet: dropped A-41, already answered by the owner at <date, time> in <agent>: '<his words>')", the rest of a batch stays. Priority 3 and hard blocks are never touched. Every close, hold-back and drop is in `asks.jsonl` with its reason. Any ledger error fails open (delivered as before; a corrupt `asks.json` is never overwritten). Switch in `config.json` `"asks": {"mode": "on" | "log" | "off"}` (`log` records and logs what it would drop, changes nothing), plus `keep_days`, `defer_cap_days`, `min_words`, `overlap`, `withdraw_after_s`; read on every call, no restart. A Claude Code status notice that arrives as a Notification ("Claude Code login successful") is never recorded as an ask, and one already recorded is withdrawn.

Asking the owner (2026-12-02, stage 2 of the same plan): `ask_owner(ask, checked, loop_id="", reason="", priority=1)` (CLI `fleet.py ask add "<ask>" --checked '<json list or text>' [--loop L-n] [--reason R] [--priority N]`) is the way an agent puts a question, decision or reminder to the owner, instead of a message to the operator. `checked` (what the agent looked at: memory, notes, OPEN_LOOPS.md, logs, other agents' loops) is required; empty (or "none") is refused, as is an ask over 300 characters. The ledger (`asks.gate`) refuses a repeat of an ask he answered (the result carries his words, when and where), put off (until when) or someday, and one still open and fresh (its id and age); asks from the same persona on the same Mac match across a /clear. `reason` reopens only a soft answer (taken from his reply in that session); an answer the operator recorded from his words is hard. Accepted: recorded with `verified_at` now and delivered to the operator's inbox as `[ask for the owner] A-n from <agent> ...` with `ask_ids`, so the delivery check drops it once answered; an ask detected in a reply, or one gone stale, is checked again in place (same id). On another Mac the call is carried to the operator host over ssh (`fleet.py ask add ... --from-json`); unreachable, the agent is told to ask in its reply as before. Priority 3 is never refused. Mode `log` records and delivers everything and says in the result what it would have refused (`would_refuse`); `off` only delivers; a ledger error delivers the ask as a plain operator message. `owner_asks()` (CLI `fleet.py asks [--json]`) is the operator's single list: open, checked (or verified by the fleet: open hard blocks, which the heartbeat mirrors into the ledger, and waiting clear requests), fresh (`fresh_min`, 30), not deferred, not a duplicate; hard blocks and priority 3 first; each row with id, agent, machine, ask, checked, since, verified; plus counts (not_checked, stale, deferred, someday, answered_today). `owner_answered(ask_id, words, state="answered", until="")` (CLI `fleet.py ask answered <A-n> "<words>" [--state ...] [--until ...]`), the operator only: stores his verbatim words (`by: "voice"`, hard, when `_owner_quote_check` finds them in his turns with the operator; else `by: "relay"`, soft), a deferral with a date, time words or a condition (empty: read from his words, capped at 3 days), or someday, and tells the asking agent at once. `fleet.py operator-next` is the operator's UserPromptSubmit hook: in a turn the owner started it adds the next ready ask as one `[operator queue]` line; nothing ready, a fleet-started turn, or any error prints nothing. It reads only stdin and `asks.json`.

Spoken attention requests (2026-12-04, L-125; plan `.agent/handoff/attention-requests-plan-2026-12-04.md`): the voice app announces what waits on the owner in the operator's voice, , from the ledger's own queue (asks made with `ask_owner`, and hard blocks; asks only detected in a reply and `alert_owner` are not announced). `ask_owner` takes two optional fields for it: `headline` (two to six words, cut at 8) and `urgent` (what is lost and by when, one line with a time in it). The guard (`attention.py decide`, at record time): `urgent` without a time, or past `urgent_per_day` (2) urgent asks per agent in 24 hours, is kept as routine and the result says why (`announced_as`, `announcement_note`); an accepted urgent ask is priority 3 and raises one priority 2 alert (the phone's silent pop-up). Priority 3 alone is not urgent for the voice. Routine: said once in a real pause, folded into one line with any others waiting, at most one routine line per agent every `routine_agent_gap_h` (3) hours (later ones from that agent are folded away, never said), not in quiet hours. Urgent (and every hard block): said in the first gap after the reply that is playing, repeated after 10 and then 10 more minutes, 3 times at most, repeats never in quiet hours. Opening that session or the notice's X stops it for good. The voice bridge (`voice/bridge/app/attention.py`) keeps the state in `attention.json` here and serves the page; the page (`voice/web/attention.js`) decides the pause. `fleet/config.json` "attention" overrides the numbers. `fleet.py operator-next` adds the newest announcement of the last 15 minutes, so a "yes" or "put me through" to the operator has its context. `fleet.py attention [--json]` shows what would be said (read only); `fleet.py attention fake routine|urgent [agent] [headline]` writes a fake ask for a test bridge (only with `FLEET_ATTENTION_FAKE=1` and HOME pointing at a scratch folder).

Install on a machine: `./install.sh` (wires the hooks, registers the MCP server, idempotent).

Auto-update (2026-11-11): changes reach every Mac and every running session without manual
pulls or `/mcp` reconnects.
- `fleet.py serve` execs `mcp_shim.py`, a small stable MCP server that loads `build_mcp()`
  from the checkout afresh whenever a `fleet/*.py` file changes. Changed tools work on the
  next call; added or removed tools are announced with `tools/list_changed` (Claude Code
  refetches the list in interactive sessions). New code that fails to load leaves the last
  good version serving, with a note in each tool result. `mcp_shim.py --selftest` makes one
  real tool call through a fresh shim.
- `updater.py` (LaunchAgent `com.agentoperator.fleet-updater`, every 2 min, armed by
  `./install_updater.sh`): `git ls-remote`, then fast-forward only (refuses a dirty tree,
  another branch or local commits, and says so), restarts this Mac's dashboard, checks
  health (dashboard answers, a tool call through the shim works), and on failure rolls back
  to the previous commit and holds the bad one. Status: `~/.agentoperator/fleet/update-status.json`
  (`fleet.py update-status`), shown one line per Mac in the app's Settings > Updates.
  redmac runs it with `--voice`: voice changes go out only through
  `voice/scripts/deploy.sh --at-cap-gap` (tests, no restart under a recording); the bridge
  serves the page from `voice/bridge/release/web`, which only that script fills.
  Undo on a Mac: `launchctl bootout gui/$(id -u)/com.agentoperator.fleet-updater`.

Try it: open any Claude Code session and ask "what are my sessions doing?"

This is slice 1 of the v2 direction: SO's orchestration as portable extensions
(hooks + MCP) over the official clients, instead of our own conversation GUI.
Cross-machine: `fleet.py hosts add <name> <ssh-host>` registers another Mac
(fleet must be installed there too). Every tool takes `machine=`; reads and
wakes hop over SSH, permission-gated locally first. No daemons.

Dashboard: `fleet.py dashboard [port]` serves a local auto-refreshing page
(default http://127.0.0.1:8878) showing the fleet's ROSTER: only sessions the
GUI created (personas) or inherited (`adopt` / `register`) appear — the ones
fleet tracks and can safely interact with. Ambient sessions (opened by hand in
a terminal or app) stay out of the GUI; `fleet.py dump` without `--owned`
still sees everything, and the nagger keeps full-fleet vision. Each machine
card: personas (liveness dot) and sessions (state, project, last activity). Click a session row to expand its
conversation inline (last ~10 messages, local or over SSH, live-polling every
4s so replies appear as they land) with a one-line send box; sends use the
wake path (tmux pane, `--resume`, or inbox fallback). Sort modes (top-right,
remembered): **needs attention** (default; all machines in one list, waiting-on-
you first, longest-waiting on top) · **most recent** (one list by last activity)
· **by computer** (the original per-machine cards). The header "+ new session"
works in every mode via a computer picker in the modal. When a send lands in
the inbox (not a persona), the panel offers "run it now", which forces a
headless turn on the same thread (`fleet.py run`, owner-trusted; only risk
is a divergent branch if that session is simultaneously open mid-conversation
in a GUI client). Auto-refresh pauses while a panel is open. The ⧉ icon on a row copies the
resume command; click a persona to copy its session id. Closed sessions are
hidden by default behind a per-machine "show N closed" toggle. "+ new session"
on each machine card spawns a persona there: pick a folder (browsable, rooted
at ~/code), optionally seed a first message — fleet spawns arm Remote Control,
so it's on your phone seconds later. Endpoints: `/data`,
`/tail?sid=&machine=&n=`, `/dirs?machine=&path=`, `POST /send {sid, machine,
text}`, `POST /create {machine, name, cwd, prompt}`. The dashboard is
the owner's surface, so sends and creates are not permission-gated.

Nagger: never leave a session hanging. The dashboard server (or standalone
`fleet.py nag`) scans the whole fleet every 60s; any session waiting on you
(needs_attention: 1/5/15/30m ladder · idle after a finished turn: 3/10/30/60m,
then hourly) gets escalating pokes: notification, +sound from the 3rd, +voice from the 4th. Cleared the moment the session gets
your next message. It runs ONLY on the operator host (`operator.json` "machine");
a Mac with no `operator.json`, or one naming another Mac, never nags or speaks.
`operator set` writes the config on every Mac in hosts.json, `hosts add` writes it
on the new Mac, and `operator sync [host]` re-pushes it. A priority 3 `alert`
raised on another Mac is handed to the operator host to be spoken there.

Phone alerts are the voice app's pop-ups: it reads `alerts.jsonl`
(`voice/bridge/app/phonealerts.py`), and a tap opens the session that raised the
alert, where you answer it.
`fleet.py nag-mute <sid|name> [hours]` / `nag-unmute` (`mute <name> [hours]` and `unmute` still work; `mute <agent> on|off` is the session mute, F-178), or the 🔕 on a dashboard row.
Waiting sessions sort to the top with a "waiting Xm" badge. FLEET_NAG=0
disables the dashboard's built-in loop.

Auth token: headless spawns (SSH/launchd) can't read the Keychain, so a machine
whose `~/.claude/.credentials.json` is stale needs a single OAuth token.
`fleet.py token -` saves it from stdin (get one with `claude setup-token`;
stored 0600 at `~/.agentoperator/fleet/accounts/default.token`), `fleet.py token
clear` removes it, `fleet.py token` shows whether one is set. The value never
goes on a command line: launches name only the file and the pane's shell reads
it (`ps` shows argv to every user, and a tmux server keeps the argv of the
client that started it for its whole life). Machines that
authenticate fine on their own (valid credentials.json / unlocked login
Keychain) need no token. The old multi-account feature (named accounts, `switch`,
per-persona pinning) was removed 2026-07-07.

Launch auth and the Claude name: every claude persona launch (create, revive,
adopt) goes through one builder. It passes the persona name as the Claude
session name (`--name`; on a resume only when the session has no chosen name,
so a `/rename` survives). It then picks the credential: it runs
`claude auth status --json` with the token variable removed, in the context the
pane will run in (as a detached `tmux run-shell -b` job writing to a private
file when a tmux server is up, never a waiting client, which crashed tmux 3.6a
on 2026-12-04; else in the calling process), cached 2 minutes. Login works: launch without the token,
so Remote Control registers and the persona shows in the Claude apps. Login
does not work, or the check fails in any way: launch with the token as before,
and the persona's status carries `remote_control: false` plus a plain
`remote_control_note` ("Not in the Claude app: this Mac needs a one-time
login..."). The setup token can only make model requests, so a persona on it
never shows in the Claude apps. Override with `auth: auto | login | token`:
`fleet.py auth <persona> <mode>` (registry), `fleet.py auth --mac <mode>` or
`launch_auth` in `fleet/config.json` (`{"default": ..., "personas": {...}}`).
`fleet.py auth` shows this Mac's check and each persona; `fleet.py launch-line
<name> [cwd] [--resume <sid>]` is a dry run that prints the exact tmux command
and the decision and starts nothing. `dump` / `list_personas` rows for live
claude personas add `claude_name`, `remote_control`, `auth` and the note, read
live from `~/.claude/sessions/<pid>.json`. Headless `-p` calls still use the
token.

**Permission mode.** `fleet.py create ... --permission-mode <mode>` starts the
agent in that mode and keeps it for revives. `fleet.py permission-modes` prints
the modes this Mac's Claude has (read from `claude --help`, never hardcoded),
what a launch with no flag gives here (Claude's own `defaultMode`), and the mode
the next new agent gets when nobody chooses: the same as the last one. The app's
New agent sheet and the `create_persona` tool both use that default; the
approval names the mode. A mode this Mac's Claude does not list is refused.

**This Mac's default mode** (asked once at setup, docs/SETUP.md step 3a):
`fleet.py permission-default set ask|bypass|<mode>` keeps it in `fleet/config.json`
`"permission_mode"`. Every agent fleet starts or restarts here then follows it, unless the
agent has its own mode or was adopted; it also comes first in the New agent sheet. Not set
(every install before Dec 10, 2026): no flag, Claude's own default. Bypass needs the person to
accept Claude's one-time warning once per Mac; fleet only reports it (`bypass_accepted`).

**Chat channels.** An agent that talks over a Claude Code channel plugin (Telegram,
Discord, iMessage) is started with Claude's `--channels` flag. Create it with
`fleet.py create ... --channels plugin:telegram@claude-plugins-official` (several:
comma separated), or add `"channels": ["plugin:telegram@claude-plugins-official"]` to
its entry in `personas.json`. Revive, restart and `launch-line` build the launch from
that entry, so the channel survives them. Only `plugin:<name>@<marketplace>` and
`server:<name>` are passed; anything else is left off (and refused at create). The
plugin must be installed and configured first, as in Claude's channels docs.

**Development channels** (`devchannels.py`). A channel plugin that is not on Claude
Code's approved list (TideOS's own Discord link, `plugin:discord@discord-link`) loads
only with `--dangerously-load-development-channels`. Set it on a persona with
`fleet.py persona <name> --dev-channels plugin:discord@discord-link` (several: comma
separated; `none` clears; same two forms as `channels`, nothing else reaches the
shell). It is kept as `"dev_channels"` in `personas.json` and passed on every fleet
launch of that persona (restart, revive, move); it takes effect at the next one
(`fleet.py restart <name>`). No MCP tool sets it, and `create` does not take it.

The flag brings a warning screen at every launch ("WARNING: Loading development
channels", option 1 "I am using this for local development", option 2 "Exit"), and
the owner must press Enter on it each time; one Enter accepts it. The fleet never answers it:
after the launch it only looks, marks the persona waiting (`"dev_channels_wait"`),
tells him once with the phone's prompt pop-up (a tap opens its Needs you card, where he
answers it himself; or Enter in its pane at the Mac), and revive's row and roll call say
"waiting at the development channels warning for <owner>". While it waits, revive starts
no second copy and retries nothing; `restart` and `release` type nothing into it; an
agent's `answer_terminal_prompt` is refused (the warning is a gate in `paneprompt.py`;
the voice bridge loads that at start). If he chooses Exit, revive keeps it down until
`fleet.py restart <name>`; after a reboot the next revive brings it back to the warning.
A plugin published to an approved marketplace and passed with `--channels` instead
needs no warning and no keypress.

**Session handoff** (`handoff.py`, fleet standard). Each agent keeps `HANDOFF.md`
at the root of its folder (`Status: PENDING | TAKEN <date time> | NONE`,
`Start: NOW | WAIT_FOR_OWNER`, `Written: <date time>`, then the sections In flight,
Next action, Approved, Do not, Open questions), and its CLAUDE.md carries the
`## Session handoff (fleet standard)` block that says to read it first. Persona
creation and `adopt` add that block to the agent's own folder (CLAUDE.md created if
absent, never duplicated, nothing else changed); `fleet.py handoff-rule [dir]` adds it
for an agent that predates this (run by the agent on its own folder). A cleared or
restarted session runs nothing until a first message arrives, so on a persona's
SessionStart (clear, restart, revive, resume; never compact) a `HANDOFF.md` with
Status PENDING and Start NOW gets one fleet inbox message ("Fleet: your HANDOFF.md has
pending work marked Start: NOW...") plus the normal safe automatic wake. Once per
handoff content (a hash per persona in `handoff-kicks.json`); never for TAKEN, NONE or
WAIT_FOR_OWNER; a Written date over 7 days old is skipped and logged once
(`messages.jsonl`, kind `handoff-kick`).
A brand-new persona created in a folder whose `HANDOFF.md` is already pending with
Start NOW gets the same single kick right after it is registered.

**Self clear** (`selfclear.py`). A persona asks the fleet to clear its own context with
the MCP tool `request_clear(reason)` (or `fleet.py self-clear request [reason]` from
inside that session), as the last act of its turn. There is no way to name another
session: the caller is the session the fleet establishes from the process tree. Refused
unless it is a persona in a tmux pane the fleet verified as its own and its `HANDOFF.md`
is PENDING, written in the last 15 minutes and not one a fresh session already took; no
scheduled tasks it holds; one open request per agent. Permission: a standing allowance
for that agent (`self-clear-allow.json`, off by default; granted or revoked only by the owner:
`fleet.py self-clear allow|revoke <persona>` at the Mac's terminal, or the operator's
`self_clear_allow` tool in a turn the owner started; never by the agent itself), else his own
order (Dec 8: `request_clear(reason, owner_quote)`, his words graded by the
voice app's record in the caller's own session, or in a fleet-written relay record from
`message_session(owner_quote)` on this Mac, re-checked; they must plainly order a clear of
this agent, `selfclear.clear_order`; one owner turn, one clear), else one
approval card in the app (no dialog on any screen, 30 minutes, no answer is no). Then, on
the persona's own Mac, once its turn ended (Stop after the request), Claude Code reports
it `idle`, no background work, no unread fleet message, an empty input box and the
handoff still PENDING (re-read right before typing), the native `/clear` is typed into
that pane through `_type_into_pane` and confirmed by the new session id in lineage. The
Stop hook starts the first attempt and the dashboard heartbeat retries; not idle within
20 minutes, denied or unanswered: nothing happens and the agent gets a fleet message. The
existing handoff kick starts the fresh session (the clear never touches
`handoff-kicks.json`). Every request and outcome: `self-clear.jsonl`. `fleet.py
self-clear list`, `app_settings` (field `fleet`) and `self_clear_allow` with no agent
show allowances and open requests.

Voice answers (2026-11-30). A context under 120K tokens is refused outright; the measured
size is on the card and in the log. Each card also sends the operator one quiet fleet
message (priority 1, held while the owner talks with it) with the agent, reason, size and
request id. The operator, only in a turn the owner started, answers for him with
`self_clear_answer(request_id, allow)`: the asker settles it like a tap and the card closes
"by voice"; it cannot answer a request that is not waiting. `self_clear_answer(agent=X,
allow=true)` with nothing pending records a one-use pre-approval of X's next request for
60 minutes (`self-clear-once.json`, never standing; `allow=false` withdraws it). Carried
over ssh like `self_clear_allow`. A bridge restart no longer kills a card: fleet registers
it again on the 404 (same id and nonce, the time left). App-only cards say "no dialog on
any Mac" instead of "dialog also on <Mac>".

**Open loops** (`loops.py`, fleet standard). Each agent keeps `OPEN_LOOPS.md` at the
root of its folder: `## Open` and `## Closed`, one `### L-<n> <title>` per loop with
`Waits on:` (the owner, an agent's fleet name, self, or `external: <name>`), optional
`Blocked by:` (same forms plus a reason in brackets), `Since:`, `Closes when:`,
optional `Deferred until: YYYY-MM-DD (by <who>, <date set>; reason)` (a loop put aside
until a real date; removed when it is taken up again) and optional `Due: YYYY-MM-DD` (a
real deadline), `Status:` (open, or closed <date> by <name>) and dated `Notes:`. Since 2026-12-02 the block also says: before a loop waits on the
owner or a question goes to the operator, check your own records and other agents'
loops, answer it yourself when they settle it, and say in every question that the
records were checked (the operator sends back a question that does not). Also since
2026-12-02: when the work is fully stopped until the owner does something nobody else can
do, call `blocked_on_owner` at once (see Hard blocks); and a question for the owner goes
through `ask_owner` with what was checked, whose refusal carries his earlier answer (see
Asking the owner). The owner's name is the
setting `owner_name` (fleet/config.json, else voice/config/site.json), never a literal.
The parser is tolerant; an old free-form file reads as `unformatted`, never an error.
The fleet only reads the files (no database), across Macs over the usual ssh transport:
`agent_loops(agent, machine, include_closed)` for one agent; `open_loops(waits_on,
blocked, machine="all")` for every persona's open loops on every Mac, each tagged agent
and machine, with per-agent counts and the agents whose file is missing or unformatted
(waits_on: owner, self, external, external:<name> or an agent's name; blocked: yes/no;
`waits_on=owner, blocked=no` is "what can I ask the owner now"; deferred: `no`, the
default, hides loops deferred to a future day by the owning Mac's local date, `yes` only
those, `all` both; from the deferral day on a loop shows again with `deferral_ended`;
counts include deferred and overdue, `overdue` being open and past its Due date);
`loop_defer(agent, loop_id, until, reason, machine)` sets, replaces or (`until=""`)
removes only that open loop's Deferred until line, stamped with the fleet-established
sender and today, with loop_note's safety (refuses a past or malformed date); and `loop_note(agent,
loop_id, text, machine)`, the one write a non-owner can make: one dated line stamped
with the fleet-established sender, inserted under that open loop's Notes on the owning
Mac (lock, re-read, temp file plus rename; refused for a closed or missing loop or a
text with line breaks; nothing else in the file changes). CLI: `fleet.py loops
<agent|all> [--closed] [--waits-on X] [--blocked yes|no] [--machine M]`, `fleet.py
loop-note <agent> <L-n> <text>`, `fleet.py loop-defer <agent> <L-n> <YYYY-MM-DD|none>
[--reason R]`, `fleet.py loops all --deferred no|yes|all`.

Loop freshness (F-051, Dec 6): a loop that waits on the owner reaches his round only while it is
fresh. `loopfeed.classify` holds it when he said "No longer relevant" to that text (the voice
bridge's `loop-dismissed.json`), when its notes park it with no Deferred until date, when a newer
loop of the same agent (open, or closed this week) shares a distinctive title word, or when nothing
is dated within `"loops": {"fresh_days": 3}` (a Since, a dated note, a `Confirmed:` line or a
linked ask). The facts come from each loop's own Mac (`loops.freshness_facts`); rows from older
code are not gated. Held loops are listed as held, never counted on the bolt. The agent, never the
owner, is asked to recheck: the bridge's own `loop-feed --json --nudge` read runs
`_loops_gate_pass` (one inbox note per agent with the safe automatic wake, at most once a loop a
day, three agents a pass; `"loops": {"nudge": "on"|"log"|"off"}`), and it follows up each
dismissal 30 minutes on (`loop-dismiss-honored` or `-ignored`, one reminder). The agent answers
with `loop_confirm(loop_id, checked)` (or `fleet.py loop-confirm <L-n> <checked>`), which stamps
its own `Confirmed:` line, or closes, dates or re-targets the loop. Every event goes to
`loop-gate.jsonl`, which the daily audit summarizes.

GTD lines (pass 1a, Dec 8, F-096 to F-100; no behaviour yet but someday): a loop may carry the
bullets `Next:`, `Context:` (voice, screen, desk, shop; `agenda: <person>`, `errand: <place>`),
`Chase after:`, `Reviewed:`, `Shape:` (quick or conversation; `Kind: answer` and `Kind:
conversation` read as Shape when there is none) and `Important:` (high, normal, low); the parser
keeps an unknown value raw and flags it in `problems`, and the roll-up, the feed and the loop
tools carry the set ones. `Status: someday` (or a `## Someday` section) is out of the round and
every open count; `agent_loops` lists those loops under `someday`, `open_loops(someday="yes")` /
`fleet.py loops all --someday yes` lists them across the fleet. `ask_owner` takes `context`,
`estimate_min`, `shape`, `important` (an empty estimate comes from `loop_times`) and writes them on
the Unanswered loop it makes. Closed by agents: the bridge's feed read appends each loop on the
owner that an agent closed without his answer on record to `closed-by-agents.jsonl` (with the
closing note as evidence); read it with `closed_by_agents` or `fleet.py closed-by-agents`; the
operator alone records his "reopen" (`closed_by_agents_reopen`, `fleet.py closed-by-agents
reopen <C-id> "<his words>"`). The standard text for these lines joins the open loops block only
where `gtd_loop_rule` is on in `fleet/config.json` (off by default).

Clarify filter (GTD pass 2, Dec 8; `asks.py` clarify block, `fleet.py _ask_owner_local`): an
`ask_owner` ask without `context` (voice, screen, desk, shop), without `shape` (quick,
conversation), a quick ask without `did` (what the agent did or considered) and `proposes` (what
it proposes), or a conversation ask without `did` (why it needs a back-and-forth) is sent back to
its agent unshown: the refusal (`refused: "not_ready"`, `missing`, `why`) names each missing field
with an example, and the ask stays in the ledger as `state: "bounced"`. Priority 3 and urgent asks
go through and are logged as unclarified; hard blocks never pass through it. The operator sends a
vague, answered or look-it-up ask back with `ask_bounce(ask_id, reason, kind)` (operator only;
`fleet.py ask bounce`). Every bounce, unclarified ask and new ask on a loop within 30 minutes of
his quick answer (`followup_after_quick`) is appended to `closed-by-agents.jsonl`; the readers show
them apart from the closes (`bounces`, `unclarified`, `followups`, `counts`). A quick answer's
message to the agent ends with the line telling it to close the loop without a follow-up.
`owner_answered(state="someday")` tells the agent to set its loop to `Status: someday`, and the
loop feed treats the loop as someday from the ledger meanwhile (`loopfeed.someday_by_ask`); his
later answer on the same ask, or a re-ask with a reason, brings it back. Setting, per Mac (read
where the ledger lives, the operator host): `"clarify_filter": "on"` (default), `"log"` (deliver
everything, log `would_bounce` in `asks.jsonl`) or `"off"`; env `FLEET_CLARIFY_FILTER` wins.
Read on every call, no restart.

Task writing (Dec 8, pm; spec `~/code/TempBot/.agent/handoff/task-writing-spec.md`; `loops.py`
task block, `fleet.py` links and clarifier sections). Optional loop bullets `Project:` (the owner's
real work), `Outcome:` (a result that takes more than one action, written as done), `Done when:`,
`First step:` and `Knowledge:` (a pointer to a knowledge store or entry; no sync) are parsed and
carried like the GTD lines. A loop with a `Next:` line is a next action: `task_warnings` (never
`problems`, never a refusal) say what it lacks (its one owner first, a banned verb such as handle,
figure out, work on, deal with, plan, look into, a Next over 160 characters, no `Done when:`, and
for the owner's own step no `First step:` or `Context:`). `agent_loops` adds `outcomes` (loops
sharing an Outcome line; `no_live_next` when none is live). Links: a `Blocked by:` value made only
of loop references (`L-6`, `sketch2cnc/L-12`, several joined by commas) links that step to those
loops; each Mac resolves what it can, the asking Mac finishes it with every Mac's `graph`. Held
(a link still open, someday, a cycle, or an agent on a Mac that did not answer) keeps its Blocked
by, so it stays out of his round and counts as any Blocked by loop did; released (the link closed,
or its loop or agent does not exist) drops it, so the step is an ordinary loop again. On the
operator's Mac the clock runs the links' pass every 10 minutes in a thread (`deps-held.json`):
a release is logged (`dep-released` in `loop-gate.jsonl`) and its agent told with a wake; a cycle,
a someday target or an unknown agent is told to the agent (no wake; again after a day). `ask_owner`
takes `project`, `outcome`, `done_when`, `first_step` (CLI `--project`, `--outcome`, `--done-when`,
`--first-step`) and writes them on the Unanswered loop. The clarifier: `task_bounce(source, item,
missing, reason, item_id, loop_id, source_machine)` sends a vague item back to the agent that handed
it over; `task_resubmit(item_id, item)` returns it; one item goes back at most twice, then its agent
is told to ask the owner directly (`task-bounces.json` on the operator's Mac; `fleet.py task
bounce|resubmit --json`). Only the agent named in `"tasks": {"clarifier": "<fleet name>"}` (empty by
default; env `FLEET_TASKS_CLARIFIER` wins) may bounce. The standard text joins the open loops block
only where `task_loop_rule` is on (off by default).

Fleet clock (GTD pass 3, Dec 8; `clock.py`): every timed thing on a Mac is an entry in
`clock.json` (kind, absolute time with its zone, target, payload, dedupe key, state pending, firing,
fired, missed or cancelled, an optional weekly or every-N-seconds repeat), fired exactly once by the
dashboard heartbeat (60 s; never a `claude` start, never the Keychain). Each kind registers a
handler, how late it may still fire, a group spacing and a readiness check; every decision is a
line in `loop-gate.jsonl` (`feature: clock`). `fleet.py clock list|add|cancel|tick [--dry-run]`.

Weekly review, Chase after, importance (GTD pass 3, Dec 8; `weeklyreview.py`, `importance.py`,
`fleet.py` GTD pass 3 section), all on the clock. Every Mac keeps a recurring `weekly-review` entry:
Friday 1:00 PM local, which may fire late until 6:00 PM (a Mac off all afternoon misses that week).
It queues one `weekly-review-send` entry per persona there (the operator last), fired 3 minutes
apart (group `agent-wake`), each only while its session runs and the 1-minute load is at most 1.5 x
cores; a session that never runs in the window is missed and listed. The message is one
`[weekly review]` fleet message (inbox plus the safe wake). Each agent ends with
`weekly_review_report` (counts: reviewed, closed with evidence, re-ranked, chased, still waiting on
the owner), kept in `weekly-review-reports.json` on the operator's Mac, where a
`weekly-review-merge` entry sends the operator one `[weekly review]` message once every asked agent
reported (or 45 minutes after the last ask), with the week's Closed by agents list and importance
corrections; the operator calls `weekly_review_spoken()` after giving the owner the one spoken
minute (its per-turn hook line reminds it for 24 hours). By hand: `fleet.py weekly-review --now
[--dry-run] [--session S]`, `fleet.py weekly-review status`. A recurring `chase-scan` entry reads
the loop files every 30 minutes from 9:00 AM and queues a `chase-after` entry for each agent whose
loops wait on an agent or `external:` with a `Chase after: YYYY-MM-DD` date that has come (each loop
once per date), sent to that agent on the same stagger.

Weekly review parts (Dec 8; `reviewparts.py`, `fleet.py` weekly review parts section): any agent
asks for a part of the owner's weekly review with `weekly_review_join(title, what, estimate_min,
order=5, changed="")`, which files one quick voice ask through the ask ledger. His answer decides: a
clear yes accepts it, a clear no denies it (not asked again unless `changed` says what materially
changed), anything else leaves it requested. `weekly_review_parts(state="")` lists them;
`weekly_review_part_change(part, to, owner_words="")` withdraws (the part's own agent), or pauses,
removes or resumes (the operator, or any agent with his own confirmed words). The ledger is
`weekly-review-parts.json` on the operator's Mac (`fleet.py review-parts list|join|change|next`
from any Mac). The operator's weekly summary lists the accepted parts in order; after the spoken
minute it calls `weekly_review_next_part(finished="", outcome="done")` for each part, offers it,
and puts him through with `hand_to` (reason "offered", the next part's agent prepared as
`next_agent`); the part's agent gets a `[weekly review part]` brief. A part whose agent is not
running is skipped and listed. No timer of its own.
Setting, per Mac, in `fleet/config.json` (default on): `"weekly_review": false` turns both off on
that Mac; or `{"enabled", "weekday": 4, "start": "13:00", "end_hour": 18, "stagger_min": 3,
"report_wait_min": 45, "max_load_per_core": 1.5, "include_operator": true, "chase": true,
"chase_from_hour": 9}`; env `FLEET_WEEKLY_REVIEW=off`. The 7-day review gate
(`loopfeed.review_hold`): a loop with a `Reviewed:` line whose latest review (Reviewed, Confirmed
or a linked ask) is older than 7 days is held as stale and its agent asked, as F-051 does; a loop
with no `Reviewed:` line is judged by F-051 alone. `"loops": {"review_gate": "on"|"log"|"off",
"review_days": 7}`. Importance: the operator logs the owner's re-ranking with `importance_correct`
(operator only; `fleet.py importance correct`) to `importance-corrections.jsonl` on its Mac and the
agent is told to set `Important:`; anyone reads it with `importance_corrections` (`fleet.py
importance corrections`), with a per-agent pattern summary. `open_loops(sort="importance")`
(`fleet.py loops all --sort importance`) orders all open work by due date within 7 days, then
`Important:`.

Time and gates on the clock (Dec 8; `whenparse.py`, `clockwork.py`, `gates.py`). Every "when" a
tool takes (`loop_defer`, `owner_answered` until, `gate_create` check_back, `schedule_talk`) is read
by `whenparse.resolve` into one absolute local time ("tomorrow 3 PM", "Friday", "Dec 12 9:30 AM",
"in 2 hours", ISO; a date alone is 4:00 AM for a loop, 9:00 AM otherwise), or refused with a reason
and examples; the answer carries the 12-hour words to read back (`fleet.py when "<words>"` shows the
reading). `Deferred until: YYYY-MM-DD 3:00 PM` comes back at that time. Each Mac reconciles its
loop deferrals with the files on the heartbeat and keeps one `loop-deferral` entry each; at the
time the agent gets one `[clock]` message with the real time. The operator's Mac keeps
`ask-deferral`, `talk` (`schedule_talk`, his words checked: in the caller's own session, or his
yes another session on this Mac relayed with `message_session(owner_quote)`, re-checked there,
within 4 hours of when he said it and once per agent; `minutes` sets its length) and
`gate-checkback` entries (`weekly_review_move`, operator only, moves this week's review once and
leaves its weekly time alone), and the
gates in `gates.json` (`gate_create`, `gate_open`, `gates`, `gate_cancel`; `fleet.py gate
create|open|list|cancel`): signal gates (arrive/leave a place, a session or Mac online) and loop
gates (`<agent>/L-n` closes) open by themselves; owner gates open on his checked words (or
evidence where allowed). A loop with `- Gate: <name>` is held from his round while its gate is
closed. `"clock_wakes": "off"` in `fleet/config.json` (env `FLEET_CLOCK_WAKES`) keeps every entry
and decision but sends no message (the kill switch).

Owner events (`ownerevents.py`, `ownereventsrun.py`, Dec 12, 2026): an agent reports what happened
(`report_owner_event`; `fleet.py owner-event report --type settled_by_owner --person P --channel C
[--when W] [--item I] [--about A] [--quote Q]`) and code acts on it. A `settled_by_owner` event (he
settled it himself with a person) holds every open loop on him that is about that person (its
`- Person:` or `- Thread:` line, else the full name in its title or Question line) out of his
round as `settled-by-owner`, notes it and tells its agent once; the hold ends on loop_confirm,
close, or 12 hours. Never a close or a reopen. Store on the operator's Mac:
`~/.agentoperator/fleet/owner-events.db` (tables `events`, `loop_events`) and the log
`owner-events.jsonl`, both mode 600; read with `owner_events` or `fleet.py owner-event list`.
A `received` event (something arrived from a person) opens every gate of kind `event` whose
condition names that person (`gate_create(kind="event", on="received from Clara Hale on
whatsapp")`, or `settled_by_owner <person>`), and tells each agent whose loop waits on
`external: <that person>` with no gate (no hold). Events of the last 7 days still match loops and
gates that appear later.

The shared knowledge index (`knowledge.py`, Dec 8, 2026) is a catalog of every knowledge store in
the fleet, pointers only: `~/.agentoperator/fleet/knowledge-index.json` on the operator's Mac,
reached from other Macs the way the gates are. MCP `knowledge_where` (which agent knows about a
topic), `knowledge_stores`, `knowledge_set` (your own stores; the operator and keepers any),
`knowledge_confirm`, `knowledge_retire`, `knowledge_reads`; CLI `fleet.py knowledge
where|stores|set|confirm|retire|reads|seed`. Open by default; a store holding secrets or raw
private messages is walled (listed with its owner, its path hidden). Every answer that returns a
store is logged in `knowledge-access.jsonl` (who, which stores, the query; never content).
`knowledge-config.json` beside it: `keepers` (names that may confirm, retire and set any entry),
`walls`, `stale_days`, `scrub_words`. `fleet.py knowledge seed <file>` imports a seed file once
(entries already there are left alone).

The names list (`namebook.py`, Dec 8, 2026): unique names spelled exactly as written (person,
project, agent, place, product, other), for dictation. `~/.agentoperator/fleet/names.json` on
the operator's Mac (change log `names.jsonl`), reached from other Macs like the knowledge index.
MCP `names_add` (any agent; a name already there in any capitals merges and keeps its first
spelling), `names_list`, `names_correct` and `names_remove` (its adder, a knowledge keeper or
the operator); CLI `fleet.py names add|list|correct|remove|seed`. `seed` (operator's Mac, own
command line) adds the agents' names and nicknames from the local bridge and the saved place
names, and nothing else; running it again changes nothing. A name and a kind only, never
contact details. The bridge serves it to the phone as `GET /api/dictation-names`.

Persona creation, `adopt` and the bot template add the
`## Open loops (fleet standard)` block through the same inserter as the handoff block;
`fleet.py standard-rules [dir]` adds every fleet standard block to an agent's own folder
(`handoff-rule` still adds just the handoff one); a block whose heading is already there
with older text is updated in place (heading to the next heading of the same or higher
level), every other byte of the file kept. After the product's blocks it ensures every
extension's rule pack, each reported under its own key (`extensions.py`, see
`extensions/README.md`); `fleet.py extensions` prints the extensions loaded and any that failed.

**Lightning round loops (2026-12-06, app setting `rapidLoops`: `all` by default since 9:47 AM,
every loop that waits on the owner; `due`, only loops with a real Due date (the default before);
`off`)** (`loopfeed.py`). Order: overdue, due soonest, the loop's optional `Priority:` line ("1",
"P2", "high"), oldest. The bolt counts the agents with a loop on him, on or off; with the round on,
loops with no due date come only once nothing else is left, 5 per round. Two loop lines: `Question:` (every loop that
waits on the owner carries one: the one sentence he can answer cold, read to him as is; never
notes) and `Kind: to-do` (one of his own life to-dos; a title starting `To-do:` counts
too; an extension may add list kinds of its own): those stay out of Lightning round and go to
their own round, the list round (OKRbot's to-dos). `fleet.py loop-feed [--json] [--machine M] [--mode due|all]` reads every Mac's loops waiting
on the owner (uncapped; the text report is for the default mode, `--mode due` prints the exact dated list) and says which would enter the round and why the others do not: deferred,
to-do, message, blocked-by, ask (an `ask_owner` ask for that loop is in the ask queue),
ask-answered (answered in the last 24 h), answered-pending (he answered it in the round less
than 24 h ago and its text is unchanged; store `~/.agentoperator/fleet/loop-answers.json`,
written by the voice bridge). The line read: the linked open ask's text, else `Question:`,
else "<title>. Closes when <...>." The voice bridge serves it to the page
(`voice/bridge/app/loopfeed.py`, `GET /api/loops/owner`, cached a minute); his answer reaches
the agent as `[loop L-n] <his words>`, and only the agent closes or updates its loop.

**Reply kinds (fleet standard, 2026-12-05)** (`replykinds.py`). Each reply to the owner
starts with its kind alone on the first line: `[needs you]` (a question or a block),
`[news]` (information he wants) or `[ack]` (only confirming); `[quiet]` as before. The voice
app strips it (the marker table is `voice/web/background.js` MARKS, read by the bridge's
`quietmode.py`) and its Lightning round takes him only to replies that need him
(`voice/web/replykind.js`). The `## Reply kinds (fleet standard)` block goes in through the
same inserter and `standard-rules`. Since 2026-12-09 it also says that text he should hear and
copy goes in a fenced block tagged `copy` (shown with a Copy button and read aloud;
`voice/web/copyblock.js`), while commands stay in plain code blocks (shown, not spoken).

**Speak first (fleet standard, 2026-12-06)** (`speakfirst.py`). When the owner speaks or
writes to an agent, its first output, before any tool call or sub-agent, is one headline
under 10 words with no marker; then the work, then the final reply with its kind marker. The
bridge speaks every text block as soon as it lands in the transcript, so he hears the
headline within seconds. Never on a turn he did not start. An agent's own section under a
"Speak first" or "Headline" heading (the operator's Dec 1 trial) is reported as
`needs_review` and left alone, so no file carries two versions of the rule.

**New sessions (fleet standard, 2026-12-06, not rolled out)** (`newsessions.py`). Helpers
run as sub-agents inside the agent's own session. A visible session
(`create_scratch_session`) needs the owner's explicit spoken yes: his exact words as
`owner_quote`, graded "confirmed" by the same owner-quote check `message_session` uses;
otherwise it is refused with `needs_owner_yes` and the reason. The block's text is ready
but `standard-rules` does not add it yet (one entry in `_ensure_standard_rules` when he
says so).

**Human files (fleet standard, 2026-11-29)** (`humanfiles.py`). Files meant for the
owner (files he asked for, visuals, drafts awaiting approval; never what a conversation
covers, such as recommendations, summaries or status, since 2026-12-01) live in the
human-files root, one folder per agent: `<root>/<AgentName>/` with an `INDEX.md`
(newest first: `- date · title · description · file`) and a `drafts/` subfolder. The
root is the Agent Outputs sync's `source_root` (default `~/.agentoperator/for-owner`,
so everything published reaches the Drive). The one way in is `publish_file(path,
title, description="", draft=false)` (MCP) or `fleet.py publish <file> <title>
[description] [--draft]`: the fleet establishes the caller as for other tools
(verified on this Mac only; two personas in one folder share its folder; an existing
folder whose name matches ignoring case and non-alphanumerics is reused, and a
persona whose name differs entirely gets an alias in
`~/.agentoperator/fleet/human-folders.json`, e.g. `{"sketch2cnc": "SketchToCNC"}`, per
Mac), copies the file (never moves; a relative path
is taken from the agent's project folder), never overwrites (a clash gets `name 2.ext`;
the same bytes at that name are not copied again), refuses secret-looking names,
dotfiles and anything under ~/Documents, ~/Desktop or ~/Downloads, and adds the INDEX
line under a lock through a temp file and a rename. A file already inside the agent's
folder is indexed where it is. Each publish also makes the visible shortcut `~/Agent
Outputs` -> root when nothing is at that path (an existing file, folder or link is
never replaced). When `~/Agent Outputs` is a real folder instead (bluemac), each publish
adds a link `~/Agent Outputs/<Agent>` -> `<root>/<Agent>` for every agent in the root
that has no entry of that name there; nothing in that folder is ever moved, replaced or
entered, and a real folder of the agent's name is left alone. The result's `open_at`
(checked on disk) is the path the owner opens and `where` says it in a sentence, naming
the store path and why when `~/Agent Outputs/<Agent>` does not reach the file.
**The hub** (2026-12-06): with `"human_files": {"hub": "bluemac", "hub_root":
"~/Library/Mobile Documents/com~apple~CloudDocs/Agent Outputs"}` in a Mac's
`fleet/config.json`, every publish there also goes straight to that folder on the hub, so it
is on bluemac at once and iCloud carries it on. From other Macs: ssh (BatchMode) to the hub's
`hosts.json` entry (or `hub_ssh`), the file on stdin, `python3 <fleet dir>/humanfiles.py
receive <args JSON>` there doing the same publish (own folder, drafts/, never overwriting,
INDEX line, `~/Agent Outputs` led to the hub root). On the hub: the same as a child process
with a timeout. The local store copy always comes first; a failed delivery is queued in
`~/.agentoperator/fleet/hub-pending.json` and sent with the next publish from that Mac
(up to 10, stopping at the first unreachable), and the result says so. Agent files (memory, state, logs, scratch) belong under `.agent/` in
the agent's project folder; nothing is migrated, and `HANDOFF.md` and `OPEN_LOOPS.md`
stay at the folder root. The `## Human files (fleet standard)` block goes in through
the same inserter and `standard-rules`.

**Test phone (2026-12-01)** (`testphone.py`). **Rule: test installs go to the test phone
(SparePhone, on redmac) through this tool only, never to ZestPhone16, the owner's
daily phone. Never call devicectl or xcodebuild with a device yourself.** One agent at a
time holds the phone. MCP: `test_phone(action, ...)`; CLI: `fleet.py test-phone <action>
[options] [-- app args]`. Typical session:
`test_phone("claim", purpose="install build 12")` (default 30 min, max 120; claim again
to renew), `test_phone("install", app_path="/abs/My.app")`,
`test_phone("launch", bundle_id="com.x", args=[...], env={"K": "V"}, console=true,
timeout=60)` (console returns stdout and stderr), `test_phone("copy_from",
bundle_id="com.x", source="Documents/log.txt", destination="/abs/dir")`,
`test_phone("terminate", bundle_id="com.x")`, then `test_phone("release")`. Also
`status` (holder, purpose, age), `info` (device, Developer Mode, lock state), `apps`,
`uninstall`, `crashes` (destination). Everything but status, info and apps needs your
live claim; the holder is your fleet-verified name (CLI outside a session: `--as NAME`).
A claim lapses by itself, so a dead agent never blocks the phone. The device is never
chosen by the caller: every call resolves the identifier in
`~/.agentoperator/fleet/test-phone.json`, checks it live (identifier, name and UDID must
match) and refuses any device matching the owner's phone by identifier, UDID or name
(built into `testphone.py`; the config's `forbidden` list can only add).

Login persistence: install.sh writes LaunchAgents so the dashboard + nagger
run at login (KeepAlive) and revive sweeps every 5 minutes. Rerun install.sh
on a machine to arm it there; logs in /tmp/com.superorchestrator.fleet-*.log.

**Agent Outputs sync** (`outputs_sync.py`). Only files meant for a human. An agent
that wants the owner to see a file publishes it (`publish_file`, see Human files above) into `~/.agentoperator/for-owner/<AgentName>/`
(any subfolders inside are fine); it shows up on the other Mac's Google Drive at
`My Drive/Agent Outputs/<AgentName>/`. Each first-level folder of the root is an
agent, so a new agent just makes its folder; no config edit. Files directly in the
root are ignored (`--status` lists them). Nothing else is ever copied: no working
folders, no repos, nothing under ~/Documents (the config refuses a root there). No
launchd job of its own: the dashboard heartbeat starts `outputs_sync.py --scheduled`
every 5 minutes as a detached child, only on a Mac whose
`~/.agentoperator/fleet/outputs-sync.json` exists with top-level `"enabled": true`.
- Ledger: `~/.agentoperator/fleet/outputs-sync-ledger.json` remembers, per file, the
  size, mtime and sha256 last sent and the Drive name it went to. A file is sent only
  when new or changed. Once on the Drive, it is his:

  | Case | What happens |
  |---|---|
  | New file | Sent once. If something is already at that name, ours goes beside it. |
  | Unchanged file | Never sent again, even if he deleted, moved or renamed the Drive copy. |
  | Changed, Drive copy untouched | Replaced in place. |
  | Changed, he edited the Drive copy | His copy untouched; ours written as `name (agent update YYYY-MM-DD).ext` (then ` 2`, ` 3`). Later changes update that copy. |
  | Changed, Drive copy gone | Written again at the same name (new content he has not seen). |
  | Deleted or renamed here | Nothing removed there; a rename is a new file. |
  | Ledger lost or corrupt | Starts empty; never overwrites. Our identical copies are just recorded. |

  "Untouched" means same size and same mtime (we set it with `--times`), or same
  sha256 when only the mtime moved. Nothing is ever deleted or moved on either side.
- Cost: an idle run (nothing new or changed) is a local stat walk with no network.
  Otherwise one ssh call inspects every path involved, then rsync sends.
- Rules kept from before: never follows symlinks; skips dotfiles, repos, build
  folders, secret-looking names (`.env*`, `*.pem`, `*.key` (Keynote decks too),
  `*.p12`, `*.keychain*`, `id_rsa*`, `*secret*`, `*token*`, `*credential*`,
  `*password*`, provisioning profiles; any case) and files over `max_file_mb` (50).
  Unreachable remote: exits quietly, one log line an hour. Log:
  `~/.agentoperator/fleet/outputs-sync.log`.
- Start: copy `outputs-sync.example.json` to `~/.agentoperator/fleet/outputs-sync.json`,
  fill in `remote_base` (replace `ACCOUNT`; it refuses to copy until you do), review
  `python3 outputs_sync.py --local-dry-run` (per-file action, contacts nothing),
  optionally `--dry-run` (inspects the remote, copies nothing), then set
  `"enabled": true`. `--status`: last run, ledger size, last file sent, beside count.
- Turn off: set `"enabled": false` (or delete the config). Takes effect on the next
  heartbeat; no restart. Files already on the Drive stay.

Next slices: voice barge-in, Todoist adapter on fleet.
