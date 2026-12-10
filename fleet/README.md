# Fleet

Session status for Claude Code, as an extension. No app required. Read-only slice.

Setting up a Mac (written for an agent): [`docs/SETUP.md`](../docs/SETUP.md). More than one
Mac (optional): [`docs/MULTI-MAC.md`](../docs/MULTI-MAC.md).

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
  `set_machine_name`, `app_updates`, `session_receipts`, `hand_to` / `hand_back` / `hand_prepare` /
  `hand_ready` (trial: a live handoff, `fleet/livehandoff.py`; any agent puts the owner through to
  another, which talks with the owner itself until it hands the owner back or the owner says
  "next"; an agent prepared ahead has its opening spoken the instant the owner arrives; state on the bridge,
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
- `fleet.py wake <session_id|name> <message> [sender]` · same as wake_session,
  for cron and external triggers (Todoist, etc.). CLI = owner, not gated.
- `fleet.py create <name> <cwd> [prompt] [--model <id>]` ·
  spawn a persona: a long-lived CLI in a detached tmux, registered wakeable,
  seeded with an identity prompt. `--model` pins the claude `--model` to any live id (omit for
  the CLI's own newest default). `--title <name>` shows the agent under that name in
  the Claude apps instead of its persona name (the operator is `operator`, shown as
  `OPERATOR`).
- `fleet.py system-agent` · add the operator's hidden support agent (persona `system-agent`,
  folder `~/.agentoperator/system-agent`, `templates/system-agent/CLAUDE.md`) on this Mac if
  it is missing; never a second one. `operator set` runs it too. Hidden = `"hidden": true` on
  its persona entry (`_is_hidden`): launched without Remote Control (`_claude_launch`), left
  out of the voice bridge's lists, wake names and live handoffs (`public_rows`,
  `roster_targets`, `_hidden_target`), its waits sent to the operator (`_owner_wait_class`
  "operator"; never in triage's diff or the nagger), its alerts raised in the operator's name,
  and the operator may answer its terminal's permission prompts (`answer_terminal_prompt`).
  The dashboard shows it in a "system" card; the owner never opens it, the operator talks to it.
  One made before it was hidden (OP TECH, OP HELPER) is converted in place
  (`_convert_system_agent`): marked hidden, renamed, restarted only if idle; `operator
  workspace` converts without a restart. Its name is `SYSTEM_AGENT_NAME` in `fleet.py`.
- `fleet.py models [--refresh]` · the models Anthropic offers **right now**,
  read live from `/v1/models` (id, display name, real context window), cached
  1h, never hardcoded. The dashboard create modal's model dropdown is populated
  from this, defaulting to the newest. Any valid OAuth token works (the list is
  auth-agnostic); falls back to the last good cache if offline.
- `fleet.py revive` · restart any persona whose tmux died, resuming the same
  conversation. Run at login / from cron for immortal personas.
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
  tmux server, and with other Macs in `hosts.json`, ssh to each) as ok / missing / warn / info,
  each with its fix. Exit 1 when a required piece is missing. On one Mac (no other host
  listed) `ssh` and `perl` are only `info`, and an https origin is fine (the public repo
  updates with no sign-in). Read only. A command that needs a missing program (tmux for
  `create`) answers one sentence with the install command, never a traceback.
- `fleet.py register <session_id> <name> [--pane %N] [--cwd DIR]` · mark an
  existing session wakeable. `--forget` to remove.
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
drives is never blocked. When the owner says two may keep talking, the operator lifts the pair:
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
operator session, verified by the fleet. Words it quotes from the owner are theirs.
Confirm with the owner directly before spending money or deleting anything that
cannot be restored."). `"fleet"` extends it to messages carried over ssh from the
Mac `operator.json` names, when that Mac's fleet said its operator session sent
them and the connection came from that Mac's address. Every other message keeps
the usual footer. It is wording only: it answers no permission prompt.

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
launcher (one that relaunches it with its own env and channel flags and re-registers it
from a SessionStart hook). Fleet never relaunches it: `revive` reports
"external, left to its owner", `restart` uses only the owner's own recorded launch line (never
fleet's launch builder), and it does not count for the
next agent's default permission mode. Wake only types into its existing live pane; with the
pane gone it goes to the inbox + notification, never a headless `--resume` (that would fork
the thread and lose its channels). No fleet command sets the flag; the owner writes it.

One conversation, one owner, many windows: the owner of a session is the
process that hosts it, not a window. A persona's owning process is the CLI in
its tmux pane; tmux attach, fleet send-keys, and (with Remote Control) the
Claude mobile app / claude.ai/code are all just interfaces into that one
process, so their inputs interleave into a single transcript and nothing
forks. Fleet-spawned panes (create / revive / adopt / switch) arm Remote
Control automatically via `--settings ~/.agentoperator/fleet/rc-on.json`
(needs a subscription login; the pane shows `/rc active`); manually-opened
sessions stay RC-free by design: RC is a property of fleet birth, not a
machine default. The desktop app is
the one surface that is NOT a live window: it only *hosts* sessions itself,
never re-reads external turns; moving a conversation there is a baton pass
(kill the pane, open it in the app · or `/desktop` from an interactive CLI),
never open-alongside.

Messaging is cooperative: `message_session` drops a note in the target's inbox
(`~/.agentoperator/fleet/inbox/<session_id>.jsonl`); the target's
UserPromptSubmit hook folds it into context on its next turn. Nothing is interrupted.

Automatic wake (default on): a message from one session to another also wakes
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

Context note: the Stop hook reads the transcript tail and, when a session is both large (context at or above 250,000 tokens) and busy (40+ main-chain API calls in 24 hours), leaves ONE quiet note from fleet service "context" in its own inbox, read with its next turn and never a wake; once per episode (re-armed when the context drops below half), at most once per 24 hours. Exempt a session with `fleet.py keep-long <session-or-persona> on|off` or the `set_keep_long` tool; thresholds in `config.json` `"context_nudge": {"tokens", "calls_24h", "enabled"}` or env `FLEET_CONTEXT_NUDGE_TOKENS` / `_CALLS`. State: `context-nudge/<sid>.json`, `keep-long.json`.

Load alarm: the dashboard's minute loop divides the 1-minute load average by `os.cpu_count()`; above 2.5 per core (load 20 on an 8-core Mac) for 2 minutes, the operator persona on that Mac gets ONE message from fleet service "load" (the `fleet.py msg` path, priority 2, wake requested) with the load and the top 3 CPU processes (one `ps`, project = the folder after `/code/` in the command line). At most one per 30 minutes per Mac, no "back to normal". No operator on that Mac: nothing is sent. Settings in `config.json` `"load_alarm": {"enabled", "per_core", "sustain_min", "gap_min"}`; `FLEET_LOAD_ALARM=off` also turns it off. State: `load-alarm.json`.

Install on a machine: `./install.sh` (wires the hooks, registers the MCP server, idempotent).

Auto-update: changes reach every Mac and every running session without manual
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
  The Mac that runs the voice app runs it with `--voice`: voice changes go out only through
  `voice/scripts/deploy.sh --at-cap-gap` (tests, no restart under a recording); the bridge
  serves the page from `voice/bridge/release/web`, which only that script fills.
  Undo on a Mac: `launchctl bootout gui/$(id -u)/com.agentoperator.fleet-updater`.

Try it: open any Claude Code session and ask "what are my sessions doing?"

This is slice 1 of the v2 direction: Agent Operator's orchestration as portable extensions
(hooks + MCP) over the official clients, instead of our own conversation GUI.
Cross-machine (optional, [`docs/MULTI-MAC.md`](../docs/MULTI-MAC.md)): `fleet.py hosts add <name> <ssh-host>` registers another Mac
(fleet must be installed there too). Every tool takes `machine=`; reads and
wakes hop over SSH, permission-gated locally first. No daemons.

Dashboard: `fleet.py dashboard [port]` serves a local auto-refreshing page
(default http://127.0.0.1:8878) showing the fleet's ROSTER: only sessions the
GUI created (personas) or inherited (`adopt` / `register`) appear, the ones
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
at ~/code), optionally seed a first message; fleet spawns arm Remote Control,
so it's on your phone seconds later. Endpoints: `/data`,
`/tail?sid=&machine=&n=`, `/dirs?machine=&path=`, `POST /send {sid, machine,
text}`, `POST /create {machine, name, cwd, prompt}`. The dashboard is
the owner's surface, so sends and creates are not permission-gated.

Nagger: never leave a session hanging. The dashboard server (or standalone
`fleet.py nag`) scans the whole fleet every 60s; any session waiting on you
(needs_attention: 1/5/15/30m ladder · idle after a finished turn: 3/10/30/60m,
then hourly) gets escalating pokes: notification, +sound from the 3rd,
+voice from the 4th. Cleared the moment the session gets
your next message. It runs ONLY on the operator host (`operator.json` "machine");
a Mac with no `operator.json`, or one naming another Mac, never nags or speaks.
`operator set` writes the config on every Mac in hosts.json, `hosts add` writes it
on the new Mac, and `operator sync [host]` re-pushes it. A priority 3 `alert`
raised on another Mac is handed to the operator host to be spoken there.

Phone alerts are the voice app's pop-ups: it reads `alerts.jsonl`
(`voice/bridge/app/phonealerts.py`), and a tap opens the session that raised the
alert, where you answer it.
`fleet.py mute <sid|name> [hours]` / `unmute`, or the 🔕 on a dashboard row.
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
per-persona pinning) was removed.

Launch auth and the Claude name: every claude persona launch (create, revive,
adopt) goes through one builder. It passes the persona name as the Claude
session name (`--name`; on a resume only when the session has no chosen name,
so a `/rename` survives). It then picks the credential: it runs
`claude auth status --json` with the token variable removed, in the context the
pane will run in (through `tmux run-shell` when a tmux server is up, else in
the calling process), cached 2 minutes. Login works: launch without the token,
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

**This Mac's default mode.** `fleet.py permission-default` shows the mode every agent the
fleet starts or restarts on this Mac runs in, unless the agent has its own (chosen in the
New agent sheet) or was adopted (an adopted session keeps the mode it had). It is asked once
at first setup (`install.sh` in a Terminal; otherwise the installing agent or the operator
asks the person in plain words) and kept in `fleet/config.json` `"permission_mode"`.
`permission-default set ask|bypass|<mode> [--apply] [--restart]` sets it: `--apply` makes
agents with a recorded mode follow the Mac, `--restart` restarts the running agents one at a
time in the background (conversations kept; busy ones after their turn, the operator after
its turn, hidden ones last) and tells the operator when done. `unset` goes back to Claude's
own default (no flag). Never answered: no flag, exactly as before, and the dashboard's
heartbeat puts one `[setup question]` in the operator's inbox so it asks the person. With
bypass, Claude shows a one-time warning the first time an agent starts that way; the person
taps "Yes, I accept" on its card, and no agent or fleet code ever answers it (the bridge
refuses it even from the operator at its hidden support agent). The fleet never writes
`~/.claude/settings.json`. `doctor` has a "permission mode" row.

**Chat channels.** An agent that talks over a Claude Code channel plugin (Telegram,
Discord, iMessage) is started with Claude's `--channels` flag. Create it with
`fleet.py create ... --channels plugin:telegram@claude-plugins-official` (several:
comma separated), or add `"channels": ["plugin:telegram@claude-plugins-official"]` to
its entry in `personas.json`. Revive, restart and `launch-line` build the launch from
that entry, so the channel survives them. Only `plugin:<name>@<marketplace>` and
`server:<name>` are passed; anything else is left off (and refused at create). The
plugin must be installed and configured first, as in Claude's channels docs.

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
`self_clear_allow` tool in a turn the owner started; never by the agent itself), else one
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

**Open loops** (`loops.py`, fleet standard). Each agent keeps `OPEN_LOOPS.md` at the
root of its folder: `## Open` and `## Closed`, one `### L-<n> <title>` per loop with
`Waits on:` (the owner, an agent's fleet name, self, or `external: <name>`), optional
`Blocked by:` (same forms plus a reason in brackets), `Since:`, `Closes when:`,
optional `Deferred until: YYYY-MM-DD (by <who>, <date set>; reason)` (a loop put aside
until a real date; removed when it is taken up again) and optional `Due: YYYY-MM-DD` (a
real deadline), `Status:` (open, or closed <date> by <name>) and dated `Notes:`. Since 2026-12-02 the block also says: before a loop waits on the
owner or a question goes to the operator, check your own records and other agents'
loops, answer it yourself when they settle it, and say in every question that the
records were checked (the operator sends back a question that does not). The owner's name is the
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
[--reason R]`, `fleet.py loops all --deferred no|yes|all`. Persona creation, `adopt` and the bot template add the
`## Open loops (fleet standard)` block through the same inserter as the handoff block;
`fleet.py standard-rules [dir]` adds every fleet standard block to an agent's own folder
(`handoff-rule` still adds just the handoff one); a block whose heading is already there
with older text is updated in place (heading to the next heading of the same or higher
level), every other byte of the file kept.

**Human files (fleet standard)** (`humanfiles.py`). Files meant for the
owner (reports, plans, exports, media, drafts awaiting approval) live in the
human-files root, one folder per agent: `<root>/<AgentName>/` with an `INDEX.md`
(newest first: `- date · title · description · file`) and a `drafts/` subfolder. The
root is the Agent Outputs sync's `source_root` (default `~/.agentoperator/for-owner`,
so everything published reaches the Drive). The one way in is `publish_file(path,
title, description="", draft=false)` (MCP) or `fleet.py publish <file> <title>
[description] [--draft]`: the fleet establishes the caller as for other tools
(verified on this Mac only; an existing
folder whose name matches ignoring case and non-alphanumerics is reused, and a
persona whose name differs entirely gets an alias in
`~/.agentoperator/fleet/human-folders.json`, e.g. `{"designbot": "DesignBot"}`, per
Mac), copies the file (never moves; a relative path
is taken from the agent's project folder), never overwrites (a clash gets `name 2.ext`;
the same bytes at that name are not copied again), refuses secret-looking names,
dotfiles and anything under ~/Documents, ~/Desktop or ~/Downloads, and adds the INDEX
line under a lock through a temp file and a rename. A file already inside the agent's
folder is indexed where it is. Each publish also makes the visible shortcut `~/Agent
Outputs` -> root when nothing is at that path (an existing file, folder or link is
never replaced). Agent files (memory, state, logs, scratch) belong under `.agent/` in
the agent's project folder; nothing is migrated, and `HANDOFF.md` and `OPEN_LOOPS.md`
stay at the folder root. The `## Human files (fleet standard)` block goes in through
the same inserter and `standard-rules`.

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
  when new or changed. Once on the Drive, it is the owner's:

  | Case | What happens |
  |---|---|
  | New file | Sent once. If something is already at that name, ours goes beside it. |
  | Unchanged file | Never sent again, even if the owner deleted, moved or renamed the Drive copy. |
  | Changed, Drive copy untouched | Replaced in place. |
  | Changed, the owner edited the Drive copy | That copy untouched; ours written as `name (agent update YYYY-MM-DD).ext` (then ` 2`, ` 3`). Later changes update that copy. |
  | Changed, Drive copy gone | Written again at the same name (new content the owner has not seen). |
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
