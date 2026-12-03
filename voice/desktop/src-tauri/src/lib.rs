// Agent Operator macOS shell: a WKWebView window around the web client the bridge serves.
//
// The window starts on the bundled loader (www/index.html), which goes to the bridge URL as
// soon as it answers and otherwise shows the offline page and retries every 10 s. Everything
// the user sees after that is the live web client, so a web deploy updates this app too.
//
// Native additions:
//   - microphone: WKWebView capture requests are granted (wry's default when no permission
//     handler is set; we set one that allows mic/camera explicitly), so getUserMedia works with
//     no per-load prompt; macOS asks the system question once (NSMicrophoneUsageDescription).
//   - window.fvNative (initialization script, every page): platform "macos", shellVersion,
//     haptic(kind) (no-op on a Mac), keepAwake(on) (caffeinate), onHotkey, hotkey,
//     openExternal(url) (a tapped http/https/mailto link opens in the default browser).
//   - global hotkey (default Alt+Space): brings the window forward and holds to talk; by default
//     it dispatches Space keydown/keyup to the page, which already does hold-to-talk on Space.
//   - menu bar icon: Show/Hide, Mute (mic and voice off), Reload, Show in Dock, Quit.
//   - window size and position remembered (tauri-plugin-window-state); closing hides.
//   - system-wide hold-to-dictate (dictation.rs + the AODictation helper), off until enabled
//     from the menu bar: hold fn (or Right Option, ...) anywhere, release pastes the text.
//
// Config: ~/Library/Application Support/com.example.agentoperator.mac/config.json
//   { "bridgeUrl": "...", "hotkey": "Alt+Space", "showDock": true,
//     "dictation": { "enabled": false, "key": "fn", "autoPunctuate": true, "sttUrl": "" } }
// FLEETVOICE_URL overrides bridgeUrl for one run; the built-in default is DEFAULT_URL below.
// FV_SELFTEST=<seconds> runs the self-test.
// AO_DICTATION_SELFTEST=<wav> runs the dictation pipeline once on that file (scripts/dictation-selftest.sh).

mod dictation;

use std::{
    fs,
    path::PathBuf,
    process::{Child, Command},
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};

use serde::{Deserialize, Serialize};
use tauri::{
    ipc::CapabilityBuilder,
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem, Submenu},
    tray::TrayIconBuilder,
    webview::{PageLoadEvent, PermissionKind, PermissionResponse},
    window::Color,
    ActivationPolicy, AppHandle, Manager, RunEvent, Theme, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent, Wry,
};
use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

// The bridge the window loads when the settings file names none. Default: the Agent Operator
// service on this same Mac (voice/bridge/run.sh, 127.0.0.1:8010), so a released app carries no
// other machine's address and needs no Tailscale. A build can bake in another one with
// AO_BRIDGE_URL=<url> (read at compile time, like AO_STORE_BUILD on the iPhone side).
const DEFAULT_URL: &str = match option_env!("AO_BRIDGE_URL") {
    Some(u) => u,
    None => "http://127.0.0.1:8010/",
};
const DEFAULT_HOTKEY: &str = "Alt+Space";

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
struct Config {
    bridge_url: String,
    hotkey: String,
    show_dock: bool,
    dictation: dictation::DictationConfig,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            bridge_url: DEFAULT_URL.into(),
            hotkey: DEFAULT_HOTKEY.into(),
            show_dock: true,
            dictation: dictation::DictationConfig::default(),
        }
    }
}

struct Shell {
    config: Mutex<Config>,
    config_path: PathBuf,
    caffeinate: Mutex<Option<Child>>,
    hotkey_held: AtomicBool,
    mute_item: Mutex<Option<CheckMenuItem<Wry>>>,
    voiceoff_item: Mutex<Option<CheckMenuItem<Wry>>>,
    hotkey_ok: AtomicBool,
    dictation: dictation::Dictation,
}

impl Shell {
    fn save(&self) {
        let c = self.config.lock().unwrap().clone();
        if let Some(dir) = self.config_path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        let _ = fs::write(&self.config_path, serde_json::to_string_pretty(&c).unwrap() + "\n");
    }
}

fn load_config(path: &PathBuf) -> Config {
    let mut c: Config = fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if c.bridge_url.trim().is_empty() {
        c.bridge_url = DEFAULT_URL.into();
    }
    if c.hotkey.trim().is_empty() {
        c.hotkey = DEFAULT_HOTKEY.into();
    }
    if !dictation::KEYS.iter().any(|(k, _)| *k == c.dictation.key) {
        c.dictation.key = "fn".into();
    }
    if !c.bridge_url.ends_with('/') {
        c.bridge_url.push('/');
    }
    c
}

// ---------- commands the page may call (allowed for the bridge origin only) ----------

/// Keep the Mac awake (display and idle sleep) while on; mirrors the iOS keep-awake plugin.
#[tauri::command]
fn keep_awake(on: bool, shell: tauri::State<'_, Shell>) {
    let mut slot = shell.caffeinate.lock().unwrap();
    if let Some(mut child) = slot.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    if on {
        let pid = std::process::id().to_string();
        *slot = Command::new("/usr/bin/caffeinate").args(["-di", "-w", &pid]).spawn().ok();
    }
}

/// The page reports its talk-back mute state so the menu bar checkmark matches.
#[tauri::command]
fn mute_state(muted: bool, shell: tauri::State<'_, Shell>) {
    if let Some(item) = shell.mute_item.lock().unwrap().as_ref() {
        let _ = item.set_checked(muted);
    }
}

/// The page reports Mic off (body class voice-off) so the menu bar checkmark matches.
#[tauri::command]
fn voiceoff_state(off: bool, shell: tauri::State<'_, Shell>) {
    if let Some(item) = shell.voiceoff_item.lock().unwrap().as_ref() {
        let _ = item.set_checked(off);
    }
}

/// Self-test output (FV_SELFTEST): the injected test script reports lines here.
#[tauri::command]
fn selftest_log(line: String) {
    println!("FVSELFTEST {line}");
}

/// The only links the page may hand to the system: http or https with a host, or mailto with an
/// address. Anything else (file:, javascript:, custom app schemes, paths) is refused.
fn external_url(raw: &str) -> Option<url::Url> {
    let s = raw.trim();
    if s.is_empty() || s.len() > 8192 || s.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let u = url::Url::parse(s).ok()?;
    let ok = match u.scheme() {
        "http" | "https" => u.host_str().is_some_and(|h| !h.is_empty()),
        "mailto" => u.path().contains('@'),
        _ => false,
    };
    ok.then_some(u)
}

/// A tapped link in a reply: open it in the default browser (or mail app for mailto).
/// `open -u` treats the argument as a URL only, never a file path; no shell is involved.
/// Returns false when the URL is refused or open fails, so the page copies it instead.
/// Under FV_SELFTEST it only reports what it would open (no browser window).
#[tauri::command(async)]
fn open_external(url: String) -> bool {
    let Some(u) = external_url(&url) else {
        eprintln!("AgentOperator: open_external refused a link");
        return false;
    };
    if std::env::var_os("FV_SELFTEST").is_some() {
        println!("FVSELFTEST open_external /usr/bin/open -u {}", u.as_str());
        return true;
    }
    Command::new("/usr/bin/open").arg("-u").arg(u.as_str()).status().is_ok_and(|s| s.success())
}

// ---------- window ----------

fn main_window(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window("main")
}

fn show_window(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
    #[cfg(target_os = "macos")]
    let _ = app.show();
}

fn toggle_window(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        if w.is_visible().unwrap_or(false) && w.is_focused().unwrap_or(false) {
            let _ = w.hide();
        } else {
            show_window(app);
        }
    }
}

fn reload_to_loader(app: &AppHandle) {
    if let Some(w) = main_window(app) {
        let _ = w.eval("location.replace('tauri://localhost/index.html')");
    }
}

fn init_script(cfg: &Config) -> String {
    let data = serde_json::json!({
        "bridgeUrl": cfg.bridge_url,
        "hotkey": cfg.hotkey,
        "version": env!("CARGO_PKG_VERSION"),
    });
    include_str!("fvnative.js").replace("__FV_CONFIG__", &data.to_string())
}

fn hotkey(app: &AppHandle, pressed: bool) {
    let shell = app.state::<Shell>();
    if pressed {
        if shell.hotkey_held.swap(true, Ordering::SeqCst) {
            return; // auto-repeat
        }
        shell.dictation.send("abort"); // the talk hotkey wins over a dictation hold
        show_window(app);
        if let Some(w) = main_window(app) {
            let _ = w.eval("window.fvNative && window.fvNative._hotkey('down')");
        }
    } else if shell.hotkey_held.swap(false, Ordering::SeqCst) {
        if let Some(w) = main_window(app) {
            let _ = w.eval("window.fvNative && window.fvNative._hotkey('up')");
        }
    }
}

fn build_tray(app: &AppHandle, show_dock: bool) -> tauri::Result<()> {
    let shell = app.state::<Shell>();
    let hotkey = shell.config.lock().unwrap().hotkey.clone();
    let show = MenuItem::with_id(app, "show", "Show / Hide Agent Operator", true, None::<&str>)?;
    let mute = CheckMenuItem::with_id(app, "mute", "Mute (mic and voice off)", true, false, None::<&str>)?;
    let voiceoff = CheckMenuItem::with_id(app, "voiceoff", "Mic off", true, false, None::<&str>)?;
    let reload = MenuItem::with_id(app, "reload", "Reload", true, None::<&str>)?;
    let dock = CheckMenuItem::with_id(app, "dock", "Show in Dock", true, show_dock, None::<&str>)?;
    let label = if shell.hotkey_ok.load(Ordering::SeqCst) {
        format!("Hold {hotkey} to talk")
    } else {
        format!("Hotkey {hotkey} unavailable")
    };
    let hint = MenuItem::with_id(app, "hint", label, false, None::<&str>)?;
    let config = MenuItem::with_id(app, "config", "Open Settings File", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "Quit Agent Operator", true, Some("CmdOrCtrl+Q"))?;
    let sep = || PredefinedMenuItem::separator(app);

    // Dictation section
    let dcfg = shell.config.lock().unwrap().dictation.clone();
    let d_head = MenuItem::with_id(app, "dict-head", "Dictation", false, None::<&str>)?;
    let d_enable = CheckMenuItem::with_id(app, "dict-enable", "Enable dictation", true, dcfg.enabled, None::<&str>)?;
    let d_status = MenuItem::with_id(app, "dict-status", "Off", true, None::<&str>)?;
    let mut key_items = Vec::new();
    for (k, label) in dictation::KEYS {
        key_items.push((
            k.to_string(),
            CheckMenuItem::with_id(app, format!("dict-key:{k}"), *label, true, dcfg.key == *k, None::<&str>)?,
        ));
    }
    let key_refs: Vec<&dyn tauri::menu::IsMenuItem<Wry>> =
        key_items.iter().map(|(_, i)| i as &dyn tauri::menu::IsMenuItem<Wry>).collect();
    let d_keys = Submenu::with_id_and_items(app, "dict-keys", "Dictation key", true, &key_refs)?;
    let d_punct = CheckMenuItem::with_id(app, "dict-punct", "Auto-punctuate", true, dcfg.auto_punctuate, None::<&str>)?;

    let menu = Menu::with_items(
        app,
        &[
            &show, &voiceoff, &mute, &sep()?, &hint, &reload, &dock, &config, &sep()?, &d_head, &d_enable, &d_status,
            &d_keys, &d_punct, &sep()?, &quit,
        ],
    )?;
    *shell.mute_item.lock().unwrap() = Some(mute.clone());
    *shell.voiceoff_item.lock().unwrap() = Some(voiceoff.clone());
    {
        let mut it = shell.dictation.items.lock().unwrap();
        it.enable = Some(d_enable.clone());
        it.status = Some(d_status.clone());
        it.punctuate = Some(d_punct.clone());
        it.keys = key_items.clone();
        it.key_menu = Some(d_keys.clone());
    }

    TrayIconBuilder::with_id("main")
        .icon(tauri::image::Image::from_bytes(include_bytes!("../icons/tray.png"))?)
        .icon_as_template(true)
        .tooltip("Agent Operator")
        .menu(&menu)
        .show_menu_on_left_click(true)
        .on_menu_event(move |app, event| match event.id().as_ref() {
            "show" => toggle_window(app),
            "voiceoff" => {
                if let Some(w) = main_window(app) {
                    let _ = w.eval("window.fvNative && window.fvNative._toggleVoiceOff()");
                }
            }
            "mute" => {
                if let Some(w) = main_window(app) {
                    let _ = w.eval("window.fvNative && window.fvNative._toggleMute()");
                }
            }
            "reload" => reload_to_loader(app),
            "dock" => {
                let shell = app.state::<Shell>();
                let on = {
                    let mut c = shell.config.lock().unwrap();
                    c.show_dock = !c.show_dock;
                    c.show_dock
                };
                shell.save();
                set_dock(app, on);
            }
            "config" => {
                let shell = app.state::<Shell>();
                shell.save();
                let _ = Command::new("/usr/bin/open").arg("-t").arg(&shell.config_path).spawn();
            }
            "dict-enable" => {
                let shell = app.state::<Shell>();
                let on = {
                    let mut c = shell.config.lock().unwrap();
                    c.dictation.enabled = !c.dictation.enabled;
                    c.dictation.enabled
                };
                shell.save();
                apply_dictation(app, on); // turning it on explains and asks for Accessibility once
            }
            "dict-status" => {
                let shell = app.state::<Shell>();
                if shell.dictation.needs_accessibility() {
                    dictation::open_accessibility_settings();
                }
            }
            "dict-punct" => {
                let shell = app.state::<Shell>();
                {
                    let mut c = shell.config.lock().unwrap();
                    c.dictation.auto_punctuate = !c.dictation.auto_punctuate;
                }
                shell.save();
                apply_dictation(app, false);
            }
            id if id.starts_with("dict-key:") => {
                let key = id.trim_start_matches("dict-key:").to_string();
                let shell = app.state::<Shell>();
                shell.config.lock().unwrap().dictation.key = key.clone();
                shell.save();
                for (k, item) in shell.dictation.items.lock().unwrap().keys.iter() {
                    let _ = item.set_checked(*k == key);
                }
                apply_dictation(app, false);
            }
            "quit" => {
                let _ = app.save_window_state(StateFlags::all() - StateFlags::VISIBLE);
                app.exit(0);
            }
            _ => {}
        })
        .build(app)?;
    Ok(())
}

/// Start or stop the dictation helper to match the config. `prompt`: the owner just turned it on.
fn apply_dictation(app: &AppHandle, prompt: bool) {
    let shell = app.state::<Shell>();
    let (cfg, url) = {
        let c = shell.config.lock().unwrap();
        (c.dictation.clone(), c.bridge_url.clone())
    };
    if let Some(i) = shell.dictation.items.lock().unwrap().enable.as_ref() {
        let _ = i.set_checked(cfg.enabled);
    }
    if cfg.enabled {
        shell.dictation.start(app, &cfg, &url, prompt, &[]);
    } else {
        shell.dictation.stop();
        shell.dictation.set_status("Off");
    }
}

fn set_dock(app: &AppHandle, on: bool) {
    #[cfg(target_os = "macos")]
    {
        let _ = app.set_activation_policy(if on { ActivationPolicy::Regular } else { ActivationPolicy::Accessory });
        if let Some(w) = main_window(app) {
            if w.is_visible().unwrap_or(false) {
                show_window(app); // switching policy can push the window behind other apps
            }
        }
    }
}

pub fn run() {
    let app = tauri::Builder::default()
        .plugin(
            tauri_plugin_window_state::Builder::new()
                .with_state_flags(StateFlags::all() - StateFlags::VISIBLE)
                .build(),
        )
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, _shortcut, event| hotkey(app, event.state == ShortcutState::Pressed))
                .build(),
        )
        .invoke_handler(tauri::generate_handler![keep_awake, mute_state, voiceoff_state, selftest_log, open_external])
        .setup(|app| {
            let handle = app.handle().clone();
            let config_path = app.path().app_config_dir()?.join("config.json");
            let mut cfg = load_config(&config_path);
            let first_run = !config_path.exists();
            if let Ok(u) = std::env::var("FLEETVOICE_URL") {
                if !u.is_empty() {
                    cfg.bridge_url = if u.ends_with('/') { u } else { u + "/" };
                }
            }
            app.manage(Shell {
                config: Mutex::new(cfg.clone()),
                config_path,
                caffeinate: Mutex::new(None),
                hotkey_held: AtomicBool::new(false),
                mute_item: Mutex::new(None),
                voiceoff_item: Mutex::new(None),
                hotkey_ok: AtomicBool::new(false),
                dictation: dictation::Dictation::default(),
            });
            if first_run {
                app.state::<Shell>().save();
            }

            // The bridge page is a remote origin: allow it our five commands, nothing else.
            if let Ok(u) = url::Url::parse(&cfg.bridge_url) {
                let origin = u.origin().ascii_serialization();
                app.add_capability(
                    CapabilityBuilder::new("bridge")
                        .remote(format!("{origin}/*"))
                        .window("main")
                        .permission("allow-keep-awake")
                        .permission("allow-mute-state")
                        .permission("allow-voiceoff-state")
                        .permission("allow-selftest-log")
                        .permission("allow-open-external"),
                )?;
            }

            match app.global_shortcut().register(cfg.hotkey.as_str()) {
                Ok(()) => app.state::<Shell>().hotkey_ok.store(true, Ordering::SeqCst),
                Err(e) => eprintln!("AgentOperator: could not register hotkey {:?}: {e}", cfg.hotkey),
            }

            let mut script = init_script(&cfg);
            let selftest = std::env::var("FV_SELFTEST").ok().filter(|s| !s.is_empty());
            // A self-test without the microphone runs quietly: no window, Dock icon or menu bar icon.
            let quiet = selftest.is_some() && std::env::var_os("FV_SELFTEST_NOMIC").is_some();
            if selftest.is_some() {
                if quiet {
                    script.push_str("\nwindow.__fvSelftestNoMic = true;\n");
                }
                script.push_str(include_str!("selftest.js"));
            }
            let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("Agent Operator")
                .inner_size(480.0, 860.0)
                .min_inner_size(340.0, 480.0)
                .theme(Some(Theme::Dark))
                .background_color(Color(11, 16, 32, 255))
                .initialization_script(&script)
                // Files dragged onto the window go to the page (HTML5 drop, web/filedrop.js), which
                // attaches them to the draft. Tauri's own handler would swallow them: on macOS its
                // listener answers "handled", so WebKit never fires the page's drop event.
                .disable_drag_drop_handler()
                .visible(!quiet)
                .on_permission_request(|_webview, kind| match kind {
                    PermissionKind::Microphone | PermissionKind::Camera => PermissionResponse::Allow,
                    _ => PermissionResponse::Default,
                })
                .on_page_load(|w, payload| {
                    if payload.event() == PageLoadEvent::Finished {
                        eprintln!("AgentOperator: loaded {}", payload.url());
                        if std::env::var_os("FV_SELFTEST").is_some() && std::env::var_os("FV_SELFTEST_NOMIC").is_none() {
                            show_window(w.app_handle()); // capture needs a visible, focused window
                        }
                    }
                })
                .build()?;
            // Keep the page "visible" to WebKit when the window is behind others or the display
            // sleeps, so hands-free listening and talk-back keep going (WKWebView SPI, macOS 10.13+).
            #[cfg(target_os = "macos")]
            let _ = win.with_webview(|wv| unsafe {
                let view = wv.inner() as *mut objc2::runtime::AnyObject;
                if let Some(view) = view.as_ref() {
                    let sel = objc2::sel!(_setWindowOcclusionDetectionEnabled:);
                    let responds: bool = objc2::msg_send![view, respondsToSelector: sel];
                    if responds {
                        let _: () = objc2::msg_send![view, _setWindowOcclusionDetectionEnabled: false];
                    }
                }
            });
            win.on_window_event({
                let handle = handle.clone();
                move |event| {
                    if let WindowEvent::CloseRequested { api, .. } = event {
                        api.prevent_close(); // closing hides; Quit is in the menu bar icon
                        if let Some(w) = main_window(&handle) {
                            let _ = w.hide();
                        }
                    }
                }
            });

            if !cfg.show_dock || quiet {
                set_dock(&handle, false);
            }
            if !quiet {
                build_tray(&handle, cfg.show_dock)?;
            }
            if let Ok(wav) = std::env::var("AO_DICTATION_SELFTEST") {
                // Dictation self-test: the whole pipeline once on a WAV file, whatever the setting.
                let shell = handle.state::<Shell>();
                shell.dictation.start(&handle, &cfg.dictation, &cfg.bridge_url, false, &["--selftest-wav".into(), wav]);
            } else if let Ok(wav) = std::env::var("AO_DICTATION_FAKEMIC") {
                // Key test: the real key listener, with a WAV file instead of the microphone.
                let shell = handle.state::<Shell>();
                shell.dictation.start(&handle, &cfg.dictation, &cfg.bridge_url, false, &["--fake-mic".into(), wav]);
            } else if cfg.dictation.enabled {
                apply_dictation(&handle, false);
            }

            if let Some(secs) = selftest {
                let secs: u64 = secs.parse().unwrap_or(25);
                let h = handle.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(secs));
                    println!("FVSELFTEST timeout after {secs}s, exiting");
                    h.exit(0);
                });
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building Agent Operator");

    app.run(|app, event| match event {
        #[cfg(target_os = "macos")]
        RunEvent::Reopen { .. } => show_window(app),
        RunEvent::Exit => {
            app.state::<Shell>().dictation.stop();
            if let Some(mut c) = app.state::<Shell>().caffeinate.lock().unwrap().take() {
                let _ = c.kill();
            }
        }
        _ => {}
    });
}

#[cfg(test)]
mod tests {
    use super::{external_url, DEFAULT_URL};

    #[test]
    fn default_bridge_is_this_mac_unless_baked_in() {
        let u = url::Url::parse(DEFAULT_URL).expect("DEFAULT_URL must be a URL");
        assert!(u.scheme() == "http" || u.scheme() == "https");
        if option_env!("AO_BRIDGE_URL").is_none() {
            assert_eq!(DEFAULT_URL, "http://127.0.0.1:8010/");
        }
    }

    #[test]
    fn opens_only_http_https_mailto() {
        for ok in [
            "https://example.com/a?b=1#c",
            "http://example.com",
            "HTTPS://Example.com/x",
            "https://user@example.com/",
            "https://[::1]:8443/",
            "mailto:someone@example.com",
            "mailto:someone@example.com?subject=hi%20there",
            "  https://example.com/trimmed  ",
        ] {
            assert!(external_url(ok).is_some(), "should open {ok:?}");
        }
        for bad in [
            "",
            "file:///etc/hosts",
            "file://localhost/Applications/Calculator.app",
            "/Applications/Calculator.app",
            "~/Desktop",
            "Calculator.app",
            "javascript:alert(1)",
            "data:text/html,hi",
            "ftp://example.com/x",
            "x-apple.systempreferences:com.apple.preference.security",
            "vnc://host",
            "ssh://host",
            "tel:123",
            "mailto:",
            "mailto:nobody",
            "https://",
            "https://exa mple.com",
            "https://example.com/\nfile:///etc",
            "-a Calculator",
            "--args https://example.com",
        ] {
            assert!(external_url(bad).is_none(), "should refuse {bad:?}");
        }
        assert!(external_url(&format!("https://example.com/{}", "a".repeat(9000))).is_none());
        // What reaches /usr/bin/open -u is the parsed, serialized URL.
        assert_eq!(external_url("https://example.com").unwrap().as_str(), "https://example.com/");
    }
}
