//! Native macOS Screen Recording and Accessibility permission onboarding (#184).
//!
//! Calls Apple's native permission APIs (`CGPreflightScreenCaptureAccess`,
//! `CGRequestScreenCaptureAccess`, `AXIsProcessTrusted`, and
//! `AXIsProcessTrustedWithOptions` with `kAXTrustedCheckOptionPrompt`) directly
//! from `MoreHelm.app` so macOS populates MoreHelm in Privacy & Security with a
//! one-click prompt instead of forcing users to hunt through System Settings.
//!
//! When the separate `open-terminal` launchd service is also installed on this
//! Mac, this module resolves the real Mach-O Python executable behind its
//! wrapper script/symlink so the user can reveal it in Finder in one click.

use std::path::{Path, PathBuf};

use serde::Serialize;
use tauri::{AppHandle, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

pub const PRIVACY_SCREEN_CAPTURE_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";
pub const PRIVACY_ACCESSIBILITY_URL: &str =
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum MacosPermissionAction {
    ScreenRecording,
    Accessibility,
    RevealOpenTerminalPython,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct MacosPermissionsStatus {
    pub supported: bool,
    pub screen_recording: bool,
    pub accessibility: bool,
    pub open_terminal_python_path: Option<String>,
}

pub fn parse_permission_action(raw: &str) -> Result<MacosPermissionAction, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "screen_recording" | "screen-recording" | "screen" => {
            Ok(MacosPermissionAction::ScreenRecording)
        }
        "accessibility" | "device_control" | "device-control" => {
            Ok(MacosPermissionAction::Accessibility)
        }
        "reveal_open_terminal_python" | "reveal-open-terminal-python" => {
            Ok(MacosPermissionAction::RevealOpenTerminalPython)
        }
        other => Err(format!(
            "unsupported macOS permission action '{other}'; expected 'screen_recording', 'accessibility', or 'reveal_open_terminal_python'"
        )),
    }
}

pub fn settings_url_for_action(action: MacosPermissionAction) -> Option<&'static str> {
    match action {
        MacosPermissionAction::ScreenRecording => Some(PRIVACY_SCREEN_CAPTURE_URL),
        MacosPermissionAction::Accessibility => Some(PRIVACY_ACCESSIBILITY_URL),
        MacosPermissionAction::RevealOpenTerminalPython => None,
    }
}

/// Parse a `#!...` shebang line from an `open-terminal` wrapper script and
/// return the interpreter path (first whitespace-delimited token after `#!`).
pub fn parse_shebang_interpreter(script_contents: &str) -> Option<PathBuf> {
    let first_line = script_contents.lines().next()?.trim();
    let rest = first_line.strip_prefix("#!")?.trim();
    if rest.is_empty() {
        return None;
    }
    let mut parts = rest.split_whitespace();
    let first = parts.next()?;
    if first == "/usr/bin/env" {
        let candidate = parts.find(|tok| !tok.starts_with('-'))?;
        let path = PathBuf::from(candidate);
        return path.is_absolute().then_some(path);
    }
    let path = PathBuf::from(first);
    path.is_absolute().then_some(path)
}

/// Given an `open-terminal` wrapper script path, resolve the underlying real
/// Mach-O Python executable (following symlinks via `canonicalize`).
pub fn resolve_open_terminal_python_from_script(script_path: &Path) -> Option<PathBuf> {
    let raw = std::fs::read(script_path).ok()?;
    let head = std::str::from_utf8(&raw[..raw.len().min(512)]).ok()?;
    let interp = parse_shebang_interpreter(head)?;
    std::fs::canonicalize(&interp).ok().or_else(|| interp.exists().then_some(interp))
}

fn default_open_terminal_python_path() -> Option<String> {
    let home = std::env::var_os("HOME").map(PathBuf::from)?;
    let candidates = [
        home.join(".morehelm/bin/open-terminal"),
        home.join(".morehelm/uv/tools/open-terminal/bin/python"),
        home.join(".overseeker/uv/tools/open-terminal/bin/python"),
    ];
    for candidate in candidates {
        if !candidate.exists() {
            continue;
        }
        if candidate
            .file_name()
            .and_then(|n| n.to_str())
            .is_some_and(|n| n == "open-terminal")
        {
            if let Some(resolved) = resolve_open_terminal_python_from_script(&candidate) {
                return Some(resolved.to_string_lossy().into_owned());
            }
        } else if let Ok(resolved) = std::fs::canonicalize(&candidate) {
            return Some(resolved.to_string_lossy().into_owned());
        }
    }
    None
}

#[cfg(target_os = "macos")]
mod native {
    use std::ffi::c_void;
    use std::ptr;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGPreflightScreenCaptureAccess() -> bool;
        fn CGRequestScreenCaptureAccess() -> bool;
    }

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> bool;
        fn AXIsProcessTrustedWithOptions(options: *const c_void) -> bool;
        static kAXTrustedCheckOptionPrompt: *const c_void;
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        static kCFBooleanTrue: *const c_void;
        fn CFDictionaryCreate(
            allocator: *const c_void,
            keys: *const *const c_void,
            values: *const *const c_void,
            num_values: isize,
            key_callbacks: *const c_void,
            value_callbacks: *const c_void,
        ) -> *const c_void;
        fn CFRelease(cf: *const c_void);
    }

    pub fn preflight_screen_recording() -> bool {
        // SAFETY: CoreGraphics C API taking no arguments.
        unsafe { CGPreflightScreenCaptureAccess() }
    }

    pub fn request_screen_recording() -> bool {
        // SAFETY: CoreGraphics C API prompting/registering Screen Recording access.
        unsafe { CGRequestScreenCaptureAccess() }
    }

    pub fn is_accessibility_trusted() -> bool {
        // SAFETY: ApplicationServices C API taking no arguments.
        unsafe { AXIsProcessTrusted() }
    }

    pub fn request_accessibility_prompt() -> bool {
        // SAFETY: Creates a 1-entry CFDictionary `{ kAXTrustedCheckOptionPrompt: kCFBooleanTrue }`,
        // passes it to AXIsProcessTrustedWithOptions, and releases it immediately.
        unsafe {
            let keys = [kAXTrustedCheckOptionPrompt];
            let values = [kCFBooleanTrue];
            let dict = CFDictionaryCreate(
                ptr::null(),
                keys.as_ptr(),
                values.as_ptr(),
                1,
                ptr::null(),
                ptr::null(),
            );
            if dict.is_null() {
                return AXIsProcessTrusted();
            }
            let trusted = AXIsProcessTrustedWithOptions(dict);
            CFRelease(dict);
            trusted
        }
    }

    pub fn open_system_settings_url(url: &str) -> Result<(), String> {
        let status = std::process::Command::new("/usr/bin/open")
            .arg(url)
            .status()
            .map_err(|e| format!("failed to open macOS System Settings: {e}"))?;
        if !status.success() {
            return Err(format!(
                "macOS System Settings returned exit status {:?}",
                status.code()
            ));
        }
        Ok(())
    }

    pub fn reveal_path_in_finder(path: &str) -> Result<(), String> {
        let status = std::process::Command::new("/usr/bin/open")
            .args(["-R", path])
            .status()
            .map_err(|e| format!("failed to reveal file in Finder: {e}"))?;
        if !status.success() {
            return Err(format!(
                "Finder reveal returned exit status {:?}",
                status.code()
            ));
        }
        Ok(())
    }
}

#[cfg(not(target_os = "macos"))]
mod native {
    pub fn preflight_screen_recording() -> bool {
        false
    }

    pub fn request_screen_recording() -> bool {
        false
    }

    pub fn is_accessibility_trusted() -> bool {
        false
    }

    pub fn request_accessibility_prompt() -> bool {
        false
    }

    pub fn open_system_settings_url(_url: &str) -> Result<(), String> {
        Err("macOS Privacy & Security settings are only available on macOS.".to_string())
    }

    pub fn reveal_path_in_finder(_path: &str) -> Result<(), String> {
        Err("Finder reveal is only available on macOS.".to_string())
    }
}

pub fn query_macos_permissions_status() -> MacosPermissionsStatus {
    let supported = cfg!(target_os = "macos");
    MacosPermissionsStatus {
        supported,
        screen_recording: if supported {
            native::preflight_screen_recording()
        } else {
            false
        },
        accessibility: if supported {
            native::is_accessibility_trusted()
        } else {
            false
        },
        open_terminal_python_path: if supported {
            default_open_terminal_python_path()
        } else {
            None
        },
    }
}

pub fn execute_permission_action(
    action: MacosPermissionAction,
) -> Result<MacosPermissionsStatus, String> {
    if !cfg!(target_os = "macos") {
        return Err("macOS permission onboarding is only available on macOS.".to_string());
    }
    match action {
        MacosPermissionAction::ScreenRecording => {
            let _ = native::request_screen_recording();
            if let Some(url) = settings_url_for_action(action) {
                native::open_system_settings_url(url)?;
            }
        }
        MacosPermissionAction::Accessibility => {
            let _ = native::request_accessibility_prompt();
            if let Some(url) = settings_url_for_action(action) {
                native::open_system_settings_url(url)?;
            }
        }
        MacosPermissionAction::RevealOpenTerminalPython => {
            let path = default_open_terminal_python_path().ok_or_else(|| {
                "Could not locate an installed Open Terminal Python binary on this Mac."
                    .to_string()
            })?;
            native::reveal_path_in_finder(&path)?;
        }
    }
    Ok(query_macos_permissions_status())
}

pub fn format_permissions_dialog_summary(status: &MacosPermissionsStatus) -> String {
    let sr = if status.screen_recording {
        "Granted"
    } else {
        "Not granted"
    };
    let ax = if status.accessibility {
        "Granted"
    } else {
        "Not granted"
    };
    let mut lines = vec![
        format!("Screen Recording (Screenshot to Chat): {sr}"),
        format!("Accessibility / Device Control: {ax}"),
    ];
    if status.screen_recording && status.accessibility {
        lines.push(String::new());
        lines.push("All macOS desktop permissions are enabled for MoreHelm.".to_string());
    } else {
        lines.push(String::new());
        lines.push(
            "Click \"Open Settings\" to trigger macOS's native permission prompt and jump straight to Privacy & Security."
                .to_string(),
        );
    }
    if let Some(py) = &status.open_terminal_python_path {
        lines.push(String::new());
        lines.push(format!("Open Terminal Python binary:\n{py}"));
    }
    lines.join("\n")
}

/// Interactive macOS permissions helper triggered from the tray or app menu.
pub fn open_permissions_interactive(app: &AppHandle) {
    if !cfg!(target_os = "macos") {
        return;
    }
    let status = query_macos_permissions_status();
    let message = format_permissions_dialog_summary(&status);
    let missing_sr = !status.screen_recording;
    let missing_ax = !status.accessibility;

    if !missing_sr && !missing_ax {
        app.dialog()
            .message(message)
            .title("macOS Permissions")
            .kind(MessageDialogKind::Info)
            .buttons(MessageDialogButtons::Ok)
            .show(|_| {});
        return;
    }

    app.dialog()
        .message(message)
        .title("macOS Permissions")
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Open Settings".to_string(),
            "Cancel".to_string(),
        ))
        .show(move |confirmed| {
            if !confirmed {
                return;
            }
            if missing_sr {
                let _ = execute_permission_action(MacosPermissionAction::ScreenRecording);
            }
            if missing_ax {
                let _ = execute_permission_action(MacosPermissionAction::Accessibility);
            }
        });
}

#[tauri::command]
pub fn get_macos_permissions_status(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<MacosPermissionsStatus, String> {
    crate::local_agent::assert_authorized_caller(&app, &window)?;
    Ok(query_macos_permissions_status())
}

#[tauri::command]
pub fn request_macos_permission(
    app: AppHandle,
    window: WebviewWindow,
    kind: String,
) -> Result<MacosPermissionsStatus, String> {
    crate::local_agent::assert_authorized_caller(&app, &window)?;
    let action = parse_permission_action(&kind)?;
    execute_permission_action(action)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_permission_action_accepts_known_aliases_and_rejects_unknown() {
        assert_eq!(
            parse_permission_action("screen_recording").unwrap(),
            MacosPermissionAction::ScreenRecording
        );
        assert_eq!(
            parse_permission_action("SCREEN-RECORDING").unwrap(),
            MacosPermissionAction::ScreenRecording
        );
        assert_eq!(
            parse_permission_action("accessibility").unwrap(),
            MacosPermissionAction::Accessibility
        );
        assert_eq!(
            parse_permission_action("device-control").unwrap(),
            MacosPermissionAction::Accessibility
        );
        assert_eq!(
            parse_permission_action("reveal_open_terminal_python").unwrap(),
            MacosPermissionAction::RevealOpenTerminalPython
        );
        assert!(parse_permission_action("camera").is_err());
        assert!(parse_permission_action("").is_err());
    }

    #[test]
    fn settings_urls_target_exact_privacy_panes() {
        assert_eq!(
            settings_url_for_action(MacosPermissionAction::ScreenRecording),
            Some(PRIVACY_SCREEN_CAPTURE_URL)
        );
        assert_eq!(
            settings_url_for_action(MacosPermissionAction::Accessibility),
            Some(PRIVACY_ACCESSIBILITY_URL)
        );
        assert_eq!(
            settings_url_for_action(MacosPermissionAction::RevealOpenTerminalPython),
            None
        );
    }

    #[test]
    fn parse_shebang_interpreter_handles_direct_and_env_shebangs() {
        assert_eq!(
            parse_shebang_interpreter("#!/opt/morehelm/uv/tools/open-terminal/bin/python\nimport sys\n"),
            Some(PathBuf::from("/opt/morehelm/uv/tools/open-terminal/bin/python"))
        );
        assert_eq!(
            parse_shebang_interpreter("#!/usr/bin/env -S /usr/local/bin/python3.14\n"),
            Some(PathBuf::from("/usr/local/bin/python3.14"))
        );
        assert_eq!(parse_shebang_interpreter("#!/usr/bin/env python3\n"), None);
        assert_eq!(parse_shebang_interpreter("not a shebang"), None);
    }

    #[test]
    fn resolve_open_terminal_python_follows_symlinks_to_real_binary() {
        let dir = std::env::temp_dir().join(format!(
            "morehelm-macos-perm-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let real_bin = dir.join("python3.14");
        std::fs::write(&real_bin, b"fake-mach-o").unwrap();

        let symlink_path = dir.join("python");
        #[cfg(unix)]
        std::os::unix::fs::symlink(&real_bin, &symlink_path).unwrap();
        #[cfg(not(unix))]
        std::fs::write(&symlink_path, b"fake-mach-o").unwrap();

        let wrapper = dir.join("open-terminal");
        std::fs::write(
            &wrapper,
            format!("#!{}\nimport sys\n", symlink_path.display()),
        )
        .unwrap();

        let resolved = resolve_open_terminal_python_from_script(&wrapper).unwrap();
        #[cfg(unix)]
        assert_eq!(resolved, std::fs::canonicalize(&real_bin).unwrap());
        #[cfg(not(unix))]
        assert_eq!(resolved, std::fs::canonicalize(&symlink_path).unwrap());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn dialog_summary_reports_granted_and_missing_states_cleanly() {
        let missing = MacosPermissionsStatus {
            supported: true,
            screen_recording: false,
            accessibility: true,
            open_terminal_python_path: Some("/opt/uv/python3.14".to_string()),
        };
        let text = format_permissions_dialog_summary(&missing);
        assert!(text.contains("Screen Recording (Screenshot to Chat): Not granted"));
        assert!(text.contains("Accessibility / Device Control: Granted"));
        assert!(text.contains("Open Settings"));
        assert!(text.contains("/opt/uv/python3.14"));

        let granted = MacosPermissionsStatus {
            supported: true,
            screen_recording: true,
            accessibility: true,
            open_terminal_python_path: None,
        };
        let ok_text = format_permissions_dialog_summary(&granted);
        assert!(ok_text.contains("All macOS desktop permissions are enabled"));
        assert!(!ok_text.contains("Open Settings"));
    }
}
