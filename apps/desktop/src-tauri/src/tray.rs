//! System tray / menu-bar presence (macOS, Windows, and Linux).
//!
//! The app keeps running in the tray when its window is closed; Quit lives
//! in the tray menu. Menu actions are handled in Rust — the hub SPA never
//! sees them.

use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU8, Ordering};

use tauri::image::Image;
use tauri::menu::{CheckMenuItemBuilder, Menu, MenuBuilder, MenuItemBuilder};
use tauri::tray::{MouseButton, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager};
use tauri_plugin_opener::OpenerExt;
use url::Url;

use crate::config::{
    autostart_is_enabled_safe, current_desktop_shortcuts, menu_accelerator_for_current_os,
    resolve_hub_url, toggle_autostart_safe,
};
use crate::local_agent::{
    is_local_open_terminal_running_cached, start_local_open_terminal_from_tray,
    stop_local_open_terminal_from_tray,
};
use crate::updater::{
    check_for_updates_interactive, install_pending_update_interactive, pending_update_version,
};

const TRAY_ID: &str = "main";
/// Backoff delays (seconds) when recovering a Linux tray icon whose
/// StatusNotifierHost was not yet registered at autostart login.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub const TRAY_RECOVERY_DELAYS_SECS: &[u64] = &[2, 4, 8, 15, 30];

/// Return the retry delay for Linux tray host recovery attempt `attempt`,
/// or `None` once the bounded retry schedule is exhausted.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
pub fn next_tray_retry_delay(attempt: usize) -> Option<std::time::Duration> {
    TRAY_RECOVERY_DELAYS_SECS
        .get(attempt)
        .copied()
        .map(std::time::Duration::from_secs)
}

/// True when the primary tray icon is currently registered with the OS.
pub fn has_tray_icon(app: &AppHandle) -> bool {
    app.tray_by_id(TRAY_ID).is_some()
}
/// Win32 `HKEY_CURRENT_USER` predefined handle (`(HKEY)(ULONG_PTR)((LONG)0x80000001)`),
/// sign-extended to `0xFFFF_FFFF_8000_0001` on 64-bit Windows.
pub const WINDOWS_HKEY_CURRENT_USER: isize = (0x8000_0001u32 as i32) as isize;
/// Tracks last applied Windows taskbar theme: 0 = unset, 1 = dark, 2 = light.
static LAST_WINDOWS_THEME: AtomicU8 = AtomicU8::new(0);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayPlatform {
    MacOs,
    Windows,
    Linux,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TrayIconVariant {
    /// macOS monochrome template (OS inverts automatically for light/dark menu bar).
    MacOsTemplate,
    /// Crisp white monochrome icon for dark taskbars and panels.
    LightOnDark,
    /// Original dark monochrome icon for light taskbars.
    DarkOnLight,
}

fn current_tray_platform() -> TrayPlatform {
    if cfg!(target_os = "macos") {
        TrayPlatform::MacOs
    } else if cfg!(windows) {
        TrayPlatform::Windows
    } else {
        TrayPlatform::Linux
    }
}

/// Convert a monochrome template RGBA buffer to crisp white (`RGB=255,255,255`)
/// while preserving every pixel's alpha channel. Transparent pixels are zeroed
/// so no colored halos appear under DPI scaling.
pub fn recolor_monochrome_rgba_to_white(rgba: &[u8]) -> Vec<u8> {
    let mut out = rgba.to_vec();
    for px in out.chunks_exact_mut(4) {
        if px[3] > 0 {
            px[0] = 255;
            px[1] = 255;
            px[2] = 255;
        } else {
            px[0] = 0;
            px[1] = 0;
            px[2] = 0;
        }
    }
    out
}

/// Choose the tray icon rendering variant for the platform and taskbar theme.
/// On Windows, `system_uses_light_theme == Some(true)` selects the dark icon;
/// `Some(false)` or unreadable (`None`) defaults to crisp white so the icon
/// never disappears on Windows' dark taskbar.
pub fn select_tray_icon_variant(
    platform: TrayPlatform,
    system_uses_light_theme: Option<bool>,
) -> TrayIconVariant {
    match platform {
        TrayPlatform::MacOs => TrayIconVariant::MacOsTemplate,
        TrayPlatform::Windows => match system_uses_light_theme {
            Some(true) => TrayIconVariant::DarkOnLight,
            Some(false) | None => TrayIconVariant::LightOnDark,
        },
        TrayPlatform::Linux => TrayIconVariant::LightOnDark,
    }
}

/// Return `(status_label, action_id, action_label)` for the Open Terminal tray items.
pub fn open_terminal_tray_labels(running: bool) -> (&'static str, &'static str, &'static str) {
    if running {
        (
            "Open Terminal: Running",
            "stop-open-terminal",
            "Stop Open Terminal",
        )
    } else {
        (
            "Open Terminal: Stopped",
            "start-open-terminal",
            "Start Open Terminal",
        )
    }
}

/// Resolve the MoreHelm logs directory (`~/.morehelm/logs`) under `home`.
pub fn morehelm_logs_dir(home: &Path) -> PathBuf {
    home.join(".morehelm").join("logs")
}

fn current_home_dir(app: &AppHandle) -> Option<PathBuf> {
    app.path()
        .home_dir()
        .ok()
        .or_else(|| std::env::var_os("HOME").map(PathBuf::from))
        .or_else(|| std::env::var_os("USERPROFILE").map(PathBuf::from))
}

fn open_logs_folder(app: &AppHandle) -> Result<(), String> {
    let home = current_home_dir(app)
        .ok_or_else(|| "cannot resolve user home directory".to_string())?;
    let morehelm_dir = home.join(".morehelm");
    if let Ok(meta) = std::fs::symlink_metadata(&morehelm_dir) {
        if meta.file_type().is_symlink() {
            return Err("refusing to open logs under symlinked ~/.morehelm".to_string());
        }
        if !meta.is_dir() {
            return Err("~/.morehelm exists but is not a directory".to_string());
        }
    }
    let logs_dir = morehelm_logs_dir(&home);
    if let Ok(meta) = std::fs::symlink_metadata(&logs_dir) {
        if meta.file_type().is_symlink() {
            return Err("refusing to open symlinked logs path".to_string());
        }
        if !meta.is_dir() {
            return Err("logs path exists but is not a directory".to_string());
        }
    } else {
        std::fs::create_dir_all(&logs_dir)
            .map_err(|e| format!("cannot create logs folder: {e}"))?;
    }
    let path_str = logs_dir.to_string_lossy().into_owned();
    app.opener()
        .open_path(path_str, None::<String>)
        .map_err(|e| format!("cannot open logs folder: {e}"))
}

/// Strictly redact a hub URL down to its `scheme://host[:port]` origin.
/// Strips any embedded credentials (username/password), paths, query strings,
/// and fragments, and rejects non-`http`/`https` URLs.
pub fn redact_hub_origin(raw: Option<&str>) -> String {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return "not configured".to_string();
    };
    let Ok(url) = Url::parse(raw) else {
        return "not configured".to_string();
    };
    if !matches!(url.scheme(), "http" | "https") || url.host_str().is_none() {
        return "not configured".to_string();
    }
    let origin = url.origin().ascii_serialization();
    if origin.is_empty() || origin == "null" {
        "not configured".to_string()
    } else {
        origin
    }
}

fn sanitize_diag_token(raw: &str, fallback: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+'))
        .take(64)
        .collect();
    if cleaned.is_empty() {
        fallback.to_string()
    } else {
        cleaned
    }
}

/// Strictly redacted support diagnostics safe to paste into bug reports.
/// Contains zero secrets, tokens, keys, usernames, paths, or query parameters.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SupportDiagnostics {
    pub app_version: String,
    pub os: String,
    pub arch: String,
    pub hub_origin: String,
    pub open_terminal_running: bool,
    pub launch_at_login: bool,
    pub pending_update: Option<String>,
}

/// Build a redacted `SupportDiagnostics` snapshot from raw inputs.
pub fn build_support_diagnostics(
    app_version: &str,
    os: &str,
    arch: &str,
    hub_url: Option<&str>,
    open_terminal_running: bool,
    launch_at_login: bool,
    pending_update: Option<&str>,
) -> SupportDiagnostics {
    let pending = pending_update
        .map(|v| sanitize_diag_token(v, ""))
        .filter(|v| !v.is_empty());
    SupportDiagnostics {
        app_version: sanitize_diag_token(app_version, "unknown"),
        os: sanitize_diag_token(os, "unknown"),
        arch: sanitize_diag_token(arch, "unknown"),
        hub_origin: redact_hub_origin(hub_url),
        open_terminal_running,
        launch_at_login,
        pending_update: pending,
    }
}

/// Render a redacted `SupportDiagnostics` snapshot as plain text for clipboard copy.
pub fn format_support_diagnostics(diag: &SupportDiagnostics) -> String {
    let ot_status = if diag.open_terminal_running {
        "running"
    } else {
        "stopped"
    };
    let autostart = if diag.launch_at_login {
        "enabled"
    } else {
        "disabled"
    };
    let pending = diag.pending_update.as_deref().unwrap_or("none");
    format!(
        "MoreHelm Desktop Diagnostics\n\
         - Version: {}\n\
         - OS: {} ({})\n\
         - Hub: {}\n\
         - Open Terminal: {}\n\
         - Launch at Login: {}\n\
         - Pending Update: {}\n",
        diag.app_version, diag.os, diag.arch, diag.hub_origin, ot_status, autostart, pending
    )
}

fn collect_support_diagnostics(app: &AppHandle) -> SupportDiagnostics {
    let version = app.package_info().version.to_string();
    let hub = resolve_hub_url(app);
    let pending = pending_update_version();
    build_support_diagnostics(
        &version,
        std::env::consts::OS,
        std::env::consts::ARCH,
        hub.as_ref().map(Url::as_str),
        is_local_open_terminal_running_cached(),
        autostart_is_enabled_safe(app),
        pending.as_deref(),
    )
}

fn write_stdin_to_command(program: &str, args: &[&str], text: &str) -> Result<(), String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::local_agent::CREATE_NO_WINDOW);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("cannot start {program}: {e}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(text.as_bytes())
            .map_err(|e| format!("cannot write to {program}: {e}"))?;
    }
    let status = child
        .wait()
        .map_err(|e| format!("cannot wait on {program}: {e}"))?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("{program} exited with status {status}"))
    }
}

fn copy_text_to_clipboard(text: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        write_stdin_to_command("/usr/bin/pbcopy", &[], text)
    }
    #[cfg(windows)]
    {
        let clip_path = std::env::var_os("SystemRoot")
            .map(PathBuf::from)
            .map(|root| root.join("System32").join("clip.exe"))
            .filter(|p| p.is_file())
            .map(|p| p.to_string_lossy().into_owned())
            .unwrap_or_else(|| "clip.exe".to_string());
        write_stdin_to_command(&clip_path, &[], text)
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let candidates: &[(&str, &[&str])] = &[
            ("wl-copy", &[]),
            ("xclip", &["-selection", "clipboard"]),
            ("xsel", &["--clipboard", "--input"]),
        ];
        let mut last_err = "no clipboard utility found (tried wl-copy, xclip, xsel)".to_string();
        for (prog, args) in candidates {
            match write_stdin_to_command(prog, args, text) {
                Ok(()) => return Ok(()),
                Err(e) => last_err = e,
            }
        }
        Err(last_err)
    }
}

#[cfg(windows)]
fn windows_system_uses_light_theme() -> Option<bool> {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;

    const RRF_RT_REG_DWORD: u32 = 0x0000_0010;
    const ERROR_SUCCESS: i32 = 0;

    #[link(name = "advapi32")]
    extern "system" {
        fn RegGetValueW(
            hkey: isize,
            sub_key: *const u16,
            value: *const u16,
            flags: u32,
            pdw_type: *mut u32,
            pv_data: *mut u8,
            pcb_data: *mut u32,
        ) -> i32;
    }

    let sub_key: Vec<u16> = OsStr::new(
        r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
    )
    .encode_wide()
    .chain(std::iter::once(0))
    .collect();
    let value_name: Vec<u16> = OsStr::new("SystemUsesLightTheme")
        .encode_wide()
        .chain(std::iter::once(0))
        .collect();
    let mut data: u32 = 0;
    let mut data_len: u32 = std::mem::size_of::<u32>() as u32;
    let status = unsafe {
        RegGetValueW(
            WINDOWS_HKEY_CURRENT_USER,
            sub_key.as_ptr(),
            value_name.as_ptr(),
            RRF_RT_REG_DWORD,
            std::ptr::null_mut(),
            (&mut data as *mut u32).cast::<u8>(),
            &mut data_len,
        )
    };
    if status == ERROR_SUCCESS {
        Some(data != 0)
    } else {
        None
    }
}

#[cfg(not(windows))]
fn windows_system_uses_light_theme() -> Option<bool> {
    None
}

/// Decode the bundled tray PNG into a Tauri image for the requested variant.
pub fn load_tray_icon_for_variant(variant: TrayIconVariant) -> Result<Image<'static>, String> {
    let bytes = include_bytes!("../icons/tray-icon@2x.png");
    let decoded = image::load_from_memory(bytes)
        .map_err(|e| format!("cannot decode tray icon: {e}"))?;
    let rgba = decoded.to_rgba8();
    let (width, height) = rgba.dimensions();
    let raw = match variant {
        TrayIconVariant::LightOnDark => recolor_monochrome_rgba_to_white(rgba.as_raw()),
        TrayIconVariant::MacOsTemplate | TrayIconVariant::DarkOnLight => rgba.into_raw(),
    };
    Ok(Image::new_owned(raw, width, height))
}

fn build_tray_menu(app: &AppHandle) -> Result<Menu<tauri::Wry>, String> {
    let shortcuts = current_desktop_shortcuts();
    let autostart_enabled = autostart_is_enabled_safe(app);
    let pending_update = pending_update_version();
    let ot_running = is_local_open_terminal_running_cached();
    let (ot_status_label, ot_action_id, ot_action_label) = open_terminal_tray_labels(ot_running);

    let show = MenuItemBuilder::with_id("show", "Show MoreHelm")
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

    let ot_status = MenuItemBuilder::with_id("open-terminal-status", ot_status_label)
        .enabled(false)
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
    let ot_action = MenuItemBuilder::with_id(ot_action_id, ot_action_label)
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;

    let launch_at_login = CheckMenuItemBuilder::with_id("launch-at-login", "Launch at Login")
        .checked(autostart_enabled)
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
    let open_hub = MenuItemBuilder::with_id("open-hub", "Open Hub in Browser")
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
    let switch_hub = MenuItemBuilder::with_id("switch-hub", "Switch Hub…")
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
    #[cfg(target_os = "macos")]
    let macos_permissions_item = MenuItemBuilder::with_id("macos-permissions", "macOS Permissions…")
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
    let open_logs = MenuItemBuilder::with_id("open-logs", "Open Logs Folder")
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
    let copy_diagnostics =
        MenuItemBuilder::with_id("copy-diagnostics", "Copy Support Diagnostics")
            .build(app)
            .map_err(|e| format!("cannot build tray menu: {e}"))?;
    let check_updates = MenuItemBuilder::with_id("check-updates", "Check for Updates…")
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
    let sign_out = MenuItemBuilder::with_id("sign-out", "Sign Out")
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;
    let quit = MenuItemBuilder::with_id("quit", "Quit MoreHelm")
        .build(app)
        .map_err(|e| format!("cannot build tray menu: {e}"))?;

    let mut builder = MenuBuilder::new(app)
        .item(&show)
        .item(&quick_entry)
        .item(&screenshot)
        .separator()
        .item(&ot_status)
        .item(&ot_action)
        .separator()
        .item(&launch_at_login)
        .item(&open_hub)
        .item(&switch_hub);

    #[cfg(target_os = "macos")]
    {
        builder = builder.item(&macos_permissions_item);
    }

    builder = builder
        .item(&open_logs)
        .item(&copy_diagnostics)
        .separator();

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
/// Open Terminal running state, Launch-at-Login state, and pending update
/// actions stay in sync.
pub fn refresh_tray_menu(app: &AppHandle) {
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    match build_tray_menu(app) {
        Ok(menu) => {
            if let Err(e) = tray.set_menu(Some(menu)) {
                eprintln!("[morehelm-desktop] cannot update tray menu: {e}");
            }
        }
        Err(e) => eprintln!("[morehelm-desktop] {e}"),
    }
}

/// On Windows, re-check `SystemUsesLightTheme` and swap the tray icon cleanly
/// whenever the user toggles between dark and light taskbar themes.
pub fn refresh_tray_icon_for_theme(app: &AppHandle) {
    if current_tray_platform() != TrayPlatform::Windows {
        return;
    }
    let light_theme = windows_system_uses_light_theme();
    let code = if light_theme == Some(true) { 2 } else { 1 };
    if LAST_WINDOWS_THEME.swap(code, Ordering::Relaxed) == code {
        return;
    }
    let Some(tray) = app.tray_by_id(TRAY_ID) else {
        return;
    };
    let variant = select_tray_icon_variant(TrayPlatform::Windows, light_theme);
    match load_tray_icon_for_variant(variant) {
        Ok(icon) => {
            if let Err(e) = tray.set_icon(Some(icon)) {
                eprintln!("[morehelm-desktop] cannot update tray icon: {e}");
            }
        }
        Err(e) => eprintln!("[morehelm-desktop] {e}"),
    }
}

pub fn build_tray(app: &AppHandle) -> Result<(), String> {
    if app.tray_by_id(TRAY_ID).is_some() {
        return Ok(());
    }
    let menu = build_tray_menu(app)?;
    let platform = current_tray_platform();
    let light_theme = windows_system_uses_light_theme();
    if platform == TrayPlatform::Windows {
        LAST_WINDOWS_THEME.store(if light_theme == Some(true) { 2 } else { 1 }, Ordering::Relaxed);
    }
    let variant = select_tray_icon_variant(platform, light_theme);
    let icon = load_tray_icon_for_variant(variant)?;

    let builder = TrayIconBuilder::with_id(TRAY_ID);
    let builder = match variant {
        // macOS inverts monochrome template images automatically for light/dark menu bars.
        TrayIconVariant::MacOsTemplate => builder.icon_templated(icon),
        TrayIconVariant::LightOnDark | TrayIconVariant::DarkOnLight => builder.icon(icon),
    };

    builder
        .tooltip("MoreHelm")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "show" => {
                crate::deep_link::focus_main_window(app);
            }
            "quick-entry" => crate::quick_entry::toggle(app),
            "screenshot" => crate::screenshot::capture_and_send(app),
            "stop-open-terminal" => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = stop_local_open_terminal_from_tray(handle).await {
                        eprintln!("[morehelm-desktop] cannot stop Open Terminal: {e}");
                    }
                });
            }
            "start-open-terminal" => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    if let Err(e) = start_local_open_terminal_from_tray(handle).await {
                        eprintln!("[morehelm-desktop] cannot start Open Terminal: {e}");
                    }
                });
            }
            "launch-at-login" => {
                if let Err(e) = toggle_autostart_safe(app) {
                    eprintln!("[morehelm-desktop] cannot toggle launch at login: {e}");
                }
                refresh_tray_menu(app);
            }
            "open-hub" => {
                if let Some(hub) = resolve_hub_url(app) {
                    if let Err(e) = app.opener().open_url(hub.as_str(), None::<String>) {
                        eprintln!("[morehelm-desktop] cannot open hub in browser: {e}");
                    }
                }
            }
            "switch-hub" => {
                if let Err(e) = crate::session::open_hub_setup_window(app) {
                    eprintln!("[morehelm-desktop] cannot open hub switcher: {e}");
                }
            }
            "macos-permissions" => {
                crate::macos_permissions::open_permissions_interactive(app);
            }
            "open-logs" => {
                if let Err(e) = open_logs_folder(app) {
                    eprintln!("[morehelm-desktop] {e}");
                }
            }
            "copy-diagnostics" => {
                let text = format_support_diagnostics(&collect_support_diagnostics(app));
                tauri::async_runtime::spawn_blocking(move || {
                    if let Err(e) = copy_text_to_clipboard(&text) {
                        eprintln!("[morehelm-desktop] cannot copy support diagnostics: {e}");
                    }
                });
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
                        eprintln!("[morehelm-desktop] sign out failed: {e}");
                    }
                });
            }
            "quit" => crate::request_quit_with_active_run_guard(app),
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

/// Build the system tray icon, with non-fatal Linux StatusNotifierHost retry
/// recovery so autostarting before the desktop panel registers its D-Bus tray
/// watcher neither crashes startup nor permanently loses the tray icon.
pub fn build_tray_with_linux_recovery(app: &AppHandle) -> Result<(), String> {
    match build_tray(app) {
        Ok(()) => Ok(()),
        #[cfg(target_os = "linux")]
        Err(err) => {
            eprintln!(
                "[morehelm-desktop] tray host not ready at startup ({err}); scheduling Linux tray recovery"
            );
            let handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let mut attempt = 0usize;
                while let Some(delay) = next_tray_retry_delay(attempt) {
                    tokio::time::sleep(delay).await;
                    if handle.tray_by_id(TRAY_ID).is_some() {
                        return;
                    }
                    match build_tray(&handle) {
                        Ok(()) => {
                            eprintln!(
                                "[morehelm-desktop] Linux tray icon recovered on attempt {}",
                                attempt + 1
                            );
                            return;
                        }
                        Err(retry_err) => {
                            eprintln!(
                                "[morehelm-desktop] Linux tray recovery attempt {} deferred: {retry_err}",
                                attempt + 1
                            );
                        }
                    }
                    attempt += 1;
                }
            });
            Ok(())
        }
        #[cfg(not(target_os = "linux"))]
        Err(err) => Err(err),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn recolor_monochrome_rgba_to_white_preserves_alpha_and_zeros_transparent_pixels() {
        let input = vec![
            0, 0, 0, 255, // opaque black -> opaque white
            12, 34, 56, 128, // semi-transparent dark -> semi-transparent white
            99, 88, 77, 0, // transparent with dirty RGB -> zeroed transparent
        ];
        let out = recolor_monochrome_rgba_to_white(&input);
        assert_eq!(
            out,
            vec![
                255, 255, 255, 255,
                255, 255, 255, 128,
                0, 0, 0, 0,
            ]
        );
    }

    #[test]
    fn bundled_tray_icon_recolors_to_visible_white_pixels() {
        let icon = load_tray_icon_for_variant(TrayIconVariant::LightOnDark).expect("decode white icon");
        assert!(icon.width() > 0 && icon.height() > 0);
        let rgba = icon.rgba();
        let opaque_pixels: Vec<&[u8]> = rgba.chunks_exact(4).filter(|px| px[3] > 0).collect();
        assert!(!opaque_pixels.is_empty(), "tray icon must contain visible pixels");
        assert!(
            opaque_pixels.iter().all(|px| px[0] == 255 && px[1] == 255 && px[2] == 255),
            "all visible pixels in LightOnDark tray icon must be crisp white"
        );
    }

    #[test]
    fn select_tray_icon_variant_handles_macos_windows_themes_and_linux() {
        assert_eq!(
            select_tray_icon_variant(TrayPlatform::MacOs, Some(true)),
            TrayIconVariant::MacOsTemplate
        );
        assert_eq!(
            select_tray_icon_variant(TrayPlatform::MacOs, Some(false)),
            TrayIconVariant::MacOsTemplate
        );
        assert_eq!(
            select_tray_icon_variant(TrayPlatform::Windows, Some(true)),
            TrayIconVariant::DarkOnLight
        );
        assert_eq!(
            select_tray_icon_variant(TrayPlatform::Windows, Some(false)),
            TrayIconVariant::LightOnDark
        );
        assert_eq!(
            select_tray_icon_variant(TrayPlatform::Windows, None),
            TrayIconVariant::LightOnDark
        );
        assert_eq!(
            select_tray_icon_variant(TrayPlatform::Linux, Some(true)),
            TrayIconVariant::LightOnDark
        );
    }

    #[test]
    fn open_terminal_tray_labels_reflect_running_and_stopped_states() {
        assert_eq!(
            open_terminal_tray_labels(true),
            ("Open Terminal: Running", "stop-open-terminal", "Stop Open Terminal")
        );
        assert_eq!(
            open_terminal_tray_labels(false),
            ("Open Terminal: Stopped", "start-open-terminal", "Start Open Terminal")
        );
    }

    #[test]
    fn windows_hkey_current_user_handle_is_sign_extended_on_64bit() {
        assert_eq!(WINDOWS_HKEY_CURRENT_USER as i32, 0x8000_0001u32 as i32);
        #[cfg(target_pointer_width = "64")]
        assert_eq!(WINDOWS_HKEY_CURRENT_USER as u64, 0xFFFF_FFFF_8000_0001u64);
    }

    #[test]
    fn linux_tray_recovery_backoff_is_bounded_and_monotonic() {
        assert_eq!(next_tray_retry_delay(0), Some(std::time::Duration::from_secs(2)));
        assert_eq!(next_tray_retry_delay(1), Some(std::time::Duration::from_secs(4)));
        assert_eq!(next_tray_retry_delay(2), Some(std::time::Duration::from_secs(8)));
        assert_eq!(next_tray_retry_delay(3), Some(std::time::Duration::from_secs(15)));
        assert_eq!(next_tray_retry_delay(4), Some(std::time::Duration::from_secs(30)));
        assert_eq!(next_tray_retry_delay(5), None);
    }

    #[test]
    fn morehelm_logs_dir_joins_dot_morehelm_logs() {
        assert_eq!(
            morehelm_logs_dir(Path::new("/home/alice")),
            PathBuf::from("/home/alice/.morehelm/logs")
        );
    }

    #[test]
    fn redact_hub_origin_strips_credentials_paths_queries_and_rejects_non_http() {
        assert_eq!(
            redact_hub_origin(Some(
                "https://alice:super-secret-pw@hub.example.com:8443/chat/123?token=sk-live-999&api_key=abc#frag"
            )),
            "https://hub.example.com:8443"
        );
        assert_eq!(
            redact_hub_origin(Some("http://127.0.0.1:8787/api?session=secret_cookie")),
            "http://127.0.0.1:8787"
        );
        assert_eq!(
            redact_hub_origin(Some("http://[::1]:8787/foo?bar=1")),
            "http://[::1]:8787"
        );
        assert_eq!(
            redact_hub_origin(Some("file:///Users/alice/.morehelm/etc/hub.env")),
            "not configured"
        );
        assert_eq!(redact_hub_origin(Some("not a url")), "not configured");
        assert_eq!(redact_hub_origin(None), "not configured");
    }

    #[test]
    fn support_diagnostics_redacts_secrets_tokens_keys_and_usernames() {
        let diag = build_support_diagnostics(
            "0.17.0-alpha.2",
            "macos",
            "aarch64",
            Some("https://jdoe:my_secret_pass@hub.internal.example:8787/invite/tok_abc?api_key=sk-secret-12345&bearer=xyz"),
            true,
            false,
            Some("0.18.0-rc.1\ninjected-line"),
        );
        let text = format_support_diagnostics(&diag);

        assert!(text.contains("Version: 0.17.0-alpha.2"), "{text}");
        assert!(text.contains("OS: macos (aarch64)"), "{text}");
        assert!(text.contains("Hub: https://hub.internal.example:8787"), "{text}");
        assert!(text.contains("Open Terminal: running"), "{text}");
        assert!(text.contains("Launch at Login: disabled"), "{text}");

        // Must never leak credentials, usernames, paths, query params, tokens, or newlines.
        for forbidden in [
            "jdoe",
            "my_secret_pass",
            "tok_abc",
            "sk-secret-12345",
            "api_key",
            "bearer",
            "xyz",
            "/invite",
            "\ninjected-line",
        ] {
            assert!(
                !text.contains(forbidden),
                "diagnostics leaked forbidden substring {forbidden:?} in:\n{text}"
            );
        }

        // Unconfigured hub & stopped Open Terminal render cleanly.
        let idle = build_support_diagnostics("0.17.0", "linux", "x86_64", None, false, true, None);
        let idle_text = format_support_diagnostics(&idle);
        assert!(idle_text.contains("Hub: not configured"), "{idle_text}");
        assert!(idle_text.contains("Open Terminal: stopped"), "{idle_text}");
        assert!(idle_text.contains("Pending Update: none"), "{idle_text}");
    }
}
