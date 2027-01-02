// Suppress the console window on Windows release builds so launching MoreHelm
// does not open a blank Windows Terminal window behind the app.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! MoreHelm desktop shell (Tauri v2).
//!
//! A thin native shell around the existing React SPA: the main window loads
//! the hub URL directly (in dev, the Vite dev server), so the SPA, its API
//! calls and its session cookie all behave exactly as in a browser. The hub
//! serves the built SPA from `apps/web/dist`; the shell never bundles its
//! own copy of the UI and never forks it — see `docs/desktop-shell.md`.

mod config;
mod deep_link;
mod signin;
mod hub_url;
mod installer;
mod join_file;
mod local_agent;
mod local_setup;
mod macos_permissions;
mod menu;
mod native_desktop;
mod native_desktop_bridge;
mod notify;
mod quick_entry;
mod sandbox;
mod screenshot;
mod session;
mod speech;
mod tray;
mod uninstall;
mod updater;
mod wsl;

use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};

use tauri::{AppHandle, RunEvent, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

static ACTIVE_RUNS_COUNT: AtomicU32 = AtomicU32::new(0);
static QUIT_CONFIRMED: AtomicBool = AtomicBool::new(false);
static QUIT_PROMPT_OPEN: AtomicBool = AtomicBool::new(false);

pub(crate) fn store_active_runs_count(count: u32) {
    ACTIVE_RUNS_COUNT.store(count, Ordering::Release);
}

pub(crate) fn active_runs_count() -> u32 {
    ACTIVE_RUNS_COUNT.load(Ordering::Acquire)
}

/// Mark an intentional shell-initiated exit/restart (such as installing a
/// verified update) so Quit-Hold never intercepts or deadlocks it.
pub(crate) fn confirm_planned_exit() {
    QUIT_CONFIRMED.store(true, Ordering::Release);
}

/// True when an OS/menu quit request must be paused for user confirmation.
pub(crate) fn should_hold_exit_request(active_runs: u32, quit_confirmed: bool) -> bool {
    active_runs > 0 && !quit_confirmed
}

/// True when a `RunEvent::ExitRequested` must be held by Quit-Hold.
/// Planned restarts (`tauri::RESTART_EXIT_CODE`, e.g. after applying an update)
/// are never held, preventing a worker-thread deadlock in `app.restart()`.
pub(crate) fn should_hold_exit_request_for_code(
    active_runs: u32,
    quit_confirmed: bool,
    exit_code: Option<i32>,
) -> bool {
    if exit_code == Some(tauri::RESTART_EXIT_CODE) {
        return false;
    }
    should_hold_exit_request(active_runs, quit_confirmed)
}

/// Build the user-facing confirmation message when quitting with active runs.
pub(crate) fn format_quit_confirm_message(active_runs: u32) -> String {
    if active_runs == 1 {
        "1 agent run is still active. Quitting MoreHelm will close the desktop app while it is running. Quit anyway?".to_string()
    } else {
        format!(
            "{active_runs} agent runs are still active. Quitting MoreHelm will close the desktop app while they are running. Quit anyway?"
        )
    }
}

/// Quit immediately when idle, or ask for explicit confirmation if local runs
/// are active (preventing accidental Cmd/Ctrl+Q or tray quits mid-run).
pub(crate) fn request_quit_with_active_run_guard(app: &AppHandle) {
    let active = active_runs_count();
    if active == 0 {
        QUIT_CONFIRMED.store(true, Ordering::Release);
        app.exit(0);
        return;
    }
    if QUIT_PROMPT_OPEN
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return;
    }
    let handle = app.clone();
    app.dialog()
        .message(format_quit_confirm_message(active))
        .title("Active runs in progress")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Quit Anyway".to_string(),
            "Keep Running".to_string(),
        ))
        .show(move |confirmed| {
            QUIT_PROMPT_OPEN.store(false, Ordering::Release);
            if confirmed {
                QUIT_CONFIRMED.store(true, Ordering::Release);
                handle.exit(0);
            }
        });
}

#[tauri::command]
fn set_active_runs_count(
    app: AppHandle,
    window: WebviewWindow,
    count: u32,
) -> Result<(), String> {
    local_agent::assert_authorized_caller(&app, &window)?;
    store_active_runs_count(count);
    Ok(())
}

pub(crate) fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

fn main() {
    let app = tauri::Builder::default()
        // Register single-instance first so secondary launches forward argv/cwd
        // to the running instance and exit before initializing tray/shortcuts.
        .plugin(tauri_plugin_single_instance::init(|app, argv, cwd| {
            deep_link::handle_single_instance(app, &argv, &cwd);
        }))
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .plugin(tauri_plugin_opener::init())
        // Registers `morehelm://` on Windows and Linux; the link arrives through argv.
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        match config::match_active_shortcut(shortcut) {
                            Some(config::ShortcutAction::QuickEntry) => quick_entry::toggle(app),
                            Some(config::ShortcutAction::Screenshot) => {
                                screenshot::capture_and_send(app);
                            }
                            None => {}
                        }
                    }
                })
                .build(),
        )
        .menu(menu::build_menu)
        .on_menu_event(menu::on_menu_event)
        .invoke_handler(tauri::generate_handler![
            session::get_desktop_status,
            session::set_hub_url,
            signin::start_browser_signin,
            session::desktop_login,
            session::desktop_logout,
            session::continue_without_sign_in,
            session::open_popout_window,
            session::open_hub_setup,
            updater::check_for_updates,
            updater::install_desktop_update,
            local_agent::check_local_agent_status,
            local_agent::start_local_agent,
            installer::install_local_agent,
            local_agent::detect_local_model_servers,
            local_setup::check_hub,
            local_setup::install_local_hub,
            config::get_autostart_enabled,
            config::set_autostart_enabled,
            config::get_desktop_shortcuts,
            config::set_desktop_shortcuts,
            config::reset_desktop_shortcuts,
            deep_link::take_pending_desktop_events,
            speech::get_offline_speech_status,
            speech::transcribe_offline_audio,
            speech::prepare_offline_speech_model,
            set_active_runs_count,
            wsl::list_wsl_distros,
            native_desktop::native_desktop_capabilities,
            native_desktop::native_desktop_capture,
            native_desktop::native_desktop_input,
            join_file::pick_join_file,
            join_file::install_local_agent_from_join_file,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let hub_url = config::resolve_hub_url(&handle);
            if let Some(hub) = &hub_url {
                if let Err(e) = local_agent::grant_hub_local_agent_capability(&handle, hub) {
                    eprintln!("[morehelm-desktop] {e}");
                }
            }

            // The main window: the hub itself when configured, the first-run
            // setup page (a local asset) when it is not.
            let window = match &hub_url {
                Some(hub) => {
                    let saved_geom = config::load_main_window_geometry(&handle);
                    let (width, height) = saved_geom
                        .map(|g| (f64::from(g.width), f64::from(g.height)))
                        .unwrap_or((
                            f64::from(config::DEFAULT_MAIN_WINDOW_WIDTH),
                            f64::from(config::DEFAULT_MAIN_WINDOW_HEIGHT),
                        ));
                    let win = WebviewWindowBuilder::new(
                        app,
                        "main",
                        WebviewUrl::External(hub.clone()),
                    )
                    .title("MoreHelm")
                    .inner_size(width, height)
                    .min_inner_size(900.0, 600.0)
                    .background_throttling(session::popout_background_throttling_policy())
                    .build()?;
                    if let Some(geom) = saved_geom {
                        config::apply_saved_window_position(&win, geom);
                    }
                    win
                }
                None => WebviewWindowBuilder::new(
                    app,
                    "main",
                    WebviewUrl::App("setup.html".into()),
                )
                .title("MoreHelm — Set up")
                .inner_size(480.0, 640.0)
                .min_inner_size(420.0, 560.0)
                .build()?,
            };

            // Closing the window hides the app to the tray instead of quitting
            // (Quit lives in the tray menu); if no tray icon is available
            // (e.g. a tray-less Linux compositor), guard active runs before exit.
            // Native OS folder drops dispatch an explicit confirmation event.
            let hidden_window = window.clone();
            let close_app = handle.clone();
            let drag_app = handle.clone();
            window.on_window_event(move |event| match event {
                tauri::WindowEvent::Resized(_) | tauri::WindowEvent::Moved(_) => {
                    config::record_main_window_geometry(&close_app, &hidden_window, false);
                }
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    config::record_main_window_geometry(&close_app, &hidden_window, true);
                    if tray::has_tray_icon(&close_app) {
                        api.prevent_close();
                        let _ = hidden_window.hide();
                    } else if should_hold_exit_request(
                        active_runs_count(),
                        QUIT_CONFIRMED.load(Ordering::Acquire),
                    ) {
                        api.prevent_close();
                        request_quit_with_active_run_guard(&close_app);
                    }
                }
                tauri::WindowEvent::Destroyed => {
                    config::flush_main_window_geometry(&close_app);
                }
                tauri::WindowEvent::DragDrop(drag_event) => {
                    deep_link::handle_drag_drop_event(&drag_app, drag_event);
                }
                _ => {}
            });

            // Load persisted customizable shortcuts and register them on all
            // desktop platforms (macOS, Windows, and Linux) before building
            // the tray so menu accelerators reflect saved preferences.
            config::init_global_shortcuts(&handle);
            tray::build_tray_with_linux_recovery(&handle)?;
            local_agent::spawn_local_agent_status_poller(handle.clone());
            native_desktop_bridge::start_in_background();
            menu::refresh_menu_bar(&handle);

            // Handle any cold-start .mcpb file paths or morehelm:// URLs.
            deep_link::handle_startup_args(&handle);

            // Silent startup (+15s) and periodic (6h) signed update checker.
            updater::spawn_background_update_checker(handle.clone());

            // Restore a saved keychain session into the webview in the
            // background (the cookie write blocks on the webview thread),
            // and always start the OS-notification poller so first-run users
            // who configure their hub in setup.html receive notifications
            // without restarting the app (NEW-36).
            notify::spawn_notification_poller(handle.clone());
            if hub_url.is_some() {
                tauri::async_runtime::spawn(async move {
                    session::restore_session(handle).await;
                });
            }

            Ok(())
        })
        .build(app_context())
        .expect("error while building the MoreHelm desktop shell");

    // Reopen (macOS dock-icon / notification activation) focuses the main
    // window and follows the newest notification's conversation deep link;
    // Opened handles macOS .mcpb file associations and morehelm:// links;
    // ExitRequested guards Cmd/Ctrl+Q when agent runs are active.
    app.run(|handle, event| {
        if let RunEvent::ExitRequested { code, api, .. } = &event {
            if should_hold_exit_request_for_code(
                active_runs_count(),
                QUIT_CONFIRMED.load(Ordering::Acquire),
                *code,
            ) {
                api.prevent_exit();
                request_quit_with_active_run_guard(handle);
                return;
            }
            config::flush_main_window_geometry(handle);
        } else if matches!(event, RunEvent::Exit) {
            config::flush_main_window_geometry(handle);
        }
        if let RunEvent::Exit = &event {
            native_desktop_bridge::shutdown();
        }
        notify::handle_run_event(handle, &event);
        deep_link::handle_run_event(handle, &event);
    });
}

#[cfg(test)]
mod quit_guard_tests {
    use super::*;

    #[test]
    fn exit_request_is_held_only_when_runs_active_and_unconfirmed() {
        assert!(!should_hold_exit_request(0, false));
        assert!(!should_hold_exit_request(0, true));
        assert!(should_hold_exit_request(1, false));
        assert!(should_hold_exit_request(4, false));
        assert!(!should_hold_exit_request(1, true));
        assert!(!should_hold_exit_request(4, true));
    }

    #[test]
    fn restart_exit_code_bypasses_quit_hold_even_with_active_runs() {
        assert!(!should_hold_exit_request_for_code(
            3,
            false,
            Some(tauri::RESTART_EXIT_CODE)
        ));
        assert!(should_hold_exit_request_for_code(3, false, None));
        assert!(should_hold_exit_request_for_code(3, false, Some(0)));
        assert!(!should_hold_exit_request_for_code(3, true, None));
    }

    #[test]
    fn quit_confirm_message_uses_singular_and_plural_copy() {
        let single = format_quit_confirm_message(1);
        assert!(single.contains("1 agent run is still active"), "got: {single}");
        let plural = format_quit_confirm_message(3);
        assert!(plural.contains("3 agent runs are still active"), "got: {plural}");
    }

    #[test]
    fn active_runs_counter_updates_and_resets() {
        store_active_runs_count(2);
        assert_eq!(active_runs_count(), 2);
        store_active_runs_count(0);
        assert_eq!(active_runs_count(), 0);
    }
}
