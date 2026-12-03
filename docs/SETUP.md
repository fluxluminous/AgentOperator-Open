# Setting up Agent Operator on a Mac (for an agent)

You are an agent asked to put Agent Operator on a new Mac, or to check one. Run the steps in
order; after each, run its check and compare with the expected output. Stop and report when
a check fails. Steps marked **The owner** need a human at the Mac (see "Only the owner can do"); hand
the owner the exact command and wait.

Names used below: `NEW` is the new Mac's short name, `OP` is the operator host (see
`fleet.py operator`). Other docs: [`../fleet/README.md`](../fleet/README.md) (the
command reference), [`ONBOARDING.md`](ONBOARDING.md) (the long human guide, bots and the
operator). Commands checked against the code on 2026-11-18; anything not run end to end is
marked **unverified**.

## Fast path

The app's "Add a Mac" sheet (`voice/bridge/app/addmac.py`) does most of steps 2 to 5 from the
phone: ssh key, clone, Claude Code, `install.sh`, the updater, `hosts.json` on both Macs and
the Claude sign-in. It does not write `~/.ssh/config` or `operator.json`. Use the manual steps below when it is not available or a step failed.

## 0. Prerequisites

| Needs | Why | Installed by |
|---|---|---|
| macOS (Apple silicon assumed, brew at `/opt/homebrew`) | launchd, Keychain, osascript | |
| Homebrew | installs tmux and python | the owner (asks for the owner's password) |
| tmux | every agent runs in a detached tmux pane | `install.sh` (with brew) or `brew install tmux` |
| python3 3.9+ | hooks, CLI, dashboard | macOS / `brew install python@3.12` |
| python 3.10+ with `mcp<2` | the fleet MCP server (`mcp.server.fastmcp`; mcp 2.x renamed it) | `fleet/.venv`, step 3 |
| git, ssh, perl, launchctl, osascript, security, curl | clone/updates, remote calls, the remote watchdog, LaunchAgents, dialogs, keychain | macOS (`xcode-select --install` for git) |
| Claude Code CLI (`claude`) | the agents | `curl -fsSL https://claude.ai/install.sh \| bash` |
| Tailscale, signed in | Macs and the phone reach each other | the owner |
| Remote Login on (System Settings > General > Sharing) | ssh between Macs | the owner |
| optional: codex CLI | only `--harness codex` and `failover` | `npm install -g @openai/codex` |

One command reports all of it once the checkout exists:

```bash
python3 ~/code/AgentOperator/fleet/fleet.py doctor            # add --no-hosts to skip ssh, --json for machines
```

Each line is `ok`, `missing` (required: exit code 1), `warn` or `info`, with a `fix:` line under
anything not ok. Read only, no dialogs. `--login` adds a live Claude login check (as a new pane
would see it); without it the launcher's cached result is shown.

## 1. Tools (on NEW)

If you only have ssh to NEW, wrap every command so Homebrew and `~/.local/bin` are on PATH
(a non-login ssh shell has neither):

```bash
R() { ssh -o BatchMode=yes NEW "zsh -lc $(printf %q "export PATH=\$HOME/.local/bin:/opt/homebrew/bin:\$PATH; $1")"; }
R 'for b in brew tmux git python3 claude; do printf "%s: " $b; command -v $b || echo MISSING; done'
```

Expected: a path for each. Fixes:
- brew MISSING: **The owner** runs at NEW: `/bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"`
- tmux MISSING: `R 'brew install tmux'` (or let `install.sh` do it in step 3)
- claude MISSING: `R 'curl -fsSL https://claude.ai/install.sh | bash'`
- git MISSING: **The owner** runs `xcode-select --install` at NEW (a GUI installer)

Check: `R 'tmux -V; claude --version; python3 -V'` prints three versions.

## 2. ssh between the Macs

From OP (and from any other Mac that must reach NEW):

```bash
/Applications/Tailscale.app/Contents/MacOS/Tailscale status | grep -i NEW   # its tailnet IP and name
ssh-keygen -F NEW.<tailnet>.ts.net          # a known_hosts entry already there? see pitfalls
```

Add a block to OP's `~/.ssh/config`, using the **tailnet name**, never `NEW.local`:

```
Host NEW
    HostName NEW.<tailnet>.ts.net
    User <NEW's login short name>
```

Then **The owner** authorizes OP's key on NEW: `ssh-copy-id NEW` (typing NEW's password once), or
the app's "Add a Mac" does the same. Repeat in the other direction if NEW must reach OP.

Check (no prompt allowed): `ssh -o BatchMode=yes -o ConnectTimeout=5 NEW true && echo ok` prints `ok`.

## 3. Clone and install (on NEW)

```bash
mkdir -p ~/code && git clone git@github.com:your-org/AgentOperator.git ~/code/AgentOperator
```

Use an SSH origin (https cannot pull headless without a credential prompt). A fresh Mac has no
`github.com` in `~/.ssh/known_hosts`, so a headless pull (the updater, `deploy_all.sh`) fails
with `Host key verification failed`. Check with `ssh-keygen -F github.com`; pin it once with
`ssh -T git@github.com` at the Mac (compare the fingerprint with GitHub's published one). The path matters: other
Macs call `~/code/AgentOperator/fleet/fleet.py` unless `hosts.json` names another one. If GitHub
refuses NEW's key, the "Add a Mac" sheet can make a read-only deploy key, or **The owner** adds NEW's
key to GitHub.

The MCP server's python (`install.sh` prefers `fleet/.venv`):

```bash
cd ~/code/AgentOperator
/opt/homebrew/bin/python3.12 -m venv fleet/.venv           # brew install python@3.12 first if missing
fleet/.venv/bin/pip install -q --upgrade pip -r fleet/requirements.txt
cd fleet && ./install.sh
```

`install.sh` checks the prerequisites first and stops before changing anything if one is
missing, naming the fix (`prereq: missing tmux. ...`, last line `error: install.sh stopped
before changing anything; missing: ...`). It installs tmux with brew when brew is there. Then
it wires the five hooks in `~/.claude/settings.json`, registers the `fleet` MCP server (user
scope) with a python that can import `mcp.server.fastmcp`, and loads two LaunchAgents:
`com.superorchestrator.fleet-dashboard` (dashboard on :8878, nagger, heartbeat) and
`com.superorchestrator.fleet-revive` (revives dead personas every 5 minutes). Idempotent;
`./install.sh --dry-run` shows what it would do.

Expected output ends with:

```
prereq: ok (Python 3.x.y, git, tmux, claude)
hooks: wired                        (or: already in place)
mcp: fleet registered (user scope)  (or: already registered)
launchd: dashboard+nagger at login, revive every 5m
done. ...
check: python3 .../fleet/fleet.py doctor
```

`mcp: SKIPPED` means no python with `mcp<2` was found; fix the venv and re-run.

Optional, same Mac: `fleet/install_updater.sh` (pulls main and restarts every 2 minutes;
the app's "Add a Mac" runs it).

### 3a. Phone link (no Tailscale)

On the Mac the iPhone should reach, after the voice bridge (`voice/bridge/install-launchd.sh`
already ends with this step; run it alone to repair or update):

```bash
~/code/AgentOperator/voice/link/install.sh
```

It downloads the ready-made `ao-link` helper pinned in `voice/link/RELEASE` (no Rust needed),
checks its sha256, installs it at `~/.agentoperator/bin/ao-link`, loads the LaunchAgent
`com.agentoperator.link` (state in `~/.agentoperator/link`, logs in `voice/link/logs`) and
waits until it is up. No password, no dialog: by default it uses relays only, so macOS shows
no Local Network prompt. Idempotent. The last line is `Phone link is on. ...`; a line starting
`link: error:` names what failed. Then the owner opens "Connect your iPhone" on the dashboard
or in the voice app's Settings and scans the code with the iPhone.

Checks:

```bash
claude mcp list | grep '^fleet:'                                            # a fleet: line, connected
launchctl print gui/$(id -u)/com.superorchestrator.fleet-dashboard | grep -m1 'state ='   # state = running
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8878/              # 200
python3 ~/code/AgentOperator/fleet/fleet.py doctor --no-hosts               # no "missing" lines, exit 0
```

If `install.sh` ran over ssh, the LaunchAgents may sit outside the GUI login and cannot read
the Keychain. Re-home them (ONBOARDING section 5 has the same loop):

```bash
for l in com.superorchestrator.fleet-dashboard com.superorchestrator.fleet-revive; do
  launchctl bootout gui/$(id -u)/$l 2>/dev/null
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/$l.plist
done
```

## 4. Claude sign-in (on NEW) **The owner**

The owner opens Terminal **at NEW** (not over ssh), runs `claude`, signs in with their claude.ai
account, then `/exit`. Remote Control (agents showing in the Claude apps) needs this login;
the long-lived token does not give it.

Check: `python3 ~/code/AgentOperator/fleet/fleet.py auth` shows `"login_usable": true`. Run it
at NEW or over ssh: with a tmux server up it checks through that server, as a new pane sees it.

Headless fallback (agents work, but do not show in the Claude apps): **The owner** runs
`claude setup-token` at NEW, then `python3 ~/code/AgentOperator/fleet/fleet.py token -` with the
token on stdin. Check: `fleet.py token` prints `{"token": "set"}`.

### 4a. Global instructions (on NEW)

Every agent on the Mac reads `~/.claude/CLAUDE.md`. Put the owner's house rules there,
starting from [`../templates/session-rules.md`](../templates/session-rules.md) (fleet
messages, priority, quiet and attention replies, live handoff, voice, no dialogs, never
speaking for the owner, secrets, staying in one's own repo). If the owner keeps that file in
a private repo, link it instead of copying.

Check: `grep -c "## Live handoff" ~/.claude/CLAUDE.md` prints `1`.

## 5. Register the Macs with each other

The key in `hosts.json` is the Mac's name as the fleet knows it, its own short hostname
lowercased: `python3 -c 'import platform; print(platform.node().split(".")[0].lower())'` run there.

On OP and every existing Mac that should see NEW:

```bash
python3 ~/code/AgentOperator/fleet/fleet.py hosts add NEW <user>@NEW.<tailnet>.ts.net   # or the ~/.ssh/config alias
```

On NEW, one entry per Mac it should reach (at least OP, plus any Mac whose sessions message it,
or their messages arrive marked unverified):

```bash
python3 ~/code/AgentOperator/fleet/fleet.py hosts add studiomac <user>@studiomac.<tailnet>.ts.net
python3 ~/code/AgentOperator/fleet/fleet.py operator set-config studiomac operator      # who the operator is
```

`operator set-config` writes NEW's `operator.json` only (the operator host and persona from
`fleet.py operator` on OP). Never run `operator set` for this: it restarts the operator.
`hosts add NEW` on OP already writes it, and `fleet.py operator sync NEW` on OP retries it. A Mac
with no `operator.json` stays silent (no nagging, no speech), so check it with `fleet.py doctor`.

Checks:

```bash
python3 ~/code/AgentOperator/fleet/fleet.py hosts                      # the entries above
python3 ~/code/AgentOperator/fleet/fleet.py doctor                     # each "host X" line ok
python3 ~/code/AgentOperator/fleet/fleet.py list --compact             # on OP: a "machine": "NEW" block
```

`scripts/deploy_all.sh` (run on OP) now deploys NEW too.

## 6. The voice app's machine list

The voice bridge (on studiomac) lists the Macs in studiomac's own `~/.agentoperator/fleet/hosts.json`,
re-read on every request, so step 5 on studiomac is all it needs; no restart. A display name or
emoji: the `set_machine_name` fleet MCP tool (writes `voice/bridge/config/machines.json`), default
emoji from `machine_emoji` in `voice/config/site.json` (personal, gitignored).

Check on studiomac: `curl -s localhost:8010/api/machines | python3 -m json.tool` lists NEW.

## 6a. The operator and OP TECH (on OP only)

On the Mac that runs the operator (the first Mac of a new install), from that Mac's own
Terminal or an agent there:

```bash
python3 ~/code/AgentOperator/fleet/fleet.py operator set "$(hostname -s)"   # the operator, shown as OPERATOR
python3 ~/code/AgentOperator/fleet/fleet.py system-agent                    # OP TECH, the system agent
```

`operator set` writes `~/.agentoperator/operator/CLAUDE.md` from
`templates/operator/CLAUDE.md`, starts the operator fresh (persona `operator`, shown as
`OPERATOR`) and also adds OP TECH. `system-agent` adds OP TECH (persona `system-agent`,
folder `~/.agentoperator/system-agent`, shown as `OP TECH`) only when it is missing, so the
second line is safe on every run, also on an existing install, and never restarts the
operator.

Expected: `operator set` prints JSON with `"created"` and `"system_agent"`; `system-agent`
prints `{"system_agent": "created", ...}` or `{"system_agent": "already there", ...}`.
Check: `python3 ~/code/AgentOperator/fleet/fleet.py list --compact` shows `operator` and
`system-agent`.

**Updating an operator made from an older template.** The operator's `CLAUDE.md` is a copy
made when it was created, so an update of Agent Operator alone does not change it. An older
copy says the operator never edits code or installs things. To refresh it:

- `python3 ~/code/AgentOperator/fleet/fleet.py operator workspace` rewrites it from the new
  template in place, keeps the fleet's standard blocks, and restarts nothing. The operator
  reads it after its next clear; until then, tell it "re-read your CLAUDE.md".
- Or `fleet.py operator set "$(hostname -s)"`: a fresh operator with the new file (ask the
  operator for a handoff first; its conversation starts over).
- If `~/.agentoperator/owner/OPERATOR.md` exists, it replaces the template whole and
  neither command changes it: edit that file instead.

Then run `fleet.py system-agent` to add OP TECH if this install predates it.

## 7. Create an agent (a persona)

Where the agent needs the screen (screen capture, input control), the first
tmux server on NEW must start inside the GUI login: **The owner** runs the `create` in NEW's own
Terminal. Read only first: `tmux ls` (a server started over ssh joins every new session to it,
outside the GUI login). `fleet.py doctor` says `tmux server ... probably started over ssh`.

```bash
mkdir -p ~/code/MyBot                                     # put the bot's CLAUDE.md there (templates/agent/CLAUDE.md)
python3 ~/code/AgentOperator/fleet/fleet.py create mybot ~/code/MyBot \
  "You are mybot. Read CLAUDE.md, then say hello in one sentence."
```

Options: `--model <id>` (`fleet.py models` lists live ids), `--permission-mode <mode>`
(`fleet.py permission-modes`), `--auth auto|login|token`, `--harness codex`. Names: 1 to 40
letters, digits, `. _ -`. `create` pre-trusts the folder in `~/.claude.json` itself, so no
trust dialog stalls it.

Expected: one JSON line, `{"created": "mybot", "session_id": "...", "pane": "%N", ...,
"auth": ..., "remote_control": ...}`. A failure is one `{"error": "..."}` line; with no tmux it
reads `tmux is not installed on this Mac; install it with `brew install tmux` ...`.

Checks: `tmux ls | grep so-mybot`; `python3 ~/code/AgentOperator/fleet/fleet.py list --compact`
shows `mybot`; the owner can watch with `tmux attach -t so-mybot` (detach: Ctrl-b d).

## Only the owner can do

Hand the owner the command; do not try to work around these.

1. **Claude sign-in** at the Mac's own Terminal (`claude`, sign in, `/exit`), and Remote
   Control sign-in in the Claude apps. `claude setup-token` for the headless token.
2. **macOS privacy grants**: Accessibility, Screen & System Audio Recording, Full Disk Access
   (iMessage chat.db) and Automation prompts. System
   Settings > Privacy & Security; an agent can only read the state, never grant.
3. **Approving ssh keys**: typing the password for `ssh-copy-id` or in "Add a Mac", adding a
   key or deploy key on GitHub, confirming a changed host key is really that Mac.
4. **Starting tmux from the Mac's own Terminal** when an agent needs the screen: a tmux server
   born over ssh is outside the GUI login, so screen capture and input fail. If one is already
   running from ssh, the owner decides when to `tmux kill-server` (it ends every agent in it).
5. **Tailscale sign-in** and keeping the Mac on the tailnet; **Remote Login** on.
6. **Keychain**: unlocking the login keychain or answering a "wants to use the login keychain"
   dialog. Never kill a process that is waiting on one.
7. Installing Homebrew and the Xcode command line tools (password and GUI installer).

## Known pitfalls

- **Stale `known_hosts`.** A Mac name reused or a reinstall gives `REMOTE HOST IDENTIFICATION
  HAS CHANGED` or `Host key verification failed`. studiomac's `travelmac` entry once held
  spareMac's key. Check the fingerprint against another Mac that knows it, then
  `ssh-keygen -R <host>` and one `ssh <host> true`. `doctor` names this.
- **No `github.com` in a Mac's known_hosts.** `deploy_all.sh` reaches the Mac but its
  `git pull` dies with `Host key verification failed`. Pin GitHub's key
  there once (step 3).
- **`.local` names do not resolve between Macs.** `travelmac.local` failed from workmac and made
  every `/data` call wait 5 s. Use the tailnet name (`<name>.<tailnet>.ts.net`) in
  `~/.ssh/config` and `hosts.json`. A failing Mac is now cached offline for 60 s
  (`host-health.json`), but fix the name.
- **launchd cannot read the Keychain** unless the job is in the GUI domain (`gui/<uid>`) of a
  logged-in session. Agents launched from ssh or a headless LaunchAgent see "logged out". Fix:
  the re-home loop in step 3, or create from the Mac's Terminal, or the token fallback.
- **launchd gives a bare PATH** (`/usr/bin:/bin:/usr/sbin:/sbin`). `install.sh` writes PATH into
  each plist; any new plist must too. A crash-looping KeepAlive job still shows exit 0 in
  `launchctl list`; read `/tmp/com.superorchestrator.fleet-*.log`.
- **Never `osascript` an app over ssh.** ssh has no window server, so `display dialog` and
  `tell application` fail there (`-1713`), and driving an app on a Mac the owner may be using is
  the owner's call. Fleet dialogs go through `fleet.py gui-dialog` (a one-off `gui/<uid>` launchd job).
- **Plugin failure cache.** One failed channel plugin (telegram, discord, imessage) in any
  session makes every session for the next 15 minutes skip it (`~/.claude/mcp-needs-auth-cache.json`).
  A bot restarted in that window comes back without its channel. `fleet.py restart` handles it;
  by hand, back up that file, drop the plugin's entries, restart once.
- **securityd keychain relock.** A tmux server that survives a logout keeps its processes in
  the old login session, whose keychain stays locked: Claude's Keychain reads then pop
  "security wants to use the login keychain" every few seconds or hang.
  Fix is the owner's: restart that tmux server and its agents from a Terminal in the current login.
- **ssh timeouts do not stop the remote command.** Remote calls run under a perl watchdog
  (`fleet._remote_cmdline`); any new remote call must too, or hung `claude` processes pile up.
- **The tmux crash this doc came from**: `fleet.py create` on a Mac without tmux used to die
  with `FileNotFoundError: 'tmux'`. `install.sh` now installs it and `create` answers one line.
- **Python for tests**: the bridge's venv (`voice/bridge/.venv/bin/python`) runs both the
  bridge and the fleet tests.
