// Injected by ios/scripts/simtest-watch.sh (FV_SELFTEST_JS): stands in for the page's watch
// handler (web/app.js onWatch), so the native path watch -> PhoneWatchLink -> page -> reply is
// exercised against whatever web build the bridge serves. Logs each event as FVSELFTEST lines.
(() => {
  const log = (s) => { try { window.webkit.messageHandlers.fvlog.postMessage("FVSELFTEST " + s); } catch (e) {} };
  log("watch stub loaded");
  window.addEventListener("fvnative", (e) => {
    const d = e.detail || {};
    if (d.type !== "watch") return;
    log("watch event " + JSON.stringify(d));
    const state = d.op === "start" ? "listening" : d.op === "stop" ? "sent" : "unknown";
    try {
      window.webkit.messageHandlers.fvaudio.postMessage({ op: "watch", id: d.id, ok: true, state, session: "simtest stub" });
    } catch (err) { log("reply failed " + err); }
  });
})();
