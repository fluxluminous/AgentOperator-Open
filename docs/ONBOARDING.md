# Agent Operator onboarding

A guide for a technically capable newcomer who has never seen this system. It
covers what the pieces are, how to install them on one Mac, how to define a bot,
and what goes wrong in practice. The step-by-step install, checked command by command, is
[`SETUP.md`](SETUP.md); more than one Mac is optional: [`MULTI-MAC.md`](MULTI-MAC.md).

Worked examples use a sample setup: an owner with Macs (`redmac`, `bluemac`,
`graymac`, `greenmac`) and bots (FitBot, OKRbot, SproutBot, CoinBot,
HouseKit). Swap in your own names. Anything marked **unverified** was
not checked against a live run when this was written (2026-11-08).

Companion docs: [`../templates/agent/CLAUDE.md`](../templates/agent/CLAUDE.md) (copy-ready bot
CLAUDE.md), [`../fleet/README.md`](../fleet/README.md) (command reference),
[`../templates/operator/CLAUDE.md`](../templates/operator/CLAUDE.md) (the operator's job
description; a fleet may replace it with its own `docs/OPERATOR.md` or
`~/.agentoperator/owner/OPERATOR.md`), [`AGENTS.md`](AGENTS.md) (agents in plain words).

## 1. What this is

- **One view of every Claude Code session on every Mac.** Global hooks record
  each session's state; an MCP server lets any session (and you) list, read,
  message and wake the others, across machines over ssh.
- **Specialist bots as long-lived personas.** A bot is a folder with a
  `CLAUDE.md`, running as one conversation in a detached tmux pane that is
  revived if it dies, reachable from terminal, phone (Remote Control) or voice.
- **One operator**, the agent you talk to: it notices who needs you and
  reaches you once (Mac notification, phone pop-up in the voice app). On a stock install
  (the operator's `CLAUDE.md` from `templates/operator`) it also gets things done, small jobs
  itself and long ones through a helper it starts. A cheap short-lived triage agent does
  routine judgment; the operator persona gets only the hard cases.
- **The operator's support agent** (stock installs), hidden and made next to the operator:
  it installs, updates and fixes Agent Operator, the Mac and its tools, so the operator stays
  free to talk. You never talk to it; the operator does.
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
| router | A watcher that reads new check-in blocks written by one bot and sends short digests to sibling bots (`fleet/routing-rules.md`). |
| relay mode | How the voice app talks to a bot that lives in tmux: it types into the pane and tails the transcript, never taking over the process. |

## 3. Prerequisites

- A Mac with Apple silicon (brew paths are `/opt/homebrew`), macOS 13 or later.
- Claude Code installed and **logged in interactively** (an agent opens the sign-in page,
  you approve it). A Pro/Max subscription login is needed for Remote Control.
- Homebrew, tmux, git and Python 3.12 (`brew install tmux python@3.12`); `uv` in
  `~/.local/bin` for the speech service. Hooks run on any system `python3`, but macOS ships
  3.9 on some machines, and the MCP server needs 3.10+ (the `mcp` package).
- For the phone: the Agent Operator iPhone app. It reaches the Mac through the built-in
  phone link, no Tailscale needed.

That is all for one Mac. Several Macs need more (Tailscale, Remote Login, ssh keys):
[`MULTI-MAC.md`](MULTI-MAC.md).
- Optional: secureShare (secrets, see Conventions).

## 4. Install on the Mac

The code assumes the repo lives at `~/code/AgentOperator` (remote calls default
to `~/code/AgentOperator/fleet/fleet.py`), so clone it there: over https for a public repo
(no key or password), over ssh for a private copy.

```bash
brew install tmux python@3.12
mkdir -p ~/code && git clone <the repo's URL> ~/code/AgentOperator
cd ~/code/AgentOperator
/opt/homebrew/bin/python3.12 -m venv fleet/.venv        # install.sh prefers this venv for the MCP server
fleet/.venv/bin/pip install -q --upgrade pip -r fleet/requirements.txt
cd fleet && ./install.sh
```

`install.sh` (idempotent) adds `fleet.py log` to five hooks in
`~/.claude/settings.json`, registers the `fleet` MCP server at user scope with
the first python that can `import mcp` (else it prints `mcp: SKIPPED`), and
writes two LaunchAgents: `com.superorchestrator.fleet-dashboard` (dashboard,
nagger, heartbeat and router watcher on port 8878) and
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
[`MULTI-MAC.md`](MULTI-MAC.md); the agent's checked steps are in [`SETUP.md`](SETUP.md).

## 6. Create your first bot

```bash
mkdir -p ~/code/HouseKit
cp ~/code/AgentOperator/templates/agent/CLAUDE.md ~/code/HouseKit/CLAUDE.md   # fill in the placeholders
# memory dir: Claude Code's per-project path is the cwd with "/" and "." turned into "-"
MEM=~/.claude/projects/$(printf %s "$HOME/code/HouseKit" | tr '/.' '--')/memory
mkdir -p "$MEM" && printf '# Memory index\n' > "$MEM/MEMORY.md"
fleet.py models                    # live model ids
fleet.py create housekit ~/code/HouseKit \
  "You are HouseKit. Read CLAUDE.md, then say hello in one sentence." --model <model-id>
# create trusts the folder itself; HouseKit now shows in the voice app and the Claude apps
```

The easy way needs no typing: tell the operator "make me an agent for my home projects". It
writes the bot's `CLAUDE.md` with you, creates it and adds it to the apps; the commands above
are the same thing by hand, for a technical reader.

What `create` does: starts `claude` in a detached tmux session `so-<name>`,
waits for its `SessionStart`, registers it in `personas.json` (name, cwd,
pane), types your seed prompt, and arms Remote Control (`/rc active` in the
pane), so the bot shows up in the Claude phone app and claude.ai/code within
seconds. `fleet.py revive` (every 5 min via launchd) resumes it on the same
conversation if the pane dies. Omit `--model` to use the CLI default; you can change a bot's model
by hand later.

Other ways in: `fleet.py adopt <session_id> <name>` takes over a **closed**
session; `fleet.py register <session_id> <name> --pane %N --cwd DIR` marks an
existing one wakeable (useful from a bot's own `SessionStart` hook when
another launcher owns its tmux); `fleet.py release <name>` exits
gracefully and deregisters. A bot that also talks over Telegram or Discord
needs a channel plugin and a routing hook.

## 7. The operator persona

```bash
fleet.py operator set redmac           # pick the operator host
fleet.py operator                      # show config
fleet.py operator mode triage          # default; 'persona' = old path, nudge the persona every change
fleet.py operator model sonnet         # triage model: sonnet (default) or opus, never Fable
fleet.py operator reraise 30           # one re-raise per wait episode after N minutes
fleet.py operator preview              # print the diff the heartbeat would act on
fleet.py operator triage --dry-run     # show the triage agent's full input
```

`operator set` creates `~/.agentoperator/operator/`, **overwrites** its `CLAUDE.md`,
pre-trusts it, starts a fresh persona named `operator`, and pushes the same
`operator.json` to every host so only that host runs the heartbeat. The `CLAUDE.md` is,
in order: your own `~/.agentoperator/owner/OPERATOR.md`, else this checkout's
`docs/OPERATOR.md` (a fleet's own job description, never published), else
`templates/operator/CLAUDE.md` with your names filled in (a **stock** operator). Keep your
edits in your own file, not in the live copy; `fleet.py operator workspace` rewrites the
live copy in place without a restart (it reads it after its next clear).

A stock operator is shown as `OPERATOR` in the Claude apps and the voice app, may run
commands, install things and edit files itself, hands system work that takes more than a
few minutes to its support agent and project work to that project's agent, and stays
available. An operator from your own file does what that file says.

**The support agent (hidden, stock installs).** `fleet.py system-agent` adds it on this Mac
if it is missing and never makes a second one (`operator set` runs it too); an older visible
one (OP TECH, OP HELPER) is converted in place. It is hidden: no Remote Control, not in the
apps, no wake name, never a live handoff target, and its waits and terminal questions go to
the operator, who answers them or asks you (the operator's stand-in never accepts Claude's
bypass warning for it). The dashboard shows it in a small "system" card. Its folder is
`~/.agentoperator/system-agent/` (persona `system-agent`, named `OPERATOR SUPPORT`), with
`CLAUDE.md` from `templates/system-agent/CLAUDE.md` and a `.claude/settings.json` that adds
the Agent Operator folder as a working folder; it keeps its fixes as patches there, so the
checkout stays clean for updates. A fleet with its own operator file gets none unless
`fleet/config.json` says `"support_agent": true` (`false` turns it off on a stock install).

**The first-setup question.** When a Mac's permission mode was never chosen, a stock
operator gets one `[setup question]` line in its inbox: it asks you in plain words whether
agents ask before each action or work without asking, then runs
`fleet.py permission-default set ask|bypass --restart` itself; the agents restart one at a
time in the background, and with bypass you tap "Yes, I accept" once on Claude's warning card.
`fleet/config.json` `"permission_question": true|false` overrides when it is asked; it is
never asked once `permission_mode` is set.

**Handoff files.** A long-lived operator's knowledge sits in its conversation.
Before a reboot or a model change, ask it to write
`~/.agentoperator/operator/handoff/HANDOFF-<date>.md` (machines, bots, known
noise, alert history, open items) and point its `CLAUDE.md` at it. Also use its memory dir for
durable facts.

**Triage mode and cost.** In triage mode the persona is not woken for routine
changes. Each real change starts one stateless `claude -p` run (Sonnet, JSON
output enforced) with the diff, the fleet snapshot and
`~/.agentoperator/fleet/triage-state.json` (what was already alerted). It
returns quiet, alert (one consolidated push via `alert_owner`) or escalate
(handed to the persona as `[operator escalation] <why>`). On the original fleet 22
runs cost $0.63 in total, about 3 cents each. Edit `fleet/triage-rules.md` to
teach it your noise, for example your bots' cron cycles and flaky hosts.

## 8. Grants and messaging

```bash
fleet.py grant operator '*'      # operator may reach everyone
fleet.py grant '*' operator      # everyone may reach the operator
fleet.py grant sproutbot okrbot  # one direction only; add the reverse if needed
fleet.py grants                  # list
fleet.py revoke sproutbot okrbot
```

`from` and `to` are persona names or session ids; `*` is a wildcard. The CLI is
owner-trusted. An agent without a grant can call `request_grant`, which pops a
native Allow/Deny dialog on the Mac; only a human click grants, and it gives up
(deny) after 60 seconds.

From a bot (MCP) or from cron (CLI, not gated):

```bash
fleet.py msg okrbot "Casey is sick today, lighten the plan" fitbot   # inbox
fleet.py wake okrbot "Plan tomorrow now" cron                      # real turn
```

An inbox message reaches the target on its next turn, injected by its
`UserPromptSubmit` hook as context:

```
[fleet inbox] Message(s) from other sessions, delivered with this turn:
- from fitbot (session 1a2b3c4d on redmac, verified by the fleet): Casey is sick today, lighten the plan
```

A wake is typed into the target's pane as `[fleet · from cron] Plan tomorrow
now`. If the pane is gone it runs `claude --resume <id> -p ...` on the same
thread; an unregistered or external session gets inbox plus a notification
instead (never a fork). Tell each bot in its `CLAUDE.md` how to treat these.

## 9. Cross-bot routing

The router lets one bot's journal feed others without them chatting. In the
example setup FitBot appends mood and energy check-ins to
`~/code/Wiki/FitBot-wiki/wiki/subjective/YYYY-MM-DD.md`. The dashboard job
watches that folder; when a new block sits still for 2 minutes, a stateless
Sonnet run extracts flags (overwhelm, people, projects, money, sick days) and
sends 1 to 3 line digests, prefixed `[routed from FitBot check-in HH:MM]`,
to okrbot, sproutbot and coinbot. A hard privacy line keeps symptoms, food,
labs and medications with FitBot. About 4 cents per run.

```bash
fleet.py router status
fleet.py router mark                                  # first time: treat existing blocks as done
fleet.py router replay --since 2026-11-01 --dry-run   # see what it would have sent
fleet.py router route okrbot push                     # push (inbox) | pull | both | off
fleet.py router watcher on
```

`pull` writes the digest to `wiki/routed/<bot>/DATE.md` for the bot to read at
its next job. The rules live in `fleet/routing-rules.md`. The source bot's name, its
check-in folder, the target bots and the privacy terms live in
`fleet/config.json` (gitignored): copy `fleet/config.example.json` and edit it.
With no config the router stays off. The routing rules themselves still
describe the original owner's bots, so edit `routing-rules.md` too. The router can
escalate to the operator when it cannot tell which bot owns something.

## 10. Voice app (Agent Operator voice)

The voice app lives in this repo under `voice/` (it was the separate FleetVoice
repo until 2026-11-08; its history is kept, `git log -- voice`). Two launchd
services on the operator Mac:

- `com.agentoperator.voice` on 127.0.0.1:8000: Parakeet STT and
  Kokoro TTS (54 voices), local and free.
- `com.agentoperator.bridge` on 127.0.0.1:8010: FastAPI plus the
  Claude Agent SDK; serves the web page (`voice/web/`) and streams replies
  sentence by sentence to TTS.

```bash
cd ~/code/AgentOperator/voice
cp config/site.example.json config/site.json   # your bridge URL, machines, Apple team and bundle ids
voice-service/install.sh && voice-service/install-launchd.sh   # exact order unverified
bridge/install-launchd.sh
open http://127.0.0.1:8010/          # header should say "voice ok"
scripts/deploy.sh                    # later updates: tests, drain, restart bridge only
```

The install scripts write the plists with this checkout's path and your
`$HOME`. Scratch sessions and uploads go to `voice/scratch/` and
`voice/uploads/` (gitignored). More in `voice/docs/STATUS.md`.

**Phone access** goes over Tailscale. The Mac App Store Tailscale has no
`tailscale` on PATH, so call it by path. Never use Funnel, and avoid 443 and
8443:

```bash
/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg --https=8444 http://127.0.0.1:8010
```

**iPhone shell.** A Capacitor app (`ios/`) wrapping the same web client from the
tailnet URL, adding a voice-chat audio session, background audio and keep
awake. Build and install without opening Xcode: `voice/ios/scripts/ship.sh`.
Put your own Apple developer team id and bundle id in `voice/config/site.json`
(`ios.team_id`, `ios.bundle_id`); the build writes them into the project
(for example `ABCDE12345`, `com.example.agentoperator`). Details in
`voice/docs/IOS.md`.

**Mac app.** A Tauri shell ("Agent Operator.app") around the same page, with a
global talk hotkey (Option+Space) and a menu bar icon:
`voice/desktop/scripts/ship.sh` builds it and installs it here and on every
host in `mac.install_hosts`. Details in `voice/docs/DESKTOP.md`.

**Relay mode.** Bots stay in their tmux panes. The bridge finds a session's pane,
types your words in with `tmux send-keys` when the input box is free, and tails
the transcript to speak the reply, on other Macs too (over ssh). A session
outside tmux is greyed out.

**What to expect.** First words 5 to 10 seconds after you stop talking (mostly
Claude thinking; no token streaming). Only turns sent from the voice app are
spoken. Say "switch to <bot>", "speak faster", "use voice <name>", "say that
again", "cancel that". A partly heard reply adds a one-line note to your next
message. Real iPhone mic behavior was still being tested when this was written.

## 11. Usage and cost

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

**Why triage mode exists.** The operator used to be a Fable persona nudged every
10 minutes. Each nudge re-read its large context to answer "quiet". Within one
weekly window the operator burned about 181M Fable tokens, two thirds of all
Fable spend, and the heartbeat alone was about half of all Fable spend. The fix (2026-11-08): nudge only on real change, send only the diff, and hand
routine judgment to a fresh Sonnet run. The code refuses Fable for triage and
the router. If you run the operator in `persona` mode, watch `fleet.py usage`.

## 12. Daily operation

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
| router runs | `router.log`, `router-state.json` |
| raw hook events | `status.jsonl` (+ `.old` after 5 MB) |
| headless wake output | `wake-logs/<session>.log` |
| voice app | `~/code/AgentOperator/voice/bridge/logs/`, `voice/voice-service/logs/` |

## 13. Troubleshooting

| Symptom | Cause | Fix |
|---|---|---|
| A bot on another Mac answers "OAuth access token has expired" | That Mac's Claude login lapsed (seen on one Mac) | At that Mac's screen (or Screen Sharing) run `claude`, then `/login`. Logging in over ssh does not reach the Keychain. Headless only: `claude setup-token` there, then `fleet.py token -` with the token on stdin. |
| `{"error": "no transcript known for <id>"}` | That machine's status log never saw the session: wrong `machine=`, hooks not installed there, a session older than the install, or it fell out after two 5 MB log rotations | Check the machine, rerun `install.sh` there, find the id with `fleet.py dump`. |
| `claude auth status` says logged out over ssh, personas never start | Keychain is unreadable outside the GUI session | Bootstrap LaunchAgents into `gui/$(id -u)` and start personas from the desktop session (section 5). |
| `install.sh` prints `mcp: SKIPPED` | No python 3.10+ with `mcp` (one Mac had system 3.9) | Build `backend/.venv` from `python@3.12`, `pip install mcp`, rerun `install.sh`. |
| `tailscale: command not found`, locally or over ssh | App Store Tailscale does not install a CLI on PATH | Use `/Applications/Tailscale.app/Contents/MacOS/Tailscale`, or alias it in `~/.zprofile`. |
| `can't open file '.../code/AgentOperator/fleet/fleet.py'` for one host | Fleet missing or at another path on that Mac | Install it there, or `fleet.py hosts add <name> <ssh> /real/path/fleet.py`. |
| `create` fails: "session never reported starting (folder-trust prompt?)" | New folder not yet trusted | Run `claude` in the folder once and accept, then create again. |
| Several sessions for one folder; wake by name or voice "switch to" hits the wrong one | Relaunches and hand-opened sessions in the same cwd | `fleet.py release <name>` or `fleet.py register <id> --forget` for the strays; close extra terminals. The voice app collapses same folder and name to the newest. (Partly unverified.) |
| Phone app shows an old UI or buttons do nothing | Safari cached an old JS module (happened once) | Fixed by the versioned `/v/<hash>/` path; deploy with `scripts/deploy.sh`, then reload or relaunch the app. |
| A bot's `request_grant` is denied while you are away | The Allow dialog appears on the Mac and gives up after 60 s | Ask the operator to grant it (`fleet.py grant <from> <to>`), from the phone if you like. |
| An agent refuses to look up a credential, list Keychain items, or grant itself access | Claude Code's permission classifier blocks credential searches and self-granting, even for the operator | Run those commands yourself in your own terminal; agents may use an exact, known item name once you give it. |
| A new MCP tool (e.g. `fleet_quota`) is missing in a session | Each session runs its own `fleet.py serve` child | `/mcp` to reconnect, or restart the session; restart the dashboard LaunchAgent for HTTP endpoints. |

## 14. Conventions

These live in the original owner's global `~/.claude/CLAUDE.md` and in every bot's
`CLAUDE.md`. Adopt them or replace them, but write them down once, globally.

- **No em dashes**, anywhere: chat, docs, alerts, code comments. Use commas,
  periods, colons, parentheses or hyphens.
- **Brief replies.** 1 to 3 short sentences by default; voice-friendly, no
  tables in spoken replies. At most 1 or 2 questions per turn, and unanswered
  questions do not expire: the bot asks again later.
- **Secrets via secureShare** (`~/code/secureShare`; public
  availability **unverified**). Never paste a secret in chat. A bot runs
  `secureShare ask NAME --prompt "why"` in the background, which pops a dialog on
  your Mac and stores the value in that Mac's Keychain; it uses it only via
  `secureShare get NAME > file` or `eval "$(secureShare env NAME VAR)"`, never
  printed.
- **Fable plans, Opus executes.** The session you talk to (often Fable) plans,
  reviews and stays available; hands-on work goes to background sub-agents on
  Opus (`model: "opus"`). Sub-agents are not Fable unless you ask.
- **Cheap models for background judgment.** Classifier on Haiku, triage and
  router on Sonnet; never Fable.
