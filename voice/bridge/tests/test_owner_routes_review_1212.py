"""Review of the mirror scrub (Dec 12, 2026): the refusal texts of the terminal prompt routes
(app/paneprompts.py) and of Places (app/places.py) name the owner from this install's
configuration (site.json owner_name), never from code.

conftest pins the owner as Casey. Each expected text is the text the bridge sent before the
scrub, with the owner's name written as Casey: on his own install it reads exactly as before.
The last tests take the name away and check the neutral fallback the code promises."""

import asyncio

import pytest

from app import paneprompts as ppm
from app import places, site
from app.places import PlaceError, PlacesStore

from test_paneprompts import QUESTION, SID, rig  # noqa: F401  (fixture)
from test_places import _paired, _said, _said_client, SHOP
from test_sessions import client  # noqa: F401  (fixture)


def _fp(c, auth):
    return c.get(f"/api/sessions/{SID}/screen", headers=auth).json()["fingerprint"]


@pytest.fixture
def agent(rig, tmp_path, monkeypatch):  # noqa: F811
    monkeypatch.setattr(ppm, "AGENT_KEY", tmp_path / "bridge-agent.key")
    return {"Authorization": f"Agent {ppm.agent_key()}"}


# ---------------------------------------------------------------- terminal prompts

def test_an_agent_on_a_secret_prompt_is_told_only_the_owner_answers(rig, agent):  # noqa: F811
    c, m, pane, auth, _ = rig
    pane.name = "prompt_login_paste"
    r = c.post(f"/api/sessions/{SID}/answer", headers=agent,
               json={"fingerprint": _fp(c, auth), "choice": 1, "by": "agent:helper"})
    assert r.status_code == 403 and r.json()["code"] == "needs_mac"
    assert r.json()["detail"] == "only Casey answers this one (a password, a sign-in, or a menu not read for sure)"
    assert pane.keys == []


def test_an_agent_on_a_permission_gate_is_told_only_the_owner_answers(rig, agent):  # noqa: F811
    c, m, pane, auth, _ = rig  # prompt_bash: a permission prompt
    r = c.post(f"/api/sessions/{SID}/answer", headers=agent,
               json={"fingerprint": _fp(c, auth), "choice": 1, "by": "agent:helper"})
    assert r.status_code == 403 and r.json()["code"] == "human_only"
    assert r.json()["detail"] == "only Casey answers this one (a permission, trust or plan prompt, or his own text)"
    assert pane.keys == []


def _view(free_text: bool) -> dict:
    return {"fingerprint": "f", "state": "none", "kind": "choice", "numbered": True,
            "options": [{"n": 1, "index": 0, "label": "Sign in", "at_mac": True, "free_text": free_text}]}


@pytest.mark.parametrize("typed", [False, True])
def test_an_agent_never_picks_a_sign_in_option(typed):
    """_answer and _type_answer: an option marked at_mac is the owner's tap alone."""
    coro = (ppm._type_answer(None, None, _view(True), 1, "x", agent=True) if typed
            else ppm._answer(None, None, _view(False), 1, None, agent=True))
    with pytest.raises(ppm.Refused) as e:
        asyncio.run(coro)
    assert (e.value.status, e.value.extra["code"]) == (403, "needs_mac")
    assert e.value.detail == "only Casey picks this option (it signs in)"


@pytest.mark.parametrize("route,body,text", [
    ("keys", {"fingerprint": "f", "key": "down"}, "only Casey presses keys here"),
    ("secret", {"fingerprint": "f", "secret": "x"}, "only Casey types a password here"),
])
def test_the_keys_and_password_routes_refuse_an_agent_by_his_name(rig, monkeypatch, route, body, text):  # noqa: F811
    """Through HTTP an agent never gets this far (gate() asks it to name itself first: these
    routes pass it no name), so gate is made to answer with an agent to reach the line."""
    c, m, pane, auth, _ = rig
    monkeypatch.setattr(ppm, "gate", lambda request, *a, **kw: {"id": "agent:x", "name": "agent:x", "agent": True})
    r = c.post(f"/api/sessions/{SID}/{route}", json=body)
    assert r.status_code == 403 and r.json() == {"detail": text, "code": "human_only"}
    assert pane.keys == []


# ---------------------------------------------------------------- places

WHERE = "Casey can allow it in the app: Settings > Places."


@pytest.fixture
def casey_setting(monkeypatch):
    """The userName setting's default is this install's owner (settings.OWNER_NAME, read once at
    import); pinned here as test_places does."""
    from app import settings
    monkeypatch.setitem(settings.SCHEMA["userName"], "default", "Casey")


def test_where_to_allow_and_the_arrival_line():
    assert places.where_to_allow() == WHERE
    assert places.message("shop", "enter", 1_800_000_000.0) == places.message("shop", "enter", 1_800_000_000.0, 0.0, "Casey")


def test_places_refuse_an_unpaired_caller_naming_the_owner(client):  # noqa: F811
    c, m = client
    r = c.get("/api/places")
    assert r.status_code == 401 and r.json()["code"] == "not_paired"
    assert r.json()["message"] == ("Places answer only Casey's paired app, or an agent he allowed "
                                   "(pass by = agent:<your name>). " + WHERE)


@pytest.mark.parametrize("method,path,body,text", [
    ("post", "/api/places/access", {"agent": {"name": "operator", "persona": "operator"}, "allow": True},
     "Only Casey chooses who may know his location, in the app: Settings > Places. Agents cannot change it."),
    ("post", "/api/places/home/note", {"note": "x"},
     "Only Casey writes what agents should know at a place, in the app: Settings > Places. Agents cannot change it."),
    ("post", "/api/places/home/contexts", {"contexts": []},
     "Only Casey ticks what he can do at a place, in the app: Settings > Places. Agents save it only on his word "
     "(save_place_note)."),
    ("post", "/api/workkinds", {"action": "add", "name": "x"},
     "Only Casey edits his kinds of work, in the app: Settings > Places. Agents cannot change them."),
])
def test_what_only_the_owner_sets_names_him(client, method, path, body, text):  # noqa: F811
    c, m = client
    r = getattr(c, method)(path, json=dict(body, by="agent:operator"))
    assert r.status_code == 403 and r.json()["code"] == "human_only" and r.json()["detail"] == text


def test_the_watch_report_needs_his_paired_app(client):  # noqa: F811
    c, m = client
    r = c.post("/api/places/watch", json={"device": "dev-1", "enabled": True})
    assert r.status_code == 401 and r.json()["code"] == "not_paired"
    assert r.json()["message"] == "Only Casey's paired app reports whether it watches places."


def test_words_not_on_the_voice_apps_record_name_him(client, monkeypatch):  # noqa: F811
    c, m, clock = _said_client(client, monkeypatch)
    h = _paired(c)
    assert c.put("/api/places/shop", headers=h, json={"lat": SHOP[0], "lon": SHOP[1]}).status_code == 200
    w = "I'm at the shop, keep a note: no installs."
    r = _said(c, "shop", "No installs.", w, w).json()
    assert r["code"] == "not_on_record"
    assert r["message"] == "The voice app has no record of Casey sending those words to this session."


def test_a_disallowed_agent_and_a_dormant_subscription_name_him(tmp_path, casey_setting):
    s = PlacesStore(tmp_path)
    s.put("shop", *SHOP, by="dev-phone")
    with pytest.raises(PlaceError) as e:
        s.require_allowed("operator")
    assert (e.value.status, e.value.code) == (403, "not_allowed")
    assert e.value.message == "operator is not allowed to know where Casey is. " + WHERE
    out = s.subscribe("shop", "exit", "operator", by="agent:U")
    assert out["dormant"] is True
    assert out["message"] == "Kept, but operator is not allowed to know where Casey is, so it hears nothing until then. " + WHERE


def test_user_name_falls_back_to_the_configured_owner(tmp_path, monkeypatch):
    from app import settings
    monkeypatch.setitem(settings.SCHEMA["userName"], "default", "")
    assert PlacesStore(tmp_path).user_name() == "Casey"

    class Broken:
        def __init__(self, *a, **kw):
            raise OSError("no settings")
    monkeypatch.setattr(settings, "SettingsStore", Broken)
    assert PlacesStore(tmp_path).user_name() == "Casey"


# ---------------------------------------------------------------- no owner configured

def test_with_no_owner_configured_each_line_says_the_owner(monkeypatch, tmp_path):
    monkeypatch.setattr(site, "SITE", {})
    assert places.where_to_allow() == "The owner can allow it in the app: Settings > Places."
    assert places.message("shop", "enter", 1_800_000_000.0).startswith("Places: the owner arrived at shop, ")
    from app import settings
    monkeypatch.setitem(settings.SCHEMA["userName"], "default", "")
    assert PlacesStore(tmp_path).user_name() == "the owner"
    with pytest.raises(ppm.Refused) as e:
        asyncio.run(ppm._answer(None, None, _view(False), 1, None, agent=True))
    assert e.value.detail == "only the owner picks this option (it signs in)"


def test_with_no_owner_configured_the_http_refusals_say_the_owner(client, monkeypatch):  # noqa: F811
    c, m = client
    monkeypatch.setattr(site, "SITE", {})
    r = c.get("/api/places")
    assert r.json()["message"] == ("Places answer only the owner's paired app, or an agent he allowed "
                                   "(pass by = agent:<your name>). The owner can allow it in the app: Settings > Places.")
    r = c.post("/api/places/access", json={"agent": {"name": "x"}, "allow": True})
    assert r.json()["detail"] == ("Only the owner chooses who may know his location, in the app: Settings > Places. "
                                  "Agents cannot change it.")
    r = c.post("/api/places/watch", json={"device": "dev-1", "enabled": True})
    assert r.json()["message"] == "Only the owner's paired app reports whether it watches places."
