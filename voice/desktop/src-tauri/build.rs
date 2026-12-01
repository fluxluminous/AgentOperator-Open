fn main() {
    // App commands the bridge page (a remote origin) may call; see the "bridge" capability added
    // at runtime in lib.rs for the configured bridge URL.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&["keep_awake", "mute_state", "voiceoff_state", "selftest_log", "open_external"]),
    ))
    .expect("failed to run tauri-build");
}
