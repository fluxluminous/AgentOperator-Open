"""Where each Mac is (macplaces.py, Dec 10, 2026). Casey, by voice: [the owner's words, omitted]

And at about 1:35 PM: [the owner's words, omitted]

"""
import json
import re
import time
from pathlib import Path

import pytest

from app import herenow as H
from app import macplaces as P
from app import remote
from app import settings as S

from test_herenow import F, SEED, _known  # noqa: F401  (fixture)

SHOP = ["gateway: 10.1.10.1", "interface: en0",
        "? (10.1.10.1) at f8:d0:e:3b:7d:7d on en0 ifscope [ethernet]", "ts 100.64.0.2"]
HOME = ["gateway: 10.0.0.1", "interface: en0",
        "? (10.0.0.1) at ac:db:48:f9:fa:e1 on en0 ifscope [ethernet]", "ts 100.64.0.4"]
CAFE = ["gateway: 192.168.1.1", "interface: en0",
        "? (192.168.1.1) at 0:11:22:33:44:55 on en0 ifscope [ethernet]", "ts 100.64.0.3"]
BRIDGE_AT_SHOP = SHOP + ["lan 10.1.10.23/24"]  # the bridge Mac's own reading (read_local adds lan)
# his phone's Connection report while it is on the shop's Wi-Fi with a direct link to the bridge Mac
ON_LAN = {"switch": True, "enabled": True, "mode": "auto", "state": "direct", "route": "tailscale",
          "path_ip": "10.1.10.23", "wifi": "10.1.10.40/24", "macs": [{"id": "x", "name": "redmac"}]}
SHOP_PT, HOME_PT = (40.1, -105.0), (40.0, -105.0)  # test_herenow._known's spots


def _places(**kw):
    """{folded name: place} as macplaces._places gives it."""
    return {n.casefold(): {"name": n, "lat": pt[0], "lon": pt[1], "radius_m": 150} for n, pt in kw.items()}


# ---------------------------------------------------------------- no pegs, anywhere (Dec 10, 1:35 PM)
REPO = Path(__file__).resolve().parents[3]
MACS = {"redmac", "goldmac", "greenmac", "graymac", "bluemac", "silvermac"}


def _fleet_macs() -> set:
    try:
        return MACS | set(json.loads((Path.home() / ".agentoperator/fleet/hosts.json").read_text()))
    except (OSError, ValueError, TypeError):
        return MACS


def test_no_mac_is_pegged_to_a_place_in_code_or_default_config():
    macs = "|".join(sorted(re.escape(m) for m in _fleet_macs()))
    peg = re.compile(rf"""\b({macs})\b["']?\s*[:=]\s*["']?(shop|home|studio|office|place)\b""", re.I)
    files = [*(REPO / "voice/bridge/app").glob("*.py"), *(REPO / "fleet").glob("*.py"),
             *(REPO / "voice/web").glob("*.js"), *(REPO / "voice/bridge/config").glob("*.example.json")]
    hits = [f"{f.relative_to(REPO)}:{i}" for f in files for i, ln in enumerate(f.read_text().splitlines(), 1)
            if peg.search(ln)]
    assert not hits, hits
    assert not hasattr(P, "DEFAULT_FIXED") and not hasattr(P.MacPlaces, "fixed")


def test_a_new_file_holds_only_the_salt_and_learned_bindings(tmp_path):
    P.MacPlaces(tmp_path / "mac_places.json", local_reader=lambda: SHOP)
    assert set(json.loads((tmp_path / "mac_places.json").read_text())) == {"salt", "bound"}


def test_pegs_the_first_build_wrote_are_cleared(tmp_path, caplog):
    caplog.set_level("INFO", logger="fleetvoice.macplaces")
    f = tmp_path / "mac_places.json"
    f.write_text(json.dumps({"salt": "s", "fixed": {"redmac": "shop", "graymac": "home"},
                             "bound": {"a" * 16: {"place": "shop", "by": "fixed:greenmac", "at": 1},
                                       "b" * 16: {"place": "home", "by": "fixed:graymac", "at": 1},
                                       "c" * 16: {"place": "studio", "by": "phone:silvermac", "at": 1}}}))
    b = P.MacPlaces(f, local_reader=lambda: SHOP)
    saved = json.loads(f.read_text())
    assert "fixed" not in saved and list(saved["bound"]) == ["c" * 16] and list(b.bound) == ["c" * 16]
    assert saved["salt"] == "s"  # the same salt: learned fingerprints stay valid
    assert "mac-place-pegs-cleared" in caplog.text


# ---------------------------------------------------------------- readings
def test_net_section_reads_kernel_tables_only_and_never_the_wifi_name_or_location():
    s = P.NET_SECTION.lower()
    for word in ("airport", "ssid", "bssid", "networksetup", "ipconfig", "wdutil", "corelocation",
                 "system_profiler", "tailscale", "curl", "ping", "sudo"):
        assert word not in s, word
    assert "@@NET" in remote.PROBE and P.NET_SECTION in remote.PROBE
    assert "route -n get default" in s and "arp -n" in s


def test_parse_net_keeps_no_raw_gateway_address_and_reads_this_macs_lan():
    n = P.parse_net(BRIDGE_AT_SHOP)
    assert n["iface"] == "en0" and n["ts_ips"] == ["100.64.0.2"] and n["lan"] == ["10.1.10.23/24"]
    assert n["gw"] == P.prehash("f8:d0:0e:3b:7d:7d")  # octets padded before hashing
    assert "f8:d0" not in json.dumps(n) and "10.1.10.1" not in json.dumps(n)
    assert P.parse_net(["gateway: 10.1.10.1", "? (10.1.10.1) at (incomplete) on en0"])["gw"] == ""
    assert P.parse_net([])["gw"] == "" and P.parse_net(["lan nonsense"])["lan"] == []


def test_lan_lines_come_from_the_default_interface_only():
    ifc = ("lo0: flags=8049<UP>\n\tinet 127.0.0.1 netmask 0xff000000\n"
           "en0: flags=8863<UP>\n\tether aa:bb\n\tinet 10.1.10.23 netmask 0xffffff00 broadcast 10.1.10.255\n"
           "utun4: flags=8051<UP>\n\tinet 100.64.0.2 --> 100.64.0.2 netmask 0xffffffff\n")
    assert P._lan_lines(ifc, "en0") == ["lan 10.1.10.23/24"]


def test_probe_carries_the_hashed_network_and_an_older_probe_none():
    out = "@@SESSIONS\n\n@@NET\n" + "\n".join(SHOP) + "\n@@HOME\n/Users/x\n"
    r = remote.parse_probe("bluemac", out)
    assert r["net"]["gw"] == P.prehash("f8:d0:0e:3b:7d:7d") and r["home"] == "/Users/x"
    assert "net" not in remote.parse_probe("bluemac", "@@SESSIONS\n\n@@HOME\n/x\n")


# ---------------------------------------------------------------- the same local network
MAC_LAN = ["10.1.10.23/24"]


def test_same_lan_only_on_a_direct_path_to_this_macs_own_private_address():
    assert P.same_lan(ON_LAN, MAC_LAN) is True


@pytest.mark.parametrize("change,why", [
    ({"state": "relayed"}, "through a relay"),
    ({"state": "connecting"}, "not connected"),
    ({"path_ip": "100.64.0.2"}, "a Tailscale address is never the LAN"),
    ({"path_ip": "73.12.4.9"}, "hole-punched across the internet: the router's public address"),
    ({"path_ip": "10.1.10.99"}, "a private address this Mac does not hold"),
    ({"path_ip": None}, "an older phone build: no path"),
    ({"wifi": None}, "an older phone build: no Wi-Fi address"),
    ({"wifi": "192.168.4.20/24"}, "a VPN routing the shop subnet to a phone on another network"),
    ({"wifi": "10.1.10.23/24"}, "the phone cannot hold the Mac's own address"),
    ({"path_ip": "fe80::1"}, "IPv6 is not compared"),
])
def test_same_lan_refuses_everything_else(change, why):
    assert P.same_lan({**ON_LAN, **change}, MAC_LAN) is False, why
    assert P.same_lan(ON_LAN, []) is False and P.same_lan(None, MAC_LAN) is False


# ---------------------------------------------------------------- learning and relearning
class Clock:
    def __init__(self):
        self.t = 1_000_000.0

    def __call__(self):
        return self.t


def _book(tmp_path, clock=None):
    return P.MacPlaces(tmp_path / "mac_places.json", local_reader=lambda: BRIDGE_AT_SHOP, now=clock or Clock())


def _r(book, lines, at=None):
    return book.reading(P.parse_net(lines), book.now() if at is None else at)


def test_nothing_is_known_until_his_phone_says_so(tmp_path):
    b = _book(tmp_path)
    reads = {"redmac": _r(b, BRIDGE_AT_SHOP), "bluemac": _r(b, SHOP), "graymac": _r(b, HOME)}
    assert b.learn(reads, places=_places(shop=SHOP_PT, home=HOME_PT)) == []
    assert {x["place"] for x in b.view(["redmac", "bluemac", "graymac"], reads)} == {"unknown"}


def test_his_phone_on_the_bridge_macs_network_teaches_it_for_every_mac_on_it(tmp_path):
    b = _book(tmp_path)
    places = _places(shop=SHOP_PT, home=HOME_PT)
    reads = {"redmac": _r(b, BRIDGE_AT_SHOP), "bluemac": _r(b, SHOP), "graymac": _r(b, HOME)}
    (c,) = b.learn(reads, him_place="shop", lan_mac="redmac", places=places)
    assert c["by"] == "phone-lan:redmac" and c["place"] == "shop" and c["was"] == ""
    v = {x["machine"]: x for x in b.view(["redmac", "bluemac", "graymac"], reads, "shop", "redmac", places)}
    assert (v["redmac"]["place"], v["redmac"]["with_him"]) == ("shop", True)
    assert (v["bluemac"]["place"], v["bluemac"]["with_him"]) == ("shop", True)   # same network as the bridge Mac
    assert (v["graymac"]["place"], v["graymac"]["with_him"]) == ("unknown", None)  # never a guess
    saved = json.loads((tmp_path / "mac_places.json").read_text())
    (bd,) = saved["bound"].values()
    assert bd["place"] == "shop" and bd["pt"] == list(SHOP_PT) and "f8:d0" not in json.dumps(saved)


def test_a_mac_on_his_network_is_with_him_before_any_place_is_learned(tmp_path):
    b = _book(tmp_path)
    reads = {"redmac": _r(b, BRIDGE_AT_SHOP), "bluemac": _r(b, SHOP), "graymac": _r(b, HOME)}
    # his phone is on the bridge Mac's network but not inside a saved place (or GPS unknown)
    assert b.learn(reads, him_place="", lan_mac="redmac") == []
    v = {x["machine"]: x for x in b.view(["redmac", "bluemac", "graymac"], reads, "", "redmac")}
    assert v["bluemac"]["with_him"] is True and v["bluemac"]["place"] == "unknown" and v["graymac"]["with_him"] is None


def test_bluemac_goes_home(tmp_path):
    """He takes bluemac from the shop home: unknown on the way and at home until his phone relearns."""
    clock = Clock()
    b = _book(tmp_path, clock)
    places = _places(shop=SHOP_PT, home=HOME_PT)
    names = ["redmac", "bluemac", "graymac"]
    reads = {"redmac": _r(b, BRIDGE_AT_SHOP), "bluemac": _r(b, SHOP), "graymac": _r(b, HOME)}
    b.learn(reads, him_place="shop", lan_mac="redmac", places=places)
    assert b.view(["bluemac"], reads, "shop", "redmac", places)[0]["place"] == "shop"
    # 1. he drives home with bluemac: it sleeps, its last reading ages out
    clock.t += P.STALE_S + 1
    reads["redmac"] = _r(b, BRIDGE_AT_SHOP)
    assert b.view(["bluemac"], reads, "", "", places)[0]["place"] == "unknown"
    # 2. bluemac wakes at home: a network no observation has bound, so unknown (not "at the shop")
    reads["bluemac"], reads["graymac"] = _r(b, HOME), _r(b, HOME)
    v = {x["machine"]: x for x in b.view(names, reads, "home", "", places)}
    assert (v["bluemac"]["place"], v["bluemac"]["with_him"]) == ("unknown", None)
    assert (v["redmac"]["place"], v["redmac"]["with_him"]) == ("shop", False)  # he is home, it is not
    # 3. his phone is at home and he uses his Mac app on bluemac: the home network is learned
    (c,) = b.learn(reads, him_place="home", using="bluemac", places=places)
    assert c["by"] == "mac-app:bluemac" and c["place"] == "home"
    v = {x["machine"]: x for x in b.view(names, reads, "home", "", places)}
    assert (v["bluemac"]["place"], v["bluemac"]["with_him"]) == ("home", True)
    assert (v["graymac"]["place"], v["graymac"]["with_him"]) == ("home", True)    # it shares that network
    # 4. back at the shop later: bluemac on the shop network reads shop again at once (already learned)
    reads["bluemac"] = _r(b, SHOP)
    assert b.view(["bluemac"], reads, "shop", "redmac", places)[0]["place"] == "shop"


def test_a_newer_observation_that_disagrees_replaces_the_binding(tmp_path, caplog):
    caplog.set_level("INFO", logger="fleetvoice.macplaces")
    clock = Clock()
    b = _book(tmp_path, clock)
    places = _places(shop=SHOP_PT, home=HOME_PT)
    reads = {"bluemac": _r(b, CAFE)}
    b.learn(reads, him_place="shop", using="bluemac", places=places)
    clock.t += 60
    reads = {"bluemac": _r(b, CAFE)}
    (c,) = b.learn(reads, him_place="home", using="bluemac", places=places)  # that router now stands at home
    assert c["was"] == "shop" and c["place"] == "home" and "mac-place-relearned" in caplog.text
    assert b.view(["bluemac"], reads, "home", "", places)[0]["place"] == "home"


def test_agreement_confirms_without_writing_the_file_each_time(tmp_path):
    clock = Clock()
    b = _book(tmp_path, clock)
    places = _places(shop=SHOP_PT)
    b.learn({"bluemac": _r(b, SHOP)}, him_place="shop", using="bluemac", places=places)
    fp = next(iter(b.bound))
    mtime = (tmp_path / "mac_places.json").stat().st_mtime_ns
    clock.t += 30
    assert b.learn({"bluemac": _r(b, SHOP)}, him_place="shop", using="bluemac", places=places) == []
    assert b.bound[fp]["at"] == clock.t and (tmp_path / "mac_places.json").stat().st_mtime_ns == mtime
    clock.t += P.CONFIRM_SAVE_S + 1
    b.learn({"bluemac": _r(b, SHOP)}, him_place="shop", using="bluemac", places=places)
    assert json.loads((tmp_path / "mac_places.json").read_text())["bound"][fp]["at"] == clock.t


def test_a_renamed_place_carries_its_bindings_and_a_removed_one_drops_them(tmp_path):
    b = _book(tmp_path)
    reads = {"redmac": _r(b, BRIDGE_AT_SHOP)}
    b.learn(reads, him_place="shop", lan_mac="redmac", places=_places(shop=SHOP_PT, home=HOME_PT))
    # he renames shop to Workshop (the phone saves the new name over the same spot)
    renamed = _places(Workshop=SHOP_PT, home=HOME_PT)
    assert b.view(["redmac"], reads, places=renamed)[0]["place"] == "unknown"  # not read as fact meanwhile
    (c,) = b.reconcile(renamed)
    assert c["why"] == "renamed" and c["place"] == "Workshop"
    row = b.view(["redmac"], reads, places=renamed)[0]
    assert row["place"] == "place" and row["name"] == "Workshop"
    # he removes it: the binding goes, the Mac is unknown
    (c,) = b.reconcile(_places(home=HOME_PT))
    assert c["why"] == "place removed" and b.bound == {}
    assert b.view(["redmac"], reads, places=_places(home=HOME_PT))[0]["place"] == "unknown"
    # an unreadable list (None) or none saved changes nothing
    assert b.reconcile(None) == [] and b.reconcile({}) == []


def test_a_binding_not_confirmed_for_30_days_reads_last_seen(tmp_path):
    clock = Clock()
    b = _book(tmp_path, clock)
    places = _places(shop=SHOP_PT, home=HOME_PT)
    b.learn({"redmac": _r(b, BRIDGE_AT_SHOP)}, him_place="shop", lan_mac="redmac", places=places)
    clock.t += P.BINDING_STALE_S + 3600
    reads = {"redmac": _r(b, BRIDGE_AT_SHOP)}  # fresh reading, old binding
    row = b.view(["redmac"], reads, "home", "", places)[0]
    assert row["place"] == "shop" and row["last_seen"] is True and row["with_him"] is None
    assert P.sentence([row], True) == "Not known if with him: redmac (last seen at the shop)."
    b.learn(reads, him_place="shop", lan_mac="redmac", places=places)  # confirmed again
    assert b.view(["redmac"], reads, "shop", "redmac", places)[0]["last_seen"] is False


def test_stale_or_unreadable_means_unknown(tmp_path):
    clock = Clock()
    b = _book(tmp_path, clock)
    reads = {"redmac": _r(b, BRIDGE_AT_SHOP)}
    b.learn(reads, him_place="shop", lan_mac="redmac", places=_places(shop=SHOP_PT))
    clock.t += P.STALE_S + 1
    assert b.view(["redmac", "greenmac"], reads)[0]["place"] == "unknown"   # asleep or off the tailnet
    assert b.view(["redmac", "greenmac"], reads)[1]["place"] == "unknown"   # never read
    assert b.place_of(_r(b, ["gateway: 10.0.0.1"]))["word"] == "unknown"      # no gateway address


def test_a_place_name_means_nothing_here(tmp_path):
    """No place name is special: a network learned at "studio" reads like any other saved place."""
    b = _book(tmp_path)
    places = _places(studio=(41.0, -104.0))
    reads = {"silvermac": _r(b, CAFE)}
    b.learn(reads, him_place="studio", using="silvermac", places=places)
    row = b.view(["silvermac"], reads, "studio", "", places)[0]
    assert row["place"] == "place" and row["name"] == "studio" and row["with_him"] is True
    assert b.learn(reads, him_place="gym", using="silvermac", places=places) == []  # not a saved place


# ---------------------------------------------------------------- words
def test_sentence_says_who_is_with_him_and_what_is_not_known():
    rows = [{"machine": "redmac", "place": "shop", "with_him": False},
            {"machine": "goldmac", "place": "shop", "with_him": False},
            {"machine": "bluemac", "place": "home", "with_him": True},
            {"machine": "graymac", "place": "home", "with_him": True},
            {"machine": "silvermac", "place": "unknown", "with_him": None}]
    assert P.sentence(rows, True) == ("Macs with him: bluemac and graymac. Not with him: redmac and goldmac "
                                      "(at the shop). Not known if with him: silvermac (where unknown).")
    assert P.sentence([dict(r, with_him=None) for r in rows], False) == (
        "His Macs: redmac and goldmac (at the shop); bluemac and graymac (at home); silvermac (where unknown).")
    assert P.sentence([dict(r, with_him=False) for r in rows[:2]], True) == \
        "No Mac is with him. Not with him: redmac and goldmac (at the shop)."
    assert P.sentence([rows[4]], True) == "Not known if with him: silvermac (where unknown)."


def test_where_line_carries_the_macs_and_names_no_saved_place():
    v = H.compute(kinds=SEED, places=["home", "shop", "studio"], here=["home"], watching=True)
    macs = {"him": {"place": "home", "known": True},
            "machines": [{"machine": "bluemac", "place": "home", "name": "home", "with_him": True},
                         {"machine": "silvermac", "place": "place", "name": "studio", "with_him": False},
                         {"machine": "redmac", "place": "shop", "name": "shop", "with_him": False}]}
    line = H.where(v, 10, kinds=SEED, macs=macs)["line"]
    assert line.startswith("Where he is now: at home.") and "studio" not in line
    assert line.endswith("Macs with him: bluemac. Not with him: silvermac (at one of his saved places); "
                         "redmac (at the shop).")
    assert len(line) < 590
    unknown = {"him": {}, "machines": [{"machine": "bluemac", "place": "unknown"}]}
    assert H.where(v, 10, kinds=SEED, macs=unknown)["line"] == H.where(v, 10, kinds=SEED)["line"]
    lan_only = {"him": {}, "machines": [{"machine": "bluemac", "place": "unknown", "with_him": True}]}
    assert H.where(v, 10, kinds=SEED, macs=lan_only)["line"].endswith("Macs with him: bluemac.")


# ---------------------------------------------------------------- the bridge
def _wire(F, remote_good, local=BRIDGE_AT_SHOP):  # noqa: N803
    F.app.state.mgr.machine = "redmac"
    F.app.state.mgr.hosts_loader = lambda: {k: k for k in remote_good}
    F.app.state.mgr._remote_good = remote_good
    F.app.state.macplaces = P.MacPlaces(F.cfg / "mac_places.json", local_reader=lambda: local)
    F.app.include_router(P.router)
    F.app.include_router(S.router)


def _by(F):  # noqa: N803
    d = F.c.get("/api/macplaces").json()
    assert "name" not in json.dumps(d) and "100." not in json.dumps(d) and "10.1." not in json.dumps(d)
    return d, {m["machine"]: m for m in d["machines"]}


def test_phone_report_on_the_shop_lan_teaches_the_shop_network(F):  # noqa: N803
    now = time.time()
    good = {"bluemac": {"ok": True, "ts": now, "net": P.parse_net(SHOP)},
            "graymac": {"ok": True, "ts": now, "net": P.parse_net(HOME)}}
    _wire(F, good)
    _known(F, here="shop")
    d, by = _by(F)
    assert by["redmac"]["place"] == "unknown" and by["bluemac"]["place"] == "unknown"  # nothing learned yet
    r = F.c.put("/api/settings/native", json={"device": "dev-phone", "status": ON_LAN})
    assert r.status_code == 200
    stored = json.loads((F.cfg / "settings.json").read_text())["device:dev-phone"]["linkStatus"]["value"]
    assert "path_ip" not in stored and "wifi" not in stored  # addresses are never kept
    d, by = _by(F)
    assert d["owner"] == {"place": "shop", "known": True}
    assert by["redmac"] == {"machine": "redmac", "place": "shop", "last_seen": False, "with_him": True,
                               "checked_s_ago": 0}
    assert by["bluemac"]["place"] == "shop" and by["bluemac"]["with_him"] is True
    assert by["graymac"]["place"] == "unknown" and by["graymac"]["with_him"] is None
    where = F.c.get("/api/loops/owner").json()["where"]
    assert "Macs with him: redmac and bluemac. Not known if with him: graymac (where unknown)." in where


def test_a_phone_report_off_the_lan_teaches_nothing(F):  # noqa: N803
    _wire(F, {})
    _known(F, here="shop")
    F.c.put("/api/settings/native", json={"device": "dev-phone", "status": {**ON_LAN, "path_ip": "73.12.4.9"}})
    assert _by(F)[1]["redmac"]["place"] == "unknown"
    assert F.app.state.macplaces.bound == {}


def test_using_a_mac_app_at_a_saved_place_teaches_its_network(F):  # noqa: N803
    now = time.time()
    good = {"silvermac": {"ok": True, "ts": now, "net": P.parse_net(CAFE)}}
    _wire(F, good)
    _known(F, here="shop", kind="mac")
    F.app.state.devstatus = type("D", (), {"devices": {"d": {"ip": "100.64.0.3"}}})()
    by = _by(F)[1]
    assert by["silvermac"]["place"] == "shop" and by["silvermac"]["with_him"] is True


@pytest.mark.parametrize("ip", ["", "100.1.2.3"])
def test_an_unmatched_device_teaches_nothing(F, ip):  # noqa: N803
    good = {"silvermac": {"ok": True, "ts": time.time(), "net": P.parse_net(CAFE)}}
    _wire(F, good)
    _known(F, here="shop", kind="mac")
    F.app.state.devstatus = type("D", (), {"devices": {"d": {"ip": ip}}})()
    assert _by(F)[1]["silvermac"]["place"] == "unknown"


def test_removing_a_saved_place_on_the_bridge_forgets_its_network(F):  # noqa: N803
    _wire(F, {})
    _known(F, here="shop")
    F.c.put("/api/settings/native", json={"device": "dev-phone", "status": ON_LAN})
    assert _by(F)[1]["redmac"]["place"] == "shop"
    F.places.remove("shop")
    assert _by(F)[1]["redmac"]["place"] == "unknown" and F.app.state.macplaces.bound == {}
