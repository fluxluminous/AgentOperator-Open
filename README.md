# Agent Operator

Run many Claude Code agents on your Mac, and talk to them from your phone.

Agent Operator adds orchestration around the official Claude Code clients instead of
replacing them: hooks record what every session is doing, an MCP server lets sessions
(and you) list, read, message and wake each other (across Macs too, if you have several), a small dashboard
shows it all, an **operator** agent tells you once when someone needs you, and a voice
app lets you talk to any agent hands-free. The Claude Code clients still own every
conversation, so new Claude Code features keep working.

## What you get

- **One view of every session**: state (working, blocked, done), last
  activity, and the ability to read, message or wake any of them.
- **Long-lived specialist agents ("personas")**: a folder with a `CLAUDE.md`, running in
  a tmux pane that is revived if it dies. For example a bot that keeps a bakery's
  inventory, one that keeps a library catalogue, one that writes a hiking club
  newsletter. Agents message each other through the fleet, with grants you control.
- **The operator**: the agent you talk to. It watches the others and gets things done,
  small jobs itself and long ones through a helper it starts. A cheap triage step decides
  what is worth interrupting you for; you hear about it once, consolidated.
- **The operator's support agent**: a hidden agent made with the operator that installs,
  updates and fixes Agent Operator, the Mac and its tools. You never talk to it; the
  operator does, and tells you the result.
- **Voice**: a local web app, an iPhone app and a Mac app. Local speech to text and
  text to speech (free, on your Mac), push to talk or hands-free, Bluetooth buttons.
- **Shared conventions**: session handoffs, open loops, files for you, live handoff
  between agents. The fleet writes the standard blocks into each agent's `CLAUDE.md`.

## Requirements

One Mac and, to talk from anywhere, an iPhone.

- A Mac with Apple silicon, macOS 13 or later, with Homebrew.
- Claude Code installed and signed in (`claude`, then log in). A Pro or Max plan is
  needed for Remote Control.
- `tmux`, `git`, Python 3.12 and [`uv`](https://docs.astral.sh/uv/):
  `brew install tmux python@3.12 uv` (git comes with the Xcode command line tools). The fleet
  alone runs on Python 3.9+; the MCP server, the voice bridge and the speech service need newer.
- About 3 GB of disk for local speech models. The speech installer downloads some
  GPL-licensed parts (phonemizer-fork, espeak-ng); they are installed on your Mac, not
  shipped in this repository (see [`THIRD-PARTY-NOTICES`](THIRD-PARTY-NOTICES)).

No Tailscale, no ssh and no GitHub account are needed on the Mac: the code is cloned over
https and the iPhone connects through the built-in phone link. There is no ready-made iPhone app
to download yet: you build it yourself (see "Build the iPhone app" below), which needs Xcode and
a paid Apple Developer Program membership.

## Install

The full, checked steps (written for an agent to follow) are in
[`docs/SETUP.md`](docs/SETUP.md). In short, with the repo at `~/code/AgentOperator`:

```bash
mkdir -p ~/code && git clone https://github.com/fluxluminous/AgentOperator-Open.git ~/code/AgentOperator
cd ~/code/AgentOperator

# The fleet: hooks, MCP server, dashboard (http://127.0.0.1:8878), revive job
/opt/homebrew/bin/python3.12 -m venv fleet/.venv
fleet/.venv/bin/pip install -r fleet/requirements.txt
fleet/install.sh

# The operator (and its hidden support agent)
python3 fleet/fleet.py operator set "$(hostname -s)"

# The voice app: local speech on :8000, bridge and web app on :8010, then the phone link
cd voice
voice-service/install.sh && voice-service/install-launchd.sh
/opt/homebrew/bin/python3.12 -m venv bridge/.venv && bridge/.venv/bin/pip install -r bridge/requirements.txt
bridge/install-launchd.sh
```

Check it: `python3 fleet/fleet.py doctor` (no `missing` lines), then open a new Claude Code
session and ask "what are my sessions doing?". The dashboard is at http://127.0.0.1:8878,
the voice app at http://127.0.0.1:8010.

Create your first agent:

```bash
mkdir -p ~/code/AtlasBot
cp templates/agent/CLAUDE.md ~/code/AtlasBot/CLAUDE.md   # fill it in
python3 fleet/fleet.py create atlasbot ~/code/AtlasBot "Read CLAUDE.md, then say hello."
```

The operator's job description is [`templates/operator/CLAUDE.md`](templates/operator/CLAUDE.md);
its support agent's is [`templates/system-agent/CLAUDE.md`](templates/system-agent/CLAUDE.md).
Recommended rules for every agent are in [`templates/session-rules.md`](templates/session-rules.md).

## Connect your iPhone

Once the voice bridge is up (`bridge/install-launchd.sh` above), the dashboard
(http://127.0.0.1:8878) shows a "Connect your iPhone" card; choose "Connect an iPhone" there (or
in the voice app's Settings), then scan the code with the Agent Operator app on the iPhone. The
phone then reaches the Mac from anywhere, end to end encrypted, with no Tailscale.
`bridge/install-launchd.sh` installs the link helper; `voice/link/install.sh` repairs or
updates it.

## Build the iPhone app

You need, on the Mac:

- Xcode (from the App Store), opened once so it installs its components.
- A paid Apple Developer Program membership, signed in to Xcode (Xcode, Settings, Accounts).
  The app uses Push to Talk and Apple push, which a free personal team cannot sign. Automatic
  signing registers your bundle id and its two extensions (`<bundle_id>.live`,
  `<bundle_id>.watchkitapp`) the first time it builds.
- Node.js with npm (`brew install node`) and CocoaPods (`brew install cocoapods`).
- No GitHub account: the one git pod is public and fetched over https when there is no GitHub
  SSH key.

Then:

```bash
cp voice/config/site.example.json voice/config/site.json
# edit voice/config/site.json: under "ios" set team_id (your 10-character Apple team id),
# bundle_id (one you own) and device (your iPhone's name as Finder shows it).
# Keep "bridge_url": "" so the app connects through the phone link.
voice/ios/scripts/ship.sh --local
```

`ship.sh --local` builds the app and installs it on the iPhone connected by cable (trust the Mac
on the phone and turn on Developer Mode the first time). Plain `ship.sh` (no `--local`) is for
over-the-air updates and needs a bridge address with a real HTTPS certificate; skip it. A
`bridge_url` is only for reaching your Mac at a fixed HTTPS address (for example over
Tailscale, see [`docs/MULTI-MAC.md`](docs/MULTI-MAC.md)); leave it empty otherwise.

For the iPhone Action button, build its Shortcut once with
`python3 voice/ios/shortcuts/make_shortcut.py` (it embeds your team id, so it is not
committed), then add it from the app's Settings, Action button. Details:
[`voice/docs/IOS.md`](voice/docs/IOS.md). The Mac app installs with
`voice/desktop/install.sh` ([`voice/docs/DESKTOP.md`](voice/docs/DESKTOP.md)).

## More than one Mac (optional)

Several Macs in one fleet, and Tailscale for the phone, are optional:
[`docs/MULTI-MAC.md`](docs/MULTI-MAC.md).

## Your private layer

Keep everything personal outside this repo, so you can pull updates freely:

| What | Where |
|---|---|
| Your name, machines, Apple ids, bridge URL | `voice/config/site.json`, `fleet/config.json` (gitignored) |
| Your operator's own CLAUDE.md (replaces the default) | `~/.agentoperator/owner/OPERATOR.md` |
| Standing rules the operator reads every conversation | `~/.agentoperator/owner/RULES.md` |
| Notes for triage (known noise, standing items) | `~/.agentoperator/owner/triage-notes.md` |
| Your agents and their rules | each agent's own folder and `CLAUDE.md` |
| Secret helper for the bridge's push key | `AGENT_OPERATOR_SECRET_HELPER` (a command that prints a named secret for `get <name>`) |
| An external launcher's session list | `launcher_yaml` in `fleet/config.json`, `orchestrator_yaml` in `voice/bridge/config/policy.json` |

## Layout

- `fleet/`: hooks, the MCP server, the CLI (`fleet.py`), the dashboard. Command reference: [`fleet/README.md`](fleet/README.md).
- `voice/`: the voice app. `bridge/` (FastAPI on :8010, serves `web/`), `voice-service/`
  (local Kokoro TTS and Parakeet STT on :8000), `ios/` (iPhone app), `desktop/` (Mac app),
  `link/` (the phone link: phone to Mac without Tailscale).
- `templates/`: the default operator `CLAUDE.md`, a starter agent `CLAUDE.md`, and the
  recommended per-session rules.
- `docs/`: Mac setup, onboarding, several Macs; [`docs/AGENTS.md`](docs/AGENTS.md) explains agents and how to make one.
- `scripts/`: deploy to several Macs, and `scan-personal.py` (checks a tree for personal data).

## Licence

[PolyForm Noncommercial License 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0), see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE). You may read, run, change and share the code for any noncommercial purpose; commercial use needs permission from fluxluminous. The source is available, but this is not an OSI open source licence. Third-party components keep their own licences: [`THIRD-PARTY-NOTICES`](THIRD-PARTY-NOTICES).
