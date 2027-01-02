fn main() {
    let app_manifest = tauri_build::AppManifest::new().commands(&[
        "get_desktop_status",
        "set_hub_url",
        "desktop_login",
        "desktop_logout",
        "start_browser_signin",
        "continue_without_sign_in",
        "open_popout_window",
        "open_hub_setup",
        "check_for_updates",
        "install_desktop_update",
        "check_local_agent_status",
        "start_local_agent",
        "install_local_agent",
        "detect_local_model_servers",
        "check_hub",
        "install_local_hub",
        "get_autostart_enabled",
        "set_autostart_enabled",
        "get_desktop_shortcuts",
        "set_desktop_shortcuts",
        "reset_desktop_shortcuts",
        "take_pending_desktop_events",
        "get_offline_speech_status",
        "transcribe_offline_audio",
        "prepare_offline_speech_model",
        "set_active_runs_count",
        "list_wsl_distros",
<<<<<<< HEAD
        "native_desktop_capabilities",
        "native_desktop_capture",
        "native_desktop_input",
=======
        "pick_join_file",
        "install_local_agent_from_join_file",
>>>>>>> origin/main
    ]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(app_manifest))
        .expect("failed to run tauri-build");
}
