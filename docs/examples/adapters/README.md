# Source adapter manifests

Drop a `.yaml` (or `.json`) file into `~/.superorchestrator/adapters/` and the backend starts that integration on boot. No code. Remove the file to remove the integration. This folder holds copy-pasteable reference manifests; they are NOT active config (active config lives in your home dir).

See [`../../roadmaps/event-driven-agents.md`](../../roadmaps/event-driven-agents.md) for the architecture.

## How an event flows

A manifest tells a generic **engine** how to notice a change and emit a normalized event `{persona, type, payload, delivery}` onto the bus. A per-persona worker delivers each event as a turn on that persona's live session.

## Secrets

Never put a key in a manifest. Reference it by name:

- env: `SUPERORCHESTRATOR_SECRET_<NAME>` (uppercased), or
- file: `~/.superorchestrator/secrets.json` as `{ "name": "value" }`

`auth: { bearer: todoist_token }` resolves the secret named `todoist_token`.

## Poller engine fields

| field | meaning |
|---|---|
| `engine` | `poller` |
| `name` | source id (defaults to the filename stem); also the dedupe/state key |
| `persona` | routing key (resolves to a session) |
| `url`, `method` | the request (`GET` default) |
| `auth` | `{ bearer: <secret-name> }` or `{ header: { name, secret } }` |
| `interval_seconds` | poll cadence |
| `params` / `body` | request params/body; `{{cursor}}` substitutes the delta cursor |
| `cursor` | `{ response_path: <path to new token>, initial: <first value> }` |
| `items_path` | dotted path to the list of items in the response |
| `dedupe` | per-item dotted path to a stable id; seen ids are skipped |
| `emit_on_first_sync` | default `false` — the first poll PRIMES (marks existing items seen) without firing, so boot doesn't replay history |
| `emit.type` | the event `type` |
| `emit.delivery` | `silent` \| `notify` \| `prompt` |
| `emit.text` | template for the injected text; `{{ field.path }}` reads each item |

Templates: `{{ field.path }}` does a dotted lookup into the item (`a.b.0.c`); missing paths render empty.

## Scheduler engine fields

Fires on a clock time or a fixed interval, runs a source (a local command or an HTTP fetch), shapes it, and emits. Stateless: missed fires across a restart are not backfilled.

| field | meaning |
|---|---|
| `engine` | `scheduler` |
| `name`, `persona` | as above |
| `schedule` | `{ at: "07:30" }` (or a list of times), or `{ every_seconds: 900 }` |
| `source.command` | a shell command; its stdout is parsed as JSON (else wrapped `{stdout}`) |
| `source.fetch` | `{ method, url, auth, params, body }` instead of a command |
| `items_path` | optional; if the source returns a list, fan out one event per item |
| `emit.type` / `emit.delivery` / `emit.text` | same as the poller |

## Watcher engine fields

Emits when something LOCAL changes. First observation primes (no replay of existing state).

| field | meaning |
|---|---|
| `engine` | `watcher` |
| `name`, `persona` | as above |
| `watch.interval_seconds` | how often to check (default 5) |
| `watch.path` | a file to watch; emit when its mtime changes (contents parsed as JSON, else `{text}`) |
| `watch.command` | a "list current state" command; parse JSON, dedupe by `dedupe`, emit only new items (e.g. Apple Reminders via osascript/JXA) |
| `items_path`, `dedupe` | as the poller (for list-producing sources) |
| `emit.*` | same as the poller |

## Delivery modes

`emit.delivery` is one of:

- `silent` — no turn fires; the text is folded into the persona's next real turn as context (the agent just "knows" it). Best for low-stakes signals (a todo checked).
- `notify` — fires a turn now; on desktop the turn-end already shows unread + plays the session's sound (phone/watch push is a later phase).
- `prompt` — fires a turn now.
