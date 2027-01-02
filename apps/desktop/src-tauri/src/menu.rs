//! The native menu bar.
//!
//! The shell keeps Tauri's default menu — the one the app has always
//! shipped (app menu with About/Services/Hide/Quit on macOS, Edit/View/
//! Window/Help elsewhere) — and adds one item: *Check for Updates…*,
//! inserted immediately after *About*, which is where `Menu::default`
//! puts About in the app menu on macOS and in the Help menu on
//! Windows/Linux. It runs the same interactive check as the tray menu's
//! *Check for Updates…* item (`updater::check_for_updates_interactive`):
//! a native dialog reports the outcome.

use tauri::menu::{Menu, MenuEvent, MenuItem, MenuItemKind, SubmenuBuilder};
use tauri::{AppHandle, Runtime};

use crate::uninstall::UninstallScope;
use crate::updater::check_for_updates_interactive;

/// Id of the menu-bar *Check for Updates…* item. The tray menu has its
/// own item (`check-updates` in `tray.rs`); the two menus are separate,
/// so the ids are too.
pub const CHECK_FOR_UPDATES_MENU_ID: &str = "app-menu-check-updates";
pub const SCREENSHOT_MENU_ID: &str = "app-menu-screenshot";
#[cfg(target_os = "macos")]
pub const MACOS_PERMISSIONS_MENU_ID: &str = "app-menu-macos-permissions";
pub const UNINSTALL_NODE_MENU_ID: &str = "app-menu-uninstall-node";
pub const UNINSTALL_APP_MENU_ID: &str = "app-menu-uninstall-app";
pub const UNINSTALL_ALL_MENU_ID: &str = "app-menu-uninstall-all";

/// Build the menu bar: Tauri's default menu plus *Check for Updates…*
/// directly after *About*.
///
/// In `Menu::default` (tauri 2.13) About is the first item of the app
/// menu on macOS and the first item of the Help menu on Windows/Linux,
/// so on every platform the new item goes in at index 1 of the submenu
/// that holds About. In the macOS app menu the separator that already
/// follows About then closes the group, per convention.
pub fn build_menu<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<Menu<R>> {
    let menu = Menu::default(app)?;
    let item = MenuItem::with_id(
        app,
        CHECK_FOR_UPDATES_MENU_ID,
        "Check for Updates…",
        true,
        None::<&str>,
    )?;
    let shortcuts = crate::config::current_desktop_shortcuts();
    let screenshot_accel =
        crate::config::menu_accelerator_for_current_os(&shortcuts.screenshot);
    let screenshot_label = match &screenshot_accel {
        Some(_) => "Screenshot to Chat".to_string(),
        None => format!("Screenshot to Chat ({})", shortcuts.screenshot),
    };
    let screenshot_item = MenuItem::with_id(
        app,
        SCREENSHOT_MENU_ID,
        &screenshot_label,
        true,
        screenshot_accel.as_deref(),
    )?;

    let mut submenus = Vec::new();
    for kind in menu.items()? {
        if let MenuItemKind::Submenu(submenu) = kind {
            submenus.push(submenu);
        }
    }

    #[cfg(target_os = "macos")]
    let target = submenus.first();
    #[cfg(not(target_os = "macos"))]
    let target = submenus
        .iter()
        .find(|submenu| submenu.text().map(|text| text == "Help").unwrap_or(false))
        .or_else(|| submenus.last());

    if let Some(submenu) = target {
        let position = if submenu.items()?.is_empty() { 0 } else { 1 };
        submenu.insert(&item, position)?;
        submenu.insert(&screenshot_item, position + 1)?;
        let mut next_pos = position + 2;
        #[cfg(target_os = "macos")]
        {
            let permissions_item = MenuItem::with_id(
                app,
                MACOS_PERMISSIONS_MENU_ID,
                "macOS Permissions…",
                true,
                None::<&str>,
            )?;
            submenu.insert(&permissions_item, next_pos)?;
            next_pos += 1;
        }
        let uninstall_submenu = SubmenuBuilder::new(app, "Uninstall")
            .text(UNINSTALL_NODE_MENU_ID, "Uninstall Node Service…")
            .text(UNINSTALL_APP_MENU_ID, "Uninstall Desktop App…")
            .text(UNINSTALL_ALL_MENU_ID, "Uninstall Both (Node + App)…")
            .build()?;
        submenu.insert(&uninstall_submenu, next_pos)?;
    }
    Ok(menu)
}

/// Best-effort rebuild of the native menu bar after customizable shortcuts change.
pub fn refresh_menu_bar(app: &AppHandle) {
    if let Ok(menu) = build_menu(app) {
        let _ = app.set_menu(menu);
    }
}

/// Menu-bar event handler, registered on the builder in `main.rs`.
pub fn on_menu_event(app: &AppHandle, event: MenuEvent) {
    match event.id().as_ref() {
        CHECK_FOR_UPDATES_MENU_ID => {
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                check_for_updates_interactive(handle).await;
            });
        }
        SCREENSHOT_MENU_ID => {
            crate::screenshot::capture_and_send(app);
        }
        #[cfg(target_os = "macos")]
        MACOS_PERMISSIONS_MENU_ID => {
            crate::macos_permissions::open_permissions_interactive(app);
        }
        UNINSTALL_NODE_MENU_ID => {
            crate::uninstall::uninstall_interactive(app, UninstallScope::Node);
        }
        UNINSTALL_APP_MENU_ID => {
            crate::uninstall::uninstall_interactive(app, UninstallScope::App);
        }
        UNINSTALL_ALL_MENU_ID => {
            crate::uninstall::uninstall_interactive(app, UninstallScope::All);
        }
        _ => {}
    }
}
