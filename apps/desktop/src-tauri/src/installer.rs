//! "Set up this computer" on Windows: run the hub's `install.ps1` in node mode,
//! in a visible PowerShell window, after a native confirmation.
//!
//! The page passes only a pairing code and `workspace` or `none`. The hub
//! address comes from the app's own config, the folder from a native picker,
//! and every value reaches PowerShell as its own argument to a `-File` script,
//! never as command text.

use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use url::{Host, Url};

use crate::config::resolve_hub_url;
use crate::local_agent::{assert_authorized_caller, is_loopback_hub, is_safe_tailscale_ipv4};
use crate::sandbox::validate_existing_workspace_root;

const MAX_SCRIPT_BYTES: usize = 2 * 1024 * 1024;

/// Keeps the window open so the person can read what happened. The installer's
/// `exit` only leaves the script called with `&`.
const WRAPPER: &str = r#"param([string]$Hub, [string]$PairCode, [string]$Sandbox, [string]$SandboxRoot, [string]$TerminalBind)
$options = @{ Mode = 'node'; Hub = $Hub; PairCode = $PairCode; Sandbox = $Sandbox }
if ($SandboxRoot) { $options.SandboxRoot = $SandboxRoot }
if ($TerminalBind) { $options.TerminalBind = $TerminalBind }
& (Join-Path $PSScriptRoot 'install.ps1') @options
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

fn installer_args(script: &Path, hub: &Url, code: &str, folder: Option<&Path>) -> Vec<OsString> {
    let mut args: Vec<OsString> = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File"]
        .map(OsString::from)
        .to_vec();
    args.push(script.into());
    let origin = hub.as_str().trim_end_matches('/');
    args.extend(["-Hub", origin, "-PairCode", code, "-Sandbox"].map(OsString::from));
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

async fn download_installer(hub: &Url) -> Result<Vec<u8>, String> {
    let url = hub
        .join("/install.ps1")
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
    if !is_installer_script(&script) {
        return Err("MoreHelm did not send the Windows installer.".to_string());
    }
    Ok(script)
}

/// A sign-in or error page must not reach PowerShell.
fn is_installer_script(script: &[u8]) -> bool {
    script
        .strip_prefix(b"\xef\xbb\xbf")
        .unwrap_or(script)
        .starts_with(b"#Requires")
}

fn powershell_path() -> PathBuf {
    std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"))
        .join(r"System32\WindowsPowerShell\v1.0\powershell.exe")
}

/// Returns `false` when the person cancels.
#[tauri::command]
pub async fn install_local_agent(
    app: AppHandle,
    window: WebviewWindow,
    pair_code: String,
    sandbox_mode: String,
) -> Result<bool, String> {
    assert_authorized_caller(&app, &window)?;
    if !cfg!(windows) {
        return Err("This setup only runs on Windows.".to_string());
    }
    if !is_pair_code(&pair_code) {
        return Err("The pairing code is not valid.".to_string());
    }
    let limit_to_folder = match sandbox_mode.as_str() {
        "workspace" => true,
        "none" => false,
        _ => return Err("Unknown access choice.".to_string()),
    };
    let hub = resolve_hub_url(&app).ok_or("The app has no MoreHelm address yet.")?;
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

    let access = match &folder {
        Some(folder) => format!("Agents can change files in {}.", folder.display()),
        None => "Agents can read and change anything your account can.".to_string(),
    };
    let confirmed = app
        .dialog()
        .message(format!(
            "MoreHelm will install what is missing: Git, Node.js, OpenCode, uv and Open Terminal.\n\nIt starts Open Terminal when you sign in, and connects this computer to {}.\n\n{access}\n\nWindows may ask for administrator permission.",
            hub.as_str().trim_end_matches('/'),
        ))
        .title("Set up this computer?")
        .buttons(MessageDialogButtons::OkCancelCustom(
            "Install".to_string(),
            "Cancel".to_string(),
        ))
        .blocking_show();
    if !confirmed {
        return Ok(false);
    }

    let script = download_installer(&hub).await?;
    let dir = app
        .path()
        .app_cache_dir()
        .map_err(|e| format!("cannot find the app's cache folder: {e}"))?
        .join("setup");
    let save = |e: std::io::Error| format!("cannot save the installer: {e}");
    std::fs::create_dir_all(&dir).map_err(save)?;
    std::fs::write(dir.join("install.ps1"), script).map_err(save)?;
    let wrapper = dir.join("run.ps1");
    std::fs::write(&wrapper, WRAPPER).map_err(save)?;

    let mut command = Command::new(powershell_path());
    command.args(installer_args(&wrapper, &hub, &pair_code, folder.as_deref()));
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
        let args = installer_args(
            Path::new("run.ps1"),
            &url("http://100.64.0.1:8787/"),
            "ABCD-2345-WXYZ",
            Some(folder),
        );
        assert_eq!(args.last().unwrap(), folder.as_os_str());
        assert!(args.contains(&OsString::from("http://100.64.0.1:8787")));
        assert!(!args.contains(&OsString::from("-Command")));
        assert!(!args.contains(&OsString::from("-TerminalBind")));

        let local = installer_args(
            Path::new("run.ps1"),
            &url("http://127.0.0.1:8787/"),
            "ABCD-2345-WXYZ",
            None,
        );
        assert!(local.ends_with(&["none", "-TerminalBind", "127.0.0.1"].map(OsString::from)));
    }

    #[test]
    fn a_web_page_is_not_run_as_the_installer() {
        let real = include_bytes!("../../../../scripts/install/install.ps1");
        assert!(is_installer_script(real));
        assert!(!is_installer_script(b"<!doctype html><p>Sign in</p>"));
    }
}
