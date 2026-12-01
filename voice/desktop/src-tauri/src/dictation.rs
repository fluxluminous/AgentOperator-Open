// System-wide hold-to-dictate: runs the bundled AODictation helper (desktop/dictation/) while
// dictation is enabled and keeps the menu bar's Dictation section in step with it.
//
// Off by default. Nothing listens to the keyboard and macOS is never asked for Accessibility
// until dictation is turned on from the menu bar ("Enable dictation"). The helper is our child
// process, so macOS attributes its Accessibility and microphone use to Agent Operator.

use std::{
    io::{BufRead, BufReader, Write},
    path::PathBuf,
    process::{Child, ChildStdin, Command, Stdio},
    sync::Mutex,
};

use serde::{Deserialize, Serialize};
use tauri::{
    menu::{CheckMenuItem, MenuItem, Submenu},
    AppHandle, Manager, Wry,
};

pub const KEYS: &[(&str, &str)] = &[
    ("fn", "fn (Globe)"),
    ("rightOption", "Right Option"),
    ("rightCommand", "Right Command"),
    ("rightControl", "Right Control"),
    ("rightShift", "Right Shift"),
];

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
pub struct DictationConfig {
    pub enabled: bool,
    /// fn | rightOption | rightCommand | rightControl | rightShift
    pub key: String,
    /// Parakeet punctuates and capitalises; off strips . , ! ? ; :
    pub auto_punctuate: bool,
    /// Empty: the local voice service, then the bridge's api/stt.
    pub stt_url: String,
}

impl Default for DictationConfig {
    fn default() -> Self {
        Self { enabled: false, key: "fn".into(), auto_punctuate: true, stt_url: String::new() }
    }
}

pub fn key_label(key: &str) -> &'static str {
    KEYS.iter().find(|(k, _)| *k == key).map(|(_, l)| *l).unwrap_or("fn (Globe)")
}

#[derive(Default)]
pub struct Items {
    pub enable: Option<CheckMenuItem<Wry>>,
    pub status: Option<MenuItem<Wry>>,
    pub punctuate: Option<CheckMenuItem<Wry>>,
    pub keys: Vec<(String, CheckMenuItem<Wry>)>,
    pub key_menu: Option<Submenu<Wry>>,
}

#[derive(Default)]
pub struct Dictation {
    child: Mutex<Option<(Child, ChildStdin)>>,
    generation: Mutex<u64>,
    restarts: Mutex<u32>,
    pub items: Mutex<Items>,
    needs_accessibility: Mutex<bool>,
}

fn helper_paths() -> Option<(PathBuf, PathBuf)> {
    let exe = std::env::current_exe().ok()?;
    let macos = exe.parent()?;
    let helper = macos.join("AODictation");
    let sounds = macos.parent()?.join("Resources").join("dictation");
    helper.exists().then_some((helper, sounds))
}

fn stt_urls(cfg: &DictationConfig, bridge_url: &str) -> Vec<String> {
    if !cfg.stt_url.trim().is_empty() {
        return vec![cfg.stt_url.trim().to_string()];
    }
    vec![
        "http://127.0.0.1:8000/v1/audio/transcriptions".into(),
        format!("{bridge_url}api/stt"),
    ]
}

impl Dictation {
    pub fn set_status(&self, text: &str) {
        if let Some(s) = self.items.lock().unwrap().status.as_ref() {
            let _ = s.set_text(text);
        }
    }

    pub fn needs_accessibility(&self) -> bool {
        *self.needs_accessibility.lock().unwrap()
    }

    /// Tell a running helper something ("abort" while the talk hotkey is used).
    pub fn send(&self, line: &str) {
        if let Some((_, stdin)) = self.child.lock().unwrap().as_mut() {
            let _ = writeln!(stdin, "{line}");
        }
    }

    pub fn stop(&self) {
        *self.generation.lock().unwrap() += 1; // the reader thread ignores the old helper's exit
        if let Some((mut child, mut stdin)) = self.child.lock().unwrap().take() {
            let _ = writeln!(stdin, "quit");
            drop(stdin);
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_millis(800));
                let _ = child.kill();
                let _ = child.wait();
            });
        }
        *self.needs_accessibility.lock().unwrap() = false;
    }

    /// (Re)start the helper with the current settings. `prompt` explains and asks for
    /// Accessibility if it is not granted yet (only when the owner just turned dictation on).
    pub fn start(&self, app: &AppHandle, cfg: &DictationConfig, bridge_url: &str, prompt: bool, extra: &[String]) {
        self.stop();
        let Some((helper, sounds)) = helper_paths() else {
            self.set_status("Dictation helper missing from the app");
            return;
        };
        let mut cmd = Command::new(helper);
        cmd.arg("--key").arg(&cfg.key);
        for u in stt_urls(cfg, bridge_url) {
            cmd.arg("--stt").arg(u);
        }
        cmd.arg("--punctuate").arg(if cfg.auto_punctuate { "1" } else { "0" });
        cmd.arg("--sounds").arg(sounds);
        if prompt {
            cmd.arg("--prompt");
        }
        cmd.args(extra);
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit());
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                self.set_status(&format!("Dictation could not start: {e}"));
                return;
            }
        };
        let stdout = child.stdout.take().unwrap();
        let stdin = child.stdin.take().unwrap();
        *self.child.lock().unwrap() = Some((child, stdin));
        let gen = *self.generation.lock().unwrap();
        let label = key_label(&cfg.key).to_string();
        self.set_status("Dictation starting");
        let app = app.clone();
        let selftest = !extra.is_empty();
        std::thread::spawn(move || {
            let d = app.state::<crate::Shell>();
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if selftest || std::env::var_os("AO_DICTATION_DEBUG").is_some() {
                    println!("FVSELFTEST dictation {line}");
                } else {
                    eprintln!("AgentOperator dictation: {line}");
                }
                let v: serde_json::Value = serde_json::from_str(&line).unwrap_or_default();
                let dict = &d.dictation;
                match v["ev"].as_str().unwrap_or("") {
                    "ready" if v["trusted"] == false => {
                        *dict.needs_accessibility.lock().unwrap() = true;
                        dict.set_status("Needs Accessibility: click to open Settings");
                    }
                    "waiting_accessibility" => {
                        *dict.needs_accessibility.lock().unwrap() = true;
                        dict.set_status("Needs Accessibility: click to open Settings");
                    }
                    "listening" => {
                        *dict.restarts.lock().unwrap() = 0;
                        *dict.needs_accessibility.lock().unwrap() = false;
                        dict.set_status(&format!("Hold {label} to dictate"));
                    }
                    "start" => dict.set_status("Recording (Esc cancels)"),
                    "stop" => dict.set_status("Transcribing"),
                    "text" | "cancel" => dict.set_status(&format!("Hold {label} to dictate")),
                    "error" => {
                        let msg = v["msg"].as_str().unwrap_or("error");
                        dict.set_status(&format!("Last try failed: {}", msg.chars().take(60).collect::<String>()));
                    }
                    _ => {}
                }
            }
            // The helper ended. If it was not stopped on purpose, say so and retry (3 times).
            if *d.dictation.generation.lock().unwrap() == gen {
                d.dictation.child.lock().unwrap().take();
                let n = {
                    let mut r = d.dictation.restarts.lock().unwrap();
                    *r += 1;
                    *r
                };
                if n > 3 || selftest {
                    d.dictation.set_status("Dictation stopped (see Console)");
                    return;
                }
                d.dictation.set_status("Dictation stopped; restarting");
                std::thread::sleep(std::time::Duration::from_secs(3));
                if *d.dictation.generation.lock().unwrap() == gen && !selftest {
                    let (cfg, url) = {
                        let c = d.config.lock().unwrap();
                        (c.dictation.clone(), c.bridge_url.clone())
                    };
                    if cfg.enabled {
                        d.dictation.start(&app, &cfg, &url, false, &[]);
                    }
                }
            }
        });
    }
}

/// Open System Settings at Privacy & Security > Accessibility.
pub fn open_accessibility_settings() {
    let _ = Command::new("/usr/bin/open")
        .arg("x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility")
        .spawn();
}
