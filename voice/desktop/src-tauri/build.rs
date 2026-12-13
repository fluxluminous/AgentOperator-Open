fn main() {
    // lib.rs reads AO_BRIDGE_URL with option_env!, so a change must rebuild.
    println!("cargo:rerun-if-env-changed=AO_BRIDGE_URL");
    // App commands the bridge page (a remote origin) may call; see the "bridge" capability added
    // at runtime in lib.rs for the configured bridge URL.
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(
        tauri_build::AppManifest::new().commands(&[
            "keep_awake",
            "mute_state",
            "voiceoff_state",
            "selftest_log",
            "open_external",
            "page_alive",
            "recover_network",
        ]),
    ))
    .expect("failed to run tauri-build");
}
