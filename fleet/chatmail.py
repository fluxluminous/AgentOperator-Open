#!/usr/bin/env python3
"""The chat courier (F-172 stage 1, 2026-12-13): carries messages from the owner's claude.ai chats
into the fleet's own inbox, and his sign-in approvals to the cloud mailbox.

Design: .agent/handoff/chat-to-fleet-messaging-design-2026-12-13.md. The cloud side is
cloud/chat-relay (a Cloudflare Worker); this side connects OUT to it with the Mac key, so no port
is opened on any Mac. It runs as a thread inside the fleet dashboard (`fleet.py dashboard`, the
process that already runs the heartbeat), not as a program of its own: a new program that reaches
the network would raise a macOS dialog, and the dashboard already runs on the operator Mac.

Off by default. It does nothing unless, on the operator Mac, fleet/config.json holds
"chat_messaging": true and "chat_relay_url": "https://...", and the Mac key file exists
(~/.agentoperator/fleet/chat/mac.key, 0600, made by `fleet.py chat setup`; never in the Keychain).
"fleet.py chat off" is the kill switch: the courier stops at its next turn and the mailbox holds
everything until it is on again.

What it does each turn:
  - a waiting sign-in: one approval card in the Agent Operator app (app only, no Mac dialog; only
    a paired device answers). Allow names the account with the next free label (Personal, Work,
    Shop). A fourth account is refused. Nothing is approved on timeout.
  - a message: checked again here (an account this Mac approved, size, ten in ten minutes, the same
    text to the same agent in ten minutes is a repeat), then delivered with the fleet's own sender
    kind "chat" (fleet.py _chat_deliver), which wakes the agent by the usual rules; the one-sentence
    answer goes back to the chat.
  - every SNAPSHOT_EVERY_S: the names snapshot (spoken name, delivery ref, working, waiting or idle);
    hidden agents and summaries left out.
  - stage 2 (2026-12-16): a conversation he asked a chat to pass on (kind , 60,000
    characters at most) is delivered the same way and saved as a file for the agent; an agent's
    answer to his chat (fleet.py checks it: a chat message reached that agent in the last 48 hours,
    six an hour, 1,500 characters) waits in chat/outbox.jsonl and goes up at the next turn, where
    read_inbox shows it.
The log (chat/log.jsonl) never holds message text.

  python3 fleet/fleet.py chat status | setup | on | off | accounts | revoke <label>
"""

import hashlib
import json
import os
import re
import secrets
import threading
import time
from pathlib import Path

SWITCH_KEY = "chat_messaging"           # fleet/config.json, true = on (default off)
URL_KEY = "chat_relay_url"
LABELS = ("Personal", "Work", "Shop")
MAX_ACCOUNTS = 3
MAX_TEXT = 2000
MAX_CONVO = 60000
MAX_REPLY = 1500
OUTBOX_KEEP_S = 7 * 86400
SEND_CAP, SEND_WINDOW_S, REPEAT_WINDOW_S = 10, 600, 600
APPROVAL_TIMEOUT_S = 600
SNAPSHOT_EVERY_S = 120
POLL_WAIT_S = 25
LOG_KEEP_S = 30 * 86400
DONE_KEEP = 500

WORKING = ("working",)
WAITING = ("needs_attention", "blocked")


def default_dir() -> Path:
    return Path.home() / ".agentoperator" / "fleet" / "chat"


def default_config() -> Path:
    return Path(__file__).resolve().parent / "config.json"


def _read_json(p: Path, default):
    try:
        v = json.loads(p.read_text())
        return v if isinstance(v, type(default)) else default
    except (OSError, ValueError):
        return default


def _write_json(p: Path, v) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(p.suffix + ".tmp")
    tmp.write_text(json.dumps(v, indent=1))
    os.replace(tmp, p)


def _clean(s, n: int = 80) -> str:
    return re.sub(r"[\x00-\x1f\x7f]+", " ", str(s or "")).strip()[:n]


class Settings:
    """The switch, the mailbox address and the Mac key. Nothing here is ever printed but the
    key's sha256 (what the Worker keeps)."""

    def __init__(self, chat_dir: Path = None, config: Path = None):
        self.dir = Path(chat_dir or default_dir())
        self.config = Path(config or default_config())

    def _cfg(self) -> dict:
        return _read_json(self.config, {})

    def on(self) -> bool:
        return self._cfg().get(SWITCH_KEY) is True

    def url(self) -> str:
        u = str(self._cfg().get(URL_KEY) or "").strip().rstrip("/")
        return u if u.startswith("https://") else ""

    def set_switch(self, on: bool) -> None:
        c = self._cfg()
        c[SWITCH_KEY] = bool(on)
        _write_json(self.config, c)

    @property
    def key_file(self) -> Path:
        return self.dir / "mac.key"

    def key(self) -> str:
        try:
            return self.key_file.read_text().strip()
        except OSError:
            return ""

    def setup(self) -> str:
        """Makes the Mac key once (0600). Returns its sha256 for the Worker's secret."""
        if not self.key():
            self.dir.mkdir(parents=True, exist_ok=True)
            fd = os.open(self.key_file, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
            with os.fdopen(fd, "w") as f:
                f.write(secrets.token_urlsafe(32))
        return hashlib.sha256(self.key().encode()).hexdigest()

    def ready(self) -> str:
        """'' when the courier may run, else why not, in plain words."""
        if not self.on():
            return "chat messages are off"
        if not self.url():
            return "no chat mailbox address is set"
        if not self.key():
            return "this Mac has no chat key yet"
        return ""


class Relay:
    """The mailbox over HTTPS, outbound only. Python's own urllib; no new dependency."""

    def __init__(self, url: str, key: str):
        self.url, self.key = url, key

    def post(self, path: str, body: dict, timeout: float = 15) -> dict:
        import urllib.request
        req = urllib.request.Request(self.url + path, data=json.dumps(body).encode(), method="POST",
                                     headers={"Authorization": f"Bearer {self.key}",
                                              "Content-Type": "application/json",
                                              "User-Agent": "ao-chat-courier/1"})
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                return json.loads(r.read() or b"{}")
        except Exception as e:  # noqa: BLE001  urllib raises HTTPError for 4xx: read its body
            body = getattr(e, "read", None)
            if callable(body):
                try:
                    return dict(json.loads(body() or b"{}"), http_error=getattr(e, "code", 0))
                except ValueError:
                    pass
            raise


class LiveRelay:
    """A Relay that reads the address and key at each call, so `chat on` or a new address takes
    effect without restarting the dashboard."""

    def __init__(self, settings: Settings):
        self.settings = settings

    def post(self, path: str, body: dict, timeout: float = 15) -> dict:
        return Relay(self.settings.url(), self.settings.key()).post(path, body, timeout)


def group_of(state: str) -> str:
    s = str(state or "")
    return "working" if s in WORKING else "waiting" if s in WAITING else "idle"


def say_for(status: str, name: str, why: str = "") -> str:
    """The one sentence the chat reads back."""
    n = _clean(name, 60) or "that agent"
    return {
        "woken": f"Sent to {n}; it is on it now.",
        "queued_busy": f"Sent to {n}; it is busy and will see it when its turn ends.",
        "queued_unsent_text": f"Sent to {n}; it will see it as soon as its screen is free.",
        "queued_held": f"Sent to {n}; it will see it when your conversation with it pauses.",
        "queued_rate_limited": f"Sent to {n}; it has had many wake-ups this hour, so it sees it on its next turn.",
        "queued_cannot_wake": f"{n} is not running; held in its inbox for its next start.",
        "not_requested": f"{n} is not running; held in its inbox for its next start.",
        "no_such_session": f"No agent called {n} on your Macs. Nothing sent.",
        "ambiguous": f"{n} is on two Macs; say which one. Nothing sent.",
        "mac_offline": f"Not sent: the Mac that runs {n} is not answering. Try again later.",
        "not_approved": "Not sent: this Claude account is not approved on your Macs.",
        "too_long": "Too long: keep it under 2,000 characters. Nothing sent.",
        "too_long_convo": "Too long for one send: send it in parts of at most 60,000 characters. Nothing sent.",
        "capped": "That is 10 messages in ten minutes from this account; wait a few minutes. Nothing sent.",
        "repeat": f"Already sent that to {n} a moment ago; not sent again.",
        "off": "Chat messages are switched off on your Macs. Nothing sent.",
    }.get(status, f"Not sent to {n}: something went wrong on your Mac. Try again in a minute.")


class Courier:
    """One courier. ops is the fleet: names() -> [{name, ref, state}], deliver(ref, text, account,
    chat_id) -> {status, why}, ask(question, title, timeout) -> "allow" | "deny" | ..., tz() -> str.
    relay: post(path, body, timeout) -> dict. Everything that reaches the outside goes through
    relay; everything that reaches a session goes through ops.deliver."""

    def __init__(self, relay, ops, settings: Settings, clock=time.time, threads: bool = True):
        self.relay, self.ops, self.settings, self.clock = relay, ops, settings, clock
        self.threads = threads
        self.asking = set()          # sign-ins with a card up now
        self.last_snapshot = 0.0
        self.lock = threading.Lock()

    # ---- files
    @property
    def accounts_file(self) -> Path:
        return self.settings.dir / "accounts.json"

    def accounts(self) -> list:
        """[{label, since}] this Mac approved and has not revoked."""
        return [a for a in _read_json(self.accounts_file, {}).get("accounts", []) if isinstance(a, dict)]

    def _save_accounts(self, rows: list) -> None:
        _write_json(self.accounts_file, {"accounts": rows})

    def log(self, **row) -> None:
        p = self.settings.dir / "log.jsonl"
        p.parent.mkdir(parents=True, exist_ok=True)
        row = {"ts": round(self.clock(), 3), **row}
        assert "text" not in row  # the log never holds message text
        with p.open("a") as f:
            f.write(json.dumps(row) + "\n")

    def _state(self) -> dict:
        return _read_json(self.settings.dir / "state.json", {})

    def _save_state(self, st: dict) -> None:
        _write_json(self.settings.dir / "state.json", st)

    # ---- one turn
    def turn(self, wait: float = POLL_WAIT_S) -> dict:
        """One poll and what it brought. Returns counts, for the log and tests."""
        why = self.settings.ready()
        if why:
            return {"skipped": why}
        self.pending_revokes()
        self.push_replies()
        if self.clock() - self.last_snapshot >= SNAPSHOT_EVERY_S:
            self.snapshot()
        ev = self.relay.post("/mac/poll", {"wait": wait}, timeout=wait + 15)
        if ev.get("http_error"):
            return {"error": ev.get("http_error")}
        out = {"signins": 0, "messages": 0}
        for s in ev.get("signins") or []:
            pid = _clean(s.get("pid"), 64)
            if pid and pid not in self.asking:
                out["signins"] += 1
                self.asking.add(pid)
                if self.threads:
                    threading.Thread(target=self.signin, args=(pid,), daemon=True,
                                     name="chat-signin").start()
                else:
                    self.signin(pid)
        for m in ev.get("messages") or []:
            out["messages"] += 1
            self.message(m)
        return out

    def snapshot(self) -> None:
        rows = []
        for n in self.ops.names():
            if n.get("hidden"):
                continue
            rows.append({"name": _clean(n.get("name"), 60), "ref": _clean(n.get("ref") or n.get("name"), 80),
                         "group": group_of(n.get("state"))})
        self.relay.post("/mac/snapshot", {"names": rows[:200], "tz": self.ops.tz()})
        self.last_snapshot = self.clock()

    def signin(self, pid: str) -> None:
        try:
            with self.lock:
                live = self.accounts()
                taken = {a.get("label", "").casefold() for a in live}
                label = next((x for x in LABELS if x.casefold() not in taken), "")
            if len(live) >= MAX_ACCOUNTS or not label:
                self.relay.post("/mac/signin", {"pid": pid, "decision": "deny"})
                self.log(event="signin", outcome="refused", why="three accounts already")
                return
            question = (f"A Claude account wants to message your agents from claude.ai chat. "
                        f"Allow it as your {label} account? This connects whichever Claude account "
                        "you are adding it from; tap Allow only if you just added the Agent "
                        "Operator connector there.")
            answer = self.ops.ask(question, "Claude chat sign-in", APPROVAL_TIMEOUT_S)
            decision = "allow" if answer == "allow" else "deny"
            res = self.relay.post("/mac/signin", {"pid": pid, "decision": decision, "label": label})
            ok = decision == "allow" and res.get("status") == "approved"
            if ok:
                with self.lock:
                    self._save_accounts(self.accounts() + [{"label": label, "since": round(self.clock())}])
            self.log(event="signin", outcome="approved" if ok else "refused", account=label,
                     why="" if ok else str(answer if decision == "deny" else res.get("why"))[:80])
        except Exception as e:  # noqa: BLE001  a card that failed is a no, never a yes
            self.log(event="signin", outcome="error", why=type(e).__name__)
        finally:
            self.asking.discard(pid)

    def _refuse(self, m: dict, status: str, name: str) -> None:
        self.relay.post("/mac/result", {"id": m.get("id"), "status": status, "say": say_for(status, name)})
        self.log(event="message", id=_clean(m.get("id"), 64), account=_clean(m.get("account"), 24),
                 to=_clean(m.get("to")), outcome="refused", why=status, chars=len(str(m.get("text") or "")))

    def message(self, m: dict) -> None:
        mid = _clean(m.get("id"), 64)
        name = _clean(m.get("name") or m.get("to"), 60)
        ref = _clean(m.get("to"), 80)
        account = _clean(m.get("account"), 24)
        text = str(m.get("text") or "")
        convo = m.get("kind") == "conversation"
        st = self._state()
        done = st.get("done") or {}
        if mid in done:  # handed twice (a lease ran out): the same answer, delivered once
            self.relay.post("/mac/result", {"id": mid, "status": done[mid], "say": say_for(done[mid], name)})
            return
        if not self.settings.on():
            return self._refuse(m, "off", name)
        if account.casefold() not in {a.get("label", "").casefold() for a in self.accounts()}:
            return self._refuse(m, "not_approved", name)
        if not text.strip() or len(text) > (MAX_CONVO if convo else MAX_TEXT):
            return self._refuse(m, "too_long_convo" if convo else "too_long", name)
        now = self.clock()
        sends = [s for s in st.get("sends") or [] if now - float(s.get("at") or 0) < max(SEND_WINDOW_S, REPEAT_WINDOW_S)]
        digest = hashlib.sha256(f"{ref.casefold()}\n{text}".encode()).hexdigest()
        mine = [s for s in sends if s.get("account") == account.casefold()]
        if any(s.get("digest") == digest for s in mine):
            return self._refuse(m, "repeat", name)
        if len([s for s in mine if now - s["at"] < SEND_WINDOW_S]) >= SEND_CAP:
            return self._refuse(m, "capped", name)
        try:
            if convo:
                r = self.ops.deliver(ref, text, account, mid, title=_clean(m.get("title"), 120),
                                     note=_clean(m.get("note"), 500))
            else:
                r = self.ops.deliver(ref, text, account, mid)
        except Exception as e:  # noqa: BLE001
            r = {"status": "failed", "why": type(e).__name__}
        status = str(r.get("status") or "failed")
        sends.append({"at": now, "account": account.casefold(), "digest": digest})
        done[mid] = status
        st["sends"], st["done"] = sends, dict(list(done.items())[-DONE_KEEP:])
        self._save_state(st)
        self.relay.post("/mac/result", {"id": mid, "status": status, "say": say_for(status, name)})
        self.log(event="conversation" if convo else "message", id=mid, account=account, to=ref,
                 outcome=status, chars=len(text), waited_s=round(max(0.0, now - float(m.get("created") or now))))

    # ---- answers from agents (fleet.py _chat_reply checked them; add_reply put them here)
    def push_replies(self) -> None:
        rows = _outbox(self.settings)
        if not rows:
            return
        st = self._state()
        sent = st.get("replied") or []
        now = self.clock()
        keep = []
        for r in rows:
            rid = _clean(r.get("id"), 64)
            if not rid or now - float(r.get("at") or now) > OUTBOX_KEEP_S:
                continue
            if rid in sent:
                continue
            try:
                res = self.relay.post("/mac/reply", {"id": rid, "text": str(r.get("text") or "")[:MAX_REPLY],
                                                     "from_name": _clean(r.get("from_name"), 60),
                                                     "from_ref": _clean(r.get("from_ref"), 80),
                                                     "account": _clean(r.get("account"), 24)})
            except Exception as e:  # noqa: BLE001  offline: kept for the next turn
                self.log(event="reply", id=rid, outcome="error", why=type(e).__name__)
                keep.append(r)
                continue
            if res.get("http_error"):
                keep.append(r)
                continue
            sent.append(rid)
            self.log(event="reply", id=rid, from_=_clean(r.get("from_ref"), 80), outcome="sent",
                     chars=len(str(r.get("text") or "")))
        st["replied"] = sent[-DONE_KEEP:]
        self._save_state(st)
        with _OutboxLock(self.settings):  # rows added meanwhile stay
            now_rows = _outbox(self.settings)
            done = set(st["replied"])
            _write_outbox(self.settings, [r for r in now_rows if _clean(r.get("id"), 64) not in done
                                          and now - float(r.get("at") or now) <= OUTBOX_KEEP_S])

    # ---- revoke (asked for by `fleet.py chat revoke`, done by the courier)
    def pending_revokes(self) -> None:
        p = self.settings.dir / "revoke.json"
        want = _read_json(p, {}).get("labels") or []
        if not want:
            return
        left = []
        for label in want:
            try:
                self.relay.post("/mac/revoke", {"label": label})
                self.log(event="revoke", account=_clean(label, 24), outcome="done")
            except Exception:  # noqa: BLE001  tried again next turn
                left.append(label)
        _write_json(p, {"labels": left})

    def run(self, stop: threading.Event = None, sleep=time.sleep) -> None:
        """The dashboard thread. Never raises; backs off on errors; idles while off."""
        stop = stop or threading.Event()
        back = 5.0
        while not stop.is_set():
            try:
                out = self.turn()
                if out.get("skipped"):
                    sleep(60)
                    continue
                back = 5.0
                if out.get("error"):
                    sleep(30)
            except Exception as e:  # noqa: BLE001  offline, mailbox down: wait and try again
                try:
                    self.log(event="poll", outcome="error", why=type(e).__name__)
                except Exception:  # noqa: BLE001
                    pass
                sleep(back)
                back = min(back * 2, 300.0)


class _OutboxLock:
    """Across processes: the courier thread rewrites the outbox while `fleet.py chat reply-in`
    (another process) may append to it."""

    def __init__(self, settings: Settings):
        self.p = settings.dir / "outbox.lock"

    def __enter__(self):
        import fcntl
        self.p.parent.mkdir(parents=True, exist_ok=True)
        self.f = open(self.p, "a")
        fcntl.flock(self.f, fcntl.LOCK_EX)
        return self

    def __exit__(self, *a):
        import fcntl
        fcntl.flock(self.f, fcntl.LOCK_UN)
        self.f.close()


def _outbox_file(settings: Settings) -> Path:
    return settings.dir / "outbox.jsonl"


def _outbox(settings: Settings) -> list:
    try:
        lines = _outbox_file(settings).read_text().splitlines()
    except OSError:
        return []
    out = []
    for x in lines:
        try:
            v = json.loads(x)
        except ValueError:
            continue
        if isinstance(v, dict):
            out.append(v)
    return out


def _write_outbox(settings: Settings, rows: list) -> None:
    """Called with _OutboxLock held."""
    p = _outbox_file(settings)
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write("".join(json.dumps(r) + "\n" for r in rows))
    os.replace(tmp, p)


def add_reply(settings: Settings, text: str, from_name: str, from_ref: str, account: str,
              clock=time.time) -> dict:
    """An agent's answer to his chat, already checked by the fleet, queued for the courier
    (operator Mac only; the file is 0600 and holds the text until it is up, at most 7 days)."""
    text = str(text or "").strip()[:MAX_REPLY]
    if not text:
        return {"ok": False, "why": "empty"}
    row = {"id": f"{int(clock() * 1000):014d}-{secrets.token_hex(3)}", "at": round(clock(), 3),
           "text": text, "from_name": _clean(from_name, 60), "from_ref": _clean(from_ref, 80),
           "account": _clean(account, 24)}
    p = _outbox_file(settings)
    with _OutboxLock(settings):
        p.parent.mkdir(parents=True, exist_ok=True)
        fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_APPEND, 0o600)
        with os.fdopen(fd, "a") as f:
            f.write(json.dumps(row) + "\n")
    return {"ok": True, "id": row["id"]}


def revoke(settings: Settings, label: str) -> dict:
    """Stop one account at once on this Mac; the mailbox is told at the courier's next turn."""
    acc = _read_json(settings.dir / "accounts.json", {}).get("accounts", [])
    keep = [a for a in acc if str(a.get("label", "")).casefold() != label.casefold()]
    if len(keep) == len(acc):
        return {"ok": False, "why": f"no account called {label}"}
    _write_json(settings.dir / "accounts.json", {"accounts": keep})
    p = settings.dir / "revoke.json"
    want = _read_json(p, {}).get("labels") or []
    _write_json(p, {"labels": want + [label]})
    return {"ok": True, "said": f"Chat access for the {label} account is stopped."}
