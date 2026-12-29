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
mod hub_url;
mod installer;
mod local_agent;
mod local_setup;
mod menu;
mod notify;
mod quick_entry;
mod sandbox;
mod screenshot;
mod session;
mod tray;
mod updater;

use tauri::{WebviewUrl, WebviewWindowBuilder};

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
            session::desktop_login,
            session::desktop_logout,
            session::continue_without_sign_in,
            session::open_popout_window,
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
                Some(hub) => WebviewWindowBuilder::new(app, "main", WebviewUrl::External(hub.clone()))
                    .title("MoreHelm")
                    .inner_size(1280.0, 800.0)
                    .min_inner_size(900.0, 600.0)
                    .build()?,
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
            // (Quit lives in the tray menu); native OS folder drops dispatch an
            // explicit confirmation event to the hub UI.
            let hidden_window = window.clone();
            let drag_app = handle.clone();
            window.on_window_event(move |event| match event {
                tauri::WindowEvent::CloseRequested { api, .. } => {
                    api.prevent_close();
                    let _ = hidden_window.hide();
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
            tray::build_tray(&handle)?;
            local_agent::spawn_local_agent_status_poller(handle.clone());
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
    // Opened handles macOS .mcpb file associations and morehelm:// links.
    app.run(|handle, event| {
        notify::handle_run_event(handle, &event);
        deep_link::handle_run_event(handle, &event);
    });
}
