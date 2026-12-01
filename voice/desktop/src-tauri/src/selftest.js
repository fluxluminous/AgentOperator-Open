// FV_SELFTEST only (desktop/scripts/selftest.sh): probes the page and reports through selftest_log.
(function () {
  function log(s) {
    try { window.__TAURI_INTERNALS__.invoke("selftest_log", { line: String(s) }); } catch (e) {}
  }
  if (location.protocol === "tauri:") {
    log("loader " + location.href);
    setTimeout(function () {
      var off = document.getElementById("off");
      if (off && off.style.display === "flex") log("offline page shown: " + JSON.stringify(document.getElementById("s").textContent));
    }, 8000);
    return;
  }
  log("page " + location.href);
  var sleep = function (ms) { return new Promise(function (r) { setTimeout(r, ms); }); };
  window.addEventListener("load", async function () {
    await sleep(4000);
    var rows = document.querySelectorAll("#sessionList li, #sessionList .session, #sessionList > *").length;
    log("booted=" + !!window.__fvBooted + " fvNative=" + (window.fvNative && window.fvNative.platform) + " roster_rows=" + rows +
        " health=" + JSON.stringify((document.getElementById("health") || {}).textContent || ""));
    // Link tap: a reply link goes to the shell's open_external (which, under FV_SELFTEST, only
    // prints "FVSELFTEST open_external ..." instead of opening a browser); the page stays put.
    var t = document.getElementById("transcript");
    if (t) {
      var before = location.href;
      var msg = document.createElement("div");
      msg.className = "msg assistant";
      var a = document.createElement("a");
      a.className = "msg-link";
      a.href = "https://example.com/selftest?x=1";
      a.target = "_blank";
      a.textContent = "selftest link";
      msg.appendChild(a);
      t.appendChild(msg);
      a.click();
      await sleep(800);
      log("link tap page_unchanged=" + (location.href === before));
      msg.remove();
      var probe = async function (u) {
        var r = await window.fvNative.openExternal(u);
        log("openExternal " + JSON.stringify(u) + " -> " + r);
      };
      await probe("mailto:someone@example.com");
      await probe("file:///etc/hosts");
      await probe("javascript:alert(1)");
      await probe("/Applications/Calculator.app");
      await probe("ftp://example.com/x");
    } else {
      log("link tap skipped: no #transcript");
    }
    for (var i = 0; i < 30 && !document.hasFocus(); i++) await sleep(500); // selftest.sh activates the app
    log("visibility=" + document.visibilityState + " hasFocus=" + document.hasFocus());
    if (window.__fvSelftestNoMic) { log("getUserMedia skipped (FV_SELFTEST_NOMIC)"); log("done"); return; }
    try {
      var s = await navigator.mediaDevices.getUserMedia({ audio: true });
      var t = s.getAudioTracks()[0];
      log("getUserMedia ok track=" + JSON.stringify(t && t.label) + " state=" + (t && t.readyState));
      s.getTracks().forEach(function (x) { x.stop(); });
    } catch (e) {
      log("getUserMedia FAIL " + e.name + ": " + e.message);
    }
    // Hotkey path: hold for 1 s, check the mic button, then Escape cancels so nothing is sent.
    var label = function () { var m = document.getElementById("micLabel"); return m ? m.textContent.trim() : "?"; };
    log("mic before=" + JSON.stringify(label()));
    window.fvNative._hotkey("down");
    await sleep(1200);
    log("mic holding=" + JSON.stringify(label()));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", bubbles: true }));
    await sleep(200);
    window.fvNative._hotkey("up");
    await sleep(800);
    log("mic after=" + JSON.stringify(label()));
    log("done");
  });
})();
