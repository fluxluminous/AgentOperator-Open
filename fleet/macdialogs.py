"""macdialogs: macOS system dialogs waiting on a Mac, shown as cards on the phone (F-071, stage 1).

Goal: a Mac's permission dialogs handled from the phone, with plain summaries of what they
mean for users who are not technical. Stage 1: each waiting Mac dialog appears on the phone as
a card with an explanation, and is still answered at the Mac. Nothing here answers, clicks or
types; design: .agent/handoff/mac-dialogs-on-phone-design-2026-12-07.md.

How it works, per Mac (the fleet dashboard starts one watcher thread, fleet.py cmd_dashboard):
  - `fleet-helper dialogs` (~/code/fleetHelper, read only) lists the system dialogs on screen:
    owner process, coarse kind, words and button names. It runs under FleetBun, which already
    holds the grants; it only lists windows and reads Accessibility text, so it never prompts.
    Nothing else in this loop can prompt: no screencapture, no `security`, no Keychain, no
    `claude`, no request-permissions.
  - classify() picks the card for each dialog from macdialog-cards.json (every visible word
    lives in that one file) and fills in the Mac's name and the asking program.
  - The watcher reports this Mac's dialogs to the voice bridge (POST /api/macdialogs/report).
    The bridge shows a card per dialog only while its app setting macDialogCards is on (off by
    default, until the owner approves the wording); the card clears by itself when the dialog goes.
  - While the setting is off the watcher does not look at the screen at all: once a minute it
    sends an empty report, whose answer says whether the setting is on.
  - When fleet-helper is missing, or fails FAIL_AFTER times in a row, the watcher drops to once
    a minute and still sends an empty report each minute, so it always hears the setting go off
    (2026-12-07: before, a failing helper returned before ever reaching the bridge). The state
    change is logged once: helper_missing, helper_failing, helper_recovered.
  - Each dialog appearing and going is logged to ~/.agentoperator/fleet/macdialogs.jsonl: which
    Mac, which owner and program, kind. Never the dialog's words.

Off switches: FLEET_MAC_DIALOGS=0 in the dashboard's environment, or fleet/config.json
"mac_dialogs": "off".
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import time
from pathlib import Path
from typing import Callable, Optional

CARDS_FILE = Path(__file__).resolve().parent / "macdialog-cards.json"
LOG_FILE = Path.home() / ".agentoperator" / "fleet" / "macdialogs.jsonl"
HELPER = Path.home() / ".local" / "bin" / "fleet-helper"
SCAN_S = 5.0          # look every 5 s while cards are on (fleet-helper dialogs: about 0.05 s CPU)
IDLE_S = 60.0         # while off: one empty report a minute, to learn when it is turned on
HEARTBEAT_S = 30.0    # an unchanged list is sent again this often (a restarted bridge learns it)
HELPER_TIMEOUT_S = 10.0
FAIL_AFTER = 3        # failed helper runs in a row before the watcher slows to IDLE_S
NAME_MAX = 40
WORDS_MAX = 12        # lines of the Mac's own words sent to the card
WHO = "mac-dialogs"   # fleet-helper caller identity (no tmux lookup)

_QUOTED = re.compile(r"[\"“”](?P<q>[^\"“”]{1,80})[\"“”]")
_CTRL = re.compile(r"[\x00-\x1f\x7f​-‏‪-‮⁦-⁩]")


def load_cards(path: Path = CARDS_FILE) -> dict:
    with Path(path).open() as f:
        table = json.load(f)
    for c in table.get("cards", []):
        c["_re"] = re.compile(c["pattern"], re.I) if c.get("pattern") else None
    return table


def safe_name(s, limit: int = NAME_MAX) -> str:
    """An app or target name from a dialog: untrusted (an app can call itself anything), so no
    control or direction characters, no quotes, whitespace folded, cut to a sane length."""
    s = _CTRL.sub("", str(s or ""))
    s = s.replace('"', "").replace("“", "").replace("”", "")
    s = " ".join(s.split())
    return s[:limit].rstrip()


def expected(app: str, programs) -> bool:
    """Is the asking program one of the fleet's own (FleetBun, claude, python, ...)?
    "python3.13" counts as python; names compare case-insensitively."""
    a = app.lower()
    base = re.sub(r"[\d.]+$", "", a)
    names = {str(p).lower() for p in programs}
    return a in names or base in names


def _fill(text: str, values: dict) -> str:
    out = str(text or "")
    for k, v in values.items():
        out = out.replace("{" + k + "}", v)
    return out


def classify(d: dict, mac: str, table: dict) -> dict:
    """One fleet-helper dialog as a card: {kind, group, app, title, sections, at_mac, badge,
    say, words_label, buttons_label}. The first card whose owner list has the dialog's owner
    and whose pattern matches its words wins; unknown otherwise."""
    owner = str(d.get("owner") or "")
    texts = [str(t) for t in (d.get("texts") or [])]
    joined = " ".join(texts + ([d["title"]] if d.get("title") else []))
    chosen, m = None, None
    for c in table.get("cards", []):
        if c.get("kind") == "unknown" or owner not in c.get("owners", []) or not c.get("_re"):
            continue
        m = c["_re"].search(joined)
        if m:
            chosen = c
            break
    if chosen is None:
        chosen = next(c for c in table["cards"] if c.get("kind") == "unknown")
        m = None
    groups = m.groupdict() if m else {}
    app = safe_name(groups.get("app") or "")
    if not app:
        q = _QUOTED.search(joined)
        app = safe_name(q.group("q")) if q else ""
    app = app or safe_name(owner) or "a program"
    target = safe_name(groups.get("target") or "") or "the item"
    values = {"mac": safe_name(mac) or "this Mac", "app": app, "target": target,
              "owner": safe_name(owner) or "macOS", "group": chosen.get("group", "")}
    frame = table.get("frame", {})
    sections = [{"label": s["label"], "text": _fill(s["text"], values)} for s in chosen.get("sections", [])]
    exp = chosen.get("expected_known" if expected(app, table.get("expected_programs", [])) else "expected_unknown")
    if exp:
        sections.append({"label": frame.get("expected_label", "Expected"), "text": _fill(exp, values)})
    return {"kind": chosen["kind"], "group": values["group"], "app": app,
            "badge": _fill(frame.get("badge", "{mac}"), values),
            "title": _fill(chosen.get("title", ""), values),
            "sections": sections, "at_mac": _fill(chosen.get("at_mac", ""), values),
            "say": _fill(frame.get("say", ""), values),
            "words_label": frame.get("words_label", ""), "buttons_label": frame.get("buttons_label", ""),
            # stage 2: shown instead of at_mac when the phone can press it; seen_while keeps
            # {agent} and {summary} for the bridge to fill from the stalled call
            "press_hint": _fill(frame.get("press_hint", ""), values),
            "seen_while": frame.get("seen_while", ""),
            "meaning_label": frame.get("meaning_label", ""), "why_label": frame.get("why_label", ""),
            # what is asked for (for example Contacts), so a press can be checked afterwards
            "target": target if groups.get("target") else ""}


def fingerprint(d: dict) -> str:
    """Same dialog, same fingerprint: owner, pid, window and its words (16 hex)."""
    raw = json.dumps([d.get("owner"), d.get("pid"), d.get("windowId"), d.get("texts"), d.get("buttons")],
                     sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(raw.encode()).hexdigest()[:16]


def report_item(d: dict, mac: str, table: dict) -> dict:
    """What the bridge gets for one dialog. The Mac's own words go along for the card's fold
    (static text and button names only: fleet-helper never reads a text field)."""
    card = classify(d, mac, table)
    words = [safe_name(t, 600) for t in (d.get("texts") or [])][:WORDS_MAX]
    buttons = [safe_name(b, 60) for b in (d.get("buttons") or [])][:8]
    return {"fp": fingerprint(d), "owner": safe_name(d.get("owner")), "kind": card["kind"],
            "app": card["app"], "card": card, "words": words, "buttons": buttons,
            "password_field": bool(d.get("hasPasswordField")), "readable": bool(d.get("readable"))}


def list_dialogs(helper: Path = HELPER, run=subprocess.run) -> Optional[list]:
    """fleet-helper dialogs, or None when it is missing or failed (a single miss changes
    nothing, so a flaky helper never clears or invents cards; see Watcher._helper_down)."""
    if not Path(helper).exists():
        return None
    env = dict(os.environ, FLEET_WHO=WHO)
    env.pop("TMUX", None)
    try:
        r = run(["/usr/bin/nice", "-n", "10", str(helper), "dialogs"], capture_output=True,
                timeout=HELPER_TIMEOUT_S, env=env, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired):
        return None
    try:
        out = json.loads(r.stdout or b"{}")
    except ValueError:
        return None
    if not isinstance(out, dict) or not out.get("ok") or not isinstance(out.get("dialogs"), list):
        return None
    return out["dialogs"]


def log_event(event: str, mac: str, item: dict, path: Path = LOG_FILE, now: Optional[float] = None) -> None:
    """One line per dialog appearing or going: Mac, owner, program, kind, fingerprint. Never
    its words (a password prompt's text included)."""
    row = {"ts": round(time.time() if now is None else now, 3), "event": event, "machine": mac,
           "owner": item.get("owner", ""), "app": item.get("app", ""), "kind": item.get("kind", ""),
           "fp": item.get("fp", ""), "password_field": bool(item.get("password_field"))}
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a") as f:
            f.write(json.dumps(row) + "\n")
    except OSError:
        pass


class Watcher:
    """One Mac's watcher. step() is one pass and returns how long to sleep; the loop is run().
    post(body) -> the bridge's answer dict (or None when unreachable); scan() -> fleet-helper's
    dialog list (or None)."""

    def __init__(self, mac: str, post: Callable[[dict], Optional[dict]], scan: Callable[[], Optional[list]],
                 table: dict, clock: Callable[[], float] = time.time,
                 log: Callable[[str, str, dict], None] = log_event,
                 helper_present: Callable[[], bool] = lambda: HELPER.exists()):
        self.mac, self.post, self.scan, self.table = mac, post, scan, table
        self.clock, self.log, self.helper_present = clock, log, helper_present
        self.fails = 0              # failed helper runs in a row
        self.helper_state = "ok"    # ok, helper_missing or helper_failing (logged on change only)
        self.enabled = False
        self.known: dict = {}       # fp -> report item
        self.last_sent = 0.0
        self.sent_fps: Optional[frozenset] = None

    def _send(self, items: list, scanned: bool) -> Optional[dict]:
        body = {"machine": self.mac, "scanned": scanned, "dialogs": items}
        try:
            res = self.post(body)
        except Exception:  # noqa: BLE001 - the bridge is away; try again next pass
            res = None
        self.last_sent = self.clock()
        if isinstance(res, dict):
            self.enabled = bool(res.get("enabled"))
            have = res.get("have")
            self.sent_fps = frozenset(it["fp"] for it in items)
            if isinstance(have, int) and have != len(items):
                self.sent_fps = None  # the bridge's view differs: send again next pass
        else:
            self.sent_fps = None
        return res

    def _helper_down(self, now: float) -> float:
        """fleet-helper gave nothing. A miss or two: try again in SCAN_S, change nothing. Missing,
        or FAIL_AFTER misses in a row: look once a minute, forget what was seen, and still report
        (empty) each minute, so the bridge's answer can switch the watcher off. The report is a
        scanned empty list, not the off-state ping: an unscanned ping would refresh the bridge's
        last-heard time and keep this Mac's old cards up for as long as the helper stays broken."""
        self.fails += 1
        missing = not self.helper_present()
        if not missing and self.fails < FAIL_AFTER:
            return SCAN_S
        state = "helper_missing" if missing else "helper_failing"
        if state != self.helper_state:
            self.helper_state = state
            self.log(state, self.mac, {})
        if self.known:
            for it in self.known.values():
                self.log("cleared", self.mac, it)
            self.known = {}
        if now - self.last_sent >= IDLE_S:
            self._send([], True)
        return IDLE_S

    def step(self) -> float:
        now = self.clock()
        if not self.enabled:
            if self.known:  # turned off: what was seen is gone from our view
                for it in self.known.values():
                    self.log("cleared", self.mac, it)
                self.known = {}
            if now - self.last_sent >= IDLE_S or self.last_sent == 0.0:
                self._send([], False)
            return SCAN_S if self.enabled else IDLE_S
        found = self.scan()
        if found is None:
            return self._helper_down(now)
        self.fails = 0
        if self.helper_state != "ok":
            self.helper_state = "ok"
            self.log("helper_recovered", self.mac, {})
        items = {}
        for d in found:
            it = report_item(d, self.mac, self.table)
            items[it["fp"]] = it
        for fp, it in items.items():
            if fp not in self.known:
                self.log("appeared", self.mac, it)
        for fp, it in self.known.items():
            if fp not in items:
                self.log("gone", self.mac, it)
        self.known = items
        fps = frozenset(items)
        if fps != self.sent_fps or now - self.last_sent >= HEARTBEAT_S:
            self._send(list(items.values()), True)
        return SCAN_S if self.enabled else IDLE_S

    def run(self, sleep: Callable[[float], None] = time.sleep) -> None:
        while True:
            try:
                wait = self.step()
            except Exception:  # noqa: BLE001 - never let the dashboard's thread die
                wait = IDLE_S
            sleep(wait)


def switched_off(env: dict, config: dict) -> bool:
    """FLEET_MAC_DIALOGS=0 or fleet/config.json "mac_dialogs": "off"."""
    if str(env.get("FLEET_MAC_DIALOGS", "1")).strip() == "0":
        return True
    return str(config.get("mac_dialogs", "")).strip().lower() in ("off", "0", "false", "no")


# ---------------------------------------------------------------------------------------------
# Stage 2 (the owner, 2026-12-09): look only when something stalls, and answer from the phone.
#
# The design he approved: a stalled tool
# call makes the fleet look at that Mac's screen once; a system dialog found there becomes a
# card on his phone with its own words and buttons; HIS tap on a button is what makes Fleet
# Helper press it. No agent ever answers a dialog, and nothing looks on a timer:
#   - a look happens when a fleet tool call has run STALL_LOOK_S (once per call, and once more
#     when that call ends, so the card goes when the dialog was answered at the Mac), when a
#     call to another Mac times out, when a session reports a hard block, and when any agent
#     calls the mac_dialogs tool;
#   - a press happens only through press() below, which only `fleet.py mac-dialogs press`
#     reaches, which only the bridge runs, and only for a paired phone's tap on that card.
#     No fleet tool presses. Password dialogs are never pressed (show-only).
# The Watcher above (stage 1's 5 s scan) is no longer started by the dashboard.

STALL_LOOK_S = 30.0          # a fleet tool call still running this long: look at this Mac once
PRESS_LOG = LOG_FILE.parent / "macdialog-presses.jsonl"     # every press: who, what, when, result
PRESS_KINDS = LOG_FILE.parent / "macdialog-press-kinds.json"  # what we learned per dialog kind
PRESS_WHO = "phone-tap"      # the fleet-helper lease name a press holds
PRESS_LEASE_S = 30
SHOW_ONLY_OWNERS = ("SecurityAgent", "coreautha")  # password and Touch ID sheets: never pressed
SUMMARY_MAX = 120

_PATHISH = re.compile(r"^(~|/|\.{1,2}/)")


def card_id(machine: str, fp: str) -> str:
    """The card's id, the same the bridge gives it (voice/bridge/app/macdialogs.py card_id)."""
    return hashlib.sha256(f"{machine}|{fp}".encode()).hexdigest()[:20]


def summarize_call(tool: str, args) -> str:
    """A short, factual line for the tool call a dialog was seen under: the tool and its first
    few plain arguments, file paths cut to their file name. For example
    "publish_file: diagram.png, Board diagram"."""
    parts = []
    for k, v in (args.items() if isinstance(args, dict) else []):
        if isinstance(v, bool) or v in (None, "", [], {}):
            continue
        s = " ".join(str(v).split())
        if _PATHISH.match(s):
            s = s.rstrip("/").rsplit("/", 1)[-1] or s
        parts.append(safe_name(s, 40))
        if len(parts) == 3:
            break
    out = safe_name(tool, 40) + (": " + ", ".join(parts) if parts else "")
    return out[:SUMMARY_MAX]


def cause_of(tool: str, args, who: dict, since: float, mac: str) -> dict:
    """What the card says the dialog was seen under: the session, the agent's name, the tool
    and a short summary of its arguments, and when the call started. Facts only: it was seen
    while that call waited, not proof the call raised it."""
    who = who or {}
    return {"session_id": str(who.get("session_id") or "")[:64],
            "agent": safe_name(who.get("name") or "", 40), "machine": safe_name(mac, 40),
            "tool": safe_name(tool, 40), "summary": summarize_call(tool, args), "since": round(since, 3)}


def pressable(item: dict) -> bool:
    """May a tap on the phone press this dialog's buttons? Never a password or Touch ID dialog,
    never one Accessibility could not read, never one without buttons."""
    return bool(item.get("readable")) and not item.get("password_field") \
        and item.get("owner") not in SHOW_ONLY_OWNERS and bool(item.get("buttons"))


def needs_tap_at_mac(kind_key: str, learned: Optional[dict] = None, path: Optional[Path] = None) -> bool:
    """Has macOS refused this kind of dialog (owner/card kind) from the phone, and never taken
    it? Then its card says from the start that it needs a tap on the Mac itself, instead of
    offering an answer that cannot work (the owner, 2026-12-17, a Contacts Allow that seemed lost)."""
    if learned is None:
        try:
            learned = json.loads((path or PRESS_KINDS).read_text())
        except (OSError, ValueError):
            learned = {}
    row = learned.get(kind_key) if isinstance(learned, dict) else None
    if not isinstance(row, dict):
        return False
    return int(row.get("not_taken") or 0) > 0 and int(row.get("verified") or 0) == 0


def look(mac: str, scan: Optional[Callable[[], Optional[list]]] = None, table: Optional[dict] = None,
         learned: Optional[dict] = None) -> Optional[list]:
    """One read-only look at this Mac's screen: the report items, or None when fleet-helper
    could not look (a failed look must never clear a card). learned: what presses taught per
    dialog kind (PRESS_KINDS; read from the file when None)."""
    found = (scan or list_dialogs)()
    if found is None:
        return None
    table = table or load_cards()
    items = []
    for d in found:
        it = report_item(d, mac, table)
        it["window"] = d.get("windowId")
        it["pressable"] = pressable(it)
        if it["pressable"] and needs_tap_at_mac(f"{it.get('owner', '')}/{it.get('kind', '')}", learned):
            it["pressable"] = False
            it["card"]["at_mac"] = (f"macOS takes this one only from a tap on {safe_name(mac) or 'the Mac'} itself. "
                                    "The phone cannot answer it.")
        items.append(it)
    return items


def describe_text(rec_id: str, mac: str, item: dict, cause: Optional[dict], to_cause: bool) -> str:
    """The fleet message that asks a running agent to explain one dialog for the owner's card
    (dialog_describe). It carries the facts and says to state only what they show. to_cause:
    the message goes to the session whose call was waiting (else to the operator)."""
    words = " ".join(item.get("words") or [])[:600]
    buttons = " / ".join(item.get("buttons") or [])
    lines = [f"[mac dialog {rec_id}] A macOS dialog is waiting on {mac}: \"{words}\" (buttons: {buttons}; "
             f"drawn by {item.get('owner') or 'macOS'})."]
    if cause and cause.get("tool"):
        whose = "your" if to_cause else f"{cause.get('agent') or 'a session'}'s"
        lines.append(f"It was seen while {whose} fleet tool call {cause.get('summary') or cause.get('tool')} "
                     f"had been waiting at least {int(STALL_LOOK_S)} seconds on {cause.get('machine') or mac}.")
    lines.append(f"Please call dialog_describe(dialog_id=\"{rec_id}\", meaning=..., why=...) now. meaning: one or "
                 "two plain sentences for a non-technical reader on what the dialog asks and what each button "
                 "leads to. why: what the agent was doing that needed it, in one sentence, using only the facts "
                 "above and your own record of your work; leave it empty if they do not show it. Never guess.")
    lines.append("Do not answer or press the dialog yourself; the owner answers it from the phone card or at the Mac.")
    return "\n".join(lines)


def _write_json(path: Path, data) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        tmp = path.with_suffix(".tmp")
        tmp.write_text(json.dumps(data, indent=1, sort_keys=True))
        tmp.replace(path)
    except OSError:
        pass


def learn(kind_key: str, state: str, method: str = "", path: Path = PRESS_KINDS,
          now: Optional[float] = None) -> dict:
    """Count one press outcome per dialog kind (owner/card kind), so the fleet learns which
    kinds macOS lets Fleet Helper press, the first time the owner taps one."""
    try:
        data = json.loads(path.read_text())
        if not isinstance(data, dict):
            data = {}
    except (OSError, ValueError):
        data = {}
    row = data.setdefault(kind_key, {})
    row[state] = int(row.get(state, 0)) + 1
    row["last"] = {"state": state, "method": method,
                   "at": time.strftime("%Y-%m-%d %I:%M:%S %p", time.localtime(time.time() if now is None else now))}
    _write_json(path, data)
    return row


def log_press(row: dict, path: Path = PRESS_LOG) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with path.open("a") as f:
            f.write(json.dumps(row) + "\n")
    except OSError:
        pass


# After a press on an Automation dialog ("tmux" wants to control "Contacts"), the fleet asks
# macOS whether the permission now holds, without ever asking the user (askUserIfNeeded false,
# so it can never raise a dialog). The check must run as the program that asked: for agents
# that is tmux, so it runs through `tmux run-shell`, whose commands macOS counts as tmux's.
AE_CHECK = Path(__file__).resolve().parent / "aepermission.py"
VERIFY_TIMEOUT_S = 10.0
ALLOW_WORDS = ("allow", "ok")
APP_DIRS = (Path("/System/Applications"), Path("/System/Applications/Utilities"), Path("/Applications"),
            Path("/System/Library/CoreServices"), Path.home() / "Applications")


def bundle_id(app_name: str, dirs=APP_DIRS) -> str:
    """The bundle id of an installed app by its shown name (Contacts: com.apple.AddressBook),
    read from its Info.plist; '' when not found. Sends nothing to the app."""
    import plistlib
    name = safe_name(app_name, 80)
    if not name or "/" in name:
        return ""
    for d in dirs:
        info = Path(d) / f"{name}.app" / "Contents" / "Info.plist"
        try:
            with info.open("rb") as f:
                bid = plistlib.load(f).get("CFBundleIdentifier")
        except (OSError, ValueError, Exception):  # noqa: BLE001 - a bad plist is just "not found"
            continue
        if isinstance(bid, str) and re.fullmatch(r"[A-Za-z0-9.\-]{3,120}", bid):
            return bid
    return ""


def verify_automation(item: dict, run=subprocess.run, bundle: Callable[[str], str] = bundle_id) -> str:
    """Does macOS now let the asking program control the target app? allowed | denied |
    undecided (closed with no answer recorded) | unknown (cannot tell from here: another asking
    program than tmux, the target app not running, no tmux). Never prompts."""
    if str(item.get("app") or "") != "tmux":
        return "unknown"
    bid = bundle(str((item.get("card") or {}).get("target") or ""))
    if not bid:
        return "unknown"
    import shlex
    import sys
    cmd = f"{shlex.quote(sys.executable)} -I {shlex.quote(str(AE_CHECK))} {shlex.quote(bid)}"
    env = dict(os.environ)
    env.pop("TMUX", None)
    try:
        r = run(["tmux", "run-shell", cmd], capture_output=True, timeout=VERIFY_TIMEOUT_S, env=env,
                stdin=subprocess.DEVNULL)
        out = (r.stdout or b"").decode(errors="replace").strip().splitlines()
        code = int(out[-1]) if out else None
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return "unknown"
    return {0: "allowed", -1743: "denied", -1744: "undecided"}.get(code, "unknown")


def after_press_text(rec_id: str, mac: str, item: dict, button: str, state: str, verified: str,
                     when: float) -> str:
    """The fleet message to the session whose work raised the dialog, after the owner's tap: what
    he pressed, what macOS did with it, and what to do now, so the work goes on without asking
    him again."""
    title = (item.get("card") or {}).get("title") or f"a dialog from {item.get('app') or 'macOS'}"
    at = time.strftime("%I:%M %p", time.localtime(when)).lstrip("0")
    head = f"[mac dialog {rec_id}] The owner tapped {button} on the phone card for the dialog on {mac} ({title}) at {at}."
    if state == "not_taken":
        return (f"{head} {mac} closed the dialog but did not record his answer, so the permission is not given. "
                f"When your step raises it again, tell him it needs a tap on {mac} itself; the phone cannot answer it.")
    if button.casefold() not in ALLOW_WORDS:
        return f"{head} The dialog is gone. Do not run that step again unless he asks."
    proof = ("macOS confirms the permission now holds." if verified == "allowed"
             else "The dialog is gone; macOS did not say whether the permission holds.")
    return (f"{head} {proof} If the step that raised it already timed out or failed while it waited, run it "
            "once more now and report the result. Do not ask him about this dialog again.")


def _helper_json(run, args: list, timeout: float = 20.0) -> dict:
    """One fleet-helper command as the lease holder PRESS_WHO; its JSON answer, or an error."""
    env = dict(os.environ, FLEET_WHO=PRESS_WHO)
    env.pop("TMUX", None)
    try:
        r = run([str(HELPER), *args, "--who", PRESS_WHO], capture_output=True, timeout=timeout,
                env=env, stdin=subprocess.DEVNULL)
        out = json.loads(r.stdout or b"{}")
        return out if isinstance(out, dict) else {"ok": False, "error": "bad answer"}
    except (OSError, subprocess.TimeoutExpired) as e:
        return {"ok": False, "error": type(e).__name__}
    except ValueError:
        return {"ok": False, "error": "bad answer"}


def press(mac: str, fp: str, button: str, by: dict, scan: Optional[Callable[[], Optional[list]]] = None,
          run=subprocess.run, table: Optional[dict] = None, now: Callable[[], float] = time.time,
          log: Callable[[dict], None] = log_press, learn_fn: Callable[..., dict] = learn,
          verify: Callable[[dict], str] = verify_automation, learned: Optional[dict] = None) -> dict:
    """Carry out the owner's tap: press `button` on the dialog whose fingerprint is `fp`.
    Only the bridge reaches this (fleet.py mac-dialogs press), for a paired phone's tap on that
    dialog's card. Steps: a fresh look (the same dialog, same words and buttons, still there),
    the lease, fleet-helper press-dialog, release (always), a fresh look (gone or not).
    An Allow on an Automation dialog is then checked with macOS (verify): a dialog that went
    away without the permission taking is not_taken, so the card comes back saying it needs a
    tap on the Mac itself, and the kind is learned (later cards of it say so from the start).
    Returns {ok, state, say?, verified?, item?}: state pressed | gone (already answered) |
    changed | show_only | busy | failed | not_taken. say is the card's plain words when it did
    not happen; verified is allowed | denied | undecided | unknown after an Allow; item is the
    dialog pressed (for the message to the agent; the bridge does not pass it on)."""
    t0 = now()
    by = {k: safe_name((by or {}).get(k), 64) for k in ("device", "name", "id")}
    base = {"ts": round(t0, 3), "machine": mac, "fp": fp, "button": safe_name(button, 60), "by": by}

    def done(state: str, say: str = "", item: Optional[dict] = None, **extra) -> dict:
        row = dict(base, state=state, owner=(item or {}).get("owner", ""), kind=(item or {}).get("kind", ""),
                   app=(item or {}).get("app", ""), ms=int((now() - t0) * 1000), **extra)
        log(row)
        if item is not None and state in ("pressed", "not_taken", "failed"):
            learn_fn(f"{item.get('owner', '')}/{item.get('kind', '')}", state, str(extra.get("method") or ""))
            if extra.get("verified") == "allowed":
                learn_fn(f"{item.get('owner', '')}/{item.get('kind', '')}", "verified", str(extra.get("method") or ""))
        out = {"ok": state == "pressed", "state": state}
        if say:
            out["say"] = say
        if extra.get("verified"):
            out["verified"] = extra["verified"]
        if item is not None and state in ("pressed", "not_taken"):
            out["item"] = {k: item.get(k) for k in ("owner", "kind", "app", "card")}
        return out

    items = look(mac, scan, table, learned)
    if items is None:
        return done("failed", "This Mac's screen could not be read just now. Answer this one at the Mac.")
    item = next((it for it in items if it["fp"] == fp), None)
    if item is None:
        return done("gone", "This dialog is no longer on the Mac.")
    if button not in (item.get("buttons") or []):
        return done("changed", "The dialog changed. Answer this one at the Mac.", item)
    if not item.get("pressable"):
        return done("show_only", "Answer this one at the Mac.", item)
    got = _helper_json(run, ["acquire", "--for", str(PRESS_LEASE_S)])
    if not got.get("ok"):
        return done("busy", "Someone is using this Mac's screen right now. Answer this one at the Mac.", item,
                    why=str(got.get("error") or "")[:160])
    try:
        res = _helper_json(run, ["press-dialog", "--window", str(item.get("window")), "--button", button, "--click"])
    finally:
        _helper_json(run, ["release"])
    after = look(mac, scan, table, learned)
    still = after is None or any(it["fp"] == fp for it in after)
    method = str(res.get("method") or "")
    if res.get("ok") and not still:
        if item.get("kind") == "automation" and button.casefold() in ALLOW_WORDS:
            try:
                verified = verify(item)
            except Exception:  # noqa: BLE001 - a failed check is "unknown", never a failed press
                verified = "unknown"
            if verified in ("denied", "undecided"):
                return done("not_taken", f"{safe_name(mac) or 'The Mac'} closed the dialog but did not take the answer "
                                         f"from the phone. This one needs a tap on {safe_name(mac) or 'the Mac'} itself; "
                                         "the agent will bring it up again.", item, method=method, verified=verified)
            return done("pressed", "", item, method=method, verified=verified)
        return done("pressed", "", item, method=method)
    if not res.get("ok"):
        err = str(res.get("error") or "")
        if "unknown command" in err:
            return done("failed", "This Mac's Fleet Helper is too old to press dialogs. Answer this one at the Mac.",
                        item, why=err[:160])
        return done("failed", "The press did not go through. Answer this one at the Mac.", item, why=err[:160])
    return done("not_taken", "The Mac did not take the press. Answer this one at the Mac.", item, method=method)


class StallWatch:
    """One fleet tool call's watch: after `seconds` still running, on_stall() once (a look);
    when the call ends after that, on_end() once (a look again, so a card whose dialog was
    answered at the Mac goes). One timer per call, never repeating; cancelled when the call
    ends in time. timer(seconds, fn) -> an object with start() and cancel() (tests)."""

    def __init__(self, on_stall: Callable[[], object], on_end: Callable[[], object],
                 seconds: float = STALL_LOOK_S, timer=None):
        import threading
        self.on_stall, self.on_end = on_stall, on_end
        self.fired = False
        self._lock = threading.Lock()
        make = timer or (lambda s, fn: threading.Timer(s, fn))
        self._t = make(seconds, self._fire)
        try:
            self._t.daemon = True
        except AttributeError:
            pass
        self._t.start()

    def _fire(self) -> None:
        with self._lock:
            if self.fired is None:  # the call already ended
                return
            self.fired = True
        try:
            self.on_stall()
        except Exception:  # noqa: BLE001 - a look must never hurt the call
            pass

    def done(self) -> None:
        self._t.cancel()
        with self._lock:
            fired, self.fired = self.fired, None
        if fired:
            try:
                self.on_end()
            except Exception:  # noqa: BLE001
                pass
