"""Where each Mac is (the owner, Dec 10, 2026, about 12:15 PM, by voice): [the owner's words, omitted]




His ruling the same day, about 1:35 PM: [the owner's words, omitted]
So no Mac is
tied to a place anywhere (no list, no default, no migration that writes one), and no place name means
anything here: a place is only ever one of his saved places (places.py), and where a network is comes
only from his phone's GPS place (herenow.py: inside exactly one saved place, known and fresh).

No location permission on the Macs, ever. Reading the Wi-Fi name (SSID, BSSID) or CoreLocation raises a
macOS Location Services prompt, so neither is used. Each Mac's network is told apart instead by:

  - its default gateway (`route -n get default`) and that gateway's hardware address from the ARP
    table (`arp -n <gateway IPv4>`): plain kernel table reads, no packet sent, no privacy category,
    no prompt (checked on all six Macs, Dec 10). The hardware address is hashed here at once with
    this bridge's own salt (mac_places.json): only the hash is kept, never shown to anyone.
  - its tailnet address (`ifconfig`, the 100.x one), only to tell which Mac his Mac app runs on.
  - on the bridge Mac only, its own LAN address and prefix on that interface (`ifconfig`), kept in
    memory, only to check the phone's report below.

Gathered without a new timer: the other Macs' readings ride the session probe the bridge already
runs over ssh (remote.py PROBE @@NET, every 10 s per Mac); this Mac's own is read on demand, cached
LOCAL_TTL_S. A reading older than STALE_S (the Mac asleep or off the tailnet) means unknown.

Learned from his phone, relearned whenever reality changes. Two Macs on the same network share a
fingerprint, so a network is bound to the saved place his phone is at when
  (a) his phone is directly on the bridge Mac's own local network (same_lan below, from the phone's
      Connection report): the bridge Mac's network, and with it every Mac on that network, or
  (b) the device he uses now is his Mac app on a Mac whose reading is fresh: that Mac's network.
A binding keeps the time it was last confirmed and is replaced at once by a newer observation that
disagrees (a network seen at another place). A binding not confirmed for BINDING_STALE_S reads as
"last seen at <place>", never as fact. A place he removes takes its bindings with it; a place he
renames (removed and saved again over the same spot) carries them to the new name.

A Mac on a network no observation has bound, or whose network changed, is unknown until relearned,
except that it is with him at once when it shares a network with the bridge Mac while his phone is
directly on that network.

Why same_lan is "the same local network" and nothing else. The phone's link to the bridge Mac (iroh,
voice/link) is authenticated end to end with the Mac's own key, so a selected direct path to an
address means the Mac itself answered there. The phone reports that path's address (path_ip) and its
own Wi-Fi address (wifi, ip/prefix). Both must hold:
  - path_ip is a private (RFC 1918) address that the bridge Mac holds on its own LAN interface. Over
    the internet a hole-punched path ends at the router's public address, never the Mac's private
    one. A Tailscale path never counts: its addresses are 100.64/10, which is not RFC 1918 and not
    on the LAN interface, and Tailscale's own direct paths are not read at all (no Tailscale CLI).
  - the phone's own Wi-Fi address is inside the Mac's subnet. This rules out a VPN that routes the
    Mac's private subnet to a phone somewhere else (a subnet router): the phone's Wi-Fi is then on
    another network.
The request's source address cannot serve: the bridge listens on 127.0.0.1 and sees either the
tailnet address (through Tailscale serve) or 127.0.0.1 (through the link sidecar), never a LAN one.
The link state "direct" alone cannot serve either: it is also "direct" when hole-punched across the
internet.

Agents and the app get the place word only (herenow's coarse label: the same words it uses for
him), whether it is a last-seen one, and whether he is with that Mac: never a hash, an address or a
coordinate.
"""

from __future__ import annotations

import hashlib
import hmac
import ipaddress
import json
import logging
import math
import os
import re
import secrets
import subprocess
import threading
import time
from pathlib import Path

log = logging.getLogger("fleetvoice.macplaces")

FILE = "mac_places.json"
STALE_S = 300.0           # a reading older than this is unknown
LOCAL_TTL_S = 60.0        # this Mac's own reading is read again after this
ACTIVE_FRESH_S = 600.0    # the device he used last counts as "in use" this long after his last tap
LAN_FRESH_S = 600.0       # the phone's "directly on the bridge Mac's network" report counts this long
BINDING_STALE_S = 30 * 86400.0  # a binding not confirmed for this long reads "last seen at"
CONFIRM_SAVE_S = 3600.0   # a confirmation alone is written to the file at most this often
WORDS = ("shop", "home", "place", "unknown")  # herenow's coarse labels a Mac can carry
SAY = {"shop": "at the shop", "home": "at home", "place": "at one of his saved places", "unknown": "where unknown"}

# The remote probe's section (remote.py PROBE). Only kernel table reads; arp runs only on an IPv4
# gateway (a name would make arp look it up).
NET_SECTION = ('echo "@@NET"; R=$(/sbin/route -n get default 2>/dev/null); '
               'printf "%s\\n" "$R" | /usr/bin/awk \'/gateway:|interface:/{print $1, $2}\'; '
               'G=$(printf "%s\\n" "$R" | /usr/bin/awk \'/gateway:/{print $2}\'); '
               'if [[ "$G" == <->.<->.<->.<-> ]]; then /usr/sbin/arp -n "$G" 2>/dev/null; fi; '
               '/sbin/ifconfig 2>/dev/null | /usr/bin/awk \'/inet 100\\./{print "ts", $2}\'; ')

_MAC_RE = re.compile(r"\bat ([0-9a-fA-F]{1,2}(?::[0-9a-fA-F]{1,2}){5})\b")
_TS_RE = re.compile(r"^100\.\d{1,3}\.\d{1,3}\.\d{1,3}$")
_RFC1918 = tuple(ipaddress.ip_network(n) for n in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))


def _fold(s) -> str:
    return " ".join(str(s or "").split()).casefold()


def _norm_mac(m: str) -> str:
    return ":".join(p.zfill(2) for p in m.lower().split(":"))


def prehash(gw_mac: str) -> str:
    """The gateway's hardware address as a plain hash, so the raw address is never kept, even in
    memory; the bridge salts it again (MacPlaces.fingerprint) before storing anything."""
    return hashlib.sha256(gw_mac.encode()).hexdigest()[:32] if gw_mac else ""


def _iface(cidr: str):
    try:
        return ipaddress.ip_interface(str(cidr).strip())
    except ValueError:
        return None


def parse_net(lines) -> dict:
    """{gw, iface, ts_ips, lan} from the @@NET lines; gw is prehash() of the gateway's address; lan
    (this Mac only, read_local) its own "ip/prefix" on the default interface."""
    out = {"gw": "", "iface": "", "ts_ips": [], "lan": []}
    for line in lines or ():
        s = str(line).strip()
        if s.startswith("interface:"):
            out["iface"] = s.split(":", 1)[1].strip()[:16]
        elif s.startswith("ts "):
            ip = s[3:].strip()
            if _TS_RE.match(ip) and ip not in out["ts_ips"]:
                out["ts_ips"].append(ip)
        elif s.startswith("lan "):
            i = _iface(s[4:])
            if i is not None and i.version == 4 and str(i) not in out["lan"]:
                out["lan"].append(str(i))
        elif not out["gw"]:
            m = _MAC_RE.search(s)
            if m:
                out["gw"] = prehash(_norm_mac(m.group(1)))
    return out


def _lan_lines(ifconfig: str, iface: str) -> list:
    """"lan <ip>/<prefix>" for each IPv4 address of iface in ifconfig's output."""
    out, cur = [], ""
    for ln in ifconfig.splitlines():
        if ln and not ln[0].isspace():
            cur = ln.split(":", 1)[0]
            continue
        if cur != iface:
            continue
        m = re.search(r"\binet (\d{1,3}(?:\.\d{1,3}){3}) netmask (0x[0-9a-fA-F]{8})", ln)
        if m:
            out.append(f"lan {m.group(1)}/{bin(int(m.group(2), 16)).count('1')}")
    return out


def read_local() -> list:
    """This Mac's @@NET lines, read here (no shell, absolute paths, short timeouts), plus its own LAN
    address on the default interface (lan lines)."""
    def run(argv):
        try:
            return subprocess.run(argv, capture_output=True, text=True, timeout=3).stdout
        except (OSError, subprocess.SubprocessError):
            return ""
    lines = []
    route = run(["/sbin/route", "-n", "get", "default"])
    gw = iface = ""
    for ln in route.splitlines():
        k, _, v = ln.strip().partition(":")
        if k in ("gateway", "interface"):
            lines.append(f"{k}: {v.strip()}")
            if k == "gateway":
                gw = v.strip()
            else:
                iface = v.strip()
    if re.fullmatch(r"\d{1,3}(\.\d{1,3}){3}", gw):
        lines += run(["/usr/sbin/arp", "-n", gw]).splitlines()
    ifc = run(["/sbin/ifconfig"])
    for ln in ifc.splitlines():
        m = re.search(r"\binet (100\.\d+\.\d+\.\d+)", ln)
        if m:
            lines.append("ts " + m.group(1))
    if iface:
        lines += _lan_lines(ifc, iface)
    return lines


def same_lan(status, mac_lan) -> bool:
    """True only when the phone's Connection report shows it directly on this Mac's own local network
    (the module doc says why this cannot be fooled by Tailscale or a hole-punched path). status: the
    phone's Link.status() as the page sends it; mac_lan: this Mac's own ["ip/prefix"] (parse_net)."""
    if not isinstance(status, dict) or status.get("state") != "direct":
        return False
    try:
        path = ipaddress.ip_address(str(status.get("path_ip") or "").strip())
    except ValueError:
        return False
    if path.version != 4 or not any(path in n for n in _RFC1918):
        return False
    phone = _iface(status.get("wifi") or "")
    if phone is None or phone.version != 4 or phone.ip == path:
        return False
    for c in mac_lan or ():
        mine = _iface(c)
        if mine is not None and mine.ip == path and phone.ip in mine.network:
            return True
    return False


def _inside(pt, place: dict) -> bool:
    """pt ([lat, lon]) inside a saved place's circle."""
    try:
        lat, lon = float(pt[0]), float(pt[1])
        plat, plon, r = float(place["lat"]), float(place["lon"]), float(place.get("radius_m") or 150)
    except (TypeError, ValueError, KeyError, IndexError):
        return False
    dlat, dlon = math.radians(plat - lat), math.radians(plon - lon)
    a = math.sin(dlat / 2) ** 2 + math.cos(math.radians(lat)) * math.cos(math.radians(plat)) * math.sin(dlon / 2) ** 2
    return 6371000.0 * 2 * math.asin(min(1.0, math.sqrt(a))) <= r


def coarse(name: str) -> str:
    """The word an agent gets for one of his saved places: herenow's own coarse label, the same words
    it uses for where he is (so a Mac and he read alike). Defined there, never here."""
    from .herenow import coarse as _coarse
    return _coarse([name]) if name else "unknown"


class MacPlaces:
    """The learned bindings (network fingerprint -> one of his saved places), in mac_places.json
    {salt, bound: {fp: {place, pt, at (last confirmed), since, by}}}. Nothing else is kept."""

    def __init__(self, path: Path, local_reader=read_local, now=time.time, background: bool = False):
        self.path, self.local_reader, self.now = Path(path), local_reader, now
        self.background, self._reading = background, False
        self.lock = threading.Lock()
        self._local: tuple = (0.0, None)
        self._saved_at = 0.0
        try:
            d = json.loads(self.path.read_text())
            d = d if isinstance(d, dict) else {}
        except (OSError, ValueError):
            d = {}
        self.salt = str(d.get("salt") or "") or secrets.token_hex(16)
        b = d.get("bound")
        self.bound = {str(k): dict(v) for k, v in (b if isinstance(b, dict) else {}).items()
                      if isinstance(v, dict) and v.get("place")}
        # The owner, Dec 10: [the owner's words, omitted]. The first build (6621af6d)
        # wrote a fixed list and bindings made from it; both are dropped here, once, and logged.
        pegs = [k for k, v in self.bound.items() if str(v.get("by") or "").startswith("fixed:")]
        for k in pegs:
            del self.bound[k]
        if pegs or "fixed" in d:
            log.info("mac-place-pegs-cleared: %s", json.dumps({"fixed_list": "fixed" in d, "bindings": len(pegs)}))
        if not d or pegs or "fixed" in d:
            self._save()

    def _save(self) -> None:
        try:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            tmp = self.path.with_suffix(".tmp")
            tmp.write_text(json.dumps({"salt": self.salt, "bound": self.bound}, indent=1))
            os.replace(tmp, self.path)
            self._saved_at = self.now()
        except OSError:
            pass

    def fingerprint(self, gw: str) -> str:
        if not gw:
            return ""
        return hmac.new(self.salt.encode(), gw.encode(), hashlib.sha256).hexdigest()[:16]

    def reading(self, net: dict, at: float) -> dict:
        """A Mac's reading ({fp, iface, ts_ips, lan, at}) from parse_net's answer."""
        net = net if isinstance(net, dict) else {}
        return {"fp": self.fingerprint(str(net.get("gw") or "")), "iface": str(net.get("iface") or ""),
                "ts_ips": list(net.get("ts_ips") or []), "lan": list(net.get("lan") or []), "at": float(at or 0)}

    def _read_local_now(self) -> None:
        try:
            r = self.reading(parse_net(self.local_reader()), self.now())
            self._local = (self.now(), r)
        finally:
            self._reading = False

    def local_reading(self) -> dict:
        """This Mac's reading, read again after LOCAL_TTL_S. With background on (the bridge) the read
        runs in a thread and the last one is returned meanwhile, so the event loop never waits on it."""
        t, r = self._local
        if r is None or self.now() - t > LOCAL_TTL_S:
            if not self.background:
                self._read_local_now()
            elif not self._reading:
                self._reading = True
                threading.Thread(target=self._read_local_now, name="macplaces-local", daemon=True).start()
        t, r = self._local
        return r if r is not None else {"fp": "", "iface": "", "ts_ips": [], "lan": [], "at": 0.0}

    # ------------------------------------------------------------------ his saved places
    def reconcile(self, places: dict | None) -> list:
        """Bindings follow his saved places ({folded name: {name, lat, lon, radius_m}}): a place still
        there keeps them (under its current spelling); a place renamed (another name now covers the
        spot it was learned at) carries them; a place removed drops them. None or an empty list (not
        readable, or none saved) changes nothing: reading out ignores them meanwhile."""
        if not places:
            return []
        changed = []
        with self.lock:
            for fp, b in list(self.bound.items()):
                p = places.get(_fold(b.get("place")))
                if p:
                    if b.get("place") != p.get("name"):
                        b["place"] = p.get("name")
                    continue
                to = [q for q in places.values() if b.get("pt") and _inside(b["pt"], q)]
                if len(to) == 1:
                    changed.append({"fp": fp[:6], "was": b.get("place"), "place": to[0].get("name"), "why": "renamed"})
                    b["place"] = to[0].get("name")
                else:
                    changed.append({"fp": fp[:6], "was": b.get("place"), "place": "", "why": "place removed"})
                    del self.bound[fp]
            if changed:
                self._save()
        for c in changed:
            log.info("mac-place-reconciled: %s", json.dumps(c))
        return changed

    # ------------------------------------------------------------------ learning
    def learn(self, readings: dict, him_place: str = "", using: str = "", lan_mac: str = "",
              places: dict | None = None) -> list:
        """Bind or confirm what his phone shows now. readings: {machine: reading}; him_place: the one
        saved place his phone is inside now, "" when unknown; using: the Mac his Mac app runs on now,
        "" if none; lan_mac: the bridge Mac when his phone is directly on its network (same_lan), ""
        otherwise; places: his saved places (reconcile). Returns what changed, for the log."""
        self.reconcile(places)
        if not him_place or (places is not None and _fold(him_place) not in places):
            return []
        now = self.now()
        fresh = {m: r for m, r in readings.items()
                 if isinstance(r, dict) and r.get("fp") and now - float(r.get("at") or 0) <= STALE_S}
        seen = []
        if lan_mac and fresh.get(lan_mac):
            seen.append((fresh[lan_mac]["fp"], f"phone-lan:{lan_mac}"))
        if using and fresh.get(using):
            seen.append((fresh[using]["fp"], f"mac-app:{using}"))
        p = (places or {}).get(_fold(him_place)) or {}
        pt = [p["lat"], p["lon"]] if "lat" in p and "lon" in p else None
        changed, confirmed = [], False
        with self.lock:
            for fp, by in seen:
                cur = self.bound.get(fp)
                if cur and _fold(cur.get("place")) == _fold(him_place):
                    cur["at"], confirmed = now, True
                    if pt and not cur.get("pt"):
                        cur["pt"] = pt
                    continue
                self.bound[fp] = {"place": p.get("name") or him_place, "pt": pt, "at": now, "since": now, "by": by}
                changed.append({"fp": fp[:6], "place": p.get("name") or him_place, "was": (cur or {}).get("place") or "",
                                "by": by})
            if changed or (confirmed and now - self._saved_at > CONFIRM_SAVE_S):
                self._save()
        for c in changed:
            log.info("mac-place-%s: %s", "relearned" if c["was"] else "learned", json.dumps(c))
        return changed

    # ------------------------------------------------------------------ reading out
    def place_of(self, r: dict | None, places: dict | None = None) -> dict:
        """{word, name, last_seen, confirmed_s_ago} for one reading. Unknown (never a guess) with no
        fresh reading, a network no observation has bound, or a binding to a place he no longer has."""
        unknown = {"word": "unknown", "name": "", "last_seen": False, "confirmed_s_ago": None}
        if not isinstance(r, dict) or not r.get("fp") or self.now() - float(r.get("at") or 0) > STALE_S:
            return unknown
        b = self.bound.get(r["fp"])
        if not b:
            return unknown
        name = str(b.get("place") or "")
        if places is not None:
            p = places.get(_fold(name))
            if not p:
                return unknown
            name = p.get("name") or name
        age = max(0, int(self.now() - float(b.get("at") or 0)))
        return {"word": coarse(name), "name": name, "last_seen": age > BINDING_STALE_S, "confirmed_s_ago": age}

    def view(self, machines: list, readings: dict, him_place: str = "", lan_mac: str = "",
             places: dict | None = None) -> list:
        """[{machine, place (word), name (his place's name, for the app only), last_seen,
        checked_s_ago, with_him}] in the order of machines. with_him: True when the Mac shares a
        network with the bridge Mac while his phone is directly on it, or its network is bound
        (not stale) to the place he is at; False when bound (not stale) to another place while his
        place is known; None (unknown) otherwise."""
        now = self.now()
        lan_r = readings.get(lan_mac) if lan_mac else None
        lan_fp = lan_r.get("fp") if isinstance(lan_r, dict) and now - float(lan_r.get("at") or 0) <= STALE_S else ""
        out = []
        for m in machines:
            r = readings.get(m)
            p = self.place_of(r, places)
            age = int(now - float(r["at"])) if isinstance(r, dict) and r.get("at") else None
            fresh_fp = r.get("fp") if isinstance(r, dict) and age is not None and age <= STALE_S else ""
            if lan_fp and fresh_fp == lan_fp:
                with_him = True
            elif him_place and p["name"] and not p["last_seen"]:
                with_him = _fold(p["name"]) == _fold(him_place)
            else:
                with_him = None
            out.append({"machine": m, "place": p["word"], "name": p["name"], "last_seen": p["last_seen"],
                        "checked_s_ago": age, "with_him": with_him})
        return out


def _names(xs: list) -> str:
    return xs[0] if len(xs) == 1 else ", ".join(xs[:-1]) + " and " + xs[-1]


def sentence(view: list, him_known: bool) -> str:
    """One plain sentence for an agent: which Macs are with him and where the rest are. Words only
    (herenow's coarse labels); a last-seen place says so; unknown says unknown."""
    rows = [v for v in view or [] if isinstance(v, dict) and v.get("machine")]
    if not rows:
        return ""

    def grouped(rs):
        order = []
        by: dict = {}
        for v in rs:
            w = v.get("place") if v.get("place") in WORDS else "unknown"
            key = (w, bool(v.get("last_seen")) and w != "unknown")
            if key not in by:
                order.append(key)
                by[key] = []
            by[key].append(v["machine"])
        return "; ".join(f"{_names(by[k])} ({'last seen ' if k[1] else ''}{SAY[k[0]]})" for k in order)
    if him_known or any(v.get("with_him") is True for v in rows):
        w = [v["machine"] for v in rows if v.get("with_him") is True]
        no = [v for v in rows if v.get("with_him") is False]
        unk = [v for v in rows if v.get("with_him") is not True and v.get("with_him") is not False]
        parts = [f"Macs with him: {_names(w)}." if w else ("No Mac is with him." if not unk else "")]
        if no:
            parts.append(f"Not with him: {grouped(no)}.")
        if unk:
            parts.append(f"Not known if with him: {grouped(unk)}.")
        return " ".join(p for p in parts if p)
    return f"His Macs: {grouped(rows)}."


# ---------------------------------------------------------------------------- the bridge's view
def _book(app) -> MacPlaces:
    b = getattr(app.state, "macplaces", None)
    if b is None:
        b = app.state.macplaces = MacPlaces(Path(app.state.mgr.config_dir) / FILE, background=True)
    return b


def readings_of(app) -> tuple:
    """(machines in order, {machine: reading}) from the session probe's last good answers plus this
    Mac's own reading."""
    m = app.state.mgr
    book = _book(app)
    local = getattr(m, "machine", "") or ""
    hosts = list((m.hosts_loader() or {}).keys()) if callable(getattr(m, "hosts_loader", None)) else []
    names = [local] + sorted(set(hosts) - {local}) if local else sorted(hosts)
    out = {}
    if local:
        out[local] = book.local_reading()
    good = getattr(m, "_remote_good", {}) or {}
    for n in names:
        r = good.get(n)
        if n != local and isinstance(r, dict) and isinstance(r.get("net"), dict):
            out[n] = book.reading(r["net"], r.get("ts") or 0)
    return names, out


def _using(app, readings: dict, local: str) -> str:
    """The Mac his Mac app runs on now, by the active device's address; "" when none."""
    rec = getattr(app.state, "active_device", None) or {}
    if not isinstance(rec, dict) or str(rec.get("kind") or "") not in ("mac", "desktop"):
        return ""
    if time.time() - float(rec.get("t") or 0) > ACTIVE_FRESH_S:
        return ""
    ds = getattr(app.state, "devstatus", None)
    ip = str(((getattr(ds, "devices", None) or {}).get(rec.get("id")) or {}).get("ip") or "")
    if ip in ("127.0.0.1", "::1"):
        return local
    hits = [m for m, r in readings.items() if ip and ip in (r.get("ts_ips") or [])]
    return hits[0] if len(hits) == 1 else ""


def _lan_mac(app, local: str) -> str:
    """The bridge Mac when a phone reported, within LAN_FRESH_S, that it is directly on its network."""
    seen = getattr(app.state, "macplaces_lan", None) or {}
    now = time.time()
    return local if local and any(isinstance(x, dict) and x.get("lan") and now - float(x.get("at") or 0) <= LAN_FRESH_S
                                  for x in seen.values()) else ""


def _places(request) -> dict | None:
    """His saved places {folded name: {name, lat, lon, radius_m}}; None when they cannot be read."""
    try:
        from . import places as places_mod
        return {_fold(p.get("name")): p for p in places_mod._store(request).places()
                if isinstance(p, dict) and p.get("name")}
    except Exception:  # noqa: BLE001
        return None


def him_place(v: dict | None, watch_age_s: float | None) -> str:
    """The one saved place he is inside now, "" when unknown, driving, out or ambiguous."""
    from . import herenow
    if herenow.place_of(v, watch_age_s) not in ("shop", "home", "place"):
        return ""
    at = list((v.get("signals") or {}).get("at") or [])
    return at[0] if len(at) == 1 else ""


def now_view(request, v: dict | None = None, watch_age_s: float | None = None) -> dict:
    """{him: {place word, known}, machines: [...]} for the bridge now, after learning. Never raises."""
    from . import herenow
    try:
        app = request.app
        if v is None:
            v = herenow.view(request)
            watch_age_s = herenow.watch_age(request)
        names, readings = readings_of(app)
        hp = him_place(v, watch_age_s)
        local = getattr(app.state.mgr, "machine", "") or ""
        lan = _lan_mac(app, local)
        places = _places(request)
        book = _book(app)
        book.learn(readings, hp, _using(app, readings, local), lan, places)
        return {"him": {"place": herenow.place_of(v, watch_age_s), "known": bool(hp)},
                "machines": book.view(names, readings, hp, lan, places)}
    except Exception as e:  # noqa: BLE001
        log.warning("mac places unreadable: %s", type(e).__name__)
        return {"him": {"place": "unknown", "known": False}, "machines": []}


def note_phone_link(request, device: str, status) -> bool:
    """The phone's Connection report (settings.py PUT /api/settings/native): is it directly on this
    Mac's own network (same_lan)? Kept in memory per device, with no address; a change is logged, and
    a yes is learned from at once. Returns the answer. Never raises."""
    try:
        app = request.app
        book = _book(app)
        lan = same_lan(status, book.local_reading().get("lan"))
        seen = getattr(app.state, "macplaces_lan", None)
        if seen is None:
            seen = app.state.macplaces_lan = {}
        was = (seen.get(device) or {}).get("lan")
        seen[str(device)[:80]] = {"at": time.time(), "lan": lan}
        if was is not lan:
            log.info("mac-place-phone-lan: %s", json.dumps({"device": str(device)[:24], "lan": lan}))
        if lan:
            now_view(request)
        return lan
    except Exception as e:  # noqa: BLE001
        log.warning("mac places: phone report unreadable: %s", type(e).__name__)
        return False


def public(view: dict) -> dict:
    """What an agent gets: the coarse word, never the place's own name."""
    return {"ok": True, "owner": dict(view.get("him") or {}),
            "machines": [{k: m.get(k) for k in ("machine", "place", "last_seen", "with_him", "checked_s_ago")}
                         for m in view.get("machines") or []]}


try:
    from fastapi import APIRouter, Request
except ImportError:  # pragma: no cover
    router = None
else:
    router = APIRouter()

    @router.get("/api/macplaces")
    async def get_macplaces(request: Request):
        """Where each Mac is (shop, home, place, unknown; last_seen when not confirmed for 30 days),
        whether he is with it, and how old each reading is. No address, hash or coordinate."""
        return public(now_view(request))
