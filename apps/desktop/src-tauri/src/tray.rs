//! System tray / menu-bar presence (macOS, Windows, and Linux).
//!
//! The app keeps running in the tray when its window is closed; Quit lives
//! in the tray menu. Menu actions are handled in Rust — the hub SPA never
//! sees them.

use tauri::image::Image;
use tauri::menu::{CheckMenuItemBuilder, Menu, MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::AppHandle;
use tauri_plugin_opener::OpenerExt;

use crate::config::{
    autostart_is_enabled_safe, current_desktop_shortcuts, menu_accelerator_for_current_os,
    resolve_hub_url, toggle_autostart_safe,
};
use crate::updater::{
    check_for_updates_interactive, install_pending_update_interactive, pending_update_version,
};

const TRAY_ID: &str = "main";

/// Decode the bundled tray PNG into a Tauri image.
fn load_tray_icon() -> Result<Image<'static>, String> {
    let bytes = include_bytes!("../icons/tray-icon@2x.png");
    let decoded = image::load_from_memory(bytes)
        .map_err(|e| format!("cannot decode tray icon: {e}"))?;
    let rgba = decoded.to_rgba8();
    let (width, height) = rgba.dimensions();
    Ok(Image::new_owned(rgba.into_raw(), width, height))
}

fn build_tray_menu(app: &AppHandle) -> Result<Menu<tauri::Wry>, String> {
    let shortcuts = current_desktop_shortcuts();
    let autostart_enabled = autostart_is_enabled_safe(app);
    let pending_update = pending_update_version();

    let show = MenuItemBuilder::with_id("show", "Show Overseeker")
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
    let qe_accel = menu_accelerator_for_current_os(&shortcuts.quick_entry);
    let qe_title = match &qe_accel {
        Some(_) => "Quick Entry".to_string(),
        None => format!("Quick Entry ({})", shortcuts.quick_entry),
    };
    let mut qe_builder = MenuItemBuilder::with_id("quick-entry", qe_title);
    if let Some(accel) = qe_accel.as_deref() {
        qe_builder = qe_builder.accelerator(accel);
    }
    let quick_entry = qe_builder
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;

    let ss_accel = menu_accelerator_for_current_os(&shortcuts.screenshot);
    let ss_title = match &ss_accel {
        Some(_) => "Screenshot to Chat".to_string(),
        None => format!("Screenshot to Chat ({})", shortcuts.screenshot),
    };
    let mut ss_builder = MenuItemBuilder::with_id("screenshot", ss_title);
    if let Some(accel) = ss_accel.as_deref() {
        ss_builder = ss_builder.accelerator(accel);
    }
    let screenshot = ss_builder
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
    let launch_at_login = CheckMenuItemBuilder::with_id("launch-at-login", "Launch at Login")
        .checked(autostart_enabled)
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

    let mut builder = MenuBuilder::new(app)
        .item(&show)
        .item(&quick_entry)
        .item(&screenshot)
        .separator()
        .item(&launch_at_login)
        .item(&open_hub);

    if let Some(version) = pending_update {
        let install_update = MenuItemBuilder::with_id(
            "install-update",
            format!("Restart to Update (v{version})"),
        )
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
        builder = builder.item(&install_update);
    }

    builder
        .item(&check_updates)
        .separator()
        .item(&sign_out)
        .item(&quit)
        .build()
        .map_err(|e| format!("cannot build tray menu: {e}"))
}

/// Rebuild and replace the tray menu so updated shortcut accelerators,
/// Launch-at-Login state, and pending update actions stay in sync.
pub fn refresh_tray_menu(app: &AppHandle) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    match build_tray_menu(app) {
        Ok(menu) => {
            if let Err(e) = tray.set_menu(Some(menu)) {
                eprintln!("[overseeker-desktop] cannot update tray menu: {e}");
            }
        }
        Err(e) => eprintln!("[overseeker-desktop] {e}"),
    }
}

pub fn build_tray(app: &AppHandle) -> Result<(), String> {
    let menu = build_tray_menu(app)?;

    // The @2x asset (44px) so the menu-bar icon stays sharp on Retina;
    // `icon_templated` makes macOS render it as a monochrome template
    // image that follows light/dark menu-bar appearance.
    let icon = load_tray_icon()?;

    TrayIconBuilder::with_id(TRAY_ID)
        .icon_templated(icon)
        .tooltip("Overseeker")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => {
                crate::deep_link::focus_main_window(app);
            }
            "quick-entry" => crate::quick_entry::toggle(app),
            "screenshot" => crate::screenshot::capture_and_send(app),
            "launch-at-login" => {
                if let Err(e) = toggle_autostart_safe(app) {
                    eprintln!("[overseeker-desktop] cannot toggle launch at login: {e}");
                }
                refresh_tray_menu(app);
            }
            "open-hub" => {
                if let Some(hub) = resolve_hub_url(app) {
                    if let Err(e) = app.opener().open_url(hub.as_str(), None::<String>) {
                        eprintln!("[overseeker-desktop] cannot open hub in browser: {e}");
                    }
                }
            }
            "install-update" => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    install_pending_update_interactive(handle).await;
                });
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
                crate::deep_link::focus_main_window(tray.app_handle());
            }
        })
        .build(app)
        .map_err(|e| format!("cannot build tray icon: {e}"))?;
    Ok(())
}
