// Injected by the Agent Operator macOS shell (desktop/src-tauri/src/lib.rs) into every page, main frame.
(function () {
  if (window.fvNative) return;
  var cfg = __FV_CONFIG__;
  window.FV_BRIDGE_URL = cfg.bridgeUrl;
  function invoke(cmd, args) {
    try {
      var T = window.__TAURI_INTERNALS__;
      return T ? T.invoke(cmd, args || {}).catch(function () {}) : Promise.resolve();
    } catch (e) {
      return Promise.resolve();
    }
  }
  function space(type) {
    // The page's hold-to-talk listens for Space on document (web/app.js bindUi).
    document.dispatchEvent(new KeyboardEvent(type, { key: " ", code: "Space", keyCode: 32, which: 32, bubbles: true, cancelable: true }));
  }
  var held = false;
  window.fvNative = {
    platform: "macos",
    shellVersion: cfg.version,
    hotkey: cfg.hotkey, // eg "Alt+Space"
    // kind: "send" | "typed" | "cancel" | "hold" | "swipe". Macs have no app haptics; kept for parity with iOS.
    haptic: function (kind) {},
    keepAwake: function (on) { return invoke("keep_awake", { on: !!on }); },
    // Open an http(s) or mailto link in the default browser / mail app. Resolves true when the
    // shell handed it to macOS, false when it refused or failed (the page then copies it).
    openExternal: function (url) {
      return invoke("open_external", { url: String(url) }).then(function (ok) { return ok === true; });
    },
    // The page may set onHotkey = function (state) { ...; return true } with state "down" | "up"
    // to handle the global hotkey itself; otherwise it becomes a Space hold.
    onHotkey: null,
    _hotkey: function (state) {
      if (typeof this.onHotkey === "function") {
        try { if (this.onHotkey(state) === true) return; } catch (e) {}
      }
      if (state === "down") {
        if (held) return;
        held = true;
        space("keydown");
      } else {
        if (!held) return;
        held = false;
        space("keyup");
      }
    },
    _toggleVoiceOff: function () {
      if (window.fvToggleVoiceOff) window.fvToggleVoiceOff();
    },
    _toggleMute: function () {
      var b = document.getElementById("muteBtn");
      if (b) b.click();
    },
    // The page runs (web/app.js, every 15 s): a page that stops saying so for 90 s while its
    // window is shown, or when the window is opened again, gets a fresh start (lib.rs, I-071).
    alive: function () { return invoke("page_alive", {}); },
    // The page cannot reach the Mac (web/stallwatch.js): the shell drops WebKit's network process
    // (its dead connections with it) and goes back to the loader page, which waits for the bridge.
    // Resolves true when the shell started that, false when it refused (too soon after the last).
    recoverNetwork: function (why) {
      return invoke("recover_network", { why: String(why || "") }).then(function (ok) { return ok === true; });
    },
  };
  // Keep the menu bar "Mute (mic and voice off)" checkmark in step with the page's mute button.
  function watchMute() {
    var b = document.getElementById("muteBtn");
    if (!b) return;
    var report = function () { invoke("mute_state", { muted: b.getAttribute("aria-pressed") === "true" }); };
    new MutationObserver(report).observe(b, { attributes: true, attributeFilter: ["aria-pressed"] });
    report();
  }
  // And the "Mic off" checkmark with the page's Mic off state (body class voice-off).
  function watchVoiceOff() {
    var report = function () { invoke("voiceoff_state", { off: document.body.classList.contains("voice-off") }); };
    new MutationObserver(report).observe(document.body, { attributes: true, attributeFilter: ["class"] });
    report();
  }
  var watchAll = function () { watchMute(); watchVoiceOff(); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", watchAll);
  else watchAll();
})();
