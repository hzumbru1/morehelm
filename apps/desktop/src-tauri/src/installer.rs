//! "Set up this computer" on Windows and macOS:
//! - Windows: run the hub's `install.ps1` in node mode with `-AcceptAll`, in a
//!   visible PowerShell window, after a native confirmation. Missing system
//!   prerequisites (Git, Node.js, firewall rule) elevate once up front while
//!   user state, Open Terminal, OpenCode, and tasks stay unelevated.
//! - macOS: run the hub's `install.sh` in node mode directly via `/bin/bash`
//!   with `--non-interactive` and private log streaming, after a native
//!   confirmation (no sudo/admin password required).
//!
//! The page passes only a pairing code, `workspace` or `none`, and an optional
//! sandbox network mode (`none` or `full`). The hub address comes from the
//! app's own config, the folder from a native picker, and every value reaches
//! the script as its own argument, never as command text.

use std::ffi::OsString;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use url::{Host, Url};

use crate::config::{load_config, resolve_hub_url, save_config};
use crate::local_agent::{
    assert_authorized_caller, build_augmented_path, candidate_bin_dirs, is_loopback_hub,
    is_safe_tailscale_ipv4,
};
use crate::sandbox::validate_existing_workspace_root;

const MAX_SCRIPT_BYTES: usize = 2 * 1024 * 1024;
static MACOS_INSTALLING: AtomicBool = AtomicBool::new(false);

struct InstallingGuard(&'static AtomicBool);

impl Drop for InstallingGuard {
    fn drop(&mut self) {
        self.0.store(false, Ordering::SeqCst);
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum InstallerPlatform {
    Windows,
    MacOs,
}

fn current_platform() -> Option<InstallerPlatform> {
    if cfg!(windows) {
        Some(InstallerPlatform::Windows)
    } else if cfg!(target_os = "macos") {
        Some(InstallerPlatform::MacOs)
    } else {
        None
    }
}

fn installer_endpoint(platform: InstallerPlatform) -> &'static str {
    match platform {
        InstallerPlatform::Windows => "/install.ps1",
        InstallerPlatform::MacOs => "/install.sh",
    }
}

/// Keeps the window open so the person can read what happened. The installer's
/// `exit` only leaves the script called with `&`. Checks whether the hub's
/// `install.ps1` defines `-AcceptAll` before passing it so a newer desktop app
/// stays compatible with older hubs.
const WRAPPER: &str = r#"param([string]$Hub, [string]$PairCode, [string]$JoinFile, [string]$Sandbox, [string]$SandboxRoot, [string]$TerminalBind, [switch]$AcceptAll)
$script = Join-Path $PSScriptRoot 'install.ps1'
$options = @{ Mode = 'node'; Hub = $Hub; Sandbox = $Sandbox }
if ($JoinFile) { $options.JoinFile = $JoinFile } elseif ($PairCode) { $options.PairCode = $PairCode }
if ($SandboxRoot) { $options.SandboxRoot = $SandboxRoot }
if ($TerminalBind) { $options.TerminalBind = $TerminalBind }
$scriptCmd = Get-Command -Name $script -ErrorAction SilentlyContinue
if ($AcceptAll -and $scriptCmd -and $scriptCmd.Parameters.ContainsKey('AcceptAll')) { $options.AcceptAll = $true }
& $script @options
Read-Host 'Press Enter to close this window'
"#;

/// The script runs as the person, so it must arrive over a channel others
/// cannot rewrite: https, this computer, or the encrypted tailnet.
fn is_allowed_hub(hub: &Url) -> bool {
    match hub.scheme() {
        "https" => true,
        "http" => {
            is_loopback_hub(hub)
                || matches!(hub.host(), Some(Host::Ipv4(ip)) if is_safe_tailscale_ipv4(&ip.to_string()))
        }
        _ => false,
    }
}

/// Exactly the hub's `XXXX-XXXX-XXXX`.
fn is_pair_code(code: &str) -> bool {
    code.len() == 14
        && code.bytes().enumerate().all(|(i, b)| match i {
            4 | 9 => b == b'-',
            _ => b.is_ascii_alphanumeric(),
        })
}

#[derive(Debug, Clone, Copy)]
enum InstallCredential<'a> {
    PairCode(&'a str),
    JoinFile(&'a Path),
}

fn windows_installer_args(
    script: &Path,
    hub: &Url,
    code: &str,
    folder: Option<&Path>,
) -> Vec<OsString> {
    windows_installer_args_with_credential(script, hub, InstallCredential::PairCode(code), folder)
}

fn windows_installer_args_with_credential(
    script: &Path,
    hub: &Url,
    credential: InstallCredential<'_>,
    folder: Option<&Path>,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]
        .map(OsString::from)
        .to_vec();
    args.push(script.into());
    let origin = hub.as_str().trim_end_matches('/');
    args.extend(["-Hub", origin].map(OsString::from));
    match credential {
        InstallCredential::PairCode(code) => {
            args.extend(["-PairCode", code].map(OsString::from));
        }
        InstallCredential::JoinFile(path) => {
            args.push("-JoinFile".into());
            args.push(path.into());
        }
    }
    args.extend(["-AcceptAll", "-Sandbox"].map(OsString::from));
    match folder {
        Some(folder) => args.extend(["workspace".into(), "-SandboxRoot".into(), folder.into()]),
        None => args.push("none".into()),
    }
    // A hub on this computer already reaches its terminal on loopback.
    if is_loopback_hub(hub) {
        args.extend(["-TerminalBind", "127.0.0.1"].map(OsString::from));
    }
    args
}

fn macos_installer_args(
    script: &Path,
    hub: &Url,
    code: &str,
    folder: Option<&Path>,
    sandbox_network: &str,
) -> Vec<OsString> {
    macos_installer_args_with_credential(
        script,
        hub,
        InstallCredential::PairCode(code),
        folder,
        sandbox_network,
    )
}

fn macos_installer_args_with_credential(
    script: &Path,
    hub: &Url,
    credential: InstallCredential<'_>,
    folder: Option<&Path>,
    sandbox_network: &str,
) -> Vec<OsString> {
    let mut args = Vec::new();
    args.push(script.into());
    let origin = hub.as_str().trim_end_matches('/');
    args.extend(["--mode", "node", "--hub", origin].map(OsString::from));
    match credential {
        InstallCredential::PairCode(code) => {
            args.extend(["--pair-code", code].map(OsString::from));
        }
        InstallCredential::JoinFile(path) => {
            args.push("--join-file".into());
            args.push(path.into());
        }
    }
    args.push("--sandbox".into());
    match folder {
        Some(folder) => args.extend([
            OsString::from("workspace"),
            OsString::from("--sandbox-network"),
            OsString::from(sandbox_network),
            OsString::from("--sandbox-root"),
            folder.into(),
        ]),
        None => args.push("none".into()),
    }
    // A hub on this computer already reaches its terminal on loopback.
    if is_loopback_hub(hub) {
        args.extend(["--terminal-bind", "127.0.0.1"].map(OsString::from));
    }
    args.push(OsString::from("--non-interactive"));
    args
}

async fn download_installer(hub: &Url, platform: InstallerPlatform) -> Result<Vec<u8>, String> {
    let endpoint = installer_endpoint(platform);
    let url = hub
        .join(endpoint)
        .map_err(|e| format!("cannot build the installer address: {e}"))?;
    let failed = |e: reqwest::Error| format!("The installer could not be downloaded: {e}");
    let mut response = reqwest::Client::builder()
        .timeout(Duration::from_secs(30))
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .map_err(failed)?
        .get(url)
        .send()
        .await
        .map_err(failed)?;
    if !response.status().is_success() {
        return Err(format!(
            "The installer could not be downloaded (HTTP {}).",
            response.status().as_u16()
        ));
    }
    let mut script = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(failed)? {
        if script.len() + chunk.len() > MAX_SCRIPT_BYTES {
            return Err("The installer from MoreHelm is too large.".to_string());
        }
        script.extend_from_slice(&chunk);
    }
    if !is_installer_script_for(platform, &script) {
        let label = match platform {
            InstallerPlatform::Windows => "Windows",
            InstallerPlatform::MacOs => "macOS",
        };
        return Err(format!("MoreHelm did not send the {label} installer."));
    }
    Ok(script)
}

/// A sign-in or error page must not reach PowerShell or bash.
fn is_installer_script_for(platform: InstallerPlatform, script: &[u8]) -> bool {
    if script.contains(&0) {
        return false;
    }
    match platform {
        InstallerPlatform::Windows => script
            .strip_prefix(b"\xef\xbb\xbf")
            .unwrap_or(script)
            .starts_with(b"#Requires"),
        InstallerPlatform::MacOs => {
            script.starts_with(b"#!/usr/bin/env bash\n")
                || script.starts_with(b"#!/usr/bin/env bash\r\n")
                || script.starts_with(b"#!/bin/bash\n")
                || script.starts_with(b"#!/bin/bash\r\n")
        }
    }
}

fn confirmation_message(platform: InstallerPlatform, hub: &Url, folder: Option<&Path>) -> String {
    let hub_origin = hub.as_str().trim_end_matches('/');
    let access = match folder {
        Some(folder) => format!("Agents can change files in {}.", folder.display()),
        None => "Agents can read and change anything your account can.".to_string(),
    };
    match platform {
        InstallerPlatform::Windows => format!(
            "MoreHelm will install everything needed in one go: Git, Node.js, OpenCode, uv, Open Terminal, and the Windows Firewall rule so your hub can reach this computer.\n\n\
            Windows will ask once up front for administrator permission to install any missing system prerequisites (Git, Node.js, and the firewall rule). Open Terminal, OpenCode, and your startup task run under your normal user account, never as Administrator.\n\n\
            It connects this computer to {hub_origin}.\n\n{access}"
        ),
        InstallerPlatform::MacOs => format!(
            "MoreHelm will install everything needed in one go: Node.js (if needed), OpenCode, uv, and Open Terminal.\n\n\
            No administrator password is required. Everything installs under ~/.morehelm and starts Open Terminal when you sign in under your normal user account.\n\n\
            It connects this computer to {hub_origin}.\n\n{access}"
        ),
    }
}

fn sanitize_installer_log_line(line: &str) -> String {
    if line.contains("morehelm-pair:") || line.contains("mhe_") {
        return "[pairing string redacted]".to_string();
    }
    line.to_string()
}

fn write_private_file(path: &Path, bytes: &[u8]) -> Result<(), std::io::Error> {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            std::fs::remove_file(path)?;
        }
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    file.write_all(bytes)
}

fn open_private_log_file(path: &Path) -> Result<std::fs::File, std::io::Error> {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            std::fs::remove_file(path)?;
        }
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let file = opts.open(path)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
    }
    Ok(file)
}

fn powershell_path() -> PathBuf {
    std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
        .join(r"System32\WindowsPowerShell\v1.0\powershell.exe")
}

fn launch_windows_installer(
    dir: &Path,
    script: &[u8],
    hub: &Url,
    credential: InstallCredential<'_>,
    folder: Option<&Path>,
) -> Result<(), String> {
    let save = |e: std::io::Error| format!("cannot save the installer: {e}");
    std::fs::create_dir_all(dir).map_err(save)?;
    write_private_file(&dir.join("install.ps1"), script).map_err(save)?;
    let wrapper = dir.join("run.ps1");
    write_private_file(&wrapper, WRAPPER.as_bytes()).map_err(save)?;

    let mut command = Command::new(powershell_path());
    command.args(windows_installer_args_with_credential(&wrapper, hub, credential, folder));
    // PowerShell 7's module path breaks Windows PowerShell 5.1.
    command.env_remove("PSModulePath");
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NEW_CONSOLE: u32 = 0x0000_0010;
        command.creation_flags(CREATE_NEW_CONSOLE);
    }
    command
        .spawn()
        .map_err(|e| format!("PowerShell did not start: {e}"))?;
    Ok(())
}

fn launch_macos_installer(
    app: &AppHandle,
    dir: &Path,
    script: &[u8],
    hub: &Url,
    credential: InstallCredential<'_>,
    folder: Option<&Path>,
    sandbox_network: &str,
    guard: InstallingGuard,
) -> Result<(), String> {
    let home = app
        .path()
        .home_dir()
        .map_err(|e| format!("cannot find your home folder: {e}"))?;
    let save = |e: std::io::Error| format!("cannot save the installer: {e}");
    std::fs::create_dir_all(dir).map_err(save)?;
    let script_path = dir.join("install.sh");
    write_private_file(&script_path, script).map_err(save)?;
    let log_path = dir.join("install.log");
    let mut log_file = open_private_log_file(&log_path)
        .map_err(|e| format!("cannot open the setup log: {e}"))?;

    let fail = |e: std::io::Error| format!("cannot start the macOS installer: {e}");
    let (reader, writer) = std::io::pipe().map_err(fail)?;
    let mut command = Command::new("/bin/bash");
    command
        .args(macos_installer_args_with_credential(
            &script_path,
            hub,
            credential,
            folder,
            sandbox_network,
        ))
        .env("HOME", &home)
        .env("NO_COLOR", "1")
        .env_remove("BASH_ENV")
        .stdin(Stdio::null())
        .stdout(writer.try_clone().map_err(fail)?)
        .stderr(writer);
    // Keep caller environment overrides from redirecting the install prefix or sandbox.
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("MOREHELM_") {
            command.env_remove(key);
        }
    }
    let dirs = candidate_bin_dirs(Some(&home), None, std::env::var_os("PATH").as_deref(), false);
    if let Some(augmented) = build_augmented_path(&dirs) {
        command.env("PATH", augmented);
    }

    let mut child = command.spawn().map_err(fail)?;
    drop(command);

    std::thread::spawn(move || {
        let _guard = guard;
        let mut buf_reader = BufReader::new(reader);
        let mut bytes = Vec::new();
        while let Ok(n) = buf_reader.read_until(b'\n', &mut bytes) {
            if n == 0 {
                break;
            }
            let raw = String::from_utf8_lossy(&bytes);
            let sanitized = sanitize_installer_log_line(raw.trim_end_matches(['\r', '\n']));
            let _ = writeln!(log_file, "{sanitized}");
            bytes.clear();
        }
        if let Ok(status) = child.wait() {
            let _ = writeln!(log_file, "[setup exited with status {status}]");
        }
    });
    Ok(())
}

fn normalize_sandbox_network(
    platform: InstallerPlatform,
    sandbox_network: Option<&str>,
) -> Result<&'static str, String> {
    match sandbox_network {
        None => match platform {
            InstallerPlatform::Windows => Ok("full"),
            InstallerPlatform::MacOs => Ok("none"),
        },
        Some("none") => Ok("none"),
        Some("full") => Ok("full"),
        Some(_) => Err("Unknown network choice.".to_string()),
    }
}

/// Returns `false` when the person cancels.
#[tauri::command]
pub async fn install_local_agent(
    app: AppHandle,
    window: WebviewWindow,
    pair_code: String,
    sandbox_mode: String,
    sandbox_network: Option<String>,
) -> Result<bool, String> {
    assert_authorized_caller(&app, &window)?;
    if !is_pair_code(&pair_code) {
        return Err("The pairing code is not valid.".to_string());
    }
    let hub = resolve_hub_url(&app).ok_or("The app has no MoreHelm address yet.")?;
    run_installer_with_credential(
        app,
        hub,
        InstallCredential::PairCode(&pair_code),
        sandbox_mode,
        sandbox_network,
    )
    .await
}

pub(crate) async fn run_join_file_installer(
    app: AppHandle,
    hub: Url,
    join_file_path: PathBuf,
    sandbox_mode: String,
    sandbox_network: Option<String>,
) -> Result<bool, String> {
    run_installer_with_credential(
        app,
        hub,
        InstallCredential::JoinFile(&join_file_path),
        sandbox_mode,
        sandbox_network,
    )
    .await
}

/// Point the app at a join file's hub, once its installer is running.
fn adopt_hub(app: &AppHandle, hub: &Url) -> Result<(), String> {
    let mut cfg = load_config(app);
    cfg.hub_url = Some(hub.to_string());
    save_config(app, &cfg)?;
    crate::local_agent::grant_hub_local_agent_capability(app, hub)
}

async fn run_installer_with_credential(
    app: AppHandle,
    hub: Url,
    credential: InstallCredential<'_>,
    sandbox_mode: String,
    sandbox_network: Option<String>,
) -> Result<bool, String> {
    let Some(platform) = current_platform() else {
        return Err("This setup only runs on Windows and macOS.".to_string());
    };
    let limit_to_folder = match sandbox_mode.as_str() {
        "workspace" => true,
        "none" => false,
        _ => return Err("Unknown access choice.".to_string()),
    };
    let resolved_network = normalize_sandbox_network(platform, sandbox_network.as_deref())?;
    if !is_allowed_hub(&hub) {
        return Err(
            "Setup from the app needs a MoreHelm address that starts with https://, or one on this computer or your Tailscale network. Run the setup command instead."
                .to_string(),
        );
    }

    let folder = if limit_to_folder {
        let Some(picked) = app
            .dialog()
            .file()
            .set_title("Which folder can agents use?")
            .blocking_pick_folder()
        else {
            return Ok(false);
        };
        let path = picked
            .into_path()
            .map_err(|e| format!("cannot use that folder: {e}"))?;
        Some(validate_existing_workspace_root(&path)?)
    } else {
        None
    };

    let confirmed = app
        .dialog()
        .message(confirmation_message(platform, &hub, folder.as_deref()))
        .title("Set up this computer?")
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Install".to_string(),
            "Cancel".to_string(),
        ))
        .blocking_show();
    if !confirmed {
        return Ok(false);
    }

    let macos_guard = if platform == InstallerPlatform::MacOs {
        if MACOS_INSTALLING.swap(true, Ordering::SeqCst) {
            return Err("Setup is already running on this computer.".to_string());
        }
        Some(InstallingGuard(&MACOS_INSTALLING))
    } else {
        None
    };

    let script = download_installer(&hub, platform).await?;
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("cannot find the app's cache folder: {e}"))?
        .join("setup");

    match platform {
        InstallerPlatform::Windows => {
            launch_windows_installer(&dir, &script, &hub, credential, folder.as_deref())?;
        }
        InstallerPlatform::MacOs => {
            let guard = macos_guard.expect("macos guard acquired above");
            launch_macos_installer(
                &app,
                &dir,
                &script,
                &hub,
                credential,
                folder.as_deref(),
                resolved_network,
                guard,
            )?;
        }
    }
    if matches!(credential, InstallCredential::JoinFile(_)) {
        adopt_hub(&app, &hub)?;
    }
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(raw: &str) -> Url {
        Url::parse(raw).unwrap()
    }

    #[test]
    fn only_a_protected_channel_may_deliver_the_script() {
        for ok in [
            "https://hub.example.com/",
            "http://127.0.0.1:8787/",
            "http://localhost:8787/",
            "http://100.64.0.1:8787/",
        ] {
            assert!(is_allowed_hub(&url(ok)), "{ok}");
        }
        for bad in [
            "http://hub.example.com/",
            "http://192.168.1.5:8787/",
            "http://100.128.0.1/",
            "ftp://127.0.0.1/",
        ] {
            assert!(!is_allowed_hub(&url(bad)), "{bad}");
        }
    }

    #[test]
    fn a_pairing_code_cannot_carry_anything_else() {
        assert!(is_pair_code("ABCD-2345-WXYZ"));
        for bad in [
            "",
            "ABCD2345WXYZ",
            "ABCD-2345-WXY;",
            "-Sandbox none",
            "ABCD-2345-WXYZ -Hub x",
            "ABCD-2345-WXé",
        ] {
            assert!(!is_pair_code(bad), "{bad}");
        }
    }

    #[test]
    fn each_value_is_its_own_argument() {
        let folder = Path::new(r"C:\Work & $(play)'s\");
        let args = windows_installer_args(
            Path::new("run.ps1"),
            &url("http://100.64.0.1:8787/"),
            "ABCD-2345-WXYZ",
            Some(folder),
        );
        assert_eq!(args.last().unwrap(), folder.as_os_str());
        assert!(args.contains(&OsString::from("http://100.64.0.1:8787")));
        assert!(args.contains(&OsString::from("-AcceptAll")));
        assert!(!args.contains(&OsString::from("-Command")));
        assert!(!args.contains(&OsString::from("-TerminalBind")));
        assert!(WRAPPER.contains("[switch]$AcceptAll"));
        assert!(WRAPPER.contains("ContainsKey('AcceptAll')"));

        let local = windows_installer_args(
            Path::new("run.ps1"),
            &url("http://127.0.0.1:8787/"),
            "ABCD-2345-WXYZ",
            None,
        );
        assert!(local.contains(&OsString::from("-AcceptAll")));
        assert!(local.ends_with(&["none", "-TerminalBind", "127.0.0.1"].map(OsString::from)));
    }

    #[test]
    fn macos_installer_args_pass_every_value_safely_without_shell_interpolation() {
        let script = Path::new("/Users/alice/Library/Caches/dev.morehelm/setup/install.sh");
        let folder = Path::new("/Users/alice/Work & $(whoami)'s");
        let args = macos_installer_args(
            script,
            &url("https://hub.example.com/"),
            "ABCD-2345-WXYZ",
            Some(folder),
            "none",
        );
        assert_eq!(args[0], script.as_os_str());
        assert!(!args.contains(&OsString::from("-c")));
        assert!(args.windows(2).any(|w| w == [OsString::from("--mode"), OsString::from("node")]));
        assert!(args
            .windows(2)
            .any(|w| w == [OsString::from("--hub"), OsString::from("https://hub.example.com")]));
        assert!(args
            .windows(2)
            .any(|w| w == [OsString::from("--pair-code"), OsString::from("ABCD-2345-WXYZ")]));
        assert!(args
            .windows(2)
            .any(|w| w == [OsString::from("--sandbox"), OsString::from("workspace")]));
        assert!(args
            .windows(2)
            .any(|w| w == [OsString::from("--sandbox-network"), OsString::from("none")]));
        assert!(args
            .windows(2)
            .any(|w| w == [OsString::from("--sandbox-root"), folder.as_os_str().to_os_string()]));
        assert!(args.contains(&OsString::from("--non-interactive")));
        assert!(!args.contains(&OsString::from("--terminal-bind")));

        let local = macos_installer_args(
            script,
            &url("http://127.0.0.1:8787/"),
            "ABCD-2345-WXYZ",
            None,
            "full",
        );
        assert!(local
            .windows(2)
            .any(|w| w == [OsString::from("--sandbox"), OsString::from("none")]));
        assert!(!local.contains(&OsString::from("--sandbox-root")));
        assert!(local
            .windows(2)
            .any(|w| w == [OsString::from("--terminal-bind"), OsString::from("127.0.0.1")]));
        assert!(local.contains(&OsString::from("--non-interactive")));
    }

    #[test]
    fn a_web_page_is_not_run_as_the_installer() {
        let real_ps1 = include_bytes!("../../../../scripts/install/install.ps1");
        let real_sh = include_bytes!("../../../../scripts/install/install.sh");
        assert!(is_installer_script_for(InstallerPlatform::Windows, real_ps1));
        assert!(!is_installer_script_for(InstallerPlatform::Windows, real_sh));
        assert!(!is_installer_script_for(
            InstallerPlatform::Windows,
            b"<!doctype html><p>Sign in</p>",
        ));

        assert!(is_installer_script_for(InstallerPlatform::MacOs, real_sh));
        assert!(!is_installer_script_for(InstallerPlatform::MacOs, real_ps1));
        assert!(!is_installer_script_for(
            InstallerPlatform::MacOs,
            b"<!doctype html><p>Sign in</p>",
        ));
        assert!(!is_installer_script_for(
            InstallerPlatform::MacOs,
            b"#!/usr/bin/env bash\0bad",
        ));
    }

    #[test]
    fn confirmation_copy_explains_single_admin_acceptance_on_windows_and_no_admin_on_macos() {
        let hub = url("https://hub.example.com/");
        let win_msg = confirmation_message(InstallerPlatform::Windows, &hub, None);
        assert!(win_msg.contains("Git"));
        assert!(win_msg.contains("Node.js"));
        assert!(win_msg.contains("OpenCode"));
        assert!(win_msg.contains("Open Terminal"));
        assert!(win_msg.contains("Windows Firewall"));
        assert!(win_msg.contains("once up front"));
        assert!(win_msg.contains("normal user account"));

        let mac_msg = confirmation_message(
            InstallerPlatform::MacOs,
            &hub,
            Some(Path::new("/Users/alice/projects")),
        );
        assert!(mac_msg.contains("OpenCode"));
        assert!(mac_msg.contains("Open Terminal"));
        assert!(mac_msg.contains("No administrator password"));
        assert!(mac_msg.contains("/Users/alice/projects"));
    }

    #[test]
    fn installer_log_redacts_pairing_string_secrets() {
        assert_eq!(
            sanitize_installer_log_line("  pairing string  morehelm-pair:eyJ0b2tlbiI6InNlY3JldCJ9"),
            "[pairing string redacted]"
        );
        assert_eq!(
            sanitize_installer_log_line("==> Installing uv and Open Terminal"),
            "==> Installing uv and Open Terminal"
        );
    }

    #[test]
    fn platform_endpoints_and_sandbox_network_validation_are_strict() {
        assert_eq!(installer_endpoint(InstallerPlatform::Windows), "/install.ps1");
        assert_eq!(installer_endpoint(InstallerPlatform::MacOs), "/install.sh");
        assert_eq!(normalize_sandbox_network(InstallerPlatform::Windows, None).unwrap(), "full");
        assert_eq!(normalize_sandbox_network(InstallerPlatform::MacOs, None).unwrap(), "none");
        assert_eq!(normalize_sandbox_network(InstallerPlatform::MacOs, Some("full")).unwrap(), "full");
        assert_eq!(normalize_sandbox_network(InstallerPlatform::MacOs, Some("none")).unwrap(), "none");
        assert!(normalize_sandbox_network(InstallerPlatform::MacOs, Some("allowlist")).is_err());
        assert!(normalize_sandbox_network(InstallerPlatform::Windows, Some("full; id")).is_err());
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_node_dry_run_executes_real_install_sh_cleanly() {
        let base = std::env::temp_dir().join(format!(
            "morehelm-installer-rs-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        let home = base.join("home");
        let work = base.join("work dir");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        let script = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../../scripts/install/install.sh");
        let mut args = macos_installer_args(
            &script,
            &url("http://127.0.0.1:8787/"),
            "ABCD-2345-WXYZ",
            Some(&work),
            "none",
        );
        args.push(OsString::from("--dry-run"));
        let output = Command::new("/bin/bash")
            .args(&args)
            .env("HOME", &home)
            .env("PATH", "/usr/bin:/bin")
            .env("NO_COLOR", "1")
            .env_remove("BASH_ENV")
            .output()
            .expect("run install.sh dry-run");
        let combined = format!(
            "{}\n{}",
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr)
        );
        let _ = std::fs::remove_dir_all(&base);
        assert!(output.status.success(), "{combined}");
        assert!(combined.contains("@opencode/cli@2."), "{combined}");
        assert!(combined.contains("backend=seatbelt"), "{combined}");
        assert!(combined.contains("work dir"), "{combined}");
        assert!(combined.contains("/api/pair/claim"), "{combined}");
    }

    #[test]
    fn join_file_installer_args_pass_join_file_without_pair_code_and_redact_keys() {
        let hub = url("https://hub.example.com/");
        let join_path = PathBuf::from("/tmp/morehelm-join.json");

        let win_args: Vec<String> = windows_installer_args_with_credential(
            Path::new("run.ps1"),
            &hub,
            InstallCredential::JoinFile(&join_path),
            None,
        )
        .into_iter()
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
        assert!(win_args.contains(&"-JoinFile".to_string()));
        assert!(win_args.contains(&"/tmp/morehelm-join.json".to_string()));
        assert!(!win_args.contains(&"-PairCode".to_string()));

        let mac_args: Vec<String> = macos_installer_args_with_credential(
            Path::new("install.sh"),
            &hub,
            InstallCredential::JoinFile(&join_path),
            None,
            "none",
        )
        .into_iter()
        .map(|s| s.to_string_lossy().into_owned())
        .collect();
        assert!(mac_args.contains(&"--join-file".to_string()));
        assert!(mac_args.contains(&"/tmp/morehelm-join.json".to_string()));
        assert!(!mac_args.contains(&"--pair-code".to_string()));

        assert_eq!(
            sanitize_installer_log_line("enrollmentKey=mhe_secretvalue1234567890"),
            "[pairing string redacted]"
        );
    }
}
