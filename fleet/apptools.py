"""App parity tools for the fleet MCP server: what the owner can do in the Agent Operator app,
agents can do here, through the same voice bridge endpoints the app uses.

Registered by fleet.py build_mcp(). Stdlib only. Every state-changing tool needs `sender`
(your session id or persona name) and writes one line to ~/.agentoperator/fleet/app-actions.jsonl
(who, which tool, which session, outcome); the bridge logs the same caller as "agent:<sender>".

Terminal menus and questions (terminal_prompt, answer_terminal_prompt) are here, with the same
fingerprint guard as the app's card; permission, trust and plan prompts and the owner's unsent text
stay the owner's (the bridge refuses them with human_only).

Deliberately not here (human only): answering approvals, pairing devices, permission modes,
the Bluetooth write allow list, choosing a Bluetooth talk button ("Use as my button"). See docs
in the handoff "mcp-parity". What an existing button does is here (app_buttons, set_button_action).
"""

import json
import re
import time
import unicodedata
from typing import Any
import urllib.parse
from pathlib import Path

ACTIONS_LOG = Path.home() / ".agentoperator" / "fleet" / "app-actions.jsonl"
# Made by the voice bridge (voice/bridge/app/paneprompts.py AGENT_KEY): proves to it that the
# caller runs on its Mac, for terminal_prompt / answer_terminal_prompt.
AGENT_KEY = Path.home() / ".agentoperator" / "fleet" / "bridge-agent.key"
MAX_NAME = 60
MAX_NICKNAMES = 5
MAX_PINS = 50
MAX_GREETING = 200       # the bridge keeps at most this (voices.py)
SPEED_MIN, SPEED_MAX = 0.5, 4.0  # a reply's speed, as the bridge keeps it (voices.py)
MAX_MACHINE_NAME = 40    # the bridge keeps at most this (remote.py set_machine)
MAX_BLEND_PARTS = 3      # the bridge blends at most this many voices (voice/bridge/app/blend.py)
VOICE_ID = re.compile(r"^[a-z]{2}_[a-z0-9]+$")  # a stock Kokoro voice (blend.py NAME_RE)
GENDER = {"f": "female", "m": "male"}
ACCENT = {"a": "American", "b": "British"}
# What each Kokoro voice is (gender, accent or language, model card grade, known tone), for
# agents choosing or blending a voice (app_voices).
VOICE_NOTES = Path(__file__).resolve().parent / "voice_notes.json"
OLD_BRIDGE = ("The voice bridge on the operator's Mac does not have this yet: it needs the "
              "update that adds it (a bridge deploy), then try again.")


def ampm(ts) -> str:
    """Local time, 12-hour with AM/PM: "Nov 11, 5:55 PM"."""
    t = time.localtime(float(ts))
    return f"{time.strftime('%b', t)} {t.tm_mday}, {t.tm_hour % 12 or 12}:{t.tm_min:02d} {'AM' if t.tm_hour < 12 else 'PM'}"


def voice_notes() -> dict:
    try:
        return json.loads(VOICE_NOTES.read_text())
    except (OSError, ValueError):
        return {}


def _norm(s) -> str:
    return re.sub(r"[^a-z0-9]", "", str(s or "").lower())


def clean_name(name) -> tuple:
    """(name, None) or (None, why). One line, 1 to 60 characters, no control characters,
    not starting with / or ! (the same rule the bridge applies)."""
    s = "" if name is None else str(name)
    if any(unicodedata.category(c).startswith("C") for c in s):
        return None, "A name is one line of plain text, with no control characters."
    s = re.sub(r"\s+", " ", s).strip()
    if not s:
        return None, "A name cannot be empty."
    if len(s) > MAX_NAME:
        return None, f"A name can be at most {MAX_NAME} characters (this one is {len(s)})."
    if s[0] in "/!":
        return None, "A name cannot start with / or !."
    return s, None


def pick(rows: list, session: str, machine: str = "") -> tuple:
    """(row, None) or (None, error dict). session: a session id, the start of one (6+
    characters), or a name, nickname or persona name (case and punctuation ignored)."""
    ref = str(session or "").strip()
    if not ref:
        return None, {"ok": False, "code": "bad_args", "message": "Say which session: its name or its id."}
    pool = [r for r in rows if not machine or r.get("machine") == machine]
    hit = [r for r in pool if r.get("session_id") == ref]
    if not hit and len(ref) >= 6:
        hit = [r for r in pool if str(r.get("session_id") or "").startswith(ref.lower())]
    if not hit:
        n = _norm(ref)
        hit = [r for r in pool if n and n in {_norm(r.get("name")), _norm(r.get("persona")),
                                             *(_norm(x) for x in r.get("nicknames") or [])}]
        live = [r for r in hit if r.get("live")]
        hit = live or hit
    if len(hit) == 1:
        return hit[0], None
    if not hit:
        where = f" on {machine}" if machine else ""
        return None, {"ok": False, "code": "unknown_session",
                      "message": f"No session called '{ref}'{where}. app_sessions lists them."}
    return None, {"ok": False, "code": "ambiguous",
                  "message": f"'{ref}' matches {len(hit)} sessions. Pass the session id (or machine).",
                  "matches": [{"name": r.get("name"), "machine": r.get("machine"),
                               "session_id": r.get("session_id"), "live": r.get("live")} for r in hit[:8]]}


def _dir_key(r: dict):
    cwd = str(r.get("cwd") or "").rstrip("/")
    return f"{r.get('machine') or ''}:{cwd}" if cwd else None


def pin_index(row: dict, pins: list) -> int:
    """Which pin holds this row's agent (voice/web/pins.js matchKind), or -1."""
    for i, e in enumerate(pins or []):
        if e.get("persona") and row.get("persona"):
            if _norm(e["persona"]) == _norm(row["persona"]):
                return i
            continue
        if e.get("persona") and not e.get("dir"):
            continue
        d = _dir_key(row)
        if d and e.get("dir") and d == e["dir"]:
            return i
    return -1


def pin_entry(row: dict) -> dict:
    return {"persona": row.get("persona") or None, "dir": _dir_key(row), "name": str(row.get("name") or "")}


def view(r: dict, pins: list = None) -> dict:
    """One roster row, compact: what the app's list and "..." menu show."""
    out = {"name": r.get("name"), "session_id": r.get("session_id"), "machine": r.get("machine"),
           "state": r.get("state"), "live": bool(r.get("live")), "name_source": r.get("name_source"),
           "nicknames": r.get("nicknames") or [], "model": r.get("model"), "effort": r.get("effort"),
           "permission_mode": r.get("permission_mode"), "voice": r.get("voice"), "speed": r.get("speed"),
           "scratch": bool(r.get("scratch")), "reachable": bool(r.get("attachable"))}
    if r.get("persona"):
        out["persona"] = r["persona"]
    if pins is not None:
        i = pin_index(r, pins)
        out["pinned"] = i + 1 if i >= 0 else 0  # 1 is the top pin; 0 is not pinned
    for k in ("rename_pending", "archived", "remote_control_note"):
        if r.get(k):
            out[k] = r[k]
    if "in_claude_app" in r:  # known only for live fleet personas
        out["in_claude_app"] = bool(r["in_claude_app"])
    return out


def register(mcp, http, this_machine=lambda: "", log_path: Path = None, extras=None):
    """Add the app parity tools to a FastMCP server. http(method, path, body, timeout) is
    fleet.py's bridge call (errors come back as {"ok": false, "code", "message"}).
    extras(): fleet-side per-agent settings app_settings lists too (the standing self clear
    allowances on this Mac), or None."""
    log_file = Path(log_path) if log_path else ACTIONS_LOG

    def dump(o) -> str:
        return json.dumps(o, separators=(",", ":"))

    def log(tool: str, sender: str, target: str, outcome: str, **detail) -> None:
        try:
            log_file.parent.mkdir(parents=True, exist_ok=True)
            with log_file.open("a") as f:
                f.write(json.dumps({"ts": time.time(), "tool": tool, "sender": sender, "machine": this_machine(),
                                    "target": target, "outcome": outcome,
                                    **{k: v for k, v in detail.items() if v not in (None, "")}}) + "\n")
        except OSError:
            pass

    def need_sender(sender: str):
        if not (sender or "").strip():
            return {"ok": False, "code": "bad_args",
                    "message": "Identify yourself: pass sender (your session id or persona name)."}
        return None

    def failed(out) -> bool:
        return isinstance(out, dict) and (out.get("ok") is False or "code" in out and "session_id" not in out)

    def plain(out: dict) -> dict:
        """A bridge refusal in plain words; an older bridge without the endpoint says so."""
        if out.get("code") in ("http_404", "http_405") and out.get("message") in ("Not Found", "Method Not Allowed"):
            return {"ok": False, "code": "bridge_needs_update", "message": OLD_BRIDGE}
        return out

    def call(method: str, path: str, body: dict = None, timeout: float = 30, headers: dict = None) -> dict:
        out = http(method, path, body, timeout, headers=headers) if headers else http(method, path, body, timeout)
        if isinstance(out, dict) and "detail" in out and "code" in out and "message" not in out:
            out = dict(out, ok=False, message=out["detail"])  # the bridge's own refusal shape
        return out

    def roster(archived: bool = False, hidden: bool = False):
        # hidden: also the fleet's hidden agents (the operator's support agent), which the app
        # never shows; only the terminal prompt tools ask for them.
        q = "&".join(k + "=1" for k, on in (("archived", archived), ("hidden", hidden)) if on)
        rows = http("GET", "/api/sessions" + ("?" + q if q else ""), None, 45)
        if not isinstance(rows, list):
            return None, plain(rows if isinstance(rows, dict) else {"ok": False, "code": "bad_answer",
                                                                    "message": "The bridge gave no session list."})
        return rows, None

    def target(session: str, machine: str, archived: bool = False, hidden: bool = False):
        rows, err = roster(archived, hidden)
        if err:
            return None, None, err
        row, err = pick(rows, session, machine)
        return rows, row, err

    def sid_path(row: dict, tail: str = "") -> str:
        return "/api/sessions/" + urllib.parse.quote(str(row["session_id"]), safe="") + tail

    def by(sender: str) -> str:
        return f"agent:{sender.strip()[:60]}"

    # ---------------------------------------------------------------- read
    @mcp.tool()
    def app_sessions(machine: str = "", include_closed: bool = False) -> str:
        """The sessions list as the owner's Agent Operator app shows it, from the voice bridge:
        each session's real name (Claude's own session name), name_source (claude | persona |
        default), nicknames, machine, state, live, model, effort, permission_mode, voice,
        speed, scratch, pinned (1 is the top pin, 0 not pinned), reachable (the app can send
        to it), rename_pending when a rename waits for idle, and for a live fleet persona
        in_claude_app (false: remote_control_note says why). Live sessions and scratch
        sessions by default; include_closed adds closed ones. machine: one Mac's name."""
        rows, err = roster()
        if err:
            return dump(err)
        pins = http("GET", "/api/roster/pins", None, 15)
        pins = pins.get("pins") if isinstance(pins, dict) and isinstance(pins.get("pins"), list) else []
        keep = [r for r in rows if (not machine or r.get("machine") == machine)
                and (include_closed or r.get("live") or r.get("scratch"))]
        return dump({"ok": True, "sessions": [view(r, pins) for r in keep]})

    # ---------------------------------------------------------------- rename, remove
    @mcp.tool()
    def rename_session(session: str, name: str, sender: str, machine: str = "", when_idle: bool = False) -> str:
        """Rename a session in Claude itself, so the new name shows in the app, the terminal
        and the Claude apps. session: its current name, a nickname, or its session id (add
        machine if two Macs have the same name). name: one line, 1 to 60 characters, no
        control characters, not starting with / or !.
        How it is applied: a session that has not started yet or is closed is renamed at once.
        A running session gets the literal command "/rename <name>" typed into its terminal,
        ONLY when it is idle and its input box is empty, and the result is confirmed. If it
        is working, has a question or menu showing, or someone has text in the box, this is
        refused with the plain reason and nothing is typed; pass when_idle=true to queue the
        rename for its next idle moment (waits up to 15 minutes, shown in the app). A session
        open only in the Claude desktop app or a bare terminal cannot be renamed from here.
        The answer carries warnings when another session has the same or a similar name."""
        err = need_sender(sender)
        title, why = clean_name(name)
        if not err and why:
            err = {"ok": False, "code": "bad_name", "message": why}
        if err:
            return dump(err)
        _rows, row, err = target(session, machine)
        if err:
            log("rename_session", sender, str(session), "refused", why=err.get("code"), new=title)
            return dump(err)
        out = plain(call("POST", sid_path(row, "/rename"),
                         {"name": title, "when_idle": bool(when_idle), "by": by(sender)}, 90))
        ok = not failed(out)
        log("rename_session", sender, row["session_id"], "queued" if ok and out.get("queued") else
            "renamed" if ok else "refused", old=row.get("name"), new=title, why=None if ok else out.get("code"),
            target_machine=row.get("machine"))
        if ok:
            return dump(dict(out, ok=True))
        if out.get("can_wait"):
            out = dict(out, hint="Pass when_idle=true to rename it at its next idle moment.")
        return dump(out)

    @mcp.tool()
    def stop_agent_task(session: str, sender: str, machine: str = "") -> str:
        """Stop a session's current task, as the Stop button by the app's thinking pill does:
        one Escape at its terminal (or the bridge's own interrupt for a session it hosts), as
        if pressed at the keyboard. The turn ends ("Interrupted"); the conversation stays.
        Use it only when the owner asks for that session to stop, or to stop your own runaway work.
        Guarded by the bridge: only while that session is working (else "nothing was running",
        no key pressed); never when it shows a question, permission prompt or menu (refused
        with code question or menu: Escape would answer it); never Ctrl-C; never twice in a row.
        The answer is confirmed, not assumed: outcome stopped, not_running, just_stopped or
        not_confirmed, a plain message, and queued (the owner's messages that were waiting: they
        are kept and go in next). session: its name, nickname or id; machine if two Macs share
        the name."""
        err = need_sender(sender)
        if err:
            return dump(err)
        _rows, row, err = target(session, machine)
        if err:
            log("stop_agent_task", sender, str(session), "refused", why=err.get("code"))
            return dump(err)
        out = plain(call("POST", sid_path(row, "/stop"), {"by": by(sender)}, 45))
        ok = isinstance(out, dict) and "outcome" in out
        log("stop_agent_task", sender, row["session_id"], out.get("outcome") if ok else "refused",
            name=row.get("name"), why=None if ok else out.get("code"), target_machine=row.get("machine"))
        if ok:
            return dump(dict(out, ok=True))
        return dump(dict(out, ok=False))

    # ---------------------------------------------------------------- terminal menus and questions
    def agent_auth():
        try:
            key = AGENT_KEY.read_text().strip()
        except OSError:
            key = ""
        if not key:
            return None, {"ok": False, "code": "no_agent_key",
                          "message": "This Mac has no bridge agent key (~/.agentoperator/fleet/bridge-agent.key). "
                                     "Agents answer terminal prompts only on the Mac that runs the voice bridge, "
                                     "after a bridge update that makes the key."}
        return {"Authorization": f"Agent {key}"}, None

    def prompt_view(v: dict) -> dict:
        out = {"ok": True, "session_id": v.get("session_id"), "name": v.get("name"), "machine": v.get("machine"),
               "state": v.get("state"), "kind": v.get("kind"), "fingerprint": v.get("fingerprint"),
               "busy": bool(v.get("busy"))}
        if v.get("kind") == "choice":
            out.update(question=v.get("question"), cancel=bool(v.get("can_cancel")),
                       options=[{"choice": o["n"] if v.get("numbered") and o.get("n") is not None else o["index"] + 1,
                                 "label": o["label"], **({"detail": o["detail"]} if o.get("detail") else {}),
                                 **({"takes_text": True} if o.get("free_text") else {})} for o in v.get("options") or []])
            if v.get("hidden") or v.get("scrolled"):
                out["off_screen"] = v.get("hidden") or True
            about = v.get("about") or {}
            if about.get("what"):  # the prompt in plain words (paneprompt.describe), a hint only
                out["about"] = " ".join(x for x in (about["what"] + ".", about.get("hint") or "") if x).strip()
            if v.get("unclear"):
                out["unclear"] = True
        if v.get("gate") or v.get("state") == "typed":
            out["human_only"] = True
        if v.get("needs_mac"):
            out["needs_mac"] = True
        if v.get("kind") != "choice" and v.get("lines"):
            out["lines"] = v["lines"][-12:]
        return out

    @mcp.tool()
    def terminal_prompt(session: str, sender: str, machine: str = "") -> str:
        """What a session's terminal is asking right now, as the app's Needs you card shows it:
        state (none = a menu or question is up, empty = idle input box, typed = someone's unsent
        text), kind (choice | text | box), question, about (what it wants in plain words, with a
        hint when a command looks read-only or looks like it changes things; never a guarantee),
        options [{choice, label, takes_text}],
        cancel (Esc cancels it), fingerprint (pass it to answer_terminal_prompt), human_only (a
        permission, trust or plan prompt, or the owner's own unsent text: never answered by an
        agent), needs_mac (a password or sign-in). Reading presses nothing. Only on the Mac that
        runs the voice bridge. session: its name, nickname or id."""
        err = need_sender(sender)
        if err:
            return dump(err)
        auth, err = agent_auth()
        if err:
            return dump(err)
        _rows, row, err = target(session, machine, hidden=True)
        if err:
            return dump(err)
        v = call("GET", sid_path(row, "/screen") + "?by=" + urllib.parse.quote(by(sender)), None, 30, headers=auth)
        if failed(v) or "state" not in v:
            return dump(plain(v if isinstance(v, dict) else {"ok": False, "code": "bad_answer", "message": "No screen."}))
        return dump(prompt_view(v))

    @mcp.tool()
    def answer_terminal_prompt(session: str, sender: str, fingerprint: str, choice: int = 0, text: str = "",
                               cancel: bool = False, machine: str = "") -> str:
        """Answer the menu or question a session's terminal shows, as a tap on the app's Needs you
        card does: choice (its number from terminal_prompt), text with the choice that takes_text
        ("Type something."), or cancel=true (Escape, when the prompt says Esc cancels it).
        Guarded by the bridge: only if the terminal still shows the prompt with this
        fingerprint (from terminal_prompt; else refused with code changed and the new screen),
        each key seen on screen before the next, and the answer confirmed (taken true/false, and
        said: what the terminal printed). Never a permission, trust or plan prompt and never
        The owner's unsent text (human_only), never a password or sign-in (needs_mac). Use it only
        for a question or menu you were asked to answer, or your own session's. One exception:
        the operator answers its hidden support agent's permission, trust and plan prompts too
        (nobody else can see them); relay to the owner first when it is the owner's call."""
        err = need_sender(sender)
        if err:
            return dump(err)
        if bool(cancel) == bool(choice):
            return dump({"ok": False, "code": "bad_args", "message": "Pass a choice, or cancel=true."})
        auth, err = agent_auth()
        if err:
            return dump(err)
        _rows, row, err = target(session, machine, hidden=True)
        if err:
            return dump(err)
        body = {"fingerprint": str(fingerprint or ""), "by": by(sender)}
        body.update({"key": "escape"} if cancel else {"choice": int(choice)})
        if text and not cancel:
            body["text"] = str(text)
        out = call("POST", sid_path(row, "/answer"), body, 60, headers=auth)
        ok = isinstance(out, dict) and "taken" in out
        log("answer_terminal_prompt", sender, row["session_id"], ("taken" if out.get("taken") else "not_taken") if ok
            else "refused", name=row.get("name"), why=None if ok else out.get("code"),
            choice=None if cancel else int(choice), typed=bool(text) or None, target_machine=row.get("machine"))
        if not ok:
            if isinstance(out, dict) and isinstance(out.get("screen"), dict):
                out = dict(out, screen=prompt_view(out["screen"]))
            return dump(dict(plain(out), ok=False))
        res = {"ok": True, "taken": bool(out["taken"]), "said": out.get("said"),
               "label": None if text else out.get("label")}
        if isinstance(out.get("screen"), dict):
            res["now"] = prompt_view(out["screen"])
        return dump(res)

    @mcp.tool()
    def remove_empty_session(session: str, sender: str) -> str:
        """Remove a scratch session that was made in the app (or by create_scratch_session)
        and has NO conversation yet: a mistake, like a mis-heard name. Its entry and its
        empty folder go; nothing else is touched. Refused, with the reason, for a session
        that has any messages (it is never deleted; the owner can archive it in the app), for a
        session that is not a scratch session, or for one that is working."""
        err = need_sender(sender)
        if err:
            return dump(err)
        _rows, row, err = target(session, "", archived=True)
        if err:
            log("remove_empty_session", sender, str(session), "refused", why=err.get("code"))
            return dump(err)
        out = plain(call("DELETE", sid_path(row) + "?by=" + urllib.parse.quote(by(sender)), None, 60))
        ok = not failed(out) and bool(out.get("removed") or out.get("archived"))
        log("remove_empty_session", sender, row["session_id"], "removed" if ok else "refused",
            name=row.get("name"), why=None if ok else out.get("code"))
        return dump(dict(out, ok=True) if ok else out)

    @mcp.tool()
    def create_scratch_session(name: str, sender: str) -> str:
        """Make a new scratch session in the app with this name (what "New scratch session"
        does): it appears in the owner's list at once and starts when the owner first talks to it.
        Returns its session_id. Warns when another session already has the name. A wrong one
        that has no conversation yet can be taken back with remove_empty_session."""
        err = need_sender(sender)
        title, why = clean_name(name)
        if not err and why:
            err = {"ok": False, "code": "bad_name", "message": why}
        if err:
            return dump(err)
        rows, err = roster()
        if err:
            return dump(err)
        same = [r for r in rows if _norm(title) in {_norm(r.get("name")), *(_norm(x) for x in r.get("nicknames") or [])}]
        out = plain(call("POST", "/api/sessions", {"name": title}, 30))
        ok = isinstance(out, dict) and bool(out.get("session_id"))
        log("create_scratch_session", sender, (out or {}).get("session_id") or "", "created" if ok else "refused",
            name=title, why=None if ok else (out or {}).get("code"))
        if not ok:
            return dump(out)
        res = {"ok": True, "session_id": out["session_id"], "name": out.get("name"), "cwd": out.get("cwd")}
        if same:
            res["warnings"] = [f"{r.get('name')} on {r.get('machine')} already answers to this name." for r in same[:5]]
        return dump(res)

    # ---------------------------------------------------------------- nicknames
    @mcp.tool()
    def set_session_nicknames(session: str, sender: str, nicknames: list = None, add: str = "",
                              remove: str = "", machine: str = "") -> str:
        """Nicknames are extra spoken names a session answers to after "Hey" (up to 5); its
        real name is not changed (rename_session does that). Pass nicknames to replace the
        whole list ([] removes all), or add / remove one. A nickname another session already
        answers to is refused; close calls come back as warnings, as in the app."""
        err = need_sender(sender)
        if err:
            return dump(err)
        _rows, row, err = target(session, machine)
        if err:
            return dump(err)
        old = list(row.get("nicknames") or [])
        want = list(old) if nicknames is None else [str(x) for x in nicknames]
        if add.strip() and _norm(add) not in {_norm(x) for x in want}:
            want.append(add.strip())
        if remove.strip():
            want = [x for x in want if _norm(x) != _norm(remove)]
        if nicknames is None and not add.strip() and not remove.strip():
            return dump({"ok": True, "session_id": row["session_id"], "name": row.get("name"), "nicknames": old})
        if len(want) > MAX_NICKNAMES:
            return dump({"ok": False, "code": "too_many",
                         "message": f"A session has at most {MAX_NICKNAMES} nicknames; remove one first.",
                         "nicknames": old})
        out = plain(call("PUT", sid_path(row, "/name"), {"nicknames": want, "device": by(sender)}, 30))
        ok = not failed(out) and "nicknames" in out
        log("set_session_nicknames", sender, row["session_id"], "saved" if ok else "refused", name=row.get("name"),
            old=old, new=out.get("nicknames") if ok else want, why=None if ok else out.get("code"))
        return dump(dict(out, ok=True) if ok else dict(out, ok=False, message=out.get("message") or out.get("detail")))

    # ---------------------------------------------------------------- pins
    def write_pins(tool: str, sender: str, label: str, pins: list, old: list) -> str:
        out = plain(call("PUT", "/api/roster/pins", {"pins": pins[:MAX_PINS]}, 30))
        ok = isinstance(out, dict) and isinstance(out.get("pins"), list)
        log(tool, sender, label, "saved" if ok else "refused", old=[e.get("name") for e in old],
            new=[e.get("name") for e in pins], why=None if ok else out.get("code"))
        if not ok:
            return dump(out)
        return dump({"ok": True, "pins": [e.get("name") for e in out["pins"]]})

    def read_pins():
        got = http("GET", "/api/roster/pins", None, 15)
        if not isinstance(got, dict) or not isinstance(got.get("pins"), list):
            return None, plain(got if isinstance(got, dict) else {"ok": False, "code": "bad_answer",
                                                                  "message": "The bridge gave no pin list."})
        return got["pins"], None

    @mcp.tool()
    def pin_session(session: str, sender: str, pinned: bool = True, position: int = 0, machine: str = "") -> str:
        """Pin a session's agent to the top of the app's sessions list, or unpin it
        (pinned=false). position: 1 puts it first, 2 second, and so on; 0 (default) adds a
        new pin at the bottom of the pinned group and leaves an existing pin where it is. A
        pin follows the agent across /clear and restarts. The pinned order is shared by all
        of the owner's devices. Returns the pinned names in order."""
        err = need_sender(sender)
        if err:
            return dump(err)
        _rows, row, err = target(session, machine)
        if err:
            return dump(err)
        pins, err = read_pins()
        if err:
            return dump(err)
        new = [dict(e) for e in pins]
        i = pin_index(row, new)
        if not pinned:
            if i < 0:
                return dump({"ok": True, "pins": [e.get("name") for e in pins], "note": "It was not pinned."})
            new.pop(i)
        else:
            entry = new.pop(i) if i >= 0 else pin_entry(row)
            if not entry.get("persona") and not entry.get("dir"):
                return dump({"ok": False, "code": "cannot_pin", "message": "This session has no folder to pin by."})
            at = i if i >= 0 else len(new)
            if position and position > 0:
                at = min(position - 1, len(new))
            new.insert(at, entry)
            if new == pins:
                return dump({"ok": True, "pins": [e.get("name") for e in pins], "note": "Already pinned there."})
        return write_pins("pin_session", sender, row["session_id"], new, pins)

    @mcp.tool()
    def set_pin_order(sessions: list, sender: str) -> str:
        """Reorder the pinned agents in the app's sessions list: sessions is the new order,
        top first, by name or session id. Every name must already be pinned (pin_session
        pins); pinned agents you leave out keep their relative order after the ones you
        list. Returns the pinned names in order."""
        err = need_sender(sender)
        if err:
            return dump(err)
        rows, err = roster()
        if err:
            return dump(err)
        pins, err = read_pins()
        if err:
            return dump(err)
        order = []
        for ref in sessions or []:
            n = _norm(ref)
            i = next((k for k, e in enumerate(pins) if n and n in (_norm(e.get("name")), _norm(e.get("persona")))), -1)
            if i < 0:
                row, perr = pick(rows, str(ref))
                if perr:
                    return dump(perr)
                i = pin_index(row, pins)
            if i < 0:
                return dump({"ok": False, "code": "not_pinned",
                             "message": f"'{ref}' is not pinned. Pin it first with pin_session."})
            if i not in order:
                order.append(i)
        new = [pins[i] for i in order] + [e for k, e in enumerate(pins) if k not in order]
        if new == pins:
            return dump({"ok": True, "pins": [e.get("name") for e in pins], "note": "Already in that order."})
        return write_pins("set_pin_order", sender, "pins", new, pins)

    # ---------------------------------------------------------------- voice
    def check_voice(voice: str):
        """None, or the refusal for a voice id the app does not offer. A saved blend
        ("my:<slug>") is checked against the bridge's saved blends, which answer even while
        the voice service is down."""
        if voice.startswith("my:"):
            got = http("GET", "/api/voices/blends", None, 15)
            if isinstance(got, dict) and isinstance(got.get("data"), list):
                if voice not in [b.get("id") for b in got["data"]]:
                    return {"ok": False, "code": "unknown_voice",
                            "message": f"No saved blend '{voice}'. app_voices lists them; save_voice_blend makes one.",
                            "blends": [b.get("id") for b in got["data"]]}
                return None
        got = http("GET", "/api/voices", None, 20)
        ids = [v.get("id") for v in got.get("data") or []] if isinstance(got, dict) else []
        if ids and voice not in ids:
            return {"ok": False, "code": "unknown_voice",
                    "message": f"No voice '{voice}'. Pick one of the ids in voices.", "voices": ids}
        return None

    def clean_greeting(greeting):
        """(text, None) or (None, why). "" clears it (back to the session's name)."""
        g = str(greeting)
        if any(unicodedata.category(c).startswith("C") for c in g):
            return None, "A greeting is one line of plain text, with no control characters."
        g = re.sub(r"\s+", " ", g).strip()
        if len(g) > MAX_GREETING:
            return None, f"A greeting can be at most {MAX_GREETING} characters (this one is {len(g)})."
        return g, None

    @mcp.tool()
    def set_session_voice(session: str, sender: str, voice: str = "", speed: float = 0, machine: str = "",
                          greeting: str = None) -> str:
        """Set the voice, the speaking speed and/or the greeting the app uses for a session
        (the "Voice and speed" controls). voice: a voice id the app offers, a stock one
        (af_heart) or a saved blend ("my:<slug>"); app_voices lists them and who uses each,
        save_voice_blend makes a new one. The answer warns (but still sets it) when another
        session already speaks in that voice. speed: 0.5 to 4.0 (0 leaves it). greeting: what it says when the owner wakes it with just its name
        ("Hey TrailBot"), up to 200 characters, {name} becomes the owner's name; "" clears it (it then
        says its own name); leave it out to keep it. Changes how replies sound on the owner's
        devices from the next reply; nothing is sent to the session. With none of them,
        returns the current voice, speed and greeting."""
        err = need_sender(sender)
        if err:
            return dump(err)
        _rows, row, err = target(session, machine)
        if err:
            return dump(err)
        if not voice.strip() and not speed and greeting is None:
            return dump({"ok": True, "session_id": row["session_id"], "name": row.get("name"),
                         "voice": row.get("voice"), "speed": row.get("speed"), "greeting": row.get("greeting")})
        if speed and not SPEED_MIN <= float(speed) <= SPEED_MAX:
            return dump({"ok": False, "code": "bad_speed", "message": f"Speed is between {SPEED_MIN} and {SPEED_MAX}."})
        if greeting is not None:
            greeting, why = clean_greeting(greeting)
            if why:
                return dump({"ok": False, "code": "bad_greeting", "message": why})
        if voice.strip():
            err = check_voice(voice.strip())
            if err:
                return dump(err)
        body = {k: v for k, v in (("voice", voice.strip() or None), ("speed", float(speed) if speed else None),
                                  ("greeting", greeting)) if v is not None}
        out = plain(call("PUT", sid_path(row, "/voice"), body, 30))
        ok = isinstance(out, dict) and "voice" in out and out.get("ok") is not False
        log("set_session_voice", sender, row["session_id"], "saved" if ok else "refused", name=row.get("name"),
            old={"voice": row.get("voice"), "speed": row.get("speed"), "greeting": row.get("greeting")},
            new=body, why=None if ok else out.get("code"))
        if not ok:
            return dump(out)
        res = {"ok": True, "session_id": row["session_id"], "name": row.get("name"),
               "voice": out.get("voice"), "speed": out.get("speed"), "greeting": out.get("greeting")}
        shared = [r.get("name") for r in _rows if r.get("voice") == out.get("voice")
                  and r.get("session_id") != row["session_id"] and (r.get("live") or r.get("scratch"))]
        if voice.strip() and shared:
            res["warning"] = (f"{', '.join(map(str, shared[:6]))} also speak in this voice. Each agent should "
                              "have its own: app_voices shows which are free.")
        return dump(res)

    @mcp.tool()
    def set_default_voice(sender: str, voice: str = "", speed: float = 0, system_voice: str = "") -> str:
        """The app's default voice and speed (for every session without its own) and the
        system voice (the app's own spoken lines: "Sent", "Listening", ...), as in
        Settings > Voice. voice and system_voice: voice ids the app offers; speed: 0.5 to 4.0
        (0 leaves it). With none of them, returns the current defaults."""
        err = need_sender(sender)
        if err:
            return dump(err)
        cur = http("GET", "/api/voices/defaults", None, 15)
        if not isinstance(cur, dict) or cur.get("ok") is False:
            return dump(plain(cur if isinstance(cur, dict) else {"ok": False, "code": "bad_answer",
                                                               "message": "The bridge gave no defaults."}))
        if not voice.strip() and not speed and not system_voice.strip():
            return dump({"ok": True, **cur})
        if speed and not SPEED_MIN <= float(speed) <= SPEED_MAX:
            return dump({"ok": False, "code": "bad_speed", "message": f"Speed is between {SPEED_MIN} and {SPEED_MAX}."})
        for v in (voice.strip(), system_voice.strip()):
            err = check_voice(v) if v else None
            if err:
                return dump(err)
        body = {"voice": voice.strip() or None, "speed": float(speed) if speed else None,
                "system_voice": system_voice.strip() or None}
        out = plain(call("PUT", "/api/voices/defaults", body, 30))
        ok = isinstance(out, dict) and "voice" in out and out.get("ok") is not False
        log("set_default_voice", sender, "defaults", "saved" if ok else "refused", old=cur,
            new={k: v for k, v in body.items() if v is not None}, why=None if ok else out.get("code"))
        return dump({"ok": True, **out} if ok else out)

    def offered_voices() -> tuple:
        """(stock voice ids the bridge offers, saved blends, why the stock list is from the
        notes file or ""). The blends answer even while the voice service is down."""
        got = http("GET", "/api/voices", None, 20)
        stock = [v.get("id") for v in got.get("data") or [] if not v.get("custom")] if isinstance(got, dict) else []
        stock = [v for v in stock if isinstance(v, str) and VOICE_ID.match(v)]
        bl = http("GET", "/api/voices/blends", None, 15)
        blends = bl.get("data") if isinstance(bl, dict) and isinstance(bl.get("data"), list) else []
        if stock:
            return stock, blends, ""
        notes = voice_notes()
        return [*notes.get("english", {}), *notes.get("other", {})], blends, \
            "The voice service did not answer, so this list is the notes file's, not the bridge's."

    def users(rows: list, voice: str, everyone: bool = False) -> list:
        return [r.get("name") or r.get("session_id") for r in rows or [] if r.get("voice") == voice
                and (everyone or r.get("live") or r.get("scratch"))]

    @mcp.tool()
    def app_voices() -> str:
        """Every voice a session can speak in, and who uses which: read this before choosing
        or making a voice. english: each English voice with gender, accent (American or
        British), grade (the Kokoro model card's quality grade, A best, F worst: higher
        sounds more natural) and notes where its tone is known; other_languages: language
        and gender only; blends: the saved blends (id "my:<slug>", parts with weights).
        Every entry has used_by (the live sessions speaking in it; a session with no voice of
        its own speaks in default_voice and shows under it); free lists the English voices
        nobody uses. To give a session a voice: set_session_voice(voice=<id>), a stock id or
        a blend's "my:<slug>". To make a new one: save_voice_blend. Read only."""
        rows, err = roster()
        if err:
            return dump(err)
        stock, blends, why = offered_voices()
        notes = voice_notes()
        eng, oth = notes.get("english", {}), notes.get("other", {})
        defaults = http("GET", "/api/voices/defaults", None, 15)
        english, other = [], []
        for vid in stock:
            if vid in oth or vid[:1] not in "ab":
                o = {"id": vid, **(oth.get(vid) or {"gender": GENDER.get(vid[1:2], "")})}
                u = users(rows, vid)
                other.append({**o, "used_by": u} if u else o)
            else:
                e = eng.get(vid) or {"gender": GENDER.get(vid[1:2], ""), "accent": ACCENT.get(vid[:1], "")}
                english.append({"id": vid, **e, "used_by": users(rows, vid)})
        out = {"ok": True, "about": notes.get("about", ""),
               "default_voice": defaults.get("voice") if isinstance(defaults, dict) else None,
               "english": english, "other_languages": other,
               "blends": [{"id": b.get("id"), "name": b.get("name"),
                           "parts": [{"voice": v, "weight": w} for v, w in b.get("parts") or []],
                           "used_by": users(rows, b.get("id"))} for b in blends],
               "free": [e["id"] for e in english if not e["used_by"]]}
        if why:
            out["note"] = why
        return dump(out)

    def blend_parts(parts) -> tuple:
        """([{voice, weight}], None) or (None, why). parts: "af_heart=0.6,bm_george=0.4", a
        list of {"voice", "weight"}, or a list of [voice, weight]."""
        if isinstance(parts, str):
            items = []
            for chunk in [c for c in parts.split(",") if c.strip()]:
                v, _, w = chunk.partition("=")
                items.append((v.strip(), w.strip() or 1))
        elif isinstance(parts, list):
            items = [(p.get("voice"), p.get("weight", 1)) if isinstance(p, dict) else
                     (p[0], p[1] if len(p) > 1 else 1) if isinstance(p, (list, tuple)) and p else (p, 1)
                     for p in parts]
        else:
            items = []
        merged = {}
        for v, w in items:
            v = str(v or "").strip()
            if not VOICE_ID.match(v):
                return None, f"'{v}' is not a stock voice id (like af_heart). A blend is made of stock voices."
            try:
                w = float(w)
            except (TypeError, ValueError):
                return None, f"The weight for {v} is not a number."
            if w < 0:
                return None, "Weights cannot be negative."
            merged[v] = merged.get(v, 0.0) + w
        merged = {v: w for v, w in merged.items() if w > 0}
        if not merged:
            return None, "Give one to three voices with weights above zero, like af_heart=0.6,bm_george=0.4."
        if len(merged) > MAX_BLEND_PARTS:
            return None, f"A blend has at most {MAX_BLEND_PARTS} voices (this one has {len(merged)})."
        return [{"voice": v, "weight": round(w, 4)} for v, w in merged.items()], None

    @mcp.tool()
    def save_voice_blend(name: str, sender: str, parts: Any = None, delete: bool = False,
                         replace: bool = False) -> str:
        """Make and save a voice blend: one to three stock voices mixed by weight, into a new
        voice anyone can then speak in. name: what to call it (letters and digits, up to 40;
        its id becomes "my:<slug>", "Warm Narrator" -> "my:warm-narrator"). parts: the voices
        and their weights, as "af_heart=0.6,bm_george=0.4" or [{"voice": "af_heart",
        "weight": 0.6}, ...]; weights are relative (normalised to add up to 1). Pick voices
        from app_voices: the grade says how natural each sounds; mixing a female and a male
        voice gives something in between, and the voice with the larger weight sets the
        accent. Saving over an existing blend needs replace=true (it changes how everyone
        using it sounds). delete=true removes the blend called name instead; it is refused
        while a session still speaks in it (move them off first). Saving only stores it:
        then set_session_voice(session=<yours>, voice=<the id>) and say one sentence so the
        owner hears it."""
        err = need_sender(sender)
        if err:
            return dump(err)
        slug = re.sub(r"[^a-z0-9]+", "-", str(name or "").lower()).strip("-")[:40].strip("-")
        if not slug:
            return dump({"ok": False, "code": "bad_name", "message": "Give the blend a name with letters or digits."})
        bid = f"my:{slug}"
        bl = http("GET", "/api/voices/blends", None, 15)
        if not isinstance(bl, dict) or not isinstance(bl.get("data"), list):
            return dump(plain(bl if isinstance(bl, dict) else {"ok": False, "code": "bad_answer",
                                                             "message": "The bridge gave no blend list."}))
        old = next((b for b in bl["data"] if b.get("id") == bid), None)
        rows, err = roster()
        if err:
            return dump(err)
        if delete:
            if not old:
                return dump({"ok": False, "code": "unknown_voice", "message": f"No saved blend '{bid}'.",
                             "blends": [b.get("id") for b in bl["data"]]})
            using = users(rows, bid, everyone=True)
            if using:
                log("save_voice_blend", sender, bid, "refused", why="in_use")
                return dump({"ok": False, "code": "in_use", "used_by": using,
                             "message": f"{', '.join(map(str, using[:6]))} still speak in {bid}. Give them another "
                                        "voice with set_session_voice first (only your own, unless asked)."})
            out = plain(call("DELETE", "/api/voices/blends/" + urllib.parse.quote(slug, safe=""), None, 15))
            ok = isinstance(out, dict) and out.get("deleted") == slug
            log("save_voice_blend", sender, bid, "deleted" if ok else "refused", old=old.get("parts"),
                why=None if ok else out.get("code"))
            return dump({"ok": True, "deleted": bid} if ok else out)
        got, why = blend_parts(parts)
        if why:
            return dump({"ok": False, "code": "bad_parts", "message": why})
        stock, _blends, _why = offered_voices()
        unknown = [p["voice"] for p in got if stock and p["voice"] not in stock]
        if unknown:
            return dump({"ok": False, "code": "unknown_voice",
                         "message": f"No voice {', '.join(unknown)}. app_voices lists them."})
        if old and not replace:
            return dump({"ok": False, "code": "exists", "used_by": users(rows, bid),
                         "parts": [{"voice": v, "weight": w} for v, w in old.get("parts") or []],
                         "message": f"A blend called '{old.get('name')}' ({bid}) exists. Pick another name, or "
                                    "pass replace=true to change it for everyone using it."})
        out = plain(call("PUT", "/api/voices/blends", {"name": str(name).strip(), "parts": got}, 30))
        ok = isinstance(out, dict) and out.get("id") == bid
        log("save_voice_blend", sender, bid, ("replaced" if old else "saved") if ok else "refused",
            old=old.get("parts") if old else None, new=got, why=None if ok else out.get("code"))
        if not ok:
            return dump(out)
        res = {"ok": True, "id": bid, "name": out.get("name"),
               "parts": [{"voice": v, "weight": w} for v, w in out.get("parts") or []],
               "next": f"set_session_voice(session=<yours>, voice=\"{bid}\") to speak in it."}
        if old:
            res["replaced"] = True
            res["used_by"] = users(rows, bid)
        return dump(res)

    # ---------------------------------------------------------------- archive
    @mcp.tool()
    def archive_session(session: str, sender: str) -> str:
        """Archive a scratch session (made in the app or by create_scratch_session): it is
        hidden from the app's list, its conversation is kept, and unarchive_session brings it
        back. Only scratch sessions on the bridge's Mac that are not open in a terminal and
        not working. NOTE: one that has no conversation at all has nothing to keep, so the
        bridge removes it instead (the answer then says removed: true)."""
        err = need_sender(sender)
        if err:
            return dump(err)
        _rows, row, err = target(session, "")
        if err:
            log("archive_session", sender, str(session), "refused", why=err.get("code"))
            return dump(err)
        out = plain(call("DELETE", sid_path(row) + "?archive=1&by=" + urllib.parse.quote(by(sender)), None, 60))
        ok = not failed(out) and bool(out.get("removed") or out.get("archived"))
        log("archive_session", sender, row["session_id"],
            ("removed" if out.get("removed") else "archived") if ok else "refused",
            name=row.get("name"), why=None if ok else out.get("code"))
        return dump(dict(out, ok=True) if ok else out)

    @mcp.tool()
    def unarchive_session(session: str, sender: str) -> str:
        """Bring an archived scratch session back into the app's list. app_sessions does not
        list archived ones; pass the name or session id it had."""
        err = need_sender(sender)
        if err:
            return dump(err)
        rows, err = roster(archived=True)
        if err:
            return dump(err)
        row, err = pick([r for r in rows if r.get("archived")], session)
        if err:
            if err.get("code") == "unknown_session":
                err = dict(err, message=f"No archived session called '{session}'.")
            log("unarchive_session", sender, str(session), "refused", why=err.get("code"))
            return dump(err)
        out = plain(call("POST", sid_path(row, "/unarchive") + "?by=" + urllib.parse.quote(by(sender)), None, 30))
        ok = not failed(out) and out.get("archived") is False
        log("unarchive_session", sender, row["session_id"], "restored" if ok else "refused",
            name=row.get("name"), why=None if ok else out.get("code"))
        return dump(dict(out, ok=True) if ok else out)

    # ---------------------------------------------------------------- machines, updates, receipts
    @mcp.tool()
    def app_machines() -> str:
        """The fleet's Macs as the app names them: machine (its real name), display (the
        name the app shows), emoji, and which one runs the bridge (local)."""
        out = http("GET", "/api/machines", None, 20)
        if not isinstance(out, dict) or "machines" not in out:
            return dump(plain(out if isinstance(out, dict) else {"ok": False, "code": "bad_answer",
                                                               "message": "The bridge gave no machine list."}))
        return dump({"ok": True, "local": out.get("local"),
                     "machines": [{k: m.get(k) for k in ("machine", "display", "emoji")} for m in out["machines"]]})

    @mcp.tool()
    def set_machine_name(machine: str, sender: str, display: str = None, emoji: str = None, reset: bool = False) -> str:
        """Set how the app shows one Mac (Settings > Machines): display, up to 40
        characters ("" goes back to its real name), and/or emoji ("" goes back to the
        default). reset=true clears both. machine: the real machine name from app_machines.
        Cosmetic: nothing about the Mac itself changes."""
        err = need_sender(sender)
        if err:
            return dump(err)
        if display is None and emoji is None and not reset:
            return dump({"ok": False, "code": "bad_args", "message": "Give display, emoji, or reset=true."})
        if display is not None:
            d, why = clean_name(display) if str(display).strip() else ("", None)
            if why:
                return dump({"ok": False, "code": "bad_name", "message": why.replace("A name", "A display name")})
            if len(d) > MAX_MACHINE_NAME:
                return dump({"ok": False, "code": "bad_name",
                             "message": f"A display name can be at most {MAX_MACHINE_NAME} characters."})
            display = d
        if emoji is not None and (len(str(emoji).strip()) > 16 or any(
                unicodedata.category(c).startswith("C") and c not in "‍️" for c in str(emoji))):
            return dump({"ok": False, "code": "bad_emoji", "message": "An emoji is a few characters, no control characters."})
        cur = http("GET", "/api/machines", None, 20)
        names = [m.get("machine") for m in (cur.get("machines") or [])] if isinstance(cur, dict) else []
        hit = [n for n in names if _norm(n) == _norm(machine)]
        if not hit:
            if not isinstance(cur, dict) or "machines" not in cur:
                return dump(plain(cur if isinstance(cur, dict) else {"ok": False, "code": "bad_answer",
                                                                   "message": "The bridge gave no machine list."}))
            return dump({"ok": False, "code": "unknown_machine", "message": f"No machine '{machine}'.", "machines": names})
        old = next(m for m in cur["machines"] if m.get("machine") == hit[0])
        out = plain(call("PUT", "/api/machines", {"machine": hit[0], "display": display, "emoji": emoji,
                                                  "reset": bool(reset)}, 20))
        ok = isinstance(out, dict) and "machines" in out
        log("set_machine_name", sender, hit[0], "saved" if ok else "refused",
            old={"display": old.get("display"), "emoji": old.get("emoji")},
            new={"display": display, "emoji": emoji, "reset": bool(reset) or None}, why=None if ok else out.get("code"))
        if not ok:
            return dump(out)
        now = next((m for m in out["machines"] if m.get("machine") == hit[0]), {})
        return dump({"ok": True, "machine": hit[0], "display": now.get("display"), "emoji": now.get("emoji")})

    @mcp.tool()
    def app_updates() -> str:
        """The app's Updates view (Settings > Updates): each Mac's auto-update status as its
        updater last wrote it (what it runs, whether it is behind, the last check and
        result), unreachable when that Mac could not be read. Read only."""
        out = http("GET", "/api/fleet/updates", None, 60)
        if not isinstance(out, dict) or "machines" not in out:
            return dump(plain(out if isinstance(out, dict) else {"ok": False, "code": "bad_answer",
                                                               "message": "The bridge gave no update status."}))
        return dump({"ok": True, **out})

    @mcp.tool()
    def session_receipts(session: str, machine: str = "") -> str:
        """What the owner heard or saw of a session's last few replies, newest last, from the
        app's read receipts: per reply its sentence count, how many the owner heard play, whether it
        was on their screen when it came (seen: true, false or null when not known) and if it
        was muted. Read only. Answers only while the owner lets agents know (app setting
        shareSeenStateWithAgents, off by default: the state proved unreliable)."""
        got = http("GET", "/api/settings", None, 15)
        g = ((got.get("scopes") or {}).get("global") or {}) if isinstance(got, dict) else {}
        if (g.get("shareSeenStateWithAgents") or {}).get("value") is not True:
            return dump({"ok": False, "code": "off",
                         "message": "The owner has turned off telling agents what they have seen or heard "
                                    "(app setting shareSeenStateWithAgents)."})
        _rows, row, err = target(session, machine)
        if err:
            return dump(err)
        out = http("GET", sid_path(row, "/receipts"), None, 20)
        if not isinstance(out, list):
            return dump(plain(out if isinstance(out, dict) else {"ok": False, "code": "bad_answer",
                                                               "message": "The bridge gave no receipts."}))
        replies = []
        for t in out:
            if not isinstance(t, dict):
                continue
            r = {k: t.get(k) for k in ("turn_id", "sentences", "heard", "seen", "ended", "first_unheard")}
            if t.get("origin"):
                r["origin"] = t["origin"]
            if t.get("ts"):
                r["when"] = ampm(t["ts"])
            replies.append(r)
        return dump({"ok": True, "session_id": row["session_id"], "name": row.get("name"), "replies": replies})

    # ---------------------------------------------------------------- settings store
    def devices():
        got = http("GET", "/api/devices/status", None, 10)
        return got.get("devices") or [] if isinstance(got, dict) else []

    def pick_device(ref: str):
        """(device_id, name, None) or (None, None, error). "" means the device the owner is using now."""
        devs = devices()
        ref = str(ref or "").strip()
        if not ref:
            act = http("GET", "/api/device/active", None, 10)
            did = act.get("id") if isinstance(act, dict) else None
            if not did:
                return None, None, {"ok": False, "code": "no_device",
                                    "message": "No device is in use right now: pass device (a name or id from app_devices)."}
            name = next((d.get("name") for d in devs if d.get("device_id") == did), act.get("name"))
            return did, name, None
        hit = [d for d in devs if d.get("device_id") == ref] or \
              [d for d in devs if _norm(d.get("name")) and _norm(d.get("name")) == _norm(ref)]
        if len(hit) == 1:
            return hit[0]["device_id"], hit[0].get("name"), None
        if not hit and re.fullmatch(r"dev-[A-Za-z0-9_.-]{1,60}", ref):
            return ref, None, None  # a device id the bridge has not heard from lately
        return None, None, {"ok": False, "code": "ambiguous" if hit else "unknown_device",
                            "message": f"'{ref}' matches {len(hit)} devices; pass its device_id." if hit else
                            f"No device '{ref}'. app_devices lists them.",
                            "devices": [{"name": d.get("name"), "device_id": d.get("device_id")} for d in devs[:10]]}

    @mcp.tool()
    def app_settings(device: str = "", session: str = "") -> str:
        """The owner's app settings kept on the voice bridge, which the app follows on every
        device: sort order, show test sessions, driving mode (drivingMode: short spoken replies
        while the owner drives; drivingAuto, on by default, lets the phone's motion own it, so set
        drivingAuto false first to hold a value by hand), whether agents are told what the owner has seen or heard
        (shareSeenStateWithAgents, off by default), wake phrases, their name for greetings, wake timing (global); transcription choice and hands-free pause (per device); read every
        reply aloud (per session). The iPhone shell's own settings too, per device: the
        Connection screen (linkEnabled, linkMode, and read-only linkStatus with the paired
        Macs) and keepAwake; the phone reports them, and an agent's change shows pending
        until the phone applies it (then applied, or error and refused). Returns each set value
        with when and by whom, and the schema: every key with its scope, allowed values and
        default (readonly: not settable). A key not listed is at its default. device / session
        narrow the answer to one of each. Voice and speed are not here: set_default_voice and
        set_session_voice. "fleet" adds the fleet's own per-agent settings on this Mac (standing
        self clear allowances and open clear requests; self_clear_allow lists every Mac)."""
        got = http("GET", "/api/settings", None, 15)
        if not isinstance(got, dict) or "scopes" not in got:
            return dump(plain(got if isinstance(got, dict) else {"ok": False, "code": "bad_answer",
                                                               "message": "The bridge gave no settings."}))
        want = set()
        if device.strip():
            did, _n, err = pick_device(device)
            if err:
                return dump(err)
            want.add(f"device:{did}")
        if session.strip():
            _rows, row, err = target(session, "")
            if err:
                return dump(err)
            want.add(f"session:{row['session_id']}")
        names = {f"device:{d.get('device_id')}": d.get("name") for d in devices()}
        out = []
        for scope, vals in sorted(got["scopes"].items()):
            if want and scope != "global" and scope not in want:
                continue
            for key, v in sorted((vals or {}).items()):
                if not isinstance(v, dict) or v.get("value") is None:
                    continue  # reset: at its default
                e = {"key": key, "scope": scope, "value": v.get("value"), "by": v.get("by")}
                for x in ("pending", "error", "refused"):  # a phone-applied key (linkMode ...): its state
                    if v.get(x):
                        e[x] = v[x]
                if v.get("applied"):
                    e["applied"] = ampm(v["applied"] / 1000)
                if v.get("updated"):
                    e["when"] = ampm(v["updated"] / 1000)
                if names.get(scope):
                    e["device_name"] = names[scope]
                out.append(e)
        schema = {k: {x: s[x] for x in ("scope", "type", "values", "min", "max", "default", "label", "readonly", "native")
                      if x in s}
                  for k, s in (got.get("schema") or {}).items()}
        res = {"ok": True, "settings": out, "schema": schema}
        if extras:
            try:
                res["fleet"] = extras()
            except Exception:  # noqa: BLE001  the bridge settings still answer
                pass
        return dump(res)

    @mcp.tool()
    def set_app_setting(key: str, sender: str, value: Any = None, device: str = "", session: str = "",
                        reset: bool = False) -> str:
        """Set one of the owner's app settings (app_settings lists the keys, their scope and
        allowed values). The app on their devices follows within about 20 seconds (a roster
        refresh), and the change is logged with your sender. Scope comes from the key:
        global keys need nothing; per-device keys (sttMode, pauseSec) apply to device (a
        name or id from app_devices; empty means the device the owner is using now); per-session
        keys (readAll) need session. reset=true takes the key back to the app's default.
        Settings that gate safety (pairing, approvals, the Bluetooth allow list, permission
        modes) are not settable, and the bridge refuses them. The iPhone's Connection keys
        (linkEnabled, linkMode) and keepAwake are applied by the phone the next time it is in
        contact (pending: true until then); a change that could cut the phone off from the Mac
        is refused (unsafe): link only without a paired Mac or a connected link, Tailscale only
        or the switch off while the phone reports Tailscale not answering. linkStatus (the
        paired Macs) is read only: pairing and removal stay the owner's."""
        err = need_sender(sender)
        if err:
            return dump(err)
        key = str(key or "").strip()
        got = http("GET", "/api/settings", None, 15)
        if not isinstance(got, dict) or "schema" not in got:
            return dump(plain(got if isinstance(got, dict) else {"ok": False, "code": "bad_answer",
                                                               "message": "The bridge gave no settings."}))
        spec = (got.get("schema") or {}).get(key) or {}
        kind = spec.get("scope", "global")
        label, scope = "", "global"
        if kind == "device":
            did, name, err = pick_device(device)
            if err:
                return dump(err)
            scope, label = f"device:{did}", name or did
        elif kind == "session":
            if not session.strip():
                return dump({"ok": False, "code": "bad_args", "message": f"{key} is per session: pass session."})
            _rows, row, err = target(session, "")
            if err:
                return dump(err)
            scope, label = f"session:{row['session_id']}", row.get("name")
        if reset:
            value = None
        elif value is None:
            return dump({"ok": False, "code": "bad_args", "message": "Give value, or reset=true."})
        elif isinstance(value, str) and spec.get("type") in ("bool", "number"):
            try:
                value = json.loads(value.strip().lower() if spec["type"] == "bool" else value)
            except ValueError:
                pass  # the bridge says what it wants
        old = ((got.get("scopes") or {}).get(scope) or {}).get(key) or {}
        out = plain(call("PUT", "/api/settings", {"scope": scope, "values": {key: value}, "by": by(sender)}, 20))
        ok = isinstance(out, dict) and out.get("ok") is True
        log("set_app_setting", sender, scope, ("reset" if reset else "saved") if ok else "refused", key=key,
            old=old.get("value"), new=value, why=None if ok else out.get("code"))
        if not ok:
            return dump(out)
        now = (out.get("values") or {}).get(key) or {}
        res = {"ok": True, "key": key, "scope": scope, "value": now.get("value"), "changed": key in (out.get("changed") or [])}
        if now.get("pending"):
            res["pending"] = True
            res["note"] = "The phone applies it the next time it is in contact; app_settings shows applied or error."
        if label:
            res["for"] = label
        return dump(res)

    # ---------------------------------------------------------- put the owner on the line (voice/bridge/app/appswitch.py)
    @mcp.tool()
    def switch_app_session(session: str, sender: str, machine: str = "", device: str = "") -> str:
        """Put the owner on the line with another agent: their app switches the session it shows and
        talks to, as if the owner had switched themselves. Use it when the owner asks to talk to someone ("put
        Bake Headquarters on", "I want to talk to X"). session: a name, nickname or id, on any Mac
        (machine if two Macs share the name). device: a name or id from app_devices; empty
        means the device the owner is using now. The app says the agent's name so the owner knows who they are
        talking to; that agent's waiting replies are not played (they stay for a play press).
        If the owner is dictating or holding a talk button, the switch waits until the owner lets go. Nothing
        the owner said or typed is sent, cancelled or lost. The command lasts 60 seconds: with the app
        in the background or the phone locked it applies when the app is in front again within
        that time, else it is dropped. Answer: applied true when the app switched within about
        3 seconds; otherwise pending (pages: how many app pages got it)."""
        err = need_sender(sender)
        if err:
            return dump(err)
        _rows, row, err = target(session, machine)
        if not err and row.get("attachable") is False:
            err = {"ok": False, "code": "not_reachable",
                   "message": f"{row.get('name') or 'That session'} cannot be opened in the app right now."}
        if err:
            log("switch_app_session", sender, str(session), "refused", why=err.get("code"))
            return dump(err)
        did, dname = "", None
        if str(device or "").strip():
            did, dname, err = pick_device(device)
            if err:
                log("switch_app_session", sender, row["session_id"], "refused", why=err.get("code"))
                return dump(err)
        out = plain(call("POST", "/api/switch", {"session_id": row["session_id"], "device": did, "by": by(sender),
                                                 "name": row.get("name") or "", "machine": row.get("machine") or ""}, 20))
        ok = isinstance(out, dict) and out.get("ok") is True
        log("switch_app_session", sender, row["session_id"], ("applied" if out.get("applied") else "queued") if ok
            else "refused", name=row.get("name"), target_machine=row.get("machine"),
            device=out.get("device") if ok else did, why=None if ok else out.get("code"))
        if not ok:
            return dump(out)
        res = {"ok": True, "session_id": row["session_id"], "name": row.get("name"), "machine": row.get("machine"),
               "device": dname or out.get("device"), "applied": bool(out.get("applied")), "pages": out.get("pages", 0)}
        if not res["applied"]:
            res["note"] = ("Waiting for the app: it switches when the owner stops talking or the app is in front again, "
                           "within 60 seconds, else it is dropped." if res["pages"] else
                           "No app page is open right now: it switches if the owner opens the app within 60 seconds.")
        return dump(res)

    # ---------------------------------------------------------------- places (voice/bridge/app/places.py)
    # Named places the owner's iPhone watches (region monitoring, no tracking). On arriving or
    # leaves, each allowed, subscribed session gets a fleet wake: "Places: the owner arrived at shop,
    # 2:14 PM." Only agents the owner switched on in the app (Settings > Places) may use these; the
    # bridge refuses everyone else, and no tool here can change that list (the owner only).
    # Coordinates stay on the bridge: agents never get them (an answer here goes into a model's
    # context, off this Mac), and the actions log has none either.
    def place_view(p: dict, st: dict) -> dict:
        s = (st.get("places") or {}).get(p.get("name")) or {}
        out = {"name": p.get("name"), "radius_m": p.get("radius_m"), "by": p.get("by"), "inside": bool(s.get("inside"))}
        if p.get("updated"):
            out["saved"] = ampm(p["updated"] / 1000)
        for k, word in (("enter", "last_arrived"), ("exit", "last_left")):
            if s.get(k):
                out[word] = ampm(s[k])
        return out

    def subs_view(effective: dict, star: dict) -> dict:
        fmt = lambda xs: [x["session"] + (f"@{x['machine']}" if x.get("machine") else "") for x in xs or []]  # noqa: E731
        out = {n: {k: fmt(v.get(k)) for k in ("enter", "exit")} for n, v in (effective or {}).items()}
        if star:
            out["*"] = {k: fmt(star.get(k)) for k in ("enter", "exit")}
        return out

    @mcp.tool()
    def places(sender: str) -> str:
        """The owner's places (named spots like "reading room" their iPhone watches) and where the owner is now:
        each place's name, radius_m, inside (the owner is there now), last_arrived, last_left, who
        saved it; here (the places the owner is at now); allowed (the agents the owner lets know their
        location); and subscriptions: per place and kind (enter = arrives, exit = leaves) the
        sessions that get a message, "*" for every place; dormant: subscriptions of agents the owner
        has not allowed (kept, unused). Only agents the owner allowed in the app (Settings >
        Places) may call this; nobody is allowed by default. An allowed agent with no
        subscriptions of its own hears every arrival and no departures. sender: your session id
        or persona name. Coordinates are never shown. Alerts come from iOS region monitoring:
        about 100 to 200 m sharp and up to a few minutes late."""
        err = need_sender(sender)
        if err:
            return dump(err)
        q = "?by=" + urllib.parse.quote(by(sender))
        got = call("GET", "/api/places" + q, None, 15)
        if not isinstance(got, dict) or "places" not in got:
            out = plain(got if isinstance(got, dict) else {"ok": False, "code": "bad_answer",
                                                           "message": "The bridge gave no places."})
            log("places", sender, "places", "refused", why=out.get("code"))
            return dump(dict(out, ok=False))
        st = http("GET", "/api/places/state" + q, None, 15)
        st = st if isinstance(st, dict) and "places" in st else {}
        fmt = lambda x: x["session"] + (f"@{x['machine']}" if x.get("machine") else "")  # noqa: E731
        return dump({"ok": True, "places": [place_view(p, st) for p in got["places"]],
                     "here": [h.get("place") for h in st.get("here") or []],
                     "allowed": [e.get("name") for e in got.get("allowed") or []],
                     "subscriptions": subs_view(got.get("effective"), (got.get("subs") or {}).get("*")),
                     "dormant": [dict(d, session=fmt(d)) for d in got.get("dormant") or []]})

    @mcp.tool()
    def set_place(name: str, sender: str, lat: float = None, lon: float = None, radius_m: float = None,
                  here: bool = False) -> str:
        """Add or change one of the owner's places, which their iPhone then watches. Either give lat
        and lon (decimal degrees), or here=true to save where their iPhone is right now (the
        Agent Operator app must be open in front with Places on; it takes up to 25 s). radius_m
        is 100 to 2000 (default 150; iOS is only about 100 to 200 m sharp, so use 150 or more).
        Only radius_m: changes the radius of an existing place. name: 1 to 40 characters,
        kept in lower case ("shop", "home"). The phone picks up the change the next time the
        app is open. Only agents the owner allowed in the app (Settings > Places)."""
        err = need_sender(sender)
        if err:
            return dump(err)
        ref = urllib.parse.quote(str(name or "").strip().lower(), safe="")
        if not ref:
            return dump({"ok": False, "code": "bad_args", "message": "Give the place's name."})
        if here:
            body = {"by": by(sender), **({"radius_m": radius_m} if radius_m is not None else {})}
            out = plain(call("POST", f"/api/places/{ref}/here", body, 45))
            how = "here"
        else:
            if (lat is None) != (lon is None) or (lat is None and radius_m is None):
                return dump({"ok": False, "code": "bad_args", "message": "Give lat and lon, or here=true, or radius_m."})
            # radius_m alone: the bridge keeps the place's spot (agents never see coordinates)
            out = plain(call("PUT", f"/api/places/{ref}",
                             {"lat": lat, "lon": lon, "radius_m": radius_m, "by": by(sender)}, 20))
            how = "coordinates"
        ok = isinstance(out, dict) and out.get("ok") is True
        log("set_place", sender, str(name), "saved" if ok else "refused", how=how,
            radius_m=(out.get("place") or {}).get("radius_m") if ok else radius_m, why=None if ok else out.get("code"))
        if not ok:
            return dump(dict(out, ok=False))
        p = out.get("place") or {}
        res = {"ok": True, "name": p.get("name"), "radius_m": p.get("radius_m")}
        if out.get("accuracy_m") is not None:
            res["fix_accuracy_m"] = out["accuracy_m"]
        return dump(res)

    @mcp.tool()
    def remove_place(name: str, sender: str) -> str:
        """Remove one of the owner's places: their iPhone stops watching it (the next time the app is
        open) and its subscriptions go with it. Only agents the owner allowed (Settings > Places)."""
        err = need_sender(sender)
        if err:
            return dump(err)
        ref = urllib.parse.quote(str(name or "").strip().lower(), safe="")
        out = plain(call("DELETE", f"/api/places/{ref}?by=" + urllib.parse.quote(by(sender)), None, 20))
        ok = isinstance(out, dict) and out.get("ok") is True
        log("remove_place", sender, str(name), "removed" if ok else "refused", why=None if ok else out.get("code"))
        return dump(out if ok else dict(out, ok=False))

    @mcp.tool()
    def subscribe_place(place: str, kind: str, session: str, sender: str, machine: str = "",
                        remove: bool = False) -> str:
        """Choose which session hears when the owner arrives at or leaves a place. place: a place's
        name, or "*" for every place. kind: enter (arrives), exit (leaves) or both. session: its
        name, nickname or id (add machine when two Macs share the name); it gets a fleet wake
        like "Places: the owner arrived at reading room, 2:14 PM." remove=true takes it off. Only agents
        The owner allowed in the app (Settings > Places) may call this, and only allowed sessions
        hear anything: a subscription for one the owner has not allowed is kept but dormant (the answer
        says so) until the owner allows it. An allowed agent with no subscriptions of its own hears
        every arrival and no departures; once it has any, exactly those apply."""
        err = need_sender(sender)
        if err:
            return dump(err)
        if str(kind) not in ("enter", "exit", "both"):
            return dump({"ok": False, "code": "bad_kind", "message": "kind is enter, exit or both."})
        _rows, row, err = target(session, machine)
        if err and not remove:
            log("subscribe_place", sender, str(session), "refused", why=err.get("code"), place=place)
            return dump(err)
        # fleet wake finds a persona by name and anything else by its id (followed across /clear)
        ref = (row.get("persona") or row["session_id"]) if row else str(session).strip()
        where = (row.get("machine") or "") if row else str(machine or "")
        body = {"place": str(place).strip(), "kind": kind, "session": ref, "remove": bool(remove), "by": by(sender)}
        out = plain(call("POST", "/api/places/subscribe", dict(body, machine=where), 20))
        if remove and isinstance(out, dict) and out.get("ok") and where:
            # stored without a machine (the operator default, or this Mac): take that off as well
            plain(call("POST", "/api/places/subscribe", dict(body, machine=""), 20))
        ok = isinstance(out, dict) and out.get("ok") is True
        log("subscribe_place", sender, ref, ("unsubscribed" if remove else "subscribed") if ok else "refused",
            place=place, kind=kind, target_machine=where, why=None if ok else out.get("code"))
        if not ok:
            return dump(dict(out, ok=False))
        return dump({"ok": True, "place": out.get("place"), "kind": kind, "session": ref,
                     **({"name": row.get("name")} if row and row.get("name") != ref else {}),
                     **({"machine": where} if where else {}), "subscribed": not remove,
                     **({"dormant": True, "message": out.get("message")} if out.get("dormant") else {})})

    # ---------------------------------------------------------------- hardware buttons
    # What each Bluetooth button does lives on the phone (Settings > Bluetooth buttons) and on
    # the bridge as the per-device setting buttonMap, checked there against the one button
    # catalogue (voice/web/buttonactions.js). Choosing a device ("Use as my button") and the
    # Bluetooth write allow list stay human only: these tools change only what an existing
    # button of an existing device does.
    BUTTON_ALIASES = {"main": "ptt", "big": "ptt", "bigbutton": "ptt", "talk": "ptt", "talkbutton": "ptt", "ptt": "ptt",
                      "channelup": "ch_up", "chup": "ch_up", "up": "ch_up", "channeldown": "ch_down", "chdown": "ch_down",
                      "down": "ch_down"}
    TARGET_WORDS = {"screen": "the session on screen", "operator": "the operator", "last": "the session the owner last spoke to"}

    def button_state(device: str):
        """(scope, device label, map or None, schema entry, None) or (.., error)."""
        got = http("GET", "/api/settings", None, 15)
        if not isinstance(got, dict) or "schema" not in got:
            return None, None, None, None, plain(got if isinstance(got, dict) else {"ok": False, "code": "bad_answer",
                                                                                    "message": "The bridge gave no settings."})
        spec = (got.get("schema") or {}).get("buttonMap")
        if not spec or not spec.get("actions"):
            return None, None, None, None, {"ok": False, "code": "bridge_needs_update", "message": OLD_BRIDGE}
        did, name, err = pick_device(device)
        if err:
            return None, None, None, None, err
        scope = f"device:{did}"
        cur = (((got.get("scopes") or {}).get(scope) or {}).get("buttonMap") or {})
        return scope, name or did, cur.get("value"), spec, None

    COUNT_WORDS = {"double": 2, "twice": 2, "two": 2, "triple": 3, "three": 3, "thrice": 3, "four": 4, "quadruple": 4,
                   "five": 5, "six": 6, "seven": 7, "eight": 8, "nine": 9, "ten": 10}

    def press_count(slot: str):
        """ "double", "double press", "triple", "3", "4 presses" -> 3; None when not a count."""
        w = re.sub(r"\b(press|presses|tap|taps|click|clicks)\b", " ", str(slot or "").lower()).split()
        if len(w) != 1:
            return None
        n = int(w[0]) if w[0].isdigit() else COUNT_WORDS.get(w[0])
        return n if n and 2 <= n <= 10 else None

    def count_words(n: int) -> str:
        return {2: "Double press", 3: "Triple press"}.get(n, f"{n} presses")

    def action_view(a, spec):
        if not a:
            return {"id": None, "label": "Nothing"}
        if str(a).startswith("agent:"):
            return {"id": a, "label": "One agent", "session_id": a[6:]}
        e = next((x for x in spec["actions"] if x["id"] == a), None) or {"id": a, "label": a}
        out = {"id": a, "label": e.get("label")}
        if e.get("locked") and e["locked"] != "yes":
            out["locked_note"] = e.get("note")
        return out

    @mcp.tool()
    def app_buttons(device: str = "") -> str:
        """What each of the owner's Bluetooth push-to-talk buttons does on their phone (the Agent
        Operator iPhone app, Settings > Bluetooth buttons): per button key (ptt = the big talk
        button, ch_up, ch_down, or b1, b2 for learned buttons) its press action and its hold
        action, where "Hold to talk" goes, and every action you may assign (with press / hold,
        and a note when it needs the app open or the lock screen talk switch). device: the phone
        (a name or id from app_devices; empty means the device the owner is using now). Change one with
        set_button_action."""
        scope, label, m, spec, err = button_state(device)
        if err:
            return dump(err)
        choices = [{**{k: a.get(k) for k in ("id", "label", "group", "press", "hold")},
                    **({"locked_note": a["note"]} if a.get("locked") != "yes" else {})} for a in spec["actions"]]
        if not m or not m.get("devices"):
            return dump({"ok": True, "device": label, "buttons": [], "choices": choices,
                         "message": "No Bluetooth button on this phone yet: the owner adds one themselves in the app "
                                    "(Bluetooth lab > Use as my button); its buttons show here once the app has seen it."})
        buttons = []
        defaults = (spec.get("presses") or {}).get("defaults") or {}
        side_defaults = (spec.get("presses") or {}).get("sideDefaults") or {}
        for bid, d in m["devices"].items():
            for key, b in (d.get("buttons") or {}).items():
                row = {"bluetooth_device": d.get("name") or bid, "bluetooth_id": bid, "button": key,
                       "press": action_view(b.get("press"), spec), "hold": action_view(b.get("hold"), spec)}
                talk = b.get("hold") in ("talk", "quiet")
                # Every button counts quick presses (side buttons too, default nothing);
                # a talk button's single press pauses or resumes the reply.
                mine = b.get("presses") or {}
                dflt = defaults if talk else side_defaults
                row["presses"] = {count_words(n): action_view(mine[str(n)] if str(n) in mine else dflt.get(str(n)), spec)
                                  for n in range(2, 6)}
                if talk:
                    row["press"] = {"id": None, "label": "One press pauses or resumes the agent speaking"}
                buttons.append(row)
        return dump({"ok": True, "device": label, "talk_goes_to": TARGET_WORDS.get(m.get("target"), m.get("target")),
                     "buttons": buttons, "choices": choices,
                     "note": "Send, Send silently, Cancel this dictation and Move to the text field act on whatever the owner is "
                             "dictating, whichever button or the on-screen mic started it. Every button's quick presses "
                             "(presses: double, triple, 4 and 5 shown; up to 10) can each be any press action or one agent "
                             "(a side button's default: nothing). Go back / Skip forward act a sentence at a time while a "
                             "reply speaks; Faster / Slower step 0.5x for the rest of that reply (held: every 0.8 s); "
                             "set one with set_button_action slot=\"double\" (or \"triple\", \"4\", ...)."})

    @mcp.tool()
    def set_button_action(button: str, slot: str, action: str, sender: str, device: str = "", bluetooth_device: str = "") -> str:
        """Change what one of the owner's Bluetooth buttons does, when the owner asks (app_buttons shows them
        and the choices). button: its key (ptt, ch_up, ch_down, b1, ...) or plain words ("big
        button", "channel up", "channel down"). slot: "press" or "hold", or a press count:
        "double", "triple", "4" ... "10" (quick presses; on a talk button by default n presses pick
        pinned agent n - 1, a double press pinned agent 1; while a reply is playing (not paused) a
        double press goes to the next message whatever it is set to, unless the device setting
        doublePressNext is off (set_app_setting); a map saved before the press defaults changed
        keeps its double press = swap to the previous agent; on a side button they do nothing until
        set). action: an action id or
        its words from app_buttons' choices (e.g. "cancel", "Send silently (reply waits)",
        "Talk to the operator", "Swap to the previous agent"), or "nothing"; on a press count also
        "agent:<session id>" or "agent:<session name>" for one agent. device: the phone (empty: the one the owner is using
        now). bluetooth_device: only when the phone has two buttons. The phone takes it the next
        time the app syncs its settings (about 20 seconds while it is open; at the next unlock if
        the phone is locked); their own choice in Settings wins if the owner changes it after. Adding or
        removing a button device and the Bluetooth allow list are theirs alone: not here."""
        err = need_sender(sender)
        if err:
            return dump(err)
        slot = str(slot or "").strip().lower()
        count = press_count(slot)
        if slot not in ("press", "hold") and not count:
            return dump({"ok": False, "code": "bad_args", "message": "slot is press or hold, or a press count: double, triple, 4 ... 10."})
        scope, label, m, spec, err = button_state(device)
        if err:
            return dump(err)
        if not m or not m.get("devices"):
            return dump({"ok": False, "code": "no_button", "message": "No Bluetooth button on this phone yet: the owner adds one "
                         "themselves in the app (Bluetooth lab > Use as my button)."})
        devs = m["devices"]
        if bluetooth_device.strip():
            want = _norm(bluetooth_device)
            ids = [i for i, d in devs.items() if i == bluetooth_device.strip() or _norm(d.get("name")) == want]
        else:
            ids = list(devs)
        if len(ids) != 1:
            return dump({"ok": False, "code": "ambiguous" if ids else "unknown_device",
                         "message": "Say which Bluetooth button (bluetooth_device): " + ", ".join(d.get("name") or i for i, d in devs.items()),
                         "bluetooth_devices": [{"name": d.get("name"), "id": i} for i, d in devs.items()]})
        bid = ids[0]
        keys = list((devs[bid].get("buttons") or {}).keys())
        b = str(button or "").strip()
        key = b if b in keys else next((k for k in keys if _norm(k) == _norm(b)), None) or (
            BUTTON_ALIASES.get(_norm(b)) if BUTTON_ALIASES.get(_norm(b)) in keys else None)
        if not key:
            return dump({"ok": False, "code": "unknown_button", "message": f"No button '{b}'. Its buttons: {', '.join(keys)}."})
        a = str(action or "").strip()
        cur_b = devs[bid]["buttons"][key]
        if _norm(a) in ("", "nothing", "none", "off"):
            act = None
        elif count and a.lower().startswith("agent:"):
            want = a[6:].strip()
            _, row, err = target(want, "")
            if err:
                return dump(err)
            act = "agent:" + str(row["session_id"])
        else:
            hit = [x for x in spec["actions"] if x["id"] == a] or [x for x in spec["actions"] if _norm(x["id"]) == _norm(a) or _norm(x["label"]) == _norm(a)]
            if len(hit) != 1:
                return dump({"ok": False, "code": "unknown_action", "message": f"No action '{a}'. app_buttons lists the choices."})
            if not hit[0].get("press" if count else slot):
                where = [w for w in ("press", "hold") if hit[0].get(w)]
                return dump({"ok": False, "code": "wrong_slot",
                             "message": f"'{hit[0]['label']}' cannot go on a {slot}; it goes on: {', '.join(where) or 'nothing here'}."})
            act = hit[0]["id"]
        new = json.loads(json.dumps(m))
        nb = new["devices"][bid]["buttons"][key]
        if count:
            presses = dict(nb.get("presses") or {})
            talk = cur_b.get("hold") in ("talk", "quiet")
            defaults = (spec.get("presses") or {}).get("defaults" if talk else "sideDefaults") or {}
            old = presses.get(str(count), defaults.get(str(count)))
            presses[str(count)] = act
            nb["presses"] = presses
            slot = count_words(count).lower()
        else:
            old = nb.get(slot)
            nb[slot] = act
        out = plain(call("PUT", "/api/settings", {"scope": scope, "values": {"buttonMap": new}, "by": by(sender)}, 20))
        ok = isinstance(out, dict) and out.get("ok") is True
        log("set_button_action", sender, scope, "saved" if ok else "refused", button=key, slot=slot, old=old, new=act,
            why=None if ok else out.get("code"))
        if not ok:
            return dump(out)
        res = {"ok": True, "device": label, "bluetooth_device": devs[bid].get("name") or bid, "button": key, "slot": slot,
               "action": action_view(act, spec), "was": action_view(old, spec), "changed": "buttonMap" in (out.get("changed") or []),
               "applies": "The phone takes it the next time the app syncs (about 20 seconds while it is open; at the next unlock if locked)."}
        return dump(res)

    return mcp
