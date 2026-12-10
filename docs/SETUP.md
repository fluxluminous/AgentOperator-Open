# Setting up Agent Operator on a Mac (for an agent)

You are an agent asked to put Agent Operator on a Mac, or to check one. The normal install
is **one Mac, one person and an iPhone**: no Tailscale, no ssh, no Remote Login, no GitHub
key. Run the steps in order; after each, run its check and compare with the expected
output. Stop and report when a check fails. Steps marked **The owner** need the person at
the Mac (see "Only the owner can do"): tell them the one thing they do, in plain words (a
click, their password in a macOS window, a sign-in page, scanning a code), run every
command yourself, and wait. Never ask them to use Terminal or tmux, or to know about either,
for anything about Agent Operator; the one exception is the one-line install that started you.

Adding a second Mac, or using Tailscale, is optional: [`MULTI-MAC.md`](MULTI-MAC.md).

Other docs: [`../fleet/README.md`](../fleet/README.md) (the command reference),
[`ONBOARDING.md`](ONBOARDING.md) (the longer guide: bots, the operator, messaging). Commands
checked against the code on 2026-12-03; anything not run end to end is marked **unverified**.

## 0. Prerequisites

| Needs | Why | Installed by |
|---|---|---|
| A Mac with Apple silicon (M1 or later), macOS 13 or later | launchd, local speech, the Mac app | |
| Homebrew | installs tmux and Python | the owner (asks for the login password) |
| git (Xcode command line tools) | the checkout and updates | Homebrew's installer adds them, or `xcode-select --install` (a GUI installer) |
| tmux | every agent runs in a detached tmux pane | `brew install tmux` (or `install.sh` does it) |
| Python 3.12 | the fleet's MCP server and the voice bridge (3.11 or later) | `brew install python@3.12` |
| uv, in `~/.local/bin` | the speech service installer | `curl -LsSf https://astral.sh/uv/install.sh \| sh` |
| Claude Code CLI (`claude`), signed in with a Pro or Max plan | the agents; Remote Control needs the plan | `curl -fsSL https://claude.ai/install.sh \| bash`, sign-in by the owner |
| About 3 GB of free disk | local speech models | |
| An iPhone with the Agent Operator app | talking from anywhere | see step 8 |

Nothing else. The code comes from the public repo over https, so no GitHub account or key
is needed, and the phone connects through the built-in phone link, so no Tailscale.

One command reports the state of all of it once the code is there:

```bash
python3 ~/code/AgentOperator/fleet/fleet.py doctor            # --json for machines
```

Each line is `ok`, `missing` (required: exit code 1), `warn` or `info`, with a `fix:` line under
anything not ok. Read only, no dialogs. On one Mac, `ssh` and `perl` show as `info` and a
`hosts.json` line says no other Macs are listed; both are fine. `--login` adds a live Claude
login check (as a new pane would see it); without it the launcher's cached result is shown.

## 1. Tools

```bash
for b in brew git tmux python3.12 uv claude; do printf "%s: " $b; PATH=$HOME/.local/bin:/opt/homebrew/bin:$PATH command -v $b || echo MISSING; done
```

Expected: a path for each. Fixes:
- brew MISSING: download the Homebrew `.pkg` installer from https://github.com/Homebrew/brew/releases/latest and `open` it. **The owner** clicks through Apple's Installer and types their login password there. Then add `eval "$(/opt/homebrew/bin/brew shellenv)"` to `~/.zprofile` yourself. **unverified** end to end.
- git MISSING: run `xcode-select --install` yourself. Apple's installer window appears on this Mac's screen; **the owner** clicks Install.
- tmux or python3.12 MISSING: `brew install tmux python@3.12`
- uv MISSING: `curl -LsSf https://astral.sh/uv/install.sh | sh` (it must land in `~/.local/bin`; the speech installer looks there)
- claude MISSING: `curl -fsSL https://claude.ai/install.sh | bash`

Check: `tmux -V; claude --version; /opt/homebrew/bin/python3.12 -V` prints three versions.

## 2. Claude sign-in **The owner**

You start the sign-in; the owner only approves it in the browser. Run
`tmux new-session -d -s ao-signin 'claude auth login --claudeai'`, read the sign-in link from
`tmux capture-pane -p -J -t ao-signin`, and `open` it. The owner signs in with their
claude.ai account and allows it. If the page shows a code instead of finishing by itself,
ask the owner to tell you the code, type it into the pane yourself
(`tmux send-keys -t ao-signin '<code>' Enter`), then `tmux kill-session -t ao-signin` once it
says it is signed in. Remote Control (agents showing in the Claude apps) needs this login.
**unverified** on a first Mac; the app's "Add a Mac" sheet signs a second Mac in the same way.

Check, after step 4: `python3 ~/code/AgentOperator/fleet/fleet.py auth` shows `"login_usable": true`.

## 3. Get the code

The code expects to live at `~/code/AgentOperator`. Use the public repo's https address (as
given on the install page, `https://github.com/<owner>/<repo>.git`):

```bash
mkdir -p ~/code && git clone <the repo's https URL> ~/code/AgentOperator
```

No password and no key: a public repo clones and updates over https without signing in.

## 4. The fleet (hooks, MCP server, dashboard)

```bash
cd ~/code/AgentOperator
/opt/homebrew/bin/python3.12 -m venv fleet/.venv
fleet/.venv/bin/pip install -q --upgrade pip -r fleet/requirements.txt
fleet/install.sh
```

`install.sh` checks the prerequisites first and stops before changing anything if one is
missing, naming the fix (`prereq: missing tmux. ...`, last line `error: install.sh stopped
before changing anything; missing: ...`). It installs tmux with brew when brew is there. Then
it wires five hooks in `~/.claude/settings.json`, registers the `fleet` MCP server (user
scope) with a python that can import `mcp.server.fastmcp` (it prefers `fleet/.venv`), and
loads two LaunchAgents: `com.superorchestrator.fleet-dashboard` (dashboard on :8878, nagger,
heartbeat) and `com.superorchestrator.fleet-revive` (revives dead agents every 5 minutes).
Idempotent; `fleet/install.sh --dry-run` shows what it would do. No password, no dialog.

Expected output ends with:

```
prereq: ok (Python 3.x.y, git, tmux, claude)
hooks: wired                        (or: already in place)
mcp: fleet registered (user scope)  (or: already registered)
launchd: dashboard+nagger at login, revive every 5m
done. ...
check: python3 .../fleet/fleet.py doctor
```

`mcp: SKIPPED` means no python with `mcp<2` was found; fix the venv and run it again.

**How agents on this Mac work by default.** `install.sh` asks once which permission mode
the fleet's agents start in: ask before each action, or work without asking (bypass
permissions). Run by you (no Terminal), it prints `permissions: NOT CHOSEN YET` and the two
lines: ask the owner in plain words, then run the matching line yourself. The answer is kept
in `fleet/config.json` (`permission_mode`). If they choose to work without asking, Claude
shows a one-time warning the first time an agent starts that way: **the owner** taps
"Yes, I accept" on its card in the app (or in its window on the Mac), once. Nobody else
answers it. Never chosen: agents start in Claude's own default, as before, and later the
fleet asks the operator to raise the question once.

Checks:

```bash
claude mcp list | grep '^fleet:'                                    # a fleet: line, connected
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8878/      # 200
python3 ~/code/AgentOperator/fleet/fleet.py doctor                  # no "missing" lines, exit 0
```

Optional settings (both files are gitignored, and every key has a default):
`cp fleet/config.example.json fleet/config.json` and
`cp voice/config/site.example.json voice/config/site.json` (set `owner_name`; the other keys
are for building the iPhone app yourself or for Tailscale).

## 5. The operator and its support agent

```bash
python3 ~/code/AgentOperator/fleet/fleet.py operator set "$(hostname -s)"   # the operator, shown as OPERATOR
python3 ~/code/AgentOperator/fleet/fleet.py system-agent                    # the operator's hidden support agent
```

`operator set` writes `~/.agentoperator/operator/CLAUDE.md` from
`templates/operator/CLAUDE.md`, starts the operator fresh (persona `operator`, shown as
`OPERATOR`) and also adds its support agent. `system-agent` adds that agent (persona
`system-agent`, folder `~/.agentoperator/system-agent`, named `OPERATOR SUPPORT`) only when it
is missing, so the second line is safe on every run and never restarts the operator. The
support agent is **hidden**: no Remote Control, not in the Claude apps or the voice app, not
reachable by "Hey ...", and its questions go to the operator, never to the owner. The
dashboard lists it in a small "system" card. The owner never needs to open it: the operator
talks to it.

On an older install where it is still a visible agent (named OP TECH or OP HELPER), the same
`system-agent` command converts it in place, never a second agent: it marks it hidden,
renames it, adds a short "You are hidden" part to its `CLAUDE.md`, and restarts it on the same
conversation only if it is idle (so Remote Control goes away). If it is busy, it says the
running session keeps Remote Control until its next restart. Run both yourself from a
session on this Mac (not over ssh), so the tmux server starts inside the owner's login.

Expected: `operator set` prints JSON with `"created"` and `"system_agent"`; `system-agent`
prints `{"system_agent": "created", ...}` or `{"system_agent": "already there", ...}`.
Check: `python3 ~/code/AgentOperator/fleet/fleet.py list --compact` shows `operator` and
`system-agent`.

**Updating an operator made from an older template.** The operator's `CLAUDE.md` is a copy
made when it was created, so an update of Agent Operator alone does not change it. To
refresh it:

- `python3 ~/code/AgentOperator/fleet/fleet.py operator workspace` rewrites it from the new
  template in place, keeps the fleet's standard blocks, and restarts nothing. The operator
  reads it after its next clear; until then, tell it "re-read your CLAUDE.md".
- Or `fleet.py operator set "$(hostname -s)"`: a fresh operator with the new file (ask the
  operator for a handoff first; its conversation starts over).
- If `~/.agentoperator/owner/OPERATOR.md` exists, it replaces the template whole and
  neither command changes it: edit that file instead.

## 6. The voice app and the phone link

```bash
cd ~/code/AgentOperator/voice
voice-service/install.sh && voice-service/install-launchd.sh        # local speech on :8000 (downloads about 3 GB)
/opt/homebrew/bin/python3.12 -m venv bridge/.venv
bridge/.venv/bin/pip install -q -r bridge/requirements.txt
bridge/install-launchd.sh                                           # bridge and web app on :8010, then the phone link
```

`voice-service/install.sh` installs local text to speech and speech to text (some parts it
downloads are GPL-licensed; they stay on this Mac, see `THIRD-PARTY-NOTICES`). Its last line
is `== done`; `install-launchd.sh` ends with `voice-service up`.

`bridge/install-launchd.sh` ends by running `voice/link/install.sh`, the phone link helper. It
downloads the ready-made `ao-link` helper pinned in `voice/link/RELEASE` (no Rust needed),
checks its sha256, installs it at `~/.agentoperator/bin/ao-link`, loads the LaunchAgent
`com.agentoperator.link` and waits until it is up. No password, no dialog: by default it
uses relays only, so macOS shows no Local Network prompt. The last line is
`Phone link is on. ...`; a line starting `link: error:` names what failed. Run
`voice/link/install.sh` on its own to repair or update it.

Checks:

```bash
curl -s http://127.0.0.1:8010/api/health        # answers
open http://127.0.0.1:8010/                     # the web app; the header says "voice ok"
```

## 7. The Mac app (optional)

```bash
~/code/AgentOperator/voice/desktop/install.sh --open
```

Downloads the signed app pinned in `voice/desktop/RELEASE`, checks it and puts it in
`~/Applications`. No password. The first time it opens, macOS asks to use the microphone;
the owner answers Allow. Details: [`../voice/docs/DESKTOP.md`](../voice/docs/DESKTOP.md).

## 8. Connect the iPhone **The owner**

1. Get the Agent Operator app on the iPhone (an invite link from whoever set Agent Operator
   up for you; to build it yourself you need Xcode and an Apple developer account, see
   [`../voice/docs/IOS.md`](../voice/docs/IOS.md)). **unverified**: how the app is handed out.
2. On the Mac, open the dashboard (http://127.0.0.1:8878) or the voice app's Settings and
   choose "Connect an iPhone". A code appears for 5 minutes.
3. Open the Agent Operator app on the iPhone and scan the code. The card then says
   "Connected: <the iPhone's name>".

The card answers only someone sitting at this Mac. The phone reaches the Mac from anywhere
through the link (end to end encrypted). Connected iPhones are listed on the same card,
each with Remove.

## 9. Automatic updates (optional)

```bash
~/code/AgentOperator/fleet/install_updater.sh --voice
```

Every 2 minutes it checks the repo, fast-forwards when there is something new, restarts
the dashboard only when `fleet/` changed, and puts the old version back if the health
check fails. `--voice` because this Mac also runs the voice app (voice changes go out
through `voice/scripts/deploy.sh`, which waits for a quiet moment). It never touches a
checkout with local changes. **unverified** end to end on a fresh one-Mac install.

## 10. Global instructions

Every agent on the Mac reads `~/.claude/CLAUDE.md`. Put the owner's house rules there,
starting from [`../templates/session-rules.md`](../templates/session-rules.md) (fleet
messages, priority, quiet and attention replies, live handoff, voice, no dialogs, never
speaking for the owner, secrets, staying in one's own repo).

Check: `grep -c "## Live handoff" ~/.claude/CLAUDE.md` prints `1`.

## 11. Create an agent (a persona)

Where the agent needs the screen (screen capture, input control), the first tmux server
must start inside the owner's login: run `create` yourself from a session on this Mac, not
over ssh.

```bash
mkdir -p ~/code/MyBot                                     # put the bot's CLAUDE.md there (templates/agent/CLAUDE.md)
python3 ~/code/AgentOperator/fleet/fleet.py create mybot ~/code/MyBot \
  "You are mybot. Read CLAUDE.md, then say hello in one sentence."
```

Options: `--model <id>` (`fleet.py models` lists live ids), `--permission-mode <mode>`
(`fleet.py permission-modes`), `--auth auto|login|token`. Names: 1 to 40 letters, digits,
`. _ -`. `create` pre-trusts the folder in `~/.claude.json` itself, so no trust dialog stalls it.

Expected: one JSON line, `{"created": "mybot", "session_id": "...", "pane": "%N", ...,
"auth": ..., "remote_control": ...}`. A failure is one `{"error": "..."}` line; with no tmux it
reads `tmux is not installed on this Mac; install it with `brew install tmux` ...`.

Checks: `tmux ls | grep so-mybot`; `python3 ~/code/AgentOperator/fleet/fleet.py list --compact`
shows `mybot`. The owner sees it in the voice app and the Claude apps; there is nothing for
them to open.
[`AGENTS.md`](AGENTS.md) explains agents in plain words.

## Only the owner can do

Tell the owner the one step in plain words, never a command; do not try to work around these.

1. **Claude sign-in**: approving the sign-in page you open for them (step 2), and Remote
   Control sign-in in the Claude apps.
2. **Installing Homebrew and the Xcode command line tools**: clicking through Apple's
   installer windows you open, and typing the login password there.
3. **Connecting the iPhone**: scanning the code with the phone.
4. **macOS privacy grants**: Microphone (the Mac app), and only if an agent needs them,
   Accessibility, Screen & System Audio Recording, Full Disk Access (iMessage chat.db) and
   Automation prompts. System Settings > Privacy & Security; an agent can only read the
   state, never grant.
5. **Keychain**: unlocking the login keychain or answering a "wants to use the login keychain"
   dialog. Never kill a process that is waiting on one.
6. **Claude's one-time bypass warning**, when they chose to let agents work without asking:
   tapping "Yes, I accept" once on its card. No agent answers it.

## Known pitfalls

- **launchd cannot read the Keychain** unless the job is in the GUI domain (`gui/<uid>`) of a
  logged-in session. Agents started outside it see "logged out". Fix: start them from a
  session inside that login (the revive job runs there), or the headless token: you run
  `claude setup-token` in a tmux pane and open its link for the owner to approve, then save it
  with `fleet.py token -` on stdin (agents work but do not show in the Claude apps).
- **launchd gives a bare PATH** (`/usr/bin:/bin:/usr/sbin:/sbin`). `install.sh` writes PATH into
  each plist; any new plist must too. A crash-looping KeepAlive job still shows exit 0 in
  `launchctl list`; read `/tmp/com.superorchestrator.fleet-*.log`.
- **Plugin failure cache.** One failed channel plugin (telegram, discord, imessage) in any
  session makes every session for the next 15 minutes skip it (`~/.claude/mcp-needs-auth-cache.json`).
  A bot restarted in that window comes back without its channel. `fleet.py restart` handles it;
  by hand, back up that file, drop the plugin's entries, restart once.
- **securityd keychain relock.** A tmux server that survives a logout keeps its processes in
  the old login session, whose keychain stays locked: Claude's Keychain reads then pop
  "security wants to use the login keychain" every few seconds or hang.
  Fix: when no agent there is busy, an agent ends that tmux server (`tmux kill-server`, as its
  last step); the revive job starts the agents again inside the current login within 5 minutes.
- **System python is 3.9.** macOS's own `python3` runs the hooks and the CLI, but the MCP
  server and the bridge need the Homebrew 3.12 venvs above. `doctor` names a venv that cannot
  import `mcp`.
- **Python for tests**: the bridge's venv (`voice/bridge/.venv/bin/python`) runs both the
  bridge and the fleet tests.
