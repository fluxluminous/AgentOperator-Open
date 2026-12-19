"""macOS system dialogs waiting on a Mac, as cards in the app (F-091), answered from the phone
by the owner's own tap (stage 2, Dec 9 2026).

The design he approved:
a stalled tool call makes the fleet look at that Mac's screen; a system dialog found there is a
card on his phone with its text and its buttons; HIS tap on a button is what makes Fleet Helper
press it; no agent ever answers a dialog on its own.

The fleet (fleet/fleet.py _mac_dialog_look, fleet/macdialogs.py) looks only when something
stalls or an agent asks, never on a timer, and posts each look to
POST /api/macdialogs/report {machine, mode: "look", dialogs, cause} as the Mac's whole list:
  - a dialog new in a Mac's list: broadcast {"type": "mac_dialog", ...} to every page, and a
    silent phone alert (phonealerts.AlertFeed.add) that raises that card; the answer lists the
    new ids, so the fleet asks a running agent to describe each one;
  - a dialog gone from the list (answered at the Mac): {"type": "mac_dialog_resolved"};
  - a card nobody has looked at again for MAX_AGE_S: it goes (nothing is known any more).
A report without mode "look" is a stage 1 watcher on old code: it is answered "off", so an old
watcher never starts scanning every 5 s.

Description (the owner, Dec 9)
POST /api/macdialogs/{id}/describe {meaning, why, by} from the fleet tool
dialog_describe fills it in later; the card never waits for it ({"type": "mac_dialog_update"}).

Press: POST /api/macdialogs/{id}/press {button} from a paired device only, the owner's tap on
that card. The bridge runs `fleet.py mac-dialogs press` (on that Mac over ssh when needed),
which looks again, presses exactly that button through Fleet Helper and looks once more. Pressed
and gone: the card is resolved. Not pressed: the card comes back show-only with the plain reason
("Answer this one at the Mac."). One press per card; password dialogs are never pressable. No
other route presses anything.

Settings: macDialogCards (show the cards, on by default since Dec 9) and macDialogPress (the
answer buttons on the card, on by default). Logged in config/macdialogs.jsonl: which Mac, which
program, the kind, the description and every press (device, button, result); never the
dialog's own words.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import sys
import time
from pathlib import Path
from typing import Awaitable, Callable

from fastapi import APIRouter, Request
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field

log = logging.getLogger("fleetvoice.macdialogs")

SETTING = "macDialogCards"
PRESS_SETTING = "macDialogPress"
MAX_AGE_S = 4 * 3600   # a card not seen again by any look this long: it goes
MAX_PER_MAC = 12
ALERT_PRIORITY = 2     # a silent pop-up (phonealerts.py); held in quiet hours like any priority 2
PRESS_TIMEOUT_S = 120  # fleet.py mac-dialogs press, ssh included
FLEET_PY = Path(__file__).resolve().parents[3] / "fleet" / "fleet.py"

# The press's answer states that leave the card show-only (it stays, without buttons).
KEEP_STATES = ("changed", "show_only", "busy", "failed", "not_taken")


def card_id(machine: str, fp: str) -> str:
    """Hex, so a phone alert can name the card (phonealerts APPROVAL_ID). fleet/macdialogs.py
    card_id is the same."""
    return hashlib.sha256(f"{machine}|{fp}".encode()).hexdigest()[:20]


def _clip(v, n: int) -> str:
    return " ".join(str(v or "").split())[:n]


def clean_card(card) -> dict:
    """The card's words as the fleet wrote them from the cards file, size-capped."""
    c = card if isinstance(card, dict) else {}
    secs = []
    for s in (c.get("sections") or [])[:6]:
        if isinstance(s, dict) and s.get("text"):
            secs.append({"label": _clip(s.get("label"), 40), "text": _clip(s.get("text"), 400)})
    return {k: _clip(c.get(k), 300) for k in ("badge", "title", "at_mac", "say", "words_label", "buttons_label",
                                              "press_hint", "seen_while", "meaning_label", "why_label")} | {
        "sections": secs}


def clean_cause(cause) -> dict:
    """The stalled call a dialog was seen under (fleet/macdialogs.py cause_of): facts only."""
    c = cause if isinstance(cause, dict) else {}
    out = {k: _clip(c.get(k), n) for k, n in (("session_id", 64), ("agent", 40), ("machine", 40),
                                               ("tool", 40), ("summary", 120))}
    try:
        out["since"] = float(c.get("since") or 0)
    except (TypeError, ValueError):
        out["since"] = 0.0
    return out


def seen_while(card: dict, cause: dict) -> str:
    """"Seen while Sketch2CNC was waiting on publish_file: diagram.png." or ""."""
    tpl = str(card.get("seen_while") or "")
    if not tpl or not cause.get("tool"):
        return ""
    return tpl.replace("{agent}", cause.get("agent") or "an agent").replace(
        "{summary}", cause.get("summary") or cause.get("tool"))


async def run_press(machine: str, fp: str, button: str, by: dict) -> dict:
    """fleet.py mac-dialogs press on this Mac (it goes to `machine` over ssh itself); its JSON
    answer. Tests replace this name; the real one never runs in a test."""
    from . import procs
    by = dict(by or {})
    sid = str(by.pop("session", "") or "")
    args = [sys.executable, str(FLEET_PY), "mac-dialogs", "press", "--machine", machine, "--fp", fp,
            "--button", button, "--by-json", json.dumps(by)] + (["--for-session", sid] if sid else [])
    p = await asyncio.create_subprocess_exec(*args, stdin=asyncio.subprocess.DEVNULL,
                                             stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    try:
        raw, _ = await procs.communicate(p, PRESS_TIMEOUT_S)
    except asyncio.TimeoutError:
        return {"ok": False, "state": "failed", "say": "The press took too long. Answer this one at the Mac."}
    for line in reversed((raw or b"").decode(errors="replace").strip().splitlines()):
        try:
            d = json.loads(line)
        except ValueError:
            continue
        if isinstance(d, dict):
            return d
    return {"ok": False, "state": "failed", "say": "The press did not go through. Answer this one at the Mac."}


class MacDialogBook:
    def __init__(self, broadcast: Callable[[dict], object] | None = None,
                 alert: Callable[[dict], object] | None = None,
                 enabled: Callable[[], bool] = lambda: False,
                 clock: Callable[[], float] = time.time,
                 press_enabled: Callable[[], bool] = lambda: False,
                 presser: Callable[[str, str, str, dict], Awaitable[dict]] | None = None,
                 journal: Path | None = None):
        self.broadcast = broadcast or (lambda ev: None)
        self.alert = alert or (lambda row: None)
        self.enabled = enabled
        self.press_enabled = press_enabled
        self.presser = presser or (lambda *a: run_press(*a))
        self.clock = clock
        self.journal = journal
        self.records: dict[str, dict] = {}   # id -> record

    def _emit(self, ev: dict) -> None:
        try:
            self.broadcast(ev)
        except Exception:  # noqa: BLE001
            log.exception("mac dialog broadcast failed")

    def _note(self, row: dict) -> None:
        """One line in config/macdialogs.jsonl (never the dialog's own words)."""
        if not self.journal:
            return
        try:
            self.journal.parent.mkdir(parents=True, exist_ok=True)
            with self.journal.open("a") as f:
                f.write(json.dumps({"ts": round(self.clock(), 3), **row}) + "\n")
        except OSError:
            pass

    def public(self, r: dict) -> dict:
        out = {k: r[k] for k in ("id", "kind", "machine", "owner", "app", "card", "words", "buttons",
                                 "password_field", "created", "cause", "seen_while", "description", "press_failed")}
        out["pressable"] = bool(r["pressable"] and self.press_enabled() and not r.get("press_failed"))
        return out

    def _drop(self, rid: str, why: str) -> None:
        r = self.records.pop(rid, None)
        if r:
            log.info("mac dialog %s on %s %s: %s from %s", rid, r["machine"], why, r["kind"], r["app"])
            self._note({"event": "gone", "id": rid, "machine": r["machine"], "why": why})
            self._emit({"type": "mac_dialog_resolved", "id": rid, "machine": r["machine"], "why": why})

    def sweep(self) -> None:
        now = self.clock()
        for rid in [i for i, r in self.records.items() if now - r["seen"] > MAX_AGE_S]:
            self._drop(rid, "stale")

    def clear(self, why: str = "off") -> None:
        for rid in list(self.records):
            self._drop(rid, why)

    def report(self, machine: str, dialogs: list, scanned: bool = True, mode: str = "", cause=None) -> dict:
        self.sweep()
        if mode != "look":  # a stage 1 watcher on old code: keep it idle
            return {"enabled": False, "have": 0}
        if not self.enabled():
            if self.records:
                self.clear("off")
            return {"enabled": False, "have": 0, "new": []}
        mine = lambda: sum(1 for r in self.records.values() if r["machine"] == machine)  # noqa: E731
        if not scanned:
            return {"enabled": True, "have": mine(), "new": []}
        cz = clean_cause(cause)
        now_ids = {}
        for d in dialogs[:MAX_PER_MAC]:
            if not isinstance(d, dict) or not d.get("fp"):
                continue
            now_ids[card_id(machine, str(d["fp"]))] = d
        for rid in [i for i, r in self.records.items() if r["machine"] == machine and i not in now_ids]:
            self._drop(rid, "gone")
        new = []
        for rid, d in now_ids.items():
            if rid in self.records:
                r = self.records[rid]
                r["seen"] = self.clock()
                if cz.get("tool") and not r["cause"].get("tool"):  # a cause learned later: the card says it
                    r["cause"] = cz
                    r["seen_while"] = seen_while(r["card"], cz)
                    self._emit({"type": "mac_dialog_update", **self.public(r)})
                continue
            card = clean_card(d.get("card"))
            r = {"id": rid, "machine": _clip(machine, 64), "kind": _clip(d.get("kind"), 40),
                 "owner": _clip(d.get("owner"), 60), "app": _clip(d.get("app"), 60), "card": card,
                 "words": [_clip(t, 600) for t in (d.get("words") or [])[:12]],
                 "buttons": [_clip(b, 60) for b in (d.get("buttons") or [])[:8]],
                 "password_field": bool(d.get("password_field")), "created": self.clock(), "seen": self.clock(),
                 "fp": _clip(d.get("fp"), 64), "cause": cz, "seen_while": seen_while(card, cz),
                 "description": None, "press_failed": "", "pressing": False,
                 "pressable": bool(d.get("pressable")) and not d.get("password_field")}
            self.records[rid] = r
            new.append(rid)
            log.info("mac dialog %s on %s: %s from %s", rid, r["machine"], r["kind"], r["app"])
            self._note({"event": "seen", "id": rid, "machine": r["machine"], "owner": r["owner"], "app": r["app"],
                        "kind": r["kind"], "pressable": r["pressable"],
                        "cause": {k: cz[k] for k in ("agent", "tool", "summary") if cz.get(k)}})
            self._emit({"type": "mac_dialog", **self.public(r)})
            try:
                self.alert({"ts": self.clock(), "priority": ALERT_PRIORITY, "id": f"macdialog-{rid}",
                            "message": r["card"].get("title") or r["card"].get("say") or "A dialog is waiting on a Mac.",
                            "from": r["machine"], "approval": rid})
            except Exception:  # noqa: BLE001
                log.exception("mac dialog alert failed")
        return {"enabled": True, "have": mine(), "new": new}

    def describe(self, rid: str, meaning: str, why: str, by: str) -> dict:
        """An agent's plain words for one card (dialog_describe). The latest one stands."""
        r = self.records.get(rid)
        if not r:
            return {"ok": False, "error": "no such dialog card (it may already be answered)"}
        meaning, why = _clip(meaning, 600), _clip(why, 300)
        if not meaning:
            return {"ok": False, "error": "meaning is empty"}
        r["description"] = {"meaning": meaning, "why": why, "by": _clip(by, 40), "at": self.clock()}
        self._note({"event": "described", "id": rid, "machine": r["machine"], **r["description"]})
        self._emit({"type": "mac_dialog_update", **self.public(r)})
        return {"ok": True, "id": rid}

    async def press(self, rid: str, button: str, device: dict) -> dict:
        """The owner's tap on a card's button, from a paired device. Returns {ok, state, say?}."""
        r = self.records.get(rid)
        if not r or not self.enabled():
            return {"ok": False, "state": "gone", "say": "This dialog is no longer on the Mac."}
        if not self.press_enabled():
            return {"ok": False, "state": "off", "say": "Answer this one at the Mac."}
        if button not in r["buttons"]:
            return {"ok": False, "state": "changed", "say": "The dialog changed. Answer this one at the Mac."}
        if not r["pressable"] or r.get("press_failed"):
            return {"ok": False, "state": "show_only", "say": r.get("press_failed") or "Answer this one at the Mac."}
        if r["pressing"]:
            return {"ok": False, "state": "pressing", "say": "Already pressing it."}
        r["pressing"] = True
        dev = {"id": _clip(device.get("id"), 64), "name": _clip(device.get("name"), 40)}
        log.info("mac dialog %s on %s: %s tapped by %s", rid, r["machine"], button, dev["name"] or dev["id"])
        try:
            # session: the agent whose work raised it (its stalled call, or its mac_dialogs look);
            # the fleet tells it what his tap did, so a step that timed out runs again by itself
            by = {"device": dev["name"], "id": dev["id"]}
            if (r.get("cause") or {}).get("session_id"):
                by["session"] = r["cause"]["session_id"]
            res = await self.presser(r["machine"], r["fp"], button, by)
        except Exception as e:  # noqa: BLE001
            res = {"ok": False, "state": "failed", "say": "The press did not go through. Answer this one at the Mac.",
                   "why": str(e)[:160]}
        finally:
            r["pressing"] = False
        res = res if isinstance(res, dict) else {"ok": False, "state": "failed"}
        state = str(res.get("state") or ("pressed" if res.get("ok") else "failed"))
        self._note({"event": "press", "id": rid, "machine": r["machine"], "owner": r["owner"], "kind": r["kind"],
                    "button": button, "device": dev, "state": state, "why": _clip(res.get("why"), 160),
                    "verified": _clip(res.get("verified"), 20), "told": _clip(res.get("told"), 40)})
        if state in ("pressed", "gone"):
            self._drop(rid, "pressed" if state == "pressed" else "gone")
            return {"ok": state == "pressed", "state": state, **({"say": res["say"]} if res.get("say") else {})}
        say = _clip(res.get("say"), 200) or "Answer this one at the Mac."
        if rid in self.records:
            r["press_failed"] = say
            self._emit({"type": "mac_dialog_update", **self.public(r)})
        return {"ok": False, "state": state if state in KEEP_STATES else "failed", "say": say}

    def pending(self) -> list[dict]:
        self.sweep()
        if not self.enabled():
            return []
        return [self.public(r) for r in sorted(self.records.values(), key=lambda r: r["created"])]


def _setting(config_dir, key: str, default: bool) -> bool:
    try:
        from .settings import SettingsStore
        v = SettingsStore(Path(config_dir) / "settings.json").value(key)
        return default if v is None else v is True
    except Exception:  # noqa: BLE001 - no settings: the default
        return default


def setting_on(config_dir) -> bool:
    return _setting(config_dir, SETTING, True)


def wire(app) -> None:
    feed = lambda: getattr(app.state, "phone_alerts", None)  # noqa: E731
    cfg = lambda: app.state.mgr.config_dir  # noqa: E731
    app.state.macdialogs = MacDialogBook(
        broadcast=lambda ev: app.state.mgr.broadcast_all(ev),
        alert=lambda row: feed().add(row) if feed() is not None else None,
        enabled=lambda: setting_on(cfg()),
        press_enabled=lambda: _setting(cfg(), PRESS_SETTING, True),
        journal=Path(cfg()) / "macdialogs.jsonl")


router = APIRouter()


def _book(request: Request) -> MacDialogBook | None:
    return getattr(request.app.state, "macdialogs", None)


class ReportReq(BaseModel):
    machine: str = Field(min_length=1, max_length=64)
    scanned: bool = True
    mode: str = Field(default="", max_length=16)
    dialogs: list = Field(default_factory=list, max_length=40)
    cause: dict = Field(default_factory=dict)


@router.post("/api/macdialogs/report")
async def macdialogs_report(req: ReportReq, request: Request):
    """A look at a Mac's screen: the system dialogs on it now (the whole list each time)."""
    book = _book(request)
    if book is None:
        return {"enabled": False, "have": 0}
    return book.report(req.machine, req.dialogs, req.scanned, req.mode, req.cause)


@router.get("/api/macdialogs")
async def macdialogs_list(request: Request):
    """Dialogs waiting on the Macs (empty while macDialogCards is off)."""
    book = _book(request)
    return JSONResponse({"dialogs": book.pending() if book else []}, headers={"Cache-Control": "no-store"})


class DescribeReq(BaseModel):
    meaning: str = Field(default="", max_length=2000)
    why: str = Field(default="", max_length=1000)
    by: str = Field(default="", max_length=80)


@router.post("/api/macdialogs/{rid}/describe")
async def macdialogs_describe(rid: str, req: DescribeReq, request: Request):
    """An agent's plain words for a card (the fleet tool dialog_describe). Words only: it
    answers nothing."""
    book = _book(request)
    if book is None:
        return JSONResponse({"ok": False, "error": "no dialog book"}, status_code=404)
    out = book.describe(rid[:40], req.meaning, req.why, req.by)
    return JSONResponse(out, status_code=200 if out.get("ok") else 404)


class PressReq(BaseModel):
    button: str = Field(min_length=1, max_length=80)


@router.post("/api/macdialogs/{rid}/press")
async def macdialogs_press(rid: str, req: PressReq, request: Request):
    """The owner's tap on a dialog card's button: paired devices only. The only route that
    presses a dialog; it presses exactly that button on exactly that dialog, or says why not."""
    from . import devices
    dev = devices.require_device(request) if getattr(request.app.state, "devices", None) else None
    if not dev:
        return JSONResponse({"ok": False, "state": "unpaired", "say": "This device is not paired."}, status_code=401)
    book = _book(request)
    if book is None:
        return JSONResponse({"ok": False, "state": "gone"}, status_code=404)
    out = await book.press(rid[:40], req.button, dev)
    return JSONResponse(out, status_code=200)
