"""Model discovery for the per-session picker: parsing, grouping, cache, fallback, and
driving the CLI's /model picker into "More models"."""

import asyncio
import json

import pytest

from app import models as M
from app.models import ModelCatalog, group, label_for, normalize, parse_model_id
from app.relay import RelaySession, parse_model_picker

# What GET /v1/models returned on redmac, 2026-11-10 (trimmed fields).
LIVE = [
    {"id": "claude-fable-5-2", "display_name": "Claude Fable 5.2", "created_at": "2026-11-09T18:30:00Z", "max_input_tokens": 1000000},
    {"id": "claude-haiku-5-5", "display_name": "Claude Haiku 5.5", "created_at": "2026-10-07T18:00:00Z", "max_input_tokens": 1000000},
    {"id": "claude-sonnet-5-5", "display_name": "Claude Sonnet 5.5", "created_at": "2026-09-28T00:00:00Z", "max_input_tokens": 1000000},
    {"id": "claude-opus-5-5", "display_name": "Claude Opus 5.5", "created_at": "2026-09-21T16:24:00Z", "max_input_tokens": 1000000},
    {"id": "claude-fable-5-1", "display_name": "Claude Fable 5.1", "created_at": "2026-08-28T00:00:00Z"},
    {"id": "claude-opus-5", "display_name": "Claude Opus 5", "created_at": "2026-07-24T00:00:00Z"},
    {"id": "claude-sonnet-5", "display_name": "Claude Sonnet 5", "created_at": "2026-06-29T00:00:00Z"},
    {"id": "claude-fable-5", "display_name": "Claude Fable 5", "created_at": "2026-06-07T00:00:00Z"},
    {"id": "claude-opus-4-8", "display_name": "Claude Opus 4.8", "created_at": "2026-05-28T00:00:00Z"},
    {"id": "claude-opus-4-5-20251101", "display_name": "Claude Opus 4.5", "created_at": "2025-11-24T00:00:00Z"},
    {"id": "claude-haiku-4-5-20251001", "display_name": "Claude Haiku 4.5", "created_at": "2025-10-15T00:00:00Z"},
]


# ---------------------------------------------------------------- parsing and grouping
def test_parse_model_id():
    assert parse_model_id("claude-fable-5-2") == {"family": "fable", "version": (5, 2), "base": "claude-fable-5-2"}
    assert parse_model_id("claude-opus-5")["version"] == (5,)
    assert parse_model_id("claude-haiku-4-5-20251001")["version"] == (4, 5)
    assert parse_model_id("claude-opus-4-8[1m]") == {"family": "opus", "version": (4, 8), "base": "claude-opus-4-8"}
    assert parse_model_id("claude-3-5-sonnet-20241022")["family"] == "sonnet"
    assert parse_model_id("claude-mythos-6")["family"] == "mythos"
    for bad in ("", None, "gpt-4o", "claude-fable", "claude-fable-x1"):
        assert parse_model_id(bad) is None, bad


def test_label_matches_cli_picker():
    assert label_for("claude-fable-5-2", "Claude Fable 5.2") == "Fable 5.2"
    assert label_for("claude-opus-5") == "Opus 5"
    assert label_for("claude-haiku-4-5-20251001") == "Haiku 4.5"


def test_group_newest_per_family_in_tier_order():
    g = group(normalize(LIVE))
    assert [m["label"] for m in g["top"]] == ["Fable 5.2", "Opus 5.5", "Sonnet 5.5", "Haiku 5.5"]
    more = [m["label"] for m in g["more"]]
    assert more == ["Fable 5.1", "Fable 5", "Opus 5", "Opus 4.8", "Opus 4.5", "Sonnet 5", "Haiku 4.5"]


def test_unknown_family_gets_its_own_top_row():
    rows = LIVE + [{"id": "claude-quill-1", "display_name": "Claude Quill 1", "created_at": "2026-11-10T00:00:00Z"},
                   {"id": "claude-mythos-5-2", "display_name": "Claude Mythos 5.2", "created_at": "2026-11-01T00:00:00Z"}]
    top = [m["label"] for m in group(normalize(rows))["top"]]
    assert top == ["Mythos 5.2", "Fable 5.2", "Opus 5.5", "Sonnet 5.5", "Haiku 5.5", "Quill 1"]


def test_normalize_drops_junk_and_duplicates():
    rows = [{"id": "claude-opus-4-8"}, {"id": "claude-opus-4-8[1m]"}, {"id": None}, "x", {"id": "embed-v3"}]
    assert [m["id"] for m in normalize(rows)] == ["claude-opus-4-8"]


# ---------------------------------------------------------------- cache and fallback
class Clock:
    def __init__(self):
        self.t = 1_000_000.0

    def __call__(self):
        return self.t


def test_live_then_cached_within_ttl(tmp_path):
    calls = []
    clock = Clock()
    cat = ModelCatalog(tmp_path / "c.json", fetcher=lambda: calls.append(1) or LIVE, clock=clock)
    s = cat.get()
    assert s["source"] == "live" and not s["stale"] and len(calls) == 1
    clock.t += 600
    cat.get()
    assert len(calls) == 1  # still fresh
    clock.t += M.TTL
    cat.get()
    assert len(calls) == 2  # stale: refetched
    cat.get(refresh=True)
    assert len(calls) == 3  # manual refresh always fetches


def test_failure_keeps_last_good_list(tmp_path):
    clock = Clock()
    state = {"fail": False}

    def fetch():
        if state["fail"]:
            raise RuntimeError("HTTP 401")
        return LIVE
    cat = ModelCatalog(tmp_path / "c.json", fetcher=fetch, clock=clock)
    cat.get()
    state["fail"] = True
    clock.t += M.TTL + 1
    s = cat.get()
    assert s["top"][0]["label"] == "Fable 5.2" and s["stale"] and s["error"] == "HTTP 401"
    # a fresh process (bridge restart) reads the last good list from disk
    cat2 = ModelCatalog(tmp_path / "c.json", fetcher=fetch, clock=clock)
    s2 = cat2.get()
    assert s2["source"] == "cache" and s2["top"][0]["label"] == "Fable 5.2"


def test_failed_fetch_is_not_retried_every_call(tmp_path):
    calls = []

    def fetch():
        calls.append(1)
        raise RuntimeError("down")
    clock = Clock()
    cat = ModelCatalog(tmp_path / "c.json", fetcher=fetch, clock=clock)
    cat.get()
    cat.get()
    assert len(calls) == 1
    clock.t += M.FAIL_RETRY
    cat.get()
    assert len(calls) == 2


def test_static_fallback_when_nothing_else(tmp_path):
    cat = ModelCatalog(tmp_path / "none.json", fetcher=lambda: [], clock=Clock())
    s = cat.get()
    assert s["source"] == "fallback" and s["top"] and s["fetched_at"] is None
    assert {m["family"] for m in s["top"]} >= {"fable", "opus", "sonnet", "haiku"}


def test_shipped_fallback_file_parses():
    data = json.loads(M.FALLBACK_FILE.read_text())
    ms = normalize(data["models"])
    assert len(ms) == len(data["models"]) >= 4


def test_resolve_by_id_label_family_and_suffix(tmp_path):
    cat = ModelCatalog(tmp_path / "c.json", fetcher=lambda: LIVE, clock=Clock())
    cat.get()
    assert cat.resolve("claude-fable-5-1")["label"] == "Fable 5.1"
    assert cat.resolve("claude-opus-4-8[1m]")["label"] == "Opus 4.8"
    assert cat.resolve("Opus 5")["id"] == "claude-opus-5"
    assert cat.resolve("fable")["id"] == "claude-fable-5-2"  # older clients send a family
    assert cat.resolve("claude-haiku-4-5")["label"] == "Haiku 4.5"
    assert cat.resolve("gpt-4") is None and cat.resolve("") is None


NOV7 = 1794119182442  # ms: when FitBot's old claude process started (claude agents --json)
NOW = 1794338944491   # ms: a process started today, after Fable 5.2 was released


def _flat(snap):
    return {m["label"]: m for m in snap["top"] + snap["more"]}


def test_lacking_model_is_per_session_and_per_process(tmp_path):
    """One session's picker lacking a model never hides it for the others, and a restart
    (new pid) clears it. A manual refresh retries."""
    cat = ModelCatalog(tmp_path / "c.json", fetcher=lambda: LIVE, clock=Clock())
    cat.get()
    cat.mark_lacking("A", 111, "Opus 4.5")
    a = _flat(cat.get(session="A", proc={"pid": 111, "started_at": NOW}))
    assert a["Opus 4.5"]["unavailable"]["code"] == "absent"
    assert "unavailable" not in a["Opus 5"]
    assert "unavailable" not in _flat(cat.get(session="B", proc={"pid": 222, "started_at": NOW}))["Opus 4.5"]
    assert all("unavailable" not in m for m in _flat(cat.get()).values())  # no session: plain list
    assert "unavailable" not in _flat(cat.get(session="A", proc={"pid": 999, "started_at": NOW}))["Opus 4.5"]
    assert ModelCatalog(tmp_path / "c.json", fetcher=lambda: LIVE).lacks["A"]["labels"] == ["Opus 4.5"]  # persisted
    cat.get(refresh=True)
    assert cat.lacks == {}


def test_old_global_missing_list_is_dropped(tmp_path):
    """The deployed bridge wrote {"missing": ["Fable 5.2"]} after FitBot's failure, which
    hid Fable 5.2 from every session. Loading that file must not hide anything."""
    (tmp_path / "c.json").write_text(json.dumps({"fetched_at": 1.0, "models": LIVE, "missing": ["Fable 5.2"]}))
    cat = ModelCatalog(tmp_path / "c.json", fetcher=lambda: LIVE, clock=Clock())
    assert cat.snapshot()["top"][0]["label"] == "Fable 5.2"


def test_process_older_than_the_model_needs_a_restart(tmp_path):
    cat = ModelCatalog(tmp_path / "c.json", fetcher=lambda: LIVE, clock=Clock())
    old = _flat(cat.get(session="H", proc={"pid": 1698, "started_at": NOV7}))
    assert old["Fable 5.2"]["unavailable"] == {"code": "restart", "note": "Restart this session to use it"}
    assert "unavailable" not in old["Fable 5.1"] and "unavailable" not in old["Opus 5.5"]
    fresh = _flat(cat.get(session="H", proc={"pid": 4242, "started_at": NOW}))
    assert "unavailable" not in fresh["Fable 5.2"]
    assert "unavailable" not in _flat(cat.get(session="H", proc=None))["Fable 5.2"]  # unknown: allow


def test_unavailable_sentence():
    assert M.unavailable_sentence("Fable 5.2", {"code": "restart"}) == "This session can't switch to Fable 5.2 until it restarts."
    assert M.unavailable_sentence("Opus 4.5", {"code": "absent"}) == "This session's Claude Code does not offer Opus 4.5."
    assert M.unavailable_sentence("Opus 4.5", None) == "This session's Claude Code does not offer Opus 4.5."


def test_api_models_endpoint(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from app import main
    from app.sessions import SessionManager
    from app.voices import VoiceStore
    monkeypatch.setenv("FLEETVOICE_NO_WARMUP", "1")
    m = SessionManager(VoiceStore(tmp_path / "v.json"), tmp_path / "cfg", scratch_root=tmp_path / "s",
                       sdk_lister=lambda: [])
    m.models.fetcher = lambda: LIVE
    main.app.state.mgr = m
    try:
        with TestClient(main.app) as c:
            body = c.get("/api/models").json()
            assert [x["label"] for x in body["top"]] == ["Fable 5.2", "Opus 5.5", "Sonnet 5.5", "Haiku 5.5"]
            assert body["source"] == "live" and len(body["more"]) == 7
            assert all("unavailable" not in x for x in body["top"] + body["more"])

            async def agents():
                return [{"sessionId": "old", "pid": 1698, "startedAt": NOV7},
                        {"sessionId": "new", "pid": 4242, "startedAt": NOW}]
            m.agents_fetcher = agents
            old = c.get("/api/models?session=old").json()
            assert old["top"][0]["label"] == "Fable 5.2"
            assert old["top"][0]["unavailable"]["code"] == "restart"
            assert "unavailable" not in c.get("/api/models?session=new").json()["top"][0]
            m.models.fetcher = lambda: (_ for _ in ()).throw(RuntimeError("offline"))
            again = c.get("/api/models?refresh=1").json()
            assert again["top"] == body["top"] and again["error"] == "offline"
    finally:
        del main.app.state.mgr


# ---------------------------------------------------------------- driving the CLI picker
RULE = "─" * 60
EMPTY = "\n".join(["hello", "", RULE, "❯ ", RULE, "  status"])


class PickerTmux:
    """A Claude Code pane whose /model picker behaves like CLI 2.1.321: a Default row, one
    row per family, an unnumbered "More models" row that expands inline, wrap-around on
    Down, and a scrolling window once expanded."""

    WINDOW = 9

    def __init__(self, top, more, current):
        self.top, self.more, self.current = top, more, current
        self.open = False
        self.expanded = False
        self.cursor = 0
        self.box = ""
        self.log = []
        self.confirms = []  # every switch leaves its line on screen, newest last

    def rows(self):
        top = ["Default (recommended)"] + self.top
        if self.current not in self.top and self.current in self.more:
            top.append(self.current)  # the CLI lifts an older current model to the top level
        rest = [m for m in self.more if m not in top]
        return top + ["More models"] + (rest if self.expanded else [])

    async def alive(self, pane):
        return True

    async def capture(self, pane):
        if not self.open:
            if self.box:
                return "\n".join(["", RULE, "❯ " + self.box, RULE])
            return "\n".join(["  " + c for c in self.confirms] + [EMPTY])
        rows = self.rows()
        lo = 0
        if len(rows) > self.WINDOW:
            lo = min(max(0, self.cursor - self.WINDOW + 1), len(rows) - self.WINDOW)
        out = ["   Select model", "   Switch between Claude models.", ""]
        n = 0
        for i, r in enumerate(rows):
            if r != "More models":
                n += 1
            if not lo <= i < lo + self.WINDOW:
                continue
            mark = "❯" if i == self.cursor else " "
            arrow = "↑" if (i == lo and lo > 0) else ("↓" if (i == lo + self.WINDOW - 1 and i < len(rows) - 1) else " ")
            if r == "More models":
                out.append(f"   {mark} {'▾' if self.expanded else '▸'}   More models")
            else:
                check = " ✔" if r == self.current else ""
                out.append(f"   {mark}{arrow}{n}.  {r}{check}            blurb")
        out += ["", "   ◐ Medium effort (default) ←/→ to adjust", "",
                "   Enter to set as default · s to use this session only · Esc to cancel"]
        return "\n".join(out)

    async def send_text(self, pane, text):
        self.log.append(("text", text))
        self.box += text

    async def send_key(self, pane, key):
        self.log.append(("key", key))
        if not self.open:
            if key == "Enter" and self.box == "/model":
                self.box, self.open, self.expanded = "", True, False
                self.cursor = self.rows().index(self.current)
            return
        rows = self.rows()
        if key == "Down":
            self.cursor = (self.cursor + 1) % len(rows)
        elif key == "Up":
            self.cursor = (self.cursor - 1) % len(rows)
        elif key == "Enter" and rows[self.cursor] == "More models":
            self.expanded = not self.expanded
        elif key == "s" and rows[self.cursor] not in ("More models", "Default (recommended)"):
            self.current = rows[self.cursor]
            self.open = False
            self.confirms.append(f"Set model to {self.current} for this session only")
        elif key == "Escape":
            self.open = False


TOP = ["Opus 5.5", "Fable 5.2", "Sonnet 5.5", "Haiku 5.5"]
MORE = ["Fable 5.1", "Haiku 4.5", "Sonnet 5", "Opus 5", "Fable 5", "Opus 4.8", "Opus 4.7", "Opus 4.6", "Sonnet 4.6"]


class Mgr:
    def __init__(self, tmp_path):
        self.models = ModelCatalog(tmp_path / "c.json", fetcher=lambda: LIVE + [
            {"id": "claude-opus-4-7"}, {"id": "claude-opus-4-6"}, {"id": "claude-sonnet-4-6"}])
        self.models.get()

    def clock(self):
        return 0.0


def _session(tmp_path, tmux):
    return RelaySession(Mgr(tmp_path), "sid", str(tmp_path), "n", "%9", tmux)


@pytest.mark.parametrize("target,label", [("claude-sonnet-5-5", "Sonnet 5.5"), ("fable", "Fable 5.2")])
async def test_switch_top_level_model(tmp_path, target, label):
    tmux = PickerTmux(TOP, MORE, "Opus 5.5")
    s = _session(tmp_path, tmux)
    assert await s.control("model", target) == label
    assert tmux.current == label and ("key", "s") in tmux.log
    assert not any(k == ("key", "Enter") for k in tmux.log[2:])  # never expanded More models


@pytest.mark.parametrize("target", ["claude-sonnet-4-6", "claude-fable-5-1", "claude-opus-5"])
async def test_switch_into_more_models(tmp_path, target):
    """Rows past the scroll window and two-digit row numbers are reached too."""
    tmux = PickerTmux(TOP, MORE, "Fable 5.2")
    s = _session(tmp_path, tmux)
    want = label_for(target)
    assert await s.control("model", target) == want
    assert tmux.current == want


async def test_switch_from_an_older_model_back_to_top(tmp_path):
    tmux = PickerTmux(TOP, MORE, "Opus 4.7")
    s = _session(tmp_path, tmux)
    assert await s.control("model", "claude-fable-5-2") == "Fable 5.2"


async def test_each_switch_reports_its_own_confirmation(tmp_path):
    """An earlier "Set model to ..." line stays on screen; the reply names the new one."""
    tmux = PickerTmux(TOP, MORE, "Opus 5.5")
    s = _session(tmp_path, tmux)
    for target, label in [("claude-sonnet-4-6", "Sonnet 4.6"), ("claude-fable-5-1", "Fable 5.1"), ("opus", "Opus 5.5")]:
        assert await s.control("model", target) == label
        assert tmux.current == label


async def test_model_the_cli_lacks_is_reported_for_this_session_only(tmp_path):
    tmux = PickerTmux(TOP, MORE, "Fable 5.2")
    s = _session(tmp_path, tmux)
    s.proc = {"pid": 77, "started_at": NOW}
    with pytest.raises(RuntimeError, match=r"^This session's Claude Code does not offer Opus 4\.5\.$"):
        await s.control("model", "claude-opus-4-5-20251101")
    assert tmux.current == "Fable 5.2" and not tmux.open  # Escape closed it, nothing changed
    cat = s.mgr.models
    assert _flat(cat.snapshot("sid", s.proc))["Opus 4.5"]["unavailable"]["code"] == "absent"
    assert "unavailable" not in _flat(cat.snapshot("other", {"pid": 78, "started_at": NOW}))["Opus 4.5"]
    assert "Opus 4.5" in _flat(cat.snapshot())  # still listed for everyone
    # Known now: the next tap is refused without touching the pane.
    tmux.log.clear()
    with pytest.raises(RuntimeError, match="does not offer Opus 4.5"):
        await s.control("model", "claude-opus-4-5-20251101")
    assert tmux.log == []


class OldPickerTmux(PickerTmux):
    """CLI 2.1.319's picker: "More models" is a numbered row that says "Show 9 more" or
    "Hide", opens already expanded when the current model lives there (no lift to the top),
    and is a stop for Up/Down in the middle of the list. `top` is what the process loaded
    at startup: a process from before Fable 5.2 has no row for it."""

    def rows(self):
        top = ["Default (recommended)"] + self.top
        rest = [m for m in self.more if m not in top]
        return top + ["More models"] + (rest if self.expanded else [])

    async def capture(self, pane):
        if not self.open:
            return await super().capture(pane)
        rows = self.rows()
        out = ["   Select model", "   Switch between Claude models.", ""]
        for i, r in enumerate(rows):
            mark = "❯" if i == self.cursor else " "
            if r == "More models":
                tail = "Hide" if self.expanded else f"Show {len(self.more)} more"
                out.append(f"   {mark} {i + 1}.  More models            {tail}")
            else:
                check = " ✔" if r == self.current else ""
                out.append(f"   {mark} {i + 1}.  {r}{check}            blurb")
        out += ["", "   ● High effort ←/→ to adjust", "",
                "   Enter to set as default · s to use this session only · Esc to cancel"]
        return "\n".join(out)

    async def send_key(self, pane, key):
        if not self.open and key == "Enter" and self.box == "/model":
            self.box, self.open = "", True
            self.expanded = self.current in self.more
            self.cursor = self.rows().index(self.current)
            self.log.append(("key", key))
            return
        await super().send_key(pane, key)


OLD_TOP = ["Opus 5.5", "Sonnet 5.5", "Haiku 5.5"]  # loaded Nov 7: no Fable 5.2 row


async def test_old_cli_layout_reaches_a_top_row_across_more_models(tmp_path):
    """2.1.319 with Fable 5.2 listed (a fresh process) and the session on Fable 5.1: the
    cursor starts under the expanded "More models" row. Counting rows used to land on
    Sonnet 5.5; walking and reading lands on Fable 5.2."""
    tmux = OldPickerTmux(["Opus 5.5", "Fable 5.2", "Sonnet 5.5", "Haiku 5.5"], MORE, "Fable 5.1")
    s = _session(tmp_path, tmux)
    s.proc = {"pid": 5, "started_at": NOW}
    assert await s.control("model", "claude-fable-5-2") == "Fable 5.2"
    assert tmux.current == "Fable 5.2"
    assert await s.control("model", "claude-opus-4-8") == "Opus 4.8"  # and into More models


async def test_old_process_without_the_model_says_restart(tmp_path):
    """FitBot on Nov 7's process: its picker has no Fable 5.2 row. With the process start
    known, the bridge refuses before typing anything; the menu shows the row disabled."""
    tmux = OldPickerTmux(OLD_TOP, MORE, "Fable 5.1")
    s = _session(tmp_path, tmux)
    s.proc = {"pid": 1698, "started_at": NOV7}
    with pytest.raises(RuntimeError, match=r"^This session can't switch to Fable 5\.2 until it restarts\.$"):
        await s.control("model", "fable")
    assert tmux.log == [] and tmux.current == "Fable 5.1"


async def test_old_process_unknown_start_walks_then_remembers(tmp_path):
    """Without the start time, the bridge walks the whole picker, finds no row, leaves the
    model unchanged, and remembers it for this process only."""
    tmux = OldPickerTmux(OLD_TOP, MORE, "Fable 5.1")
    s = _session(tmp_path, tmux)
    s.proc = {"pid": 1698}
    with pytest.raises(RuntimeError, match="does not offer Fable 5.2"):
        await s.control("model", "claude-fable-5-2")
    assert tmux.current == "Fable 5.1" and not tmux.open
    assert ("key", "s") not in tmux.log
    cat = s.mgr.models
    assert _flat(cat.snapshot("sid", {"pid": 1698}))["Fable 5.2"]["unavailable"]
    assert "unavailable" not in _flat(cat.snapshot("sid", {"pid": 2001}))["Fable 5.2"]  # restarted


def test_parse_old_cli_more_row():
    shown = parse_model_picker("   Select model\n   ❯ 2.  Opus 5.5 ✔   x\n     6.  More models            Show 9 more\n")
    assert shown["more"] == {"expanded": False, "at": False}
    hidden = parse_model_picker("   Select model\n   ❯ 6.  More models            Hide\n     7.  Fable 5.1   x\n")
    assert hidden["more"] == {"expanded": True, "at": True} and hidden["current"] == "More models"
    assert [l for _, l in hidden["rows"]] == ["Fable 5.1"]


async def test_unknown_model_refused_before_touching_the_pane(tmp_path):
    tmux = PickerTmux(TOP, MORE, "Fable 5.2")
    s = _session(tmp_path, tmux)
    with pytest.raises(RuntimeError, match="unknown model"):
        await s.control("model", "gpt-5")
    assert tmux.log == []


def test_parse_picker_more_row_and_two_digit_rows():
    screen = "\n".join([
        "   Select model",
        "   ↑ 4.  Sonnet 5.5             Most efficient for simpler tasks",
        "     5.  Haiku 5.5              Fastest for quick answers",
        "     ▾   More models",
        "     6.  Fable 5.1              Most capable",
        "   ❯ 13. Opus 4.6               Best for everyday, complex tasks",
        "      … +1 model",
        "   ● High effort (default) ←/→ to adjust"])
    p = parse_model_picker(screen)
    assert [l for _, l in p["rows"]] == ["Sonnet 5.5", "Haiku 5.5", "Fable 5.1", "Opus 4.6"]
    assert p["current"] == "Opus 4.6" and p["more"] == {"expanded": True, "at": False}
    assert p["effort"] == "high"
    collapsed = parse_model_picker("   Select model\n     1.  Opus 5.5   x\n   ❯ ▸   More models\n")
    assert collapsed["current"] == "More models" and collapsed["more"] == {"expanded": False, "at": True}
    assert collapsed["at"] is None


# ---------------------------------------------------------------- a short pane on a loaded Mac
class ShortPaneTmux(PickerTmux):
    """CLI 2.1.322 in a 24-row pane (OperatorLab, 2026-11-12): only three rows fit, the rest
    stand behind "… +3 models" or above a "↑" row. `lag`: a key shows only after that many
    reads of the pane (a Mac with a load average in the hundreds). `deaf`: keys ignored."""

    WINDOW = 3

    def __init__(self, top, more, current, lag=0, deaf=(), ask=False):
        super().__init__(top, more, current)
        self.lag, self.deaf, self.queue, self.lo = lag, set(deaf), [], 0
        self.ask, self.asking = ask, None  # "Switch model?" after "s" (a warm cache)

    async def send_key(self, pane, key):
        if self.asking:  # "❯ 1. Yes, switch to X / 2. No, go back"; Escape goes back too
            self.log.append(("key", key))
            if key in ("1", "Enter"):
                self.current, self.asking, self.open = self.asking, None, False
                self.confirms.append(f"Set model to {self.current} for this session only")
            elif key in ("2", "Escape"):
                self.asking = None
                self.cursor = self.rows().index(self.current)
            return
        if self.open and self.ask and key == "s" and self.rows()[self.cursor] != self.current:
            self.log.append(("key", key))
            self.asking = self.rows()[self.cursor]
            return
        if self.open and key in self.deaf:
            self.log.append(("key", key))
            return
        if self.lag and (self.open or (key == "Enter" and self.box == "/model")):  # it opens late too
            self.log.append(("key", key))
            self.queue.append([self.lag, key])
            return
        await super().send_key(pane, key)

    async def capture(self, pane):
        for q in self.queue:
            q[0] -= 1
        while self.queue and self.queue[0][0] <= 0:
            _, key = self.queue.pop(0)
            await super().send_key(pane, key)
            self.log.pop()  # logged when sent
        if self.asking:
            return "\n".join(["  " + c for c in self.confirms] + [
                "▔" * 60, "   Switch model?", "   Your next response will be slower and use more tokens",
                f"   This conversation is cached for the current model. Switching to {self.asking} means the full history gets re-read.",
                "", f"   ❯ 1. Yes, switch to {self.asking}", "     2. No, go back"])
        if not self.open:
            return await super().capture(pane)
        rows = self.rows()
        self.lo = min(max(self.lo, self.cursor - self.WINDOW + 1), self.cursor)
        out = ["   Select model", "   Switch between Claude models. Your pick becomes the default for new sessions.", ""]
        n = 0
        for i, r in enumerate(rows):
            if r != "More models":
                n += 1
            if not self.lo <= i < self.lo + self.WINDOW:
                continue
            mark = "❯" if i == self.cursor else " "
            arrow = "↑" if i == self.lo and self.lo > 0 else " "
            if r == "More models":
                out.append(f"   {mark}{arrow}{'▾' if self.expanded else '▸'}   More models")
            else:
                check = " ✔" if r == self.current else ""
                out.append(f"   {mark}{arrow}{n}.  {r}{check}            blurb")
        rest = len(rows) - (self.lo + self.WINDOW)
        if rest > 0:
            out.append(f"      … +{rest} model{'s' if rest > 1 else ''}")
        out += ["", "   ◐ Medium effort (default) ←/→ to adjust", "",
                "   Enter to set as default · s to use this session only · Esc to cancel"]
        return "\n".join(out)


def test_parse_short_pane_picker():
    """A real 2.1.322 capture, pane 259 x 24: rows past the third stand behind "… +3 models"."""
    screen = "\n".join([
        "   Select model",
        "   Switch between Claude models. Your pick becomes the default for new sessions.",
        "",
        "     1.  Default (recommended)  Opus 5.5 · Best for everyday, complex tasks",
        "     2.  Opus 5.5               For complex work and everyday tasks",
        "   ❯ 3.  Fable 5.2 ✔            For your toughest challenges",
        "      … +3 models",
        "",
        "   ◐ Medium effort (default) ←/→ to adjust",
        "",
        "   Enter to set as default · s to use this session only · Esc to cancel"])
    p = parse_model_picker(screen)
    assert [l for _, l in p["rows"]] == ["Default (recommended)", "Opus 5.5", "Fable 5.2"]
    assert p["hidden"] == 3 and p["scrolled"] and p["more"] is None and p["current"] == "Fable 5.2"


@pytest.mark.parametrize("current,target,label", [
    ("Haiku 5.5", "claude-opus-5-5", "Opus 5.5"),      # scrolled off above
    ("Opus 5.5", "claude-haiku-5-5", "Haiku 5.5"),     # behind "… +N models" below
    ("Fable 5.2", "claude-opus-4-8", "Opus 4.8")])     # under More models, itself hidden
async def test_short_pane_reaches_rows_off_screen(tmp_path, current, target, label):
    """Before: a row not on screen with no "More models" row in view was taken as missing,
    and the session was marked as lacking that model."""
    tmux = ShortPaneTmux(TOP, MORE, current)
    s = _session(tmp_path, tmux)
    s.proc = {"pid": 5, "started_at": NOW}
    assert await s.control("model", target) == label
    assert tmux.current == label and not tmux.open
    assert "unavailable" not in _flat(s.mgr.models.snapshot("sid", s.proc))[label]


async def test_a_slow_terminal_gets_one_key_at_a_time(tmp_path):
    """Each key shows only after several reads. Keys sent blind ran past the row; now the
    next key waits until the picker shows the last one."""
    tmux = ShortPaneTmux(TOP, MORE, "Fable 5.2", lag=8)
    s = _session(tmp_path, tmux)
    assert await s.control("model", "claude-opus-5-5") == "Opus 5.5"
    assert tmux.current == "Opus 5.5"
    keys = [k for kind, k in tmux.log if kind == "key"]
    assert keys == ["Enter", "Up", "s"], keys


async def test_switch_model_question_is_answered_yes(tmp_path):
    """2:02 PM, OperatorLab: after "s" Claude Code asked "Switch model? ... re-read the full
    history". Nothing answered it; the wait ran out, one Escape went back to the picker, and
    the picker stayed open until the card answered it. Now: Yes, for the model asked for."""
    tmux = ShortPaneTmux(TOP, MORE, "Fable 5.2", ask=True, lag=3)
    s = _session(tmp_path, tmux)
    assert await s.control("model", "claude-opus-5-5") == "Opus 5.5"
    assert tmux.current == "Opus 5.5" and not tmux.open and not tmux.asking
    keys = [k for kind, k in tmux.log if kind == "key"]
    assert keys == ["Enter", "Up", "s", "Enter"], keys


async def test_a_cancelled_switch_question_leaves_nothing_open(tmp_path, monkeypatch):
    """If the switch is not confirmed, Escape goes back to the picker and Escape again closes it."""
    from app import relay as R
    monkeypatch.setattr(R, "PICK_CONFIRM_S", 0.3)
    monkeypatch.setattr(R, "PICK_CLOSE_S", 2.0)
    tmux = ShortPaneTmux(TOP, MORE, "Fable 5.2", ask=True)
    s = _session(tmp_path, tmux)
    real = tmux.send_key

    async def no_yes(pane, key):  # the Yes key is lost
        if tmux.asking and key in ("1", "Enter"):
            tmux.log.append(("key", key))
            return
        await real(pane, key)
    tmux.send_key = no_yes
    with pytest.raises(RuntimeError, match="^could not confirm the change$"):
        await s.control("model", "claude-opus-5-5")
    assert not tmux.open and not tmux.asking and tmux.current == "Fable 5.2"


async def test_an_unconfirmed_switch_closes_the_picker(tmp_path, monkeypatch):
    """"s" not taken: after the wait the picker is closed (and seen closed), and the reason is plain."""
    from app import relay as R
    monkeypatch.setattr(R, "PICK_CONFIRM_S", 0.3)
    tmux = ShortPaneTmux(TOP, MORE, "Fable 5.2", deaf={"s"})
    s = _session(tmp_path, tmux)
    with pytest.raises(RuntimeError, match="^could not confirm the change$"):
        await s.control("model", "claude-opus-5-5")
    assert not tmux.open and tmux.current == "Fable 5.2" and tmux.log[-1] == ("key", "Escape")


async def test_a_picker_that_will_not_close_is_reported(tmp_path, monkeypatch):
    """The 2:02 PM case: the picker stayed up and ate his next message. Now it is said."""
    from app import relay as R
    monkeypatch.setattr(R, "PICK_CONFIRM_S", 0.3)
    monkeypatch.setattr(R, "PICK_CLOSE_S", 0.3)
    tmux = ShortPaneTmux(TOP, MORE, "Fable 5.2", deaf={"s", "Escape"})
    s = _session(tmp_path, tmux)
    with pytest.raises(RuntimeError, match="still open in its terminal"):
        await s.control("model", "claude-opus-5-5")
    assert tmux.open


async def test_a_switch_to_the_wrong_row_is_not_reported_as_done(tmp_path):
    """The confirmation must name the model asked for."""
    tmux = PickerTmux(TOP, MORE, "Opus 5.5")
    s = _session(tmp_path, tmux)
    real = tmux.send_key

    async def slip(pane, key):  # "s" lands one row further down
        if key == "s" and tmux.open:
            tmux.cursor += 1
        await real(pane, key)
    tmux.send_key = slip
    with pytest.raises(RuntimeError, match=r"switched to Haiku 5\.5, not Sonnet 5\.5"):
        await s.control("model", "claude-sonnet-5-5")
