# Agent Operator bridge

FastAPI + Claude Agent SDK on `127.0.0.1:8010`. Owns Claude Code sessions for
voice, streams sentence events, proxies the voice-service (`127.0.0.1:8000`),
and serves `../web` at `/`.

## Run

- Deploy: `../scripts/deploy.sh` (tests, drain, restart via launchd, health check; never touches the voice service).
- Dev: `./run.sh`
- Service: `./install-launchd.sh` (installs `~/Library/LaunchAgents/com.agentoperator.bridge.plist`,
  RunAtLoad + KeepAlive, PATH includes `/opt/homebrew/bin` and the dir of `which claude`).
  Logs: `logs/bridge.out.log`, `logs/bridge.err.log`. Restart: `launchctl kickstart -k gui/$(id -u)/com.agentoperator.bridge`.
- Tests: `.venv/bin/python -m pytest -q` (no network).
- Live smoke (bridge must be running): `.venv/bin/python smoke.py`.
- Later, for the phone over HTTPS (not done in this slice): `tailscale serve --bg --https=8444 http://127.0.0.1:8010`
  (pick a free port; 443 and 8443 are taken by Funnel).

## Ownership rules

- The bridge owns a session by holding one `ClaudeSDKClient` (streaming input, `include_partial_messages=True`,
  `permission_mode="bypassPermissions"`, `setting_sources=["user","project","local"]`, cwd = the session's cwd).
  New sessions use `session_id=<uuid>` (id known up front); existing ones use `resume=<id>`.
- If `claude agents --json` shows a live pid on that sessionId that is not the bridge's own child and that pid
  runs inside a tmux pane, attach starts relay mode (`app/relay.py`, see docs/STATUS.md): the bridge types into
  the pane and tails the JSONL, and never owns the process. Outside tmux, attach is refused with 409.
  If `claude agents --json` cannot be read, attach fails with 503 (fail safe).
- New sessions must have a cwd under `~/code/AgentOperator/voice/scratch/` unless `allow_any_cwd=true`, which needs a paired device (`Authorization: Device <token>`).
- Protected paths (`app/policy.py`): a session is not attachable (roster `attachable:false`, `reason:"protected path"`)
  when its cwd is under `~/.agentoperator`, `~/.superorchestrator`, `~/code/AgentOperator`, `~/code/The Orchestrator`,
  or any bot repo whose `cwd` is listed in `~/code/The Orchestrator/launch-orchestrator.yaml` (re-read when it changes).
  A cwd that no longer exists gives `reason:"cwd missing"`. Attach and send return 409 `{detail, reason, cwd}`, and
  create refuses a protected cwd with 409. Overrides go in optional `config/policy.json` (see `policy.example.json`):
  `protected_paths` (replaces the list), `extra_protected_paths`, `orchestrator_yaml`, `idle_detach_minutes`.
- Idle detach: a bridge-owned session with no send and no running turn for 30 minutes is detached
  (`IDLE_DETACH_MINUTES` env, else `idle_detach_minutes` in policy.json; 0 disables). Never mid-turn.
  Subscribers get `{"type":"detached","reason":"idle"}` first; the next send re-attaches automatically.
- Hosted sessions survive a restart (`app/hosted.py`, `config/hosted.json`): the bridge starts again,
  by conversation id and sending nothing, the sessions it was hosting when it stopped. One it let go
  of itself (idle, an error) is not started again; its roster row reads `state: "idle"` with
  `resting: "idle" | "error" | "detached"` (`"restart"` while it is being started again, `"new"` for
  one made in the app with no message yet), never `closed`, and it resumes when opened. Unused for
  7 days: forgotten, and it reads `closed` again.
- Sends are queued in the bridge, one turn at a time (exact turn_id per turn).
- If the Claude process dies, subscribers get `{"type":"error"}` and the session is detached.
- On shutdown every attached session is disconnected.

## API

| Method | Path | Body / query | Returns |
|---|---|---|---|
| GET | `/api/health` | | `{bridge:"ok", voice_service:bool, web_version, draining}` |
| POST | `/api/device/hello` | device report from `web/devicereport.js` (each minute, on load, on return to the front) | `{ok}`; last report per device kept in `config/device_status.json` |
| GET | `/api/devices/status` | | `{devices:[{device_id, name, shell, native_build, bundle_version, os_version, web_version, features, ota_latest, update_pending, last_seen, seconds_ago, active}]}` newest first. Quick look: `curl -s localhost:8010/api/devices/status \| python3 -m json.tool` (fleet MCP: `app_devices`) |
| POST | `/api/admin/drain` | `?timeout=30` (localhost only) | refuse sends, wait for in-flight turns, send `{"type":"restarting"}`; `{waited_s, still_busy}` |
| POST | `/api/admin/undrain` | (localhost only) | `{draining:false}` |
| GET | `/api/sessions` | | `[{session_id, name, cwd, live, owner:"bridge"\|"terminal"\|null, mode:"sdk"\|"relay"\|null, pane, status, summary, voice, speed, attachable, reason, attached, last_active, pid, kind}]` live first; same cwd and name collapsed to the newest |
| POST | `/api/sessions` | `{cwd?, name?, allow_any_cwd?}` | 201 roster row; cwd defaults to `scratch/<name>`; nothing is sent until the first `send` |
| POST | `/api/personas` | `{name, machine?, cwd, model?, prompt?, permissions: ask or bypass}` | Paired device only. Creates a fleet agent with `fleet.py create` on this Mac or over ssh; 201 `{created, session_id, machine, ...}`; a failed start returns `{detail, screen}` (what its screen showed) |
| GET | `/api/dirs?machine=&path=` | | Paired device only. `{machine, path, parent, dirs, recent}` from `fleet.py dirs` |
| POST | `/api/dirs` | `{machine?, path, name}` | Paired device only. A new folder (`fleet.py mkdir`, inside the home folder) |
| POST | `/api/sessions/{id}/attach` | | `{session_id, attached, cwd}`; 409 `{detail, pid, name}` if a terminal owns it, 409 `{detail, reason, cwd}` for a protected or missing cwd |
| POST | `/api/sessions/{id}/detach` | | `{session_id, detached}` |
| POST | `/api/sessions/{id}/send` | `{text}` | 202 `{turn_id}`; auto-attaches (409 if not attachable) |
| POST | `/api/sessions/{id}/interrupt` | | `{session_id, interrupted}` (false if no turn running) |
| GET | `/api/sessions/{id}/transcript` | `?limit=50` | `[{role:"user"\|"assistant", text, ts}]` oldest first |
| GET/POST | `/api/sessions/{id}/receipts` | POST `{turn_id, heard:[i], unheard:[i], seen?}` | per-turn summaries `{turn_id, sentences, heard, unheard_index, seen, ended, reported, first_unheard}` |
| POST | `/api/sessions/{id}/control` | `{action: compact\|clear\|model\|effort\|permission, value}` | relay sessions only; `model` takes an id from `/api/models` (or a family name, meaning its newest) and is set through the CLI's own /model picker with "this session only", opening "More models" when needed |
| GET | `/api/models` | `?refresh=1` | `{top, more, source:"live"\|"cache"\|"fallback", fetched_at, stale, error}`; each model `{id, label, family, version, context}`; `top` = newest of each family in tier order, `more` = the rest. From `GET /v1/models` with Claude Code's OAuth login (cached 1h in `config/models_cache.json`), else the last good list, else `app/models_fallback.json`. Models the CLI picker turned out not to offer are hidden until a refresh |
| GET/PUT | `/api/sessions/{id}/voice` | `{voice?, speed?}` | `{voice, speed}`; speed clamped 0.5..2.0; stored in `config/voices.json` (`defaults` entry) |
| GET | `/api/voices` | | voice-service voices list `{data:[{id,name}]}` |
| POST | `/api/stt` | multipart `file` | `{text}` |
| POST | `/api/tts` | `{text, voice, speed}` | `audio/mpeg` |
| WS | `/api/sessions/{id}/stream` | | JSON events below |

Voice-service down: `/api/stt`, `/api/tts`, `/api/voices` return 503 with a `detail` message; `/api/health` reports `voice_service:false`.
At startup the bridge warms both models (one TTS + one STT call, retried while the service is down).

WS events (any number of subscribers per session; subscribe before or after attach):

- `{"type":"turn_start","turn_id"}`
- `{"type":"delta","turn_id","text"}` raw top-level text deltas
- `{"type":"sentence","turn_id","index","text"}` speak these, in index order
- `{"type":"tool","turn_id","name"}` tool activity, never spoken
- `{"type":"turn_end","turn_id","text","session_id"}`
- `{"type":"error","message"}`
- `{"type":"detached","reason":"idle"}` the bridge closed the session after the idle timeout

Turns the CLI starts on its own (for example after a background task) get a `turn_id` starting with `auto-`.

Sentence chunker (`app/chunker.py`): splits at `.!?` (plus closing quotes) followed by whitespace, or at a
newline; at 220+ chars without an end it flushes at a clause break (`, ; :` or a spaced dash), hard split at
400; flushes at the end of each text block and at turn end. Skips common abbreviations (e.g., i.e., Dr., vs.)
and single initials. Drops fenced code blocks and strips light markdown (`**`, backticks, `#`, bullets, links).
