# Extensions

An extension adds rules, feeds, routes or page behaviour of your own to Agent Operator without
changing the product. The product loads an extension only when its folder is present, and works
the same with none at all.

## Where they live

The product looks for extensions in these folders, in this order (the first one of a name wins):

1. `extensions/<name>/` in this repository
2. `~/.agentoperator/extensions/<name>/`
3. every folder named in `AO_EXTENSIONS_PATH` (separated by `:`), each holding `<name>/` folders

A folder whose name starts with `.` or `_` is never loaded. `example-*` folders load only with
`AO_EXTENSIONS_EXAMPLES=1`. `AO_EXTENSIONS=off` loads none, which is how the product's own tests
prove that it does not depend on any extension.

An extension that fails to load is skipped and reported (`fleet.py extensions`, the bridge's
`GET /api/extensions`); the product goes on as if it were absent.

## What an extension holds

| File | Loaded by | What it can add |
|---|---|---|
| `fleet_ext.py` with `register(api)` | the fleet (`fleet/extensions.py`) | standard CLAUDE.md blocks (rule packs), amendments to named product texts, extra loop kinds |
| `bridge_ext.py` with `register(api)` | the voice bridge (`voice/bridge/app/extensions.py`) | HTTP routes, list feeds for the list round, settings, said-wrappers |
| `web/index.js` exporting `register(api)` | the page (`voice/web/extensions.js`) | list feed behaviour on the page, labels, settings rows |
| `tests/` | your own test run | tests of the extension (the product's suites never run them) |

## The fleet API

```python
# extensions/<name>/fleet_ext.py
def register(api):
    api.rule_pack("my_block", ensure)          # ensure(folder, ctx) -> {"status": ...} or {}
    api.amend("loops.block", "old words", "new words")
    api.text("weeklyreview.chase_now", "A whole line of your own.")
    api.data("ownerevents.vocab", {"channels": ["email", "chat", "other"], "aliases": {}, "words": {}})
    api.loop_kind("errand", r"^errands?\b", r"^errand\s*:")
```

- `rule_pack(key, ensure)`: a standard block of your own, ensured by `fleet.py standard-rules`
  after the product's blocks and reported under `key`. `ctx` offers `ensure_block(folder, text,
  update=True)`, `remove_block(folder, outline)`, `owner_name()`, `owner_name_known()`,
  `personas()`, `setting(key, env=None)` (fleet config, an environment variable winning when it
  is set) and `has_rule(text, heading)`.
- `amend(key, old, new)`: replaces `old`, found exactly once, in the product text named `key`.
  An amendment whose text is not found is skipped, so test your amendments against the texts
  you expect. The keys are listed in `fleet/extensions.py` `TEXT_KEYS`.
- `text(key, value)`: replaces a named product text as a whole.
- `data(key, value)`: replaces a named piece of product data (a vocabulary, a list) as a whole.
  The keys and their shapes are listed in `fleet/extensions.py` `DATA_KEYS`.
- `loop_kind(kind, words, title, label)`: an extra `Kind:` value for open loops that goes to the
  list round instead of Lightning round, like `Kind: to-do`. `label` (optional) names its group in
  the loops audit (`fleet.py loops audit`); the default is "his <kind> (its own round)".

## The bridge API

```python
# extensions/<name>/bridge_ext.py
def register(api):
    api.name, api.root                         # the extension's name and folder
    L = api.module("listround")                # a bridge module (app/<name>.py) for its own use
    api.router(my_router)                      # a FastAPI APIRouter, included as it is
    api.list_feed("errands", spec)             # a list for the list round (spec below)
    api.setting("myKey", {...})                # a setting (settings.py SCHEMA shape); for a key the
                                               # product has, the given fields update it (a label)
    api.setting_alias("oldKey", "newKey", {"oldValue": "newValue"})
                                               # a value stored under oldKey reads as newKey (values
                                               # mapped); a write to oldKey goes to newKey
    api.wrapper("errand")                      # "[errand <id>] said: <words>" is a said-wrapper
    api.file_alias("list-round.json", "old.json", env="OLD_ENV")
                                               # a product file in the fleet folder: its own env
                                               # variable, else OLD_ENV, else the new file, else old
    W = api.module("wake")                     # wake words: how a transcriber mishears your agents
    W.add_folds([(r"(?:fits|fid)bot", "fitbot")])   # sound folds on the squashed name (once each)
    W.add_alias_seed({"FitBot": ["fit bought"]})    # wake_aliases.example.json's shape, merged
                                               # after it; call these last in register()
```

All or nothing per extension: if `register()` raises, or a registration is invalid, nothing it
registered is kept and the error is listed by `GET /api/extensions`.

A list feed spec (`voice/bridge/app/listround.py` `FEED_SPEC`):
- `kind` (required): one lower-case word: the loop kind of the fleet loops that join this list,
  and `kind` on the feed object the page gets.
- `read` (required): `async (reader, cfg) -> {ok, items, ...}` (or `{ok: False, error, items: []}`);
  `reader.read(machine, path)` reads a file on this Mac or another fleet Mac.
- `answer` (required): `async (request, body, cfg) -> dict | JSONResponse` for every answer that is
  not a fleet loop's; `L.send(request, cfg, text)` sends one fleet message to the list's agent and
  `L.refuse(why, body)` refuses (409).
- Optional: `defaults` (`{machine, agent, ...}`, overridden per Mac by `list-round.json`), `label`
  (the fleet message label), `after_read(feed)`, `context_of(item)`, `loop_fields`, `batch`.

Routes: `GET /api/listround` gives `{on, mode, feeds: [names], <name>: feed | null}` (each feed
with its `kind`, `agent` and `machine`); `POST /api/listround/answer` takes `{feed, id, hash?,
decision, arg?, heard?, voice?, at?, text?}`. The setting `listRound` is `off`, one feed's name, or
`all` (the default). The product ships one feed, `todos`. `GET /api/extensions` gives `{loaded,
errors, web}`; the bridge serves `/x/<name>/<path>` from the extension's `web/` folder only (from
the copy `voice/scripts/deploy.sh` stages beside the released page, once a deploy has run), and the
page's version hash includes those files, so a change reloads the phone's page.

## The page API

```js
// extensions/<name>/web/index.js
export function register(api) {
  api.listFeed("errands", {
    tag: "errand",                       // its said-wrapper, presented kind and bolt kind
    section: "Errands", color: "#33aa66",
    answer: (raw, { item }) => null,     // his words as one decision, or null
    decide: (d, ctx) => false,           // act on a decision (ctx.post, ctx.say, ctx.arm, ...)
  });
  api.prefAlias("oldKey", "newKey");     // a page pref stored under oldKey reads as newKey
  api.wrapper("errand");                 // "[errand <id>] said:" without a feed of its own
}
```

The page imports every module listed by `GET /api/extensions` at start; the list round waits for
them (5 s at most) before it first runs, and boot never waits. Every hook, with its signature and
when it is called, is documented at the top of `voice/web/extensions.js`.

## Testing

Run the product's suites with `AO_EXTENSIONS=off` to prove that nothing in the product needs your
extension, and your extension's own `tests/` with it present.
