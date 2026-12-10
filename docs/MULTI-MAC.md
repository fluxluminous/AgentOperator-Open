# More than one Mac, and Tailscale (optional)

**You do not need this page for one Mac.** One Mac and an iPhone is the normal install:
[`SETUP.md`](SETUP.md). Read on only to add a second Mac to the same fleet, or to reach the
voice app over Tailscale instead of (or beside) the built-in phone link.

Written for an agent, like `SETUP.md`. Names used below: `NEW` is the Mac being added, `OP`
is the Mac that runs the operator (see `fleet.py operator`). Steps marked **The owner** need
a human at the Mac. Commands checked against the code on 2026-11-18; anything not run end to
end is marked **unverified**.

## What several Macs need on top of SETUP.md

| Needs | Why | Who |
|---|---|---|
| Tailscale, signed in, on every Mac (or a LAN where the Macs reach each other by name) | Macs reach each other | the owner |
| Remote Login on (System Settings > General > Sharing) on every Mac that others call | ssh between Macs | the owner |
| ssh keys from OP to every other Mac (and back, where a Mac must reach OP) | every cross-Mac read, message and wake goes over ssh | the owner approves each key |
| `~/.agentoperator/fleet/hosts.json` on each Mac (`fleet.py hosts add`) | which Macs this one can see | an agent |
| optional: an ssh `origin` and a GitHub key or deploy key | only for a private copy of the repo; the public repo pulls over https with no sign-in | the owner |

Once one other Mac is listed in `hosts.json`, `fleet.py doctor` treats `ssh` and `perl` as
required and checks ssh to each listed Mac (`host <name>` lines; `--no-hosts` skips that).

## Fast path

The app's "Add a Mac" sheet (`voice/bridge/app/addmac.py`) does most of steps 1 to 4 from the
phone: ssh key, clone, Claude Code, `install.sh`, the updater, `hosts.json` on both Macs and
the Claude sign-in. It does not write `~/.ssh/config` or `operator.json`. Use the manual steps
below when it is not available or a step failed.

## 1. Install NEW as a single Mac first

Follow [`SETUP.md`](SETUP.md) steps 1 to 4 at NEW (tools, Claude sign-in, the code, the
fleet). Skip its operator step: a fleet has one operator, on OP.

If you only have ssh to NEW, wrap every command so Homebrew and `~/.local/bin` are on PATH
(a non-login ssh shell has neither):

```bash
R() { ssh -o BatchMode=yes NEW "zsh -lc $(printf %q "export PATH=\$HOME/.local/bin:/opt/homebrew/bin:\$PATH; $1")"; }
R 'for b in brew tmux git python3 claude; do printf "%s: " $b; command -v $b || echo MISSING; done'
```

**Keychain over ssh.** Claude Code keeps its login in the macOS login Keychain, which only
the GUI session can read. Anything started from ssh runs outside it: `claude auth status`
over ssh says logged out, and LaunchAgents that `install.sh` loaded over ssh cannot sign in.
Re-home them into the GUI domain:

```bash
for l in com.superorchestrator.fleet-dashboard com.superorchestrator.fleet-revive; do
  launchctl bootout gui/$(id -u)/$l 2>/dev/null
  launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/$l.plist
done
```

Start personas inside NEW's GUI login (a tmux server born over ssh is outside it): once the
LaunchAgents are re-homed as above, NEW's revive job starts registered personas there by
itself. Or use the headless token: you run `claude setup-token` at NEW in a tmux pane, open
its link for the owner to approve, then save it with `fleet.py token -` on stdin (agents
work, but do not show in the Claude apps). Never ask the owner to type anything in a Terminal.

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

## 3. Register the Macs with each other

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

## 4. The voice app's machine list

The voice bridge (on the Mac that runs it, studiomac here) lists the Macs in that Mac's own
`~/.agentoperator/fleet/hosts.json`, re-read on every request, so step 3 there is all it
needs; no restart. A display name or emoji: the `set_machine_name` fleet MCP tool (writes
`voice/bridge/config/machines.json`), default emoji from `machine_emoji` in
`voice/config/site.json` (personal, gitignored).

Check on studiomac: `curl -s localhost:8010/api/machines | python3 -m json.tool` lists NEW.

## 5. Updates on every Mac

Each Mac can update itself with `fleet/install_updater.sh` (see `SETUP.md`). To push a
change to every Mac at once from OP:

- `scripts/deploy_all.sh`: `git pull --ff-only` and a dashboard restart here and on every
  host in `hosts.json`, fail-closed (a Mac whose pull fails is not restarted).
- `scripts/deploy_remote.sh <ssh-host>`: the same for one Mac.

Both need each Mac's `origin` to pull with no prompt: the public https URL, or ssh with a
key. A fresh Mac with an ssh origin has no `github.com` in `~/.ssh/known_hosts`, so its pull
dies with `Host key verification failed`: pin it once with `ssh -T git@github.com` at that
Mac (compare the fingerprint with GitHub's published one). If GitHub refuses the Mac's key,
the "Add a Mac" sheet can make a read-only deploy key, or **The owner** adds the key on GitHub.

## 6. The phone over Tailscale (instead of the phone link)

The built-in phone link (`SETUP.md`, "Connect the iPhone") needs no Tailscale. To use
Tailscale instead, or beside it:

1. Put the Mac and the iPhone on the same tailnet and serve the bridge over HTTPS. The Mac
   App Store Tailscale has no `tailscale` on PATH, so call it by path; do not use Funnel;
   pick a free port:
   `/Applications/Tailscale.app/Contents/MacOS/Tailscale serve --bg --https=8444 http://127.0.0.1:8010`
2. In `voice/config/site.json` set `bridge_url` to that address.
3. In the iPhone app, Settings, Connection, choose Automatic or Tailscale only.

Over-the-air updates of a self-built iPhone app install from the Tailscale address
(`voice/docs/IOS.md`).

## Only the owner can do (several Macs)

1. **Tailscale sign-in** on each Mac and keeping it on the tailnet; **Remote Login** on.
2. **Approving ssh keys**: typing the password for `ssh-copy-id` or in "Add a Mac", adding a
   key or deploy key on GitHub, confirming a changed host key is really that Mac.
3. **Choosing when to restart a Mac's agents** when an agent there needs the screen: a tmux
   server born over ssh is outside the GUI login, so screen capture and input fail. The owner
   only says when (it restarts every agent there); an agent then ends that tmux server
   itself and the revive job starts the agents again inside the GUI login.

## Known pitfalls (several Macs)

- **Stale `known_hosts`.** A Mac name reused or a reinstall gives `REMOTE HOST IDENTIFICATION
  HAS CHANGED` or `Host key verification failed`. Check the fingerprint against another Mac
  that knows it, then `ssh-keygen -R <host>` and one `ssh <host> true`. `doctor` names this.
- **`.local` names do not resolve between Macs.** They can make every `/data` call wait 5 s.
  Use the tailnet name (`<name>.<tailnet>.ts.net`) in `~/.ssh/config` and `hosts.json`. A
  failing Mac is cached offline for 60 s (`host-health.json`), but fix the name.
- **`tailscale: command not found`**, locally or over ssh: the App Store Tailscale installs no
  CLI on PATH. Use `/Applications/Tailscale.app/Contents/MacOS/Tailscale`, or alias it in
  `~/.zprofile`.
- **`can't open file '.../code/AgentOperator/fleet/fleet.py'`** for one host: the fleet is
  missing or at another path there. Install it, or `fleet.py hosts add <name> <ssh> /real/path/fleet.py`.
- **A bot on another Mac says "OAuth access token has expired".** That Mac's Claude login
  lapsed. At that Mac's screen (or Screen Sharing) run `claude`, then `/login`; logging in
  over ssh does not reach the Keychain.
- **Never `osascript` an app over ssh.** ssh has no window server, so `display dialog` and
  `tell application` fail there (`-1713`), and driving an app on a Mac the owner may be using
  is the owner's call. Fleet dialogs go through `fleet.py gui-dialog` (a one-off `gui/<uid>` launchd job).
- **ssh timeouts do not stop the remote command.** Remote calls run under a perl watchdog
  (`fleet._remote_cmdline`); any new remote call must too, or hung `claude` processes pile up.
