// devicereport.js: the light "here I am" each device sends the bridge (POST api/device/hello)
// every minute, on load and when it comes back to the front, so an agent on the Mac can ask
// which native build and web version each of the owner's devices runs (GET /api/devices/status,
// fleet MCP app_devices). Only build numbers, versions and feature switches: no content.
import { webVersionFrom } from "./clientinfo.js";

export const HELLO_MS = 60 * 1000;

function iosFromUa(ua) {
  const m = /(?:iPhone|CPU) OS (\d+)[._](\d+)(?:[._](\d+))?/.exec(String(ua || ""));
  return m ? `iOS ${m[1]}.${m[2]}${m[3] ? "." + m[3] : ""}` : null;
}

function shellKind(nat) {
  if (!nat) return "browser";
  if (nat.platform === "ios") return "ios";
  if (nat.platform === "macos") return "desktop";
  return String(nat.platform || "native");
}

/** The report, pure: everything comes from the arguments.
 *  latest: /native/latest.json as native-update.js last saw it (or null). pttOn: the lock screen
 *  Push to Talk switch (true / false, null when unknown or not available). */
export function buildDeviceReport({ win = {}, nav = {}, baseURI = "", deviceId = "", deviceName = "", latest = null, pttOn = null } = {}) {
  const nat = win.fvNative || null;
  const P = win.Capacitor?.Plugins || {};
  const sb = nat?.shellBuild;
  const build = sb == null || sb === "" ? null : Number(sb) || null;
  const offered = latest && Number(latest.build) ? Number(latest.build) : null;
  const kind = shellKind(nat);
  return {
    device_id: String(deviceId || "").slice(0, 64),
    name: String(deviceName || "").slice(0, 40),
    shell: kind,
    native_build: nat ? build : null,
    bundle_version: nat?.shellVersion && nat.shellVersion !== "?" ? String(nat.shellVersion).slice(0, 40) : null,
    os_version: nat ? (nat.osVersion ? String(nat.osVersion).slice(0, 40) : kind === "ios" ? iosFromUa(nav.userAgent) : null) : null,
    web_version: webVersionFrom(baseURI),
    features: {
      voice_core: Boolean(nat?.capture?.core === true && P.AgentAudio?.configure),
      bg_voice: Boolean(P.BgVoice?.arm),
      phone_stt: Boolean(nat?.stt?.version >= 1 && P.AgentSTT),
      ble_lab: Boolean(P.BLELab),
      button_link: Boolean(P.ButtonLink),
      action_button: Boolean(P.ActionButton),
      ptt: Boolean(P.PushToTalk && typeof P.PushToTalk.status === "function"),
      ptt_on: pttOn == null ? null : Boolean(pttOn),
      phonemes: Boolean(nat?.tts?.phonemes === true), // speaks the Mac's phonemes ("ph", bridge phonemes.py): build 15b on
    },
    ota_latest: offered,
    update_pending: Boolean(nat && offered && build && offered > build),
  };
}
