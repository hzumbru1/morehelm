//! System tray / menu-bar presence (macOS conventions).
//!
//! The app keeps running in the tray when its window is closed; Quit lives
//! in the tray menu. Menu actions are handled in Rust — the hub SPA never
//! sees them.

use tauri::image::Image;
use tauri::menu::{MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;

use crate::config::resolve_hub_url;
use crate::updater::check_for_updates_interactive;

/// Decode the bundled tray PNG into a Tauri image.
fn load_tray_icon() -> Result<Image<'static>, String> {
    let bytes = include_bytes!("../icons/tray-icon@2x.png");
    let decoded = image::load_from_memory(bytes)
        .map_err(|e| format!("cannot decode tray icon: {e}"))?;
    let rgba = decoded.to_rgba8();
    let (width, height) = rgba.dimensions();
    Ok(Image::new_owned(rgba.into_raw(), width, height))
}

pub fn build_tray(app: &AppHandle) -> Result<(), String> {
    let show = MenuItemBuilder::with_id("show", "Show Overseeker")
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
    let quick_entry = MenuItemBuilder::with_id("quick-entry", "Quick Entry")
        .accelerator(crate::quick_entry::QUICK_ENTRY_SHORTCUT_LABEL)
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
    let screenshot = MenuItemBuilder::with_id("screenshot", "Screenshot to Chat")
        .accelerator(crate::screenshot::SCREENSHOT_SHORTCUT_LABEL)
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
    let open_hub = MenuItemBuilder::with_id("open-hub", "Open Hub in Browser")
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
    let check_updates = MenuItemBuilder::with_id("check-updates", "Check for Updates…")
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
    let sign_out = MenuItemBuilder::with_id("sign-out", "Sign Out")
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
    let quit = MenuItemBuilder::with_id("quit", "Quit Overseeker")
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;

    let menu = MenuBuilder::new(app)
        .item(&show)
        .item(&quick_entry)
        .item(&screenshot)
        .separator()
        .item(&open_hub)
        .item(&check_updates)
        .separator()
        .item(&sign_out)
        .item(&quit)
        .build()
        .map_err(|e| format!("cannot build tray menu: {e}"))?;

    // The @2x asset (44px) so the menu-bar icon stays sharp on Retina;
    // `icon_templated` makes macOS render it as a monochrome template
    // image that follows light/dark menu-bar appearance.
    let icon = load_tray_icon()?;

    TrayIconBuilder::with_id("main")
        .icon_templated(icon)
        .tooltip("Overseeker")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            "quick-entry" => crate::quick_entry::toggle(app),
            "screenshot" => crate::screenshot::capture_and_send(app),
            "open-hub" => {
                if let Some(hub) = resolve_hub_url(app) {
                    if let Err(e) = app.opener().open_url(hub.as_str(), None::<String>) {
                        eprintln!("[overseeker-desktop] cannot open hub in browser: {e}");
                    }
                }
            }
            "check-updates" => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    check_for_updates_interactive(handle).await;
                });
            }
            "sign-out" => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = crate::session::sign_out(&handle).await {
                        eprintln!("[overseeker-desktop] sign out failed: {e}");
                    }
                });
            }
            "quit" => app.exit(0),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            // Double-click the menu-bar icon brings the window back.
            if let TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } = event
            {
                if let Some(window) = tray.app_handle().get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
        })
        .build(app)
        .map_err(|e| format!("cannot build tray icon: {e}"))?;
    Ok(())
}
