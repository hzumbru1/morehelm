//! In-app uninstall helpers for removing the Node service, the Desktop app, or
//! both together without opening a terminal.
//!
//! Safety guarantees:
//! - Never removes the local Hub server (`dev.morehelm.server` / `MoreHelm Server` /
//!   `morehelm-server.service`) from the Desktop menu.
//! - Preserves `~/.morehelm` user data and backups; only stops/unregisters background
//!   node services and (when requested) hands off to the OS app uninstaller.

use std::path::{Path, PathBuf};
use std::process::Command;

use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UninstallScope {
    Node,
    App,
    All,
}

pub const NODE_LABELS_MACOS: &[&str] = &[
    "dev.morehelm.node-tunnel",
    "dev.morehelm.open-terminal",
];

pub const NODE_UNITS_LINUX: &[&str] = &[
    "morehelm-node-tunnel.service",
    "morehelm-open-terminal.service",
];

pub const NODE_TASKS_WINDOWS: &[&str] = &[
    "MoreHelm Node Tunnel",
    "MoreHelm Open Terminal",
];

/// A `pkill -f` pattern for processes run from this install only, never by bare name.
pub fn install_process_pattern(home: &str) -> String {
    let mut pattern = String::new();
    for c in home.chars() {
        if "[]\\.*^$+?(){}|".contains(c) {
            pattern.push('\\');
        }
        pattern.push(c);
    }
    pattern.push_str(r"/\.morehelm/.*(node-tunnel\.mjs|open-terminal)");
    pattern
}

pub fn confirm_copy(scope: UninstallScope) -> (&'static str, &'static str, &'static str) {
    match scope {
        UninstallScope::Node => (
            "Uninstall MoreHelm Node Service",
            "This will stop and remove the MoreHelm Open Terminal and Node Tunnel background services on this computer.\n\nYour MoreHelm Desktop app and ~/.morehelm data folder will be kept. If this computer also runs the hub, the hub loses its terminal.",
            "Uninstall Node Service",
        ),
        UninstallScope::App => (
            "Uninstall MoreHelm Desktop App",
            "This will quit and uninstall the MoreHelm Desktop app from this computer.\n\nAny background Node services will keep running.",
            "Uninstall Desktop App",
        ),
        UninstallScope::All => (
            "Uninstall MoreHelm (Node + Desktop App)",
            "This will stop and remove the MoreHelm Node background services (Open Terminal + Node Tunnel) and then uninstall the MoreHelm Desktop app.\n\nYour ~/.morehelm data folder will be kept unless you delete it manually.",
            "Uninstall Both",
        ),
    }
}

/// Given a macOS executable path like `/Applications/MoreHelm.app/Contents/MacOS/MoreHelm`,
/// returns `/Applications/MoreHelm.app`.
pub fn resolve_macos_app_bundle(exe_path: &Path) -> Option<PathBuf> {
    for ancestor in exe_path.ancestors() {
        if ancestor.extension().and_then(|e| e.to_str()) == Some("app") {
            return Some(ancestor.to_path_buf());
        }
    }
    None
}

/// Prompt the user for confirmation and execute the requested uninstall scope.
pub fn uninstall_interactive(app: &AppHandle, scope: UninstallScope) {
    let (title, body, ok_label) = confirm_copy(scope);
    let app_handle = app.clone();
    app.dialog()
        .message(body)
        .title(title)
        .kind(MessageDialogKind::Warning)
        .buttons(MessageDialogButtons::OkCancelCustom(
            ok_label.to_string(),
            "Cancel".to_string(),
        ))
        .show(move |confirmed| {
            if !confirmed {
                return;
            }
            std::thread::spawn(move || {
                run_uninstall_flow(&app_handle, scope);
            });
        });
}

fn run_uninstall_flow(app: &AppHandle, scope: UninstallScope) {
    if matches!(scope, UninstallScope::Node | UninstallScope::All) {
        if let Err(err) = uninstall_node_services() {
            app.dialog()
                .message(format!("Could not finish removing the Node service:\n\n{err}"))
                .title("Uninstall Node Service")
                .kind(MessageDialogKind::Error)
                .show(|_| {});
            return;
        }
        if scope == UninstallScope::Node {
            app.dialog()
                .message("MoreHelm Node background services (Open Terminal and Node Tunnel) have been stopped and removed.")
                .title("Node Service Uninstalled")
                .kind(MessageDialogKind::Info)
                .show(|_| {});
            return;
        }
    }

    if matches!(scope, UninstallScope::App | UninstallScope::All) {
        match launch_desktop_app_uninstall() {
            Ok(Some(note)) => {
                let app_to_exit = app.clone();
                app.dialog()
                    .message(note)
                    .title("Finish Uninstalling MoreHelm")
                    .kind(MessageDialogKind::Info)
                    .show(move |_| {
                        app_to_exit.exit(0);
                    });
            }
            Ok(None) => {
                app.exit(0);
            }
            Err(err) => {
                app.dialog()
                    .message(format!("Could not launch the Desktop app uninstaller:\n\n{err}"))
                    .title("Uninstall Desktop App")
                    .kind(MessageDialogKind::Error)
                    .show(|_| {});
            }
        }
    }
}

#[cfg(target_os = "macos")]
fn uninstall_node_services() -> Result<(), String> {
    let uid_out = Command::new("id")
        .arg("-u")
        .output()
        .map_err(|e| e.to_string())?;
    let uid = String::from_utf8_lossy(&uid_out.stdout).trim().to_string();
    let home = std::env::var("HOME").map_err(|_| "HOME is not set".to_string())?;
    let agents_dir = PathBuf::from(&home).join("Library/LaunchAgents");

    for label in NODE_LABELS_MACOS {
        let target = format!("gui/{uid}/{label}");
        let _ = Command::new("launchctl").args(["bootout", &target]).status();
        let plist = agents_dir.join(format!("{label}.plist"));
        let _ = std::fs::remove_file(plist);
    }

    stop_install_processes(&home);
    Ok(())
}

#[cfg(target_os = "linux")]
fn uninstall_node_services() -> Result<(), String> {
    let home = std::env::var("HOME").map_err(|_| "HOME is not set".to_string())?;
    let unit_dir = PathBuf::from(&home).join(".config/systemd/user");

    let mut args = vec!["--user", "disable", "--now"];
    args.extend_from_slice(NODE_UNITS_LINUX);
    let _ = Command::new("systemctl").args(&args).status();

    for unit in NODE_UNITS_LINUX {
        let _ = std::fs::remove_file(unit_dir.join(unit));
    }
    let _ = Command::new("systemctl").args(["--user", "daemon-reload"]).status();
    stop_install_processes(&home);
    Ok(())
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
fn stop_install_processes(home: &str) {
    let Ok(uid) = Command::new("id").arg("-u").output() else {
        return;
    };
    let uid = String::from_utf8_lossy(&uid.stdout).trim().to_string();
    let _ = Command::new("pkill")
        .args(["-u", &uid, "-f", &install_process_pattern(home)])
        .status();
}

#[cfg(windows)]
fn uninstall_node_services() -> Result<(), String> {
    let ps_script = r#"
$ErrorActionPreference = 'SilentlyContinue'
$tasks = @('MoreHelm Node Tunnel', 'MoreHelm Open Terminal')
$needsElev = @()
foreach ($t in $tasks) {
  $existing = Get-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue
  if (-not $existing) { continue }
  Stop-ScheduledTask -TaskName $t -ErrorAction SilentlyContinue
  try {
    Unregister-ScheduledTask -TaskName $t -Confirm:$false -ErrorAction Stop
  } catch {
    if ($_.Exception.Message -match 'Access is denied|PermissionDenied|0x80070005') { $needsElev += $t }
  }
}
if ($needsElev.Count -gt 0) {
  $allowed = @('MoreHelm Node Tunnel', 'MoreHelm Open Terminal')
  $safe = @($needsElev | Where-Object { $allowed -contains $_ })
  if ($safe.Count -gt 0) {
    $q = ($safe | ForEach-Object { "'$_'" }) -join ', '
    $cmd = "foreach (`$t in @($q)) { Stop-ScheduledTask -TaskName `$t -ErrorAction SilentlyContinue; Unregister-ScheduledTask -TaskName `$t -Confirm:`$false -ErrorAction SilentlyContinue }"
    $enc = [Convert]::ToBase64String([System.Text.Encoding]::Unicode.GetBytes($cmd))
    Start-Process powershell.exe -Verb RunAs -Wait -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-EncodedCommand',$enc)
  }
}
$startup = [Environment]::GetFolderPath('Startup')
if ($startup) {
  foreach ($vbs in @('MoreHelm Node Tunnel.vbs', 'MoreHelm Open Terminal.vbs')) {
    Remove-Item -LiteralPath (Join-Path $startup $vbs) -Force -ErrorAction SilentlyContinue
  }
}
$root = Join-Path $env:USERPROFILE '.morehelm\'
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -and $_.CommandLine.IndexOf($root, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $_.CommandLine -match '(node-tunnel\.mjs|open-terminal)' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
"#;
    let status = Command::new("powershell.exe")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps_script])
        .status()
        .map_err(|e| e.to_string())?;
    if !status.success() {
        return Err(format!("PowerShell exited with status {status}"));
    }
    Ok(())
}

#[cfg(target_os = "macos")]
fn launch_desktop_app_uninstall() -> Result<Option<String>, String> {
    let bundle = std::env::current_exe()
        .ok()
        .and_then(|p| resolve_macos_app_bundle(&p))
        .unwrap_or_else(|| PathBuf::from("/Applications/MoreHelm.app"));
    let _ = Command::new("open").arg("-R").arg(&bundle).spawn();
    Ok(Some(format!(
        "MoreHelm will now quit and reveal {} in Finder.\n\nDrag MoreHelm.app to the Trash to finish uninstalling the Desktop app.",
        bundle.display()
    )))
}

#[cfg(windows)]
fn launch_desktop_app_uninstall() -> Result<Option<String>, String> {
    let ps = r#"
$keys = @(
  'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*',
  'HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
)
$entry = Get-ItemProperty $keys -ErrorAction SilentlyContinue |
  Where-Object { $_.PSObject.Properties['DisplayName'] -and $_.DisplayName -like 'MoreHelm*' } |
  Select-Object -First 1
if ($entry -and $entry.UninstallString -match '^\s*"?([^"]+?\.exe)"?\s*(.*)$') {
  $exe = $Matches[1]
  $extra = $Matches[2].Trim()
  if ($extra) { Start-Process -FilePath $exe -ArgumentList $extra } else { Start-Process -FilePath $exe }
  exit 0
}
exit 2
"#;
    let status = Command::new("powershell.exe")
        .args(["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", ps])
        .status()
        .map_err(|e| e.to_string())?;
    if status.success() {
        return Ok(None);
    }
    let _ = Command::new("cmd")
        .args(["/C", "start", "ms-settings:appsfeatures"])
        .spawn();
    Ok(Some(
        "Opened Windows Installed Apps so you can remove MoreHelm Desktop.".to_string(),
    ))
}

#[cfg(target_os = "linux")]
fn launch_desktop_app_uninstall() -> Result<Option<String>, String> {
    let home = std::env::var("HOME").map_err(|_| "HOME is not set".to_string())?;
    let home_path = PathBuf::from(&home);
    let _ = std::fs::remove_file(home_path.join(".local/bin/morehelm-desktop"));
    let _ = std::fs::remove_file(home_path.join(".local/share/applications/morehelm.desktop"));
    let _ = std::fs::remove_file(home_path.join(".local/share/applications/morehelm-desktop.desktop"));
    Ok(Some(
        "Removed local MoreHelm Desktop launcher entries. MoreHelm will now quit.".to_string(),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn process_pattern_stays_inside_the_install() {
        assert_eq!(
            install_process_pattern("/srv/a.b"),
            r"/srv/a\.b/\.morehelm/.*(node-tunnel\.mjs|open-terminal)"
        );
    }

    #[test]
    fn confirm_copy_matches_each_scope() {
        let (t_node, b_node, _) = confirm_copy(UninstallScope::Node);
        assert!(t_node.contains("Node"));
        assert!(b_node.contains("Open Terminal"));
        assert!(b_node.contains("Node Tunnel"));

        let (t_app, b_app, _) = confirm_copy(UninstallScope::App);
        assert!(t_app.contains("Desktop App"));
        assert!(b_app.contains("keep running"));

        let (t_all, b_all, _) = confirm_copy(UninstallScope::All);
        assert!(t_all.contains("Node + Desktop App"));
        assert!(b_all.contains("Node Tunnel"));
    }

    #[test]
    fn node_service_lists_never_include_hub_server() {
        assert!(!NODE_LABELS_MACOS.iter().any(|l| l.contains("server")));
        assert!(!NODE_UNITS_LINUX.iter().any(|u| u.contains("server")));
        assert!(!NODE_TASKS_WINDOWS.iter().any(|t| t.contains("Server")));
    }

    #[test]
    fn resolves_macos_app_bundle_from_inner_binary_path() {
        let exe = Path::new("/Applications/MoreHelm.app/Contents/MacOS/MoreHelm");
        assert_eq!(
            resolve_macos_app_bundle(exe),
            Some(PathBuf::from("/Applications/MoreHelm.app"))
        );
        assert_eq!(resolve_macos_app_bundle(Path::new("/usr/local/bin/morehelm")), None);
    }
}
