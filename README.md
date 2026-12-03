# Agent Operator

Run many Claude Code agents across your Macs, and talk to them from your phone.

Agent Operator adds orchestration around the official Claude Code clients instead of
replacing them: hooks record what every session is doing, an MCP server lets sessions
(and you) list, read, message and wake each other across machines, a small dashboard
shows it all, an **operator** agent tells you once when someone needs you, and a voice
app lets you talk to any agent hands-free. The Claude Code clients still own every
conversation, so new Claude Code features keep working.

## What you get

- **One view of every session on every Mac**: state (working, blocked, done), last
  activity, and the ability to read, message or wake any of them.
- **Long-lived specialist agents ("personas")**: a folder with a `CLAUDE.md`, running in
  a tmux pane that is revived if it dies. For example a bot that keeps a bakery's
  inventory, one that keeps a library catalogue, one that writes a hiking club
  newsletter. Agents message each other through the fleet, with grants you control.
- **The operator**: the agent you talk to. It watches the others and gets things done,
  small jobs itself and long ones through a helper it starts. A cheap triage step decides
  what is worth interrupting you for; you hear about it once, consolidated.
- **OP TECH, the system agent**: made with the operator, it installs, updates and fixes
  Agent Operator, the Mac and its tools.
- **Voice**: a local web app, an iPhone app and a Mac app. Local speech to text and
  text to speech (free, on your Mac), push to talk or hands-free, Bluetooth buttons.
- **Shared conventions**: session handoffs, open loops, files for you, live handoff
  between agents. The fleet writes the standard blocks into each agent's `CLAUDE.md`.

## Requirements

- macOS on Apple silicon, with Homebrew.
- Claude Code installed and signed in (`claude`, then log in). A Pro or Max plan is
  needed for Remote Control.
- `tmux`, `git`, Python 3.11+ (`brew install tmux python@3.12`). The fleet alone runs on
  Python 3.9+; the voice bridge and speech service need 3.11+.
- For the voice app: [`uv`](https://docs.astral.sh/uv/) and about 3 GB of disk for local
  speech models. The speech installer downloads some GPL-licensed parts (phonemizer-fork,
  espeak-ng); they are installed on your Mac, not shipped in this repository (see
  [`THIRD-PARTY-NOTICES`](THIRD-PARTY-NOTICES)).
- For the phone, and for more than one Mac: [Tailscale](https://tailscale.com). It is
  required for now (a LAN where the Macs can reach each other by name also works between
  Macs), together with SSH keys between the Macs.
- For the iPhone app: Xcode and an Apple developer account.

## Install on one Mac

The code expects the repo at `~/code/AgentOperator`.

```bash
mkdir -p ~/code && git clone <this repo's URL> ~/code/AgentOperator
cd ~/code/AgentOperator

# The fleet: hooks, MCP server, dashboard (http://127.0.0.1:8878), revive job
/opt/homebrew/bin/python3.12 -m venv fleet/.venv
fleet/.venv/bin/pip install -r fleet/requirements.txt
fleet/install.sh

# Your name and machine settings (both files are gitignored)
cp fleet/config.example.json fleet/config.json
cp voice/config/site.example.json voice/config/site.json   # set owner_name, bridge_url, ios ids
```

Check it: `claude mcp list | grep fleet`, then open a new Claude Code session and ask
"what are my sessions doing?". The dashboard is at http://127.0.0.1:8878.

Create your first agent and the operator:

```bash
mkdir -p ~/code/AtlasBot
cp templates/agent/CLAUDE.md ~/code/AtlasBot/CLAUDE.md   # fill it in
(cd ~/code/AtlasBot && claude)                           # trust the folder once, then /exit
python3 fleet/fleet.py create atlasbot ~/code/AtlasBot "Read CLAUDE.md, then say hello."
python3 fleet/fleet.py operator set "$(hostname -s)"        # the operator (and OP TECH) on this Mac
```

The operator's job description is [`templates/operator/CLAUDE.md`](templates/operator/CLAUDE.md);
OP TECH's is [`templates/system-agent/CLAUDE.md`](templates/system-agent/CLAUDE.md).
Recommended rules for every agent are in [`templates/session-rules.md`](templates/session-rules.md).

### The voice app (optional)

```bash
cd ~/code/AgentOperator/voice
voice-service/install.sh && voice-service/install-launchd.sh     # local speech on :8000
python3 -m venv bridge/.venv && bridge/.venv/bin/pip install -r bridge/requirements.txt
bridge/install-launchd.sh                                        # bridge and web app on :8010, then the phone link
open http://127.0.0.1:8010/
```

`bridge/install-launchd.sh` ends by running `voice/link/install.sh`, which installs the
ready-made phone link helper (no Rust needed) so "Connect your iPhone" works. Run it on its
own to repair or update the helper.

Later updates: `voice/scripts/deploy.sh`.

## Add the phone app

1. Put the Mac on your tailnet and serve the bridge over HTTPS (pick a free port):
   `tailscale serve --bg --https=8444 http://127.0.0.1:8010`
2. In `voice/config/site.json` set `bridge_url` to that address, and under `ios` your
   Apple `team_id`, a `bundle_id` you own and your iPhone's name as `device`.
3. Build and install: `voice/ios/scripts/ship.sh`. The build writes your team and bundle
   id into the Xcode project; the committed project carries no team or real bundle id.
4. Optional, for the iPhone Action button: build its Shortcut once on the Mac with
   `python3 voice/ios/shortcuts/make_shortcut.py` (it embeds your team id, so it is not
   committed), then add it from the app's Settings, Action button. The same file's header
   lists the steps to make it by hand in the Shortcuts app instead.

An experimental built-in link lets the phone reach the Mac without Tailscale (pair it in
the app under Settings, Connection). It is off by default and not yet reliable; a QR
sign-in that needs no Tailscale is planned. Details: [`voice/docs/IOS.md`](voice/docs/IOS.md).
The Mac app is in `voice/desktop` ([`voice/docs/DESKTOP.md`](voice/docs/DESKTOP.md)).

## Add a second Mac

1. On the new Mac: enable Remote Login, install Homebrew and Claude Code, run `claude`
   in Terminal and sign in.
2. From the first Mac: `ssh-copy-id you@newmac`, check `ssh -o BatchMode=yes newmac true`.
3. On the new Mac: clone the repo to `~/code/AgentOperator` and run the fleet install
   steps above.
4. On the first Mac: `python3 fleet/fleet.py hosts add newmac newmac`.

`python3 fleet/fleet.py list --compact` should now show both Macs' sessions. More,
including the Keychain-over-ssh pitfalls: [`docs/ONBOARDING.md`](docs/ONBOARDING.md)
and [`docs/SETUP.md`](docs/SETUP.md) (written for an agent to follow).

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

- `fleet/`: hooks, the MCP server, the CLI (`fleet.py`), the dashboard, the CLI voice
  window. Command reference: [`fleet/README.md`](fleet/README.md).
- `voice/`: the voice app. `bridge/` (FastAPI on :8010, serves `web/`), `voice-service/`
  (local Kokoro TTS and Parakeet STT on :8000), `ios/` (iPhone app), `desktop/` (Mac app),
  `link/` (phone to Mac without Tailscale).
- `templates/`: the default operator `CLAUDE.md`, a starter agent `CLAUDE.md`, and the
  recommended per-session rules.
- `docs/`: onboarding and Mac setup; [`docs/AGENTS.md`](docs/AGENTS.md) explains agents and how to make one.
- `scripts/`: deploy to every Mac, and `scan-personal.py` (checks a tree for personal data).

## Licence

[PolyForm Noncommercial License 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0), see [`LICENSE`](LICENSE) and [`NOTICE`](NOTICE). You may read, run, change and share the code for any noncommercial purpose; commercial use needs permission from PhotonicBliss. The source is available, but this is not an OSI open source licence. Third-party components keep their own licences: [`THIRD-PARTY-NOTICES`](THIRD-PARTY-NOTICES).
