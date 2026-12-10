# Agent Operator onboarding

A guide for a technically capable newcomer who has never seen this system. It
covers what the pieces are, how to install them on one Mac, how to define a bot,
and what goes wrong in practice. The step-by-step install, checked command by command, is
[`SETUP.md`](SETUP.md); more than one Mac is optional: [`MULTI-MAC.md`](MULTI-MAC.md).

Worked examples use made-up names: Macs called `studiomac`, `workmac` and
`kitchenmac`, and bots such as AtlasBot, MabelBot, WriterBot and HomeBot. Swap
in your own. Anything marked **unverified** was not checked against a live run.

Companion docs: [`../templates/agent/CLAUDE.md`](../templates/agent/CLAUDE.md)
(a starter bot CLAUDE.md), [`../templates/session-rules.md`](../templates/session-rules.md)
(recommended rules for every session), [`../fleet/README.md`](../fleet/README.md)
(command reference), [`../templates/operator/CLAUDE.md`](../templates/operator/CLAUDE.md)
(the operator's job description).

## 1. What this is

- **One view of every Claude Code session on every Mac.** Global hooks record
  each session's state; an MCP server lets any session (and you) list, read,
  message and wake the others (with several Macs, across them over ssh).
- **Specialist bots as long-lived personas.** A bot is a folder with a
  `CLAUDE.md`, running as one conversation in a detached tmux pane that is
  revived if it dies, reachable from terminal, phone (Remote Control) or voice.
- **One operator**, the agent you talk to: it notices who needs you and
  reaches you once (Mac notification, phone pop-up in the voice app), and it gets things
  done, small jobs itself and long ones through a helper it starts. A cheap short-lived
  triage agent does routine judgment; the operator persona gets only the hard cases.
- **The operator's support agent**, hidden and made next to the operator: it installs,
  updates and fixes Agent Operator, the Mac and its tools, so the operator stays free to
  talk. You never talk to it; the operator does.
- **A voice front door (the Agent Operator voice app, in `voice/`)**: a local web app, iPhone app and Mac app to talk
  to any session hands-free, with local speech-to-text and text-to-speech.

The official Claude Code clients own every conversation; Agent Operator only
adds hooks, an MCP server, a CLI (`fleet/fleet.py`), a dashboard and voice.

## 2. Concepts and vocabulary

| Term | Meaning |
|---|---|
| machine / host | A Mac running the fleet. The local one is named by its short hostname; others are listed in `~/.agentoperator/fleet/hosts.json` (`fleet.py hosts add`). Every tool takes `machine=`. |
| session | One Claude Code conversation (a session id plus a JSONL transcript under `~/.claude/projects/`). |
| persona | A session the fleet owns and can wake: registered in `personas.json` with a name, cwd and tmux pane. Created with `fleet.py create`, or taken over with `adopt` / `register`. |
| state | From hooks: `starting`, `working` (prompt submitted), `idle` (turn ended), `needs_attention` (Claude Code notification, e.g. a permission prompt), `closed`. When a turn ends, a small Haiku call classifies it as `blocked` (waiting on you) or `done` (finished, nothing needed). |
| grant | Permission for one session to message or wake another. Default deny. Stored in `policy.json`. |
| inbox vs wake | `message_session` drops a note that is folded into the target's *next* turn (nothing interrupted). `wake_session` types the message into the target's pane as a real turn now. |
| operator | The attention persona (default name `operator`) on one chosen machine, in `~/.agentoperator/operator/`. |
| triage heartbeat | Every 60 s the operator host diffs the fleet. Only on a real change (a session becomes blocked, needs_attention or done, appears or vanishes) it starts a fresh Sonnet agent with `fleet/triage-rules.md` that decides quiet, alert, or escalate to the operator persona. |
| nagger | The fallback when no operator is configured: an escalating poke ladder per waiting session (notification, sound, voice). |
| relay mode | How the voice app talks to a bot that lives in tmux: it types into the pane and tails the transcript, never taking over the process. |

## 3. Prerequisites

- A Mac with Apple silicon (brew paths are `/opt/homebrew`), macOS 13 or later.
- Claude Code installed and **logged in interactively** (`claude`, then log in). A
  Pro/Max subscription login is needed for Remote Control.
- Homebrew, tmux, git and Python 3.12 (`brew install tmux python@3.12`); `uv` in
  `~/.local/bin` for the speech service.
- Python 3.10+ for the MCP server (the `mcp` package). Hooks run on any system
  `python3`, but macOS ships 3.9 on some machines.
- For the phone: the Agent Operator iPhone app. It reaches the Mac through the built-in
  phone link, no Tailscale needed.

That is all for one Mac. Several Macs need more (Tailscale, Remote Login, ssh keys):
[`MULTI-MAC.md`](MULTI-MAC.md).

## 4. Install on the Mac

The code assumes the repo lives at `~/code/AgentOperator`, so clone it there, over
https (a public repo needs no key or password).

```bash
brew install tmux python@3.12
mkdir -p ~/code && git clone <the repo's https URL> ~/code/AgentOperator
cd ~/code/AgentOperator
# install.sh prefers this venv for the MCP server
/opt/homebrew/bin/python3.12 -m venv fleet/.venv
fleet/.venv/bin/pip install -q --upgrade pip -r fleet/requirements.txt
cd fleet && ./install.sh
```

`install.sh` (idempotent) adds `fleet.py log` to five hooks in
`~/.claude/settings.json`, registers the `fleet` MCP server at user scope with
the first python that can `import mcp` (else it prints `mcp: SKIPPED`), and
writes two LaunchAgents: `com.superorchestrator.fleet-dashboard` (dashboard,
nagger and heartbeat on port 8878) and
`com.superorchestrator.fleet-revive` (revives dead personas every 5 min).

Check it:

```bash
claude mcp list | grep fleet
python3 ~/code/AgentOperator/fleet/fleet.py list --compact
open http://127.0.0.1:8878
```

Then open any new Claude Code session and ask "what are my sessions doing?".

Tip: put `alias fleet='python3 ~/code/AgentOperator/fleet/fleet.py'` in your
shell profile. The rest of this guide writes `fleet.py` for short.

## 5. More Macs (optional)

Adding a Mac (ssh, Tailscale, `hosts.json`, the Keychain-over-ssh gotchas) is in
[`MULTI-MAC.md`](MULTI-MAC.md).

## 6. Create your first bot

The easy way needs no typing: tell the operator "make me an agent for my home projects".
It writes the bot's `CLAUDE.md` with you, creates it and adds it to the apps. The rest of
this section is the same thing by hand, for a technical reader.

```bash
mkdir -p ~/code/HomeBot
cp ~/code/AgentOperator/templates/agent/CLAUDE.md ~/code/HomeBot/CLAUDE.md   # fill in the placeholders
# memory dir: Claude Code's per-project path is the cwd with "/" and "." turned into "-"
MEM=~/.claude/projects/$(printf %s "$HOME/code/HomeBot" | tr '/.' '--')/memory
mkdir -p "$MEM" && printf '# Memory index\n' > "$MEM/MEMORY.md"
fleet.py models                    # live model ids
fleet.py create homebot ~/code/HomeBot \
  "You are HomeBot. Read CLAUDE.md, then say hello in one sentence." --model <model-id>
# create trusts the folder itself; HomeBot now shows in the voice app and the Claude apps
```

What `create` does: starts `claude` in a detached tmux session `so-<name>`,
waits for its `SessionStart`, registers it in `personas.json` (name, cwd,
pane), types your seed prompt, and arms Remote Control (`/rc active` in the
pane), so the bot shows up in the Claude phone app and claude.ai/code within
seconds. `fleet.py revive` (every 5 min via launchd) resumes it on the same
conversation if the pane dies. Omit `--model` to use the CLI default.

Other ways in: `fleet.py adopt <session_id> <name>` takes over a **closed**
session; `fleet.py register <session_id> <name> --pane %N --cwd DIR` marks an
existing one wakeable (a bot can do this from its own `SessionStart` hook
when another launcher owns its tmux); `fleet.py release <name>` exits
gracefully and deregisters. A bot that also talks over Telegram or Discord
needs a channel plugin and a routing hook.

## 7. The operator persona

```bash
fleet.py operator set studiomac        # pick the operator host
fleet.py operator                      # show config
fleet.py operator mode triage          # default; 'persona' = old path, nudge the persona every change
fleet.py operator model sonnet         # triage model: sonnet (default) or opus, never Fable
fleet.py operator reraise 30           # one re-raise per wait episode after N minutes
fleet.py operator preview              # print the diff the heartbeat would act on
fleet.py operator triage --dry-run     # show the triage agent's full input
```

`operator set` creates `~/.agentoperator/operator/`, **overwrites** its
`CLAUDE.md` with `templates/operator/CLAUDE.md` (with your `owner_name` filled in),
pre-trusts it, starts a fresh persona named `operator` (shown as `OPERATOR` in the
Claude apps and the voice app), adds its hidden support agent if this Mac has none
(`fleet.py system-agent`, below), and pushes the same
`operator.json` to every host so only that host runs the heartbeat. To use your
own job description instead, put it at `~/.agentoperator/owner/OPERATOR.md` (it
replaces the default whole); for a few extra standing rules, use
`~/.agentoperator/owner/RULES.md`, which the default tells the operator to read.
Never edit the live copy. For fleet work the operator uses its fleet MCP tools
(`list_sessions` with `compact=true`, `read_recent`, `alert_owner`, `message_session`,
`wake_session`). It may also run commands, install things and edit files itself; system
work that takes more than a few minutes it hands to its support agent, project work to that
project's agent, and stays available.

**The support agent (hidden).** `fleet.py system-agent` adds it on this Mac if it is
missing and never makes a second one (`operator set` runs it too); an older visible one
(OP TECH, OP HELPER) is converted in place. It is hidden: no Remote Control, not in the apps,
no wake name, never a live handoff target, and its waits and terminal questions go to the
operator, who answers them or asks the owner. The dashboard shows it in a "system" card;
nobody needs to open it, since the operator talks to it. Its folder is
`~/.agentoperator/system-agent/` (persona `system-agent`, named `OPERATOR SUPPORT`), with
`CLAUDE.md` from `templates/system-agent/CLAUDE.md` and a `.claude/settings.json` that
adds the Agent Operator folder as a working folder. It works on the checkout but does
not live in it, so the checkout stays clean for updates; it keeps its fixes as patches
in its own `patches/` folder, never as commits (the updater refuses a checkout with
commits of its own). The shown name is the constant `SYSTEM_AGENT_NAME` in
`fleet/fleet.py`.

**Handoff files.** A long-lived operator's knowledge sits in its conversation.
Before a reboot or a model change, ask it to write
`~/.agentoperator/operator/handoff/HANDOFF-<date>.md` (machines, bots, known
noise, alert history, open items) and point its `CLAUDE.md` at it. Also use its memory dir for durable facts.

**Triage mode and cost.** In triage mode the persona is not woken for routine
changes. Each real change starts one stateless `claude -p` run (Sonnet, JSON
output enforced) with the diff, the fleet snapshot and
`~/.agentoperator/fleet/triage-state.json` (what was already alerted). It
returns quiet, alert (one consolidated push via `alert_owner`) or escalate
(handed to the persona as `[operator escalation] <why>`). Each run is one
small, short call. Teach it your noise (your bots' cron cycles, flaky hosts, standing items)
in `~/.agentoperator/owner/triage-notes.md`, which is appended to
`fleet/triage-rules.md` on every run.

## 8. Grants and messaging

```bash
fleet.py grant operator '*'      # operator may reach everyone
fleet.py grant '*' operator      # everyone may reach the operator
fleet.py grant writerbot plannerbot # one direction only; add the reverse if needed
fleet.py grants                  # list
fleet.py revoke writerbot plannerbot
```

`from` and `to` are persona names or session ids; `*` is a wildcard. The CLI is
owner-trusted. An agent without a grant can call `request_grant`, which pops a
native Allow/Deny dialog on the Mac; only a human click grants, and it gives up
(deny) after 60 seconds.

From a bot (MCP) or from cron (CLI, not gated):

```bash
fleet.py msg plannerbot "The spring issue goes out Friday, move the map scans up" trailbot   # inbox
fleet.py wake plannerbot "Plan the morning bake list now" cron                              # real turn
```

An inbox message reaches the target on its next turn, injected by its
`UserPromptSubmit` hook as context:

```
[fleet inbox] Message(s) from other sessions, delivered with this turn:
- from trailbot (session 1a2b3c4d on studiomac, verified by the fleet): The spring issue goes out Friday, move the map scans up
```

A wake is typed into the target's pane as `[fleet · from cron] Plan the morning
bake list now`. If the pane is gone it runs `claude --resume <id> -p ...` on the same
thread; an unregistered or external session gets inbox plus a notification
instead (never a fork). Tell each bot in its `CLAUDE.md` how to treat these.

## 9. Voice app (Agent Operator voice)

The voice app lives in this repo under `voice/`. Two launchd services on the
operator Mac:

- `com.agentoperator.voice` on 127.0.0.1:8000: Parakeet STT and
  Kokoro TTS (54 voices), local and free.
- `com.agentoperator.bridge` on 127.0.0.1:8010: FastAPI plus the
  Claude Agent SDK; serves the web page (`voice/web/`) and streams replies
  sentence by sentence to TTS.

```bash
cd ~/code/AgentOperator/voice
cp config/site.example.json config/site.json   # optional: owner_name; the rest is for self-built apps and Tailscale
voice-service/install.sh && voice-service/install-launchd.sh
/opt/homebrew/bin/python3.12 -m venv bridge/.venv && bridge/.venv/bin/pip install -r bridge/requirements.txt
bridge/install-launchd.sh            # ends by installing the phone link helper (voice/link/install.sh)
open http://127.0.0.1:8010/          # header should say "voice ok"
scripts/deploy.sh                    # later updates: tests, drain, restart bridge only
```

The install scripts write the plists with this checkout's path and your
`$HOME`. Scratch sessions and uploads go to `voice/scratch/` and
`voice/uploads/` (gitignored).

**Phone access** goes through the phone link (`voice/link`), no Tailscale: on the Mac
choose "Connect an iPhone" on the dashboard or in the voice app's Settings, and scan the code
with the Agent Operator app on the iPhone. The phone then reaches the bridge from anywhere,
end to end encrypted. Tailscale still works as another route: [`MULTI-MAC.md`](MULTI-MAC.md).

**iPhone shell.** A Capacitor app (`ios/`) wrapping the same web client, adding a
voice-chat audio session, background audio and keep awake. To build it yourself (without
opening Xcode): `voice/ios/scripts/ship.sh`, with your own Apple developer team id and
bundle id in `voice/config/site.json` (`ios.team_id`, `ios.bundle_id`); the build writes
them into the project, which is committed with no team and the placeholder
`com.example.agentoperator`. Details in `voice/docs/IOS.md`.

**Mac app.** A Tauri shell ("Agent Operator.app") around the same page, with a
global talk hotkey (Option+Space) and a menu bar icon. `voice/desktop/install.sh --open`
downloads the signed release and installs it in `~/Applications` (no password);
`voice/desktop/scripts/ship.sh` builds it from source. Details in `voice/docs/DESKTOP.md`.

**Relay mode.** Bots stay in their tmux panes. The bridge finds a session's pane,
types your words in with `tmux send-keys` when the input box is free, and tails
the transcript to speak the reply, on other Macs too (over ssh). A session
outside tmux is greyed out.

**What to expect.** First words 5 to 10 seconds after you stop talking (mostly
Claude thinking; no token streaming). Only turns sent from the voice app are
spoken. Say "switch to <bot>", "speak faster", "use voice <name>", "say that
again", "cancel that". A partly heard reply adds a one-line note to your next
message. Real iPhone mic behavior was still being tested when this was written.

## 10. Usage and cost

```bash
fleet.py usage                    # tokens per session and model since the weekly reset
fleet.py quota                    # plan % used: 5h and 7d, all models and per-model
fleet.py quota --json
fleet.py quota --refresh          # skips a 429 backoff, never the 10-minute cache
curl -s http://127.0.0.1:8878/api/quota
```

`quota` calls an undocumented, heavily rate-limited endpoint with your claude.ai
login token (10-minute cache, 1 hour backoff after a 429); keep it occasional.
**Keychain account caveat:** a Mac can hold two `Claude Code-credentials`
items, and only the one whose account is your macOS user name has the login; a
lookup without `-a` can return the wrong one (fleet tries `-a $USER` first).
The heartbeat adds a QUOTA line at 90% of a 7-day limit. Run `quota` on one Mac.

**Why triage mode exists.** A persona nudged every few minutes re-reads its whole
large context each time, usually just to answer "quiet", and that adds up to a big
share of a plan's weekly tokens. Triage mode nudges only on real change, sends only
the diff, and hands routine judgment to a fresh Sonnet run. The code refuses Fable
for triage. If you run the operator in `persona` mode, watch `fleet.py usage`.

## 11. Daily operation

- **Quiet is success.** Most heartbeats end in "quiet"; you hear from the
  operator only when something new needs you, once, consolidated.
- **Dashboard** (http://127.0.0.1:8878): sort by attention, recency or machine;
  click a row to read and send; "+ new session" spawns a persona anywhere.
  **Mute**: `fleet.py mute <name> 4` (hours).
- **Phone alerts**: the voice app shows each alert as a pop-up; a tap opens the
  session that raised it. Quiet hours default 23 to 8.
- **Logs and state** (under `~/.agentoperator/fleet/` unless noted):

| What | Where |
|---|---|
| dashboard, nagger, heartbeat | `/tmp/com.superorchestrator.fleet-dashboard.log` |
| revive sweeps | `/tmp/com.superorchestrator.fleet-revive.log` |
| triage decisions and cost | `triage.log`, `triage-state.json` |
| raw hook events | `status.jsonl` (+ `.old` after 5 MB) |
| headless wake output | `wake-logs/<session>.log` |
| voice app | `~/code/AgentOperator/voice/bridge/logs/`, `voice/voice-service/logs/` |

## 12. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| A bot answers "OAuth access token has expired" | This Mac's Claude login lapsed | Tell the operator. It starts the sign-in itself and opens the sign-in page; you only approve it in the browser (`fleet.py doctor` names the steps it runs). |
| `{"error": "no transcript known for <id>"}` | That machine's status log never saw the session: wrong `machine=`, hooks not installed there, a session older than the install, or it fell out after two 5 MB log rotations | Check the machine, rerun `install.sh` there, find the id with `fleet.py dump`. |
| `claude auth status` says logged out over ssh, personas never start | Keychain is unreadable outside the GUI session | Personas must start inside the Mac's own login (its revive job does that); with several Macs see [`MULTI-MAC.md`](MULTI-MAC.md). |
| `install.sh` prints `mcp: SKIPPED` | No python 3.10+ with `mcp` (some Macs ship system 3.9) | Build `fleet/.venv` from `python@3.12`, `pip install -r fleet/requirements.txt`, rerun `install.sh`. |
| `create` fails: "session never reported starting (folder-trust prompt?)" | New folder not yet trusted (`create` normally trusts it itself) | Tell the operator; it trusts the folder and creates the agent again. |
| Several sessions for one folder; wake by name or voice "switch to" hits the wrong one | Relaunches and hand-opened sessions in the same cwd | `fleet.py release <name>` or `fleet.py register <id> --forget` for the strays; close extra terminals. The voice app collapses same folder and name to the newest. (Partly unverified.) |
| Phone app shows an old UI or buttons do nothing | Safari cached an old JS module (happened once) | Fixed by the versioned `/v/<hash>/` path; deploy with `voice/scripts/deploy.sh`, then reload or relaunch the app. |
| A bot's `request_grant` is denied while you are away | The Allow dialog appears on the Mac and gives up after 60 s | Tell the operator that the two may talk; it grants it for you. |
| An agent refuses to look up a credential, list Keychain items, or grant itself access | Claude Code's permission classifier blocks credential searches and self-granting, even for the operator | Run those commands yourself in your own terminal; agents may use an exact, known item name once you give it. |
| A new MCP tool (e.g. `fleet_quota`) is missing in a session | Each session runs its own `fleet.py serve` child | `/mcp` to reconnect, or restart the session; restart the dashboard LaunchAgent for HTTP endpoints. |

## 13. Conventions

Write your house rules down once: in your machine-wide `~/.claude/CLAUDE.md` or in
each bot's `CLAUDE.md`. [`../templates/session-rules.md`](../templates/session-rules.md)
has the recommended set (fleet messages, priority, quiet and attention replies,
live handoff, voice, never speaking for you without approval, no dialogs, secrets,
staying in their own repo). Common additions:

- **Brief replies.** One to three short sentences by default; voice-friendly, no
  tables in spoken replies. At most one or two questions per turn, and unanswered
  questions do not expire.
- **Do small things, offload long ones.** The session you talk to does small jobs
  itself and hands long ones to background sub-agents, so it stays available.
- **Cheap models for background judgment.** The classifier runs on Haiku and triage
  on Sonnet.
