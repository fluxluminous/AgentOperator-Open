# Setting up Agent Operator on a Mac (for an agent)

You are an agent asked to put Agent Operator on a new Mac, or to check one. Run the steps in
order; after each, run its check and compare with the expected output. Stop and report when
a check fails. Steps marked **Owner** need the person at the Mac (see "Only the owner can do"):
tell them the one thing they do, in plain words (a click, their password in a macOS window, a
sign-in page, scanning a code), run every command yourself, and wait. Never ask them to use
Terminal or tmux, or to know about either, for anything about Agent Operator; the one
exception is the one-line install that started you.

The smallest install is **one Mac, one person and an iPhone**: no Tailscale, no ssh, no Remote
Login, no GitHub key. For that, do steps 0, 1, 3 (with the public repo over https) and 3a, then
step 9; steps 2, 5 and 6 are for a second Mac ([`MULTI-MAC.md`](MULTI-MAC.md) explains them in
short).

Names used below: `NEW` is the new Mac's short name, `OP` is the operator host (see
`fleet.py operator`). Other docs: [`../fleet/README.md`](../fleet/README.md) (the
command reference), [`ONBOARDING.md`](ONBOARDING.md) (the long human guide, bots and the
operator). The short operational version is the `new-mac` skill
([`.claude/skills/new-mac/SKILL.md`](../.claude/skills/new-mac/SKILL.md)): the owner runs one
Terminal line on the new Mac (`scripts/new_mac_bootstrap.sh`, one password, which does every
sudo step, the tools, Homebrew, Sharing, names and OP's key), then OP does the rest over ssh.
Commands checked against the code on 2026-12-08; anything not run end to end is marked
**unverified**.

Related skills: [`move-agent`](../.claude/skills/move-agent/SKILL.md) moves agents from one
fleet Mac to another (secrets, services, verification, rollback);
[`adopt-sessions`](../.claude/skills/adopt-sessions/SKILL.md) brings a person's existing
Claude Code sessions (Terminal or the Claude desktop app) into the fleet.

## Fast path

The app's "Add a Mac" sheet (`voice/bridge/app/addmac.py`) does most of steps 2 to 5 from the
phone: ssh key, clone, Claude Code, `install.sh`, the updater, `hosts.json` on both Macs (its
`hosts add` also writes the new Mac's `operator.json`) and the Claude sign-in (choose the Mac's
own login, never the token, for any Mac whose sessions the owner uses). It does not write
`~/.ssh/config`, run MacSetup, install Fleet Helper or Xcode, or start the GUI tmux server. Use
the manual steps below when it is not available or a step failed.

## 0. Prerequisites

| Needs | Why | Installed by |
|---|---|---|
| macOS (Apple silicon assumed, brew at `/opt/homebrew`) | launchd, Keychain, osascript | |
| Homebrew | installs tmux and python | Owner (asks for his password) |
| tmux | every agent runs in a detached tmux pane | `install.sh` (with brew) or `brew install tmux` |
| python3 3.9+ | hooks, CLI, dashboard | macOS / `brew install python@3.12` |
| python 3.10+ with `mcp<2` | the fleet MCP server (`mcp.server.fastmcp`; mcp 2.x renamed it) | `backend/.venv`, step 3 |
| git, ssh, perl, launchctl, osascript, security, curl | clone/updates, remote calls, the remote watchdog, LaunchAgents, dialogs, keychain | macOS (`xcode-select --install` for git) |
| Claude Code CLI (`claude`) | the agents | `curl -fsSL https://claude.ai/install.sh \| bash` |
| Tailscale, signed in | Macs and the phone reach each other | Owner |
| Remote Login on (System Settings > General > Sharing) | ssh between Macs | Owner |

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
- brew MISSING: `scripts/new_mac_bootstrap.sh` installs it (`NONINTERACTIVE=1` with sudo cached
  from the **owner**'s one password at NEW). Over ssh nobody can: it needs his password.
- tmux MISSING: `R 'brew install tmux'` (or let `install.sh` do it in step 3)
- claude MISSING: `R 'curl -fsSL https://claude.ai/install.sh | bash'`
- git MISSING: the command line tools; the bootstrap installs them with `softwareupdate`, no
  window (`xcode-select --install` opens a GUI installer; avoid it).
- brew refuses every install: Xcode is selected and its licence is not accepted. Point
  `xcode-select` at `/Library/Developer/CommandLineTools`, or run `sudo xcodebuild -license accept`
  (seen 2026-12-08).

Check: `R 'tmux -V; claude --version; python3 -V'` prints three versions.

## 2. ssh between the Macs

From OP (and from any other Mac that must reach NEW, such as a Mac running an agent that calls it):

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

OP's key on NEW: the bootstrap adds it from `https://github.com/<your-org>.keys` (your GitHub
account or org), matched by fingerprint (or the **owner** runs `ssh-copy-id NEW`, or the app's "Add a Mac"). The other
direction, needed before `hosts add` on NEW: append NEW's `~/.ssh/id_ed25519.pub` to OP's
`authorized_keys`, and pin OP's host key on NEW (`ssh-keyscan -t ed25519 OP` there, compared with
OP's `/etc/ssh/ssh_host_ed25519_key.pub` fingerprint). Without the pin, doctor on NEW reports
`Host key verification failed` (seen 2026-12-08). Same for any other Mac that must reach
NEW.

Check (no prompt allowed): `ssh -o BatchMode=yes -o ConnectTimeout=5 NEW true && echo ok` prints `ok`.

## 3. Clone and install (on NEW)

```bash
mkdir -p ~/code && git clone git@github.com:<your-org>/AgentOperator.git ~/code/AgentOperator
```

`<your-org>` is the GitHub account or org that holds your copy of the repo. Use the SSH origin (https cannot pull headless, LESSONS 2026-07-07). A fresh Mac has no
`github.com` in `~/.ssh/known_hosts`, so a headless pull (the updater, `deploy_all.sh`) fails
with `Host key verification failed`. Check with `ssh-keygen -F github.com`; pin it once with
`ssh -T git@github.com` at the Mac (compare the fingerprint with GitHub's published one). The path matters: other
Macs call `~/code/AgentOperator/fleet/fleet.py` unless `hosts.json` names another one. If GitHub
refuses NEW's key: on the owner's yes OP adds it with `gh ssh-key add <NEW's key file> --title NEW`
(needs the `admin:public_key` scope, granted once on OP by the owner with
`gh auth refresh -h github.com -s admin:public_key`); or he pastes it at
github.com/settings/ssh/new (check the clipboard holds the key text, `pbpaste` starts with
`ssh-ed25519 AAAA`, not a file name); or the "Add a Mac" sheet makes a read-only deploy key.

The MCP server's python (`install.sh` prefers `fleet/.venv`, then an older checkout's
`backend/.venv`):

```bash
cd ~/code/AgentOperator
/opt/homebrew/bin/python3.12 -m venv fleet/.venv           # brew install python@3.12 first if missing
fleet/.venv/bin/pip install -q --upgrade pip -r fleet/requirements.txt
cd fleet && ./install.sh
```

A copy of the public repo can be cloned over https with no GitHub account
(`git clone https://github.com/<org>/<repo>.git ~/code/AgentOperator`); `doctor` reports that
origin as ok. A private copy needs the SSH origin above.

`install.sh` checks the prerequisites first and stops before changing anything if one is
missing, naming the fix (`prereq: missing tmux. ...`, last line `error: install.sh stopped
before changing anything; missing: ...`). It installs tmux with brew when brew is there. Then
it wires the five hooks in `~/.claude/settings.json`, registers the `fleet` MCP server (user
scope) with a python that can import `mcp.server.fastmcp`, and loads two LaunchAgents:
`com.superorchestrator.fleet-dashboard` (dashboard on :8878, nagger, heartbeat) and
`com.superorchestrator.fleet-revive` (revives dead personas every 5 minutes). On a fresh
checkout it also puts **Agent Operator Start** on the Desktop (`fleet/quickstart.py`): one
double-click starts only what is down (background services, agents whose panes are gone) and
opens the Mac app or the dashboard; problems land in `~/.agentoperator/quickstart.log` and one
notification. `AO_NO_DESKTOP=1` skips it; a checkout with its owner's own `docs/OPERATOR.md`
skips it unless `AO_DESKTOP=1`. Idempotent; `./install.sh --dry-run` shows what it would do.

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

Checks:

```bash
claude mcp list | grep '^fleet:'                                            # a fleet: line, connected
launchctl print gui/$(id -u)/com.superorchestrator.fleet-dashboard | grep -m1 'state ='   # state = running
curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:8878/              # 200
python3 ~/code/AgentOperator/fleet/fleet.py doctor --no-hosts               # no "missing" lines, exit 0
```

### 3a. Default permission mode (asked once, the person's choice)

Every Mac answers one question once: how its agents work by default. `install.sh` asks it in a
Terminal; run by an agent or over ssh it prints `permissions: NOT CHOSEN YET`, and then the
agent asks the person in plain words (`fleet.py permission-default` prints the exact question):

1. **Ask me before each action.** Agents stop and wait for an OK before running a command or
   changing a file. Safer, but they wait often.
2. **Let agents work without asking (bypass permissions).** Agents never stop to ask. Faster,
   but nothing checks what they do.

Then one line with the answer (never chosen for them):

```bash
python3 ~/code/AgentOperator/fleet/fleet.py permission-default set ask      # or: set bypass
```

It is kept in this Mac's `fleet/config.json` as `"permission_mode"` (any mode of
`fleet.py permission-modes` works, `"default"` or `"manual"` for asking). Every agent the fleet
starts or restarts here follows it, unless the agent has its own mode (`create
--permission-mode`, the New agent sheet) or was adopted (it keeps the mode it had). Never
answered, as on every install before Dec 10, 2026: no flag, so Claude's own default
(`permissions.defaultMode` in `~/.claude/settings.json`), exactly as before. Change it later with
the same command; `--apply` also makes agents that have their own mode follow the Mac;
`unset` goes back to Claude's own default. Running agents take it at their next start
(`fleet.py restart <name>`, the conversation is kept).

Bypass needs one human tap per Mac: the first agent started that way shows Claude's warning
"WARNING: Claude Code running in Bypass Permissions mode" with "Yes, I accept". The person picks
it once (in that agent's window, or on the phone's Needs you card after a `fleet.py restart`);
Claude stores it in its own settings and never asks again. The fleet never answers it and never
edits `~/.claude/settings.json`. `fleet.py permission-default` and `doctor` say whether it is
still pending (`"bypass_accepted"`).

If `install.sh` ran over ssh, the LaunchAgents may sit outside the GUI login and cannot read
the Keychain. Re-home them (ONBOARDING section 5 has the same loop):

```bash
for l in com.superorchestrator.fleet-dashboard com.superorchestrator.fleet-revive; do
  launchctl bootout gui/$(id -u)/$l 2>/dev/null
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/$l.plist
done
```

## 4. Claude sign-in (on NEW) **Owner**

You start the sign-in; the owner only approves it in the browser. In a session inside NEW's
GUI login (not over ssh), run `tmux new-session -d -s ao-signin 'claude auth login --claudeai'`,
read the sign-in link from `tmux capture-pane -p -J -t ao-signin`, and `open` it. The owner
signs in with their claude.ai account and allows it. If the page shows a code instead of
finishing by itself, ask the owner to tell you the code, type it into the pane yourself
(`tmux send-keys -t ao-signin '<code>' Enter`), then `tmux kill-session -t ao-signin` once it
says it is signed in. Remote Control (agents showing in the Claude apps) needs this login; the
long-lived token does not give it. **unverified** on a first Mac; the app's "Add a Mac" sheet
signs a second Mac in the same way.

Check: `python3 ~/code/AgentOperator/fleet/fleet.py auth` shows `"login_usable": true`. Run it
at NEW or over ssh: with a tmux server up it checks through that server, as a new pane sees it.

Headless fallback (agents work, but do not show in the Claude apps; never for a Mac whose
sessions the owner uses, since it drops Remote Control): you run `claude setup-token` in a
pane on NEW the same way and open its link for the **owner** to approve, then save it with
`python3 ~/code/AgentOperator/fleet/fleet.py token -` with the token on stdin. Check: `fleet.py token` prints `{"token": "set"}`.

### 4a. Global instructions and shell setup (on NEW)

Every agent on the Mac reads `~/.claude/CLAUDE.md`. On the owner's Macs it is a symlink to
`~/code/MacSetup/claude/CLAUDE.md`, made by MacSetup's installer (never sudo; it also merges
`~/.claude/settings.json`, adds the brew and PATH lines to the shell files, and prints the
`scutil` and `pmset` lines that need sudo, for the owner):

```bash
GIT_TERMINAL_PROMPT=0 git clone git@github.com:<your-org>/MacSetup.git ~/code/MacSetup
~/code/MacSetup/install.sh --dry-run && ~/code/MacSetup/install.sh
```

Never use the `yolo` shortcut it installs (it adds `--dangerously-skip-permissions`).

Check: `readlink ~/.claude/CLAUDE.md` ends in `MacSetup/claude/CLAUDE.md`, and
`grep -c -E '^## (Secrets|Dialogs on |Never speak for |Open loops|Live handoff)' ~/.claude/CLAUDE.md`
prints `5`. (Until 2026-12-08 this section pasted five rule blocks byte for byte; they went stale
as the rules changed, for example "No dialogs on the owner's screen" became "Dialogs on the
owner's screen" on 2026-12-05 and "Quiet and attention replies" moved into each agent's own CLAUDE.md
as "Reply kinds". MacSetup is the single source now.)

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
python3 ~/code/AgentOperator/fleet/fleet.py hosts add OP <user>@OP.<tailnet>.ts.net
python3 ~/code/AgentOperator/fleet/fleet.py operator set-config OP operator      # who the operator is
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

The voice bridge (on the operator host) lists the Macs in that Mac's own
`~/.agentoperator/fleet/hosts.json`, re-read on every request, so step 5 there is all it needs; no restart. A display name or
emoji: the `set_machine_name` fleet MCP tool (writes `voice/bridge/config/machines.json`), default
emoji from `machine_emoji` in `voice/config/site.json` (personal, gitignored).

Check on the bridge's Mac: `curl -s localhost:8010/api/machines | python3 -m json.tool` lists NEW.

## 7. Create an agent (a persona)

Where the agent needs the screen (screen capture, input control, fleet-helper), the first
tmux server on NEW must start inside the GUI login: run `create` yourself from a session on NEW
(one the owner's login started, not over ssh). Read only first: `tmux ls` (a server started over ssh joins every new session to it,
outside the GUI login). `fleet.py doctor` says `tmux server ... probably started over ssh`.

```bash
mkdir -p ~/code/MyBot                                     # put the bot's CLAUDE.md there (docs/BOT-TEMPLATE.md)
python3 ~/code/AgentOperator/fleet/fleet.py create mybot ~/code/MyBot \
  "You are mybot. Read CLAUDE.md, then say hello in one sentence."
```

Options: `--model <id>` (`fleet.py models` lists live ids), `--permission-mode <mode>`
(`fleet.py permission-modes`; left off, the agent follows this Mac's default, step 3a),
`--auth auto|login|token`. Names: 1 to 40
letters, digits, `. _ -`. `create` pre-trusts the folder in `~/.claude.json` itself, so no
trust dialog stalls it.

Expected: one JSON line, `{"created": "mybot", "session_id": "...", "pane": "%N", ...,
"auth": ..., "remote_control": ...}`. A failure is one `{"error": "..."}` line; with no tmux it
reads `tmux is not installed on this Mac; install it with `brew install tmux` ...`.

Checks: `tmux ls | grep so-mybot`; `python3 ~/code/AgentOperator/fleet/fleet.py list --compact`
shows `mybot`. The owner sees it in the voice app and the Claude apps; there is nothing for
them to open. [`AGENTS.md`](AGENTS.md) explains agents in plain words.

## 8. Screen control: fleetHelper (on NEW)

The standard way for fleet agents to see and drive a Mac's screen (since 2026-11-24). The
`fleet-helper` CLI runs through `~/Applications/FleetBun`, a copy of the signed Bun binary that
alone holds the Screen Recording and Accessibility grants. Its own docs:
`~/code/fleetHelper/README.md` and `AGENTS.md` (commands, coordinates, etiquette).

Optional. fleetHelper is a separate repo, not part of this one and not published yet: skip
this step when you do not have it, and agents work without screen control. When the repo is at
`~/code/fleetHelper` on this Mac (copied from another Mac of yours), install it
(**unverified** end to end):

```bash
cd ~/code/fleetHelper && ./install.sh --no-permissions
```

Always pass `--no-permissions`: without it the installer pops the macOS prompts and opens
System Settings. It needs `bun` (installed with brew if missing) and clang (Xcode command line
tools). It copies Bun to `~/Applications/FleetBun`, builds the launcher and shim, and links
`~/.local/bin/fleet-helper`. Idempotent; re-run after a Bun update. `fleet/install.sh` prints
this command when the repo is there and the CLI is not.

The **owner** then turns on **FleetBun** in System Settings > Privacy & Security, under
**Screen & System Audio Recording** and under **Accessibility** (not listed: click +,
Cmd+Shift+G, `~/Applications`, choose `FleetBun`). Each Mac needs its own two grants. Agents
never grant, change or reset privacy permissions, and never click permission dialogs.

Check: `fleet-helper selftest` gives `verdict.allGood: true` (it moves the cursor and puts it
back, so run it at NEW with the owner's say-so, not over ssh on a Mac he is using). Read only:
`fleet-helper status` shows `screenRecording`, `accessibility` and `postEvents` all `true`.

- **Lease:** input (click, type, key, drag, scroll) needs `fleet-helper acquire --who NAME`
  first (auto-expires, max 900 s); one agent drives at a time, and releases when done.
- **Log and stop:** every action is logged to `~/Library/Logs/FleetHelper/actions.log` (typed
  text never is). `fleet-helper pause` refuses all input until `resume`; that is the owner's stop
  button, never remove it yourself.

Rules:
- Use `fleet-helper`, not the community computer-use MCP (`cu-community`, npm
  `computer-use-mcp`) or raw `screencapture`: those run as `node` or the shell, which hold no
  grant, so they see only the wallpaper (LESSONS 2026-11-24). The community MCP is retired
  (2026-12-03): never add it to a Mac's `~/.claude.json`. Browser work goes through Claude in
  Chrome.
- Every agent's CLAUDE.md carries the `## Screen control (fleet standard)` block (`fleet.py
  standard-rules`, added at `create` and `adopt`).
- Never grant tmux, Terminal, iTerm, node or python3 instead. That hands the screen to every
  program they run.
- Acting or posting as the owner (sending a message, clicking Send, posting anywhere) needs his yes
  each time.

## 9. One Mac and an iPhone: the voice app, the phone link and the Mac app

### 9a. The voice app and the phone link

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

`bridge/install-launchd.sh` ends by running `voice/link/install.sh`, the phone link helper,
when this Mac has no link job yet. It downloads the ready-made `ao-link` helper pinned in
`voice/link/RELEASE` (no Rust needed), checks its sha256, installs it at
`~/.agentoperator/bin/ao-link`, loads its LaunchAgent (the label in `voice/link/*.plist`) and
waits until it is up. No password, no dialog: by default it uses relays only, so macOS shows no
Local Network prompt (`--direct` allows direct paths, `--from-source` builds it with cargo).
The last line is `Phone link is on. ...`; a line starting `link: error:` names what failed. Run
`voice/link/install.sh` on its own to repair or update it.

Checks:

```bash
curl -s http://127.0.0.1:8010/api/health        # answers
open http://127.0.0.1:8010/                     # the web app; the header says "voice ok"
```

### 9b. The Mac app (optional)

```bash
~/code/AgentOperator/voice/desktop/install.sh --open
```

Downloads the app pinned in `voice/desktop/RELEASE`, checks its sha256 and puts it in
`~/Applications`. No password. Its built-in bridge is the service on this same Mac
(`http://127.0.0.1:8010/`). The first time it opens, macOS asks to use the microphone; the
owner answers Allow. Details: [`../voice/docs/DESKTOP.md`](../voice/docs/DESKTOP.md).

### 9c. Connect the iPhone **Owner**

1. Get the Agent Operator app on the iPhone (an invite link from whoever set Agent Operator
   up; to build it yourself you need Xcode and an Apple developer account, see
   [`../voice/docs/IOS.md`](../voice/docs/IOS.md)). **unverified**: how the app is handed out.
2. On the Mac, open the dashboard (http://127.0.0.1:8878) or the voice app's Settings and
   choose "Connect an iPhone". A code appears for 5 minutes.
3. Open the Agent Operator app on the iPhone and scan the code. The card then says
   "Connected: <the iPhone's name>".

The card answers only someone sitting at this Mac. The phone reaches the Mac from anywhere
through the link (end to end encrypted). Connected iPhones are listed on the same card, each
with Remove.

### 9d. Automatic updates (optional)

```bash
~/code/AgentOperator/fleet/install_updater.sh --voice
```

Every 2 minutes it checks the repo, fast-forwards when there is something new, restarts the
dashboard only when `fleet/` changed, and puts the old version back if the health check fails.
`--voice` because this Mac also runs the voice app (voice changes go out through
`voice/scripts/deploy.sh`, which waits for a quiet moment). It never touches a checkout with
local changes. **unverified** end to end on a fresh one-Mac install.

### 9e. The operator and its support agent

```bash
python3 ~/code/AgentOperator/fleet/fleet.py operator set "$(hostname -s)"   # the operator
python3 ~/code/AgentOperator/fleet/fleet.py system-agent                    # its hidden support agent
```

`operator set` writes `~/.agentoperator/operator/CLAUDE.md` (from
`~/.agentoperator/owner/OPERATOR.md`, else this checkout's `docs/OPERATOR.md`, else
`templates/operator/CLAUDE.md` with the names filled in) and starts the operator fresh
(persona `operator`). On a stock install (the template) it is shown as `OPERATOR` and
`operator set` also adds its support agent. `system-agent` adds that agent (persona
`system-agent`, folder `~/.agentoperator/system-agent`, named `OPERATOR SUPPORT`) only when it
is missing, so it is safe on every run and never restarts the operator; it answers
`{"system_agent": "off", ...}` on a fleet with its own operator file unless `fleet/config.json`
says `"support_agent": true`. The support agent is **hidden**: no Remote Control, not in the
Claude apps or the voice app, not reachable by "Hey ...", and its questions go to the
operator, never to the owner. Run both yourself from a session on this Mac (not over ssh), so
the tmux server starts inside the owner's login.

Expected: `operator set` prints JSON with `"created"` (and `"system_agent"` on a stock
install); `system-agent` prints `{"system_agent": "created", ...}`, `"already there"` or
`"off"`. Check: `python3 ~/code/AgentOperator/fleet/fleet.py list --compact` shows `operator`
(and `system-agent`).

**Updating an operator made from an older template.** `fleet.py operator workspace` rewrites
its `CLAUDE.md` from the new template in place and restarts nothing; the operator reads it after
its next clear (until then, tell it "re-read your CLAUDE.md"). An owner file
(`~/.agentoperator/owner/OPERATOR.md` or `docs/OPERATOR.md`) is copied as it is: edit that
file instead.

## Only the owner can do

Tell the owner the one step in plain words, never a command; do not try to work around these.

1. **Claude sign-in**: approving the sign-in page you open for them (you run `claude auth login`
   in a pane on that Mac and open its link), and Remote Control sign-in in the Claude apps. For
   the headless token you run `claude setup-token` the same way and they approve its page.
2. **macOS privacy grants**: Accessibility, Screen & System Audio Recording, Full Disk Access
   (iMessage chat.db), Automation prompts, and the two FleetBun grants (step 8). System
   Settings > Privacy & Security; an agent can only read the state, never grant.
3. **Approving ssh keys**: typing the password for `ssh-copy-id` or in "Add a Mac", adding a
   key or deploy key on GitHub, confirming a changed host key is really that Mac.
4. **Deciding when agents may be restarted** when an agent needs the screen: a tmux server
   born over ssh is outside the GUI login, so screen capture and input fail. If one is already
   running from ssh, the owner decides when its agents may be restarted; you then end that tmux
   server from a session inside the GUI login and the revive job starts them again there.
5. **Tailscale sign-in** and keeping the Mac on the tailnet; **Remote Login** on.
6. **Keychain**: unlocking the login keychain or answering a "wants to use the login keychain"
   dialog. Never kill a process that is waiting on one.
7. His Mac password once, in the bootstrap line (it covers Homebrew, the command line tools,
   `scutil`, `pmset`, Sharing and a self-removing sudo rule for the Xcode licence); Get on Xcode
   in the App Store if `mas` could not; his yes before a Mac's key goes on his GitHub account.
8. **Connecting the iPhone**: scanning the code with the phone (step 9c).
9. **Claude's one-time bypass warning**, when they chose to let agents work without asking:
   tapping "Yes, I accept" once on its card. No agent answers it.

## Known pitfalls

- **Stale `known_hosts`.** A Mac name reused or a reinstall gives `REMOTE HOST IDENTIFICATION
  HAS CHANGED` or `Host key verification failed`. One Mac's entry for another once held
  a third Mac's key. Check the fingerprint against another Mac that knows it, then
  `ssh-keygen -R <host>` and one `ssh <host> true`. `doctor` names this.
- **No `github.com` in a Mac's known_hosts.** `deploy_all.sh` reaches the Mac but its
  `git pull` dies with `Host key verification failed` (seen 2026-11-18). Pin GitHub's key
  there once (step 3).
- **`.local` names do not resolve between Macs.** A `.local` name failed between two Macs and made
  every `/data` call wait 5 s (2026-11-17). Use the tailnet name (`<name>.<tailnet>.ts.net`) in
  `~/.ssh/config` and `hosts.json`. A failing Mac is now cached offline for 60 s
  (`host-health.json`), but fix the name.
- **launchd cannot read the Keychain** unless the job is in the GUI domain (`gui/<uid>`) of a
  logged-in session. Agents launched from ssh or a headless LaunchAgent see "logged out". Fix:
  the re-home loop in step 3, or create from a session inside the Mac's GUI login, or the token
  fallback.
- **launchd gives a bare PATH** (`/usr/bin:/bin:/usr/sbin:/sbin`). `install.sh` writes PATH into
  each plist; any new plist must too. A crash-looping KeepAlive job still shows exit 0 in
  `launchctl list`; read `/tmp/com.superorchestrator.fleet-*.log`.
- **Never `osascript` an app over ssh.** ssh has no window server, so `display dialog` and
  `tell application` fail there (`-1713`), and driving an app on a Mac the owner may be using is
  his call. Fleet dialogs go through `fleet.py gui-dialog` (a one-off `gui/<uid>` launchd job).
- **Plugin failure cache.** One failed channel plugin (telegram, discord, imessage) in any
  session makes every session for the next 15 minutes skip it (`~/.claude/mcp-needs-auth-cache.json`).
  A bot restarted in that window comes back without its channel. `fleet.py restart` handles it;
  by hand, back up that file, drop the plugin's entries, restart once.
- **securityd keychain relock.** A tmux server that survives a logout keeps its processes in
  the old login session, whose keychain stays locked: Claude's Keychain reads then pop
  "security wants to use the login keychain" every few seconds or hang (seen 2026-11-16).
  Fix: when no agent there is busy and the owner agrees, an agent ends that tmux server
  (`tmux kill-server`, as its last step) from inside the current login; the revive job starts
  the agents again there within 5 minutes.
- **ssh timeouts do not stop the remote command.** Remote calls run under a perl watchdog
  (`fleet._remote_cmdline`); any new remote call must too, or hung `claude` processes pile up.
- **The tmux crash this doc came from**: `fleet.py create` on a Mac without tmux used to die
  with `FileNotFoundError: 'tmux'`. `install.sh` now installs it and `create` answers one line.
- **Some reads over ssh are wrong.** `claude auth status` over ssh has no login Keychain and
  can say logged out; `fleet-helper status` outside the GUI login can show grants false. Read
  them through `fleet.py auth` / `doctor --login`, or from a process in the GUI tmux.
- **Python for tests**: `backend/.venv/bin/python` (mcp 1.x) with the bridge's site-packages
  appended, not prepended (LESSONS 2026-11-11).
