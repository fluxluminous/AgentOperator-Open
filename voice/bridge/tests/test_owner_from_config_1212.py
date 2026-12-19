"""The owner's name in what he hears and what agents read comes from this install's configuration
(voice/config/site.json owner_name, site.owner_name), never from code (mirror scrub, Dec 12, 2026).

conftest pins the owner as Casey. Each expected text below is the text the bridge sent before the
scrub, with the owner's name in it written as Casey: on his own install it reads exactly as before."""

import json
import subprocess
from pathlib import Path

from app import ble, livehandoff, pilesum, places, presented, quietmode, settings, site, uploads

H = {"ret": {"name": "the operator"}, "to": {"name": "CoinBot"}, "by_session": {"name": "DeskBot"},
     "topic": "the fill", "opening": "CoinBot here. Pay?", "kind": "question"}


def test_the_name_is_read_at_call_time_with_a_neutral_fallback(monkeypatch):
    assert site.owner_name() == "Casey"
    monkeypatch.setattr(site, "SITE", {})
    assert site.owner_name() == "the owner" and site.owner_name("The owner") == "The owner"
    monkeypatch.setattr(site, "SITE", {"owner_name": "  Sam  "})
    assert site.owner_name() == "Sam"


def test_quiet_mode_markers_and_questions_follow_the_configured_name():
    assert "[for casey]" in quietmode.marks_for()["attention"]
    assert quietmode.parse_marker("[for casey]\nhi") == ("attention", "hi")
    assert quietmode.needs_him("It has one question for Casey, queued: which board?") is None  # about him
    assert quietmode.needs_him("Casey, should I go ahead?") == "question"


def test_pile_summary_rules_name_him():
    assert pilesum.system_prompt().startswith(
        "You write a very short spoken catch-up for Casey. He was away from one of his AI agents\n(\"the agent\")")
    assert pilesum.PileSummarizer.__init__.__kwdefaults__["name"]() == "Casey"


def test_live_handoff_notes_name_him():
    assert livehandoff.holder_note(H) == (
        '[live handoff] Casey said "next" and was put back to the operator. Do not speak to him and do not reply '
        "to this. Call the fleet tool hand_back(summary=...) now, with one or two sentences of what was decided "
        "or is still open, then end your turn with no other words.")
    assert livehandoff.blocked_note(H, "a menu").startswith(
        "[live handoff] Casey was put through to CoinBot, but CoinBot is waiting on a prompt in its terminal (a menu)")
    for f in (livehandoff.return_note, livehandoff.resume_note, livehandoff.spoken_note, livehandoff.speak_now_note):
        assert f(H) == f(H, "Casey") and f(H).startswith("[live handoff] Casey ")
    assert livehandoff.noanswer_notes(H) == livehandoff.noanswer_notes(H, "Casey")


def test_presented_note_names_him_when_the_page_sends_no_name():
    item = {"kind": "ask", "id": "A-296", "text": "CoinBot needs to know which iPhone to use.", "at": 1}
    assert presented.wrap(item, "what is this about?", 6) == (
        'what is this about?\n(App note: the app had shown Casey your ask A-296 just before this message: "CoinBot '
        'needs to know which iPhone to use.". He is asking you a question back about it: answer him about it.)')


def test_places_texts_name_him():
    assert places.message("shop", "enter", 1_800_000_000.0).startswith("Places: Casey arrived at shop, ")
    assert places.where_to_allow() == "Casey can allow it in the app: Settings > Places."


def test_bluetooth_refusals_name_him():
    assert ble.no_phone() == ("No iPhone with the Bluetooth lab is connected. Casey needs Agent Operator open in "
                              "front on his iPhone, on a build that has the Bluetooth lab (Settings shows "
                              "'Bluetooth lab').")
    assert ble.stopped() == ("Casey stopped Bluetooth for agents on the phone. He turns it back on in the voice "
                             "app: Settings > Phones and Macs > Bluetooth for agents, switch 'Agents may use "
                             "Bluetooth'. Or, when he asks an agent in his own words, ble_resume(owner_quote) "
                             "turns it back on; until then every command is refused.")


def test_settings_refusals_and_labels_name_him():
    with __import__("pytest").raises(settings.SettingError) as e:
        settings.check_key("pairing", "global")
    assert e.value.message == ("pairing gates safety (pairing, approvals, the Bluetooth allow list, permission "
                               "modes, device trust): only Casey changes it, in the app or on the Mac. It is not a "
                               "setting here.")
    schema = {"a": {"label": "Kept (on by default; {owner}, Dec 6: \"yes\")"}, "b": {"label": "His name ({name})"}}
    settings.fill_owner(schema, "Casey")
    assert schema == {"a": {"label": "Kept (on by default; Casey, Dec 6: \"yes\")"}, "b": {"label": "His name ({name})"}}
    assert "{owner}" not in json.dumps(settings.SCHEMA)


def test_the_attach_line_names_him():
    assert uploads.attach_prefix() == "(Casey attached "
    assert uploads.attachment_line(["/a", "/b"]) == "(Casey attached 2 files; read with the Read tool: /a /b)"


def test_the_launchd_template_holds_no_home_and_the_installer_fills_it(tmp_path):
    bridge = Path(__file__).resolve().parents[1]
    plist = bridge / "com.agentoperator.bridge.plist"
    assert "/Users/" not in plist.read_text()
    env = {"HOME": "/Users/sam", "PATH": "/usr/bin:/bin"}  # no claude on PATH: $HOME/.local/bin
    out = subprocess.run(["bash", str(bridge / "install-launchd.sh"), "--render"], env=env, capture_output=True,
                         text=True, timeout=30, check=True).stdout
    voice = str(bridge.parent)
    assert "__" not in out
    assert f"<string>{voice}/bridge/run.sh</string>" in out
    assert f"<key>WorkingDirectory</key><string>{voice}/bridge</string>" in out
    assert ("<key>PATH</key><string>/opt/homebrew/bin:/Users/sam/.local/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:"
            "/sbin</string>") in out
    assert "<key>HOME</key><string>/Users/sam</string>" in out
    assert f"<key>StandardErrorPath</key><string>{voice}/bridge/logs/bridge.err.log</string>" in out
    (tmp_path / "x.plist").write_text(out)
    subprocess.run(["plutil", "-lint", str(tmp_path / "x.plist")], check=True, capture_output=True, timeout=30)
