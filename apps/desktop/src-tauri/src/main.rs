// Suppress the console window on Windows release builds so launching Overseeker
// does not open a blank Windows Terminal window behind the app.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

//! Overseeker desktop shell (Tauri v2, macOS first).
//!
//! A thin native shell around the existing React SPA: the main window loads
//! the hub URL directly (in dev, the Vite dev server), so the SPA, its API
//! calls and its session cookie all behave exactly as in a browser. The hub
//! serves the built SPA from `apps/web/dist`; the shell never bundles its
//! own copy of the UI and never forks it — see `docs/desktop-shell.md`.

mod config;
mod local_agent;
mod menu;
mod notify;
mod quick_entry;
mod sandbox;
mod screenshot;
mod session;
mod tray;
mod updater;

use tauri::{WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_global_shortcut::GlobalShortcutExt;

pub(crate) fn app_context() -> tauri::Context<tauri::Wry> {
    tauri::generate_context!()
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_notification::init())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, shortcut, event| {
                    if event.state() == tauri_plugin_global_shortcut::ShortcutState::Pressed {
                        if *shortcut == quick_entry::quick_entry_shortcut() {
                            quick_entry::toggle(app);
                        } else {
                            #[cfg(any(target_os = "macos", target_os = "linux"))]
                            if *shortcut == screenshot::screenshot_shortcut() {
                                screenshot::capture_and_send(app);
                            }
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
            updater::check_for_updates,
            local_agent::check_local_agent_status,
            local_agent::start_local_agent,
            local_agent::detect_local_model_servers,
        ])
        .setup(|app| {
            let handle = app.handle().clone();
            let hub_url = config::resolve_hub_url(&handle);
            if let Some(hub) = &hub_url {
                if let Err(e) = local_agent::grant_hub_local_agent_capability(&handle, hub) {
                    eprintln!("[overseeker-desktop] {e}");
                }
            }

            // The main window: the hub itself when configured, the first-run
            // setup page (a local asset) when it is not.
            let window = match &hub_url {
                Some(hub) => WebviewWindowBuilder::new(app, "main", WebviewUrl::External(hub.clone()))
                    .title("Overseeker")
                    .inner_size(1280.0, 800.0)
                    .min_inner_size(900.0, 600.0)
                    .build()?,
                None => WebviewWindowBuilder::new(
                    app,
                    "main",
                    WebviewUrl::App("setup.html".into()),
                )
                .title("Overseeker — Set up")
                .inner_size(480.0, 640.0)
                .min_inner_size(420.0, 560.0)
                .build()?,
            };

            // Closing the window hides the app to the tray instead of
            // quitting; Quit lives in the tray menu.
            let hidden_window = window.clone();
            window.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                    api.prevent_close();
                    let _ = hidden_window.hide();
                }
            });

            tray::build_tray(&handle)?;

            // Quick entry's global shortcut, registered best-effort: if
            // another app owns the combination the shell still starts,
            // and the tray menu's Quick Entry item summons the window.
            if let Err(e) = handle
                .global_shortcut()
                .register(quick_entry::quick_entry_shortcut())
            {
                eprintln!(
                    "[overseeker-desktop] cannot register the quick-entry shortcut ({}): {e}",
                    quick_entry::QUICK_ENTRY_SHORTCUT_LABEL
                );
            }

            #[cfg(any(target_os = "macos", target_os = "linux"))]
            if let Err(e) = handle
                .global_shortcut()
                .register(screenshot::screenshot_shortcut())
            {
                eprintln!(
                    "[overseeker-desktop] cannot register the screenshot shortcut ({}): {e}",
                    screenshot::SCREENSHOT_SHORTCUT_LABEL
                );
            }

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
        .expect("error while building the Overseeker desktop shell");

    // Reopen (macOS dock-icon / notification activation) focuses the main
    // window and follows the newest notification's conversation deep link.
    app.run(|handle, event| {
        notify::handle_run_event(handle, &event);
    });
}
