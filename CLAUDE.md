# Agent Operator (developing the product)

This file is for sessions that work on the Agent Operator code. The operator agent
itself runs from `templates/operator/CLAUDE.md`, not from this file.

Agent Operator is orchestration for Claude Code delivered as extensions over the
official clients: hooks, an MCP server, a CLI and dashboard (`fleet/`), and a voice
app (`voice/`). Read `README.md` first, then `fleet/README.md`.

## Principles

- **Inherit Claude Code, do not chase it.** Before building anything that touches
  conversation mechanics, check whether Claude Code already does it. Pass unknown slash
  commands through; discover models and capabilities at runtime, never hardcode a model
  id; render unknown message types generically instead of dropping them.
- **Keep the layer thin.** The value is orchestration (many sessions, many Macs, voice,
  attention). Conversation mechanics belong to Claude Code.
- **Nothing personal in this repo.** No real names, machine names, tailnet names, emails,
  Apple team or bundle ids, device ids or home paths, in code, tests, fixtures or
  comments. Personal values live in gitignored config (`voice/config/site.json`,
  `fleet/config.json`) or in the owner's private folder (`~/.agentoperator/owner/`).
  Use neutral examples ("MabelBot keeps a bakery's inventory", `studiomac`, `/Users/alex`).
  Run `python3 scripts/scan-personal.py` before every commit (see its `--help`).
- **No dialogs.** Nothing the code runs may raise a password, Keychain or permission
  dialog: use modes that fail instead of prompting (`ssh -o BatchMode=yes`,
  `GIT_TERMINAL_PROMPT=0`), and never read the Keychain on a timer.
- **All text in the apps is selectable**, error messages, hosts and ids included.

## Build and test

There is no build step for the fleet. Run the dashboard with
`python3 fleet/fleet.py dashboard <port>` (launchd runs the real one on :8878).

Tests (on the Mac that hosts the voice bridge, run them at low priority:
`nice -n 19`):

```bash
cd voice/bridge && .venv/bin/python -m pytest -q                 # bridge
cd fleet && ../voice/bridge/.venv/bin/python -m pytest -q tests  # fleet
cd voice/web && for f in tests/*.test.mjs; do node --test "$f"; done   # web app units
```

The fleet tests run with a temporary HOME and refuse writes to the live
`~/.agentoperator` (`fleet/tests/live_guard.py`).

## Ship

One logical change per commit, imperative first line, the why in the body. After a
fleet change, `scripts/deploy_all.sh` pulls and restarts the dashboard on this Mac
and every registered Mac, fail-closed.
