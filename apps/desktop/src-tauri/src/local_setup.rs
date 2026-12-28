//! First launch on a Mac with no hub yet: check the address of a hub the user
//! already has, or install one here with `scripts/install/install.sh`.

use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use tauri::ipc::Channel;
use tauri::{AppHandle, Manager, WebviewWindow};
use url::Url;

use crate::config::normalize_hub_url;
use crate::local_agent::assert_authorized_caller;
use crate::session::hub_client;

/// The installer that ships inside the app, so it matches this build.
const INSTALL_SCRIPT: &str = include_str!("../../../../scripts/install/install.sh");
/// Where the installer puts the hub when given no options.
const LOCAL_HUB_URL: &str = "http://127.0.0.1:8787/";
const TOKEN_LINE: &str = "First-run setup token (shown once): ";
const TOKEN_HINT: &str = "If it asks for a setup token, it is in ~/.morehelm/etc/hub.env.";

static INSTALLING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstalledHub {
    hub_url: String,
    /// The installer prints this once; the first account needs it.
    setup_token: Option<String>,
}

async fn hub_answers(hub: &Url) -> Result<(), String> {
    let url = hub.join("health").map_err(|e| format!("bad hub URL: {e}"))?;
    let response = hub_client()?
        .get(url)
        .send()
        .await
        .map_err(|_| format!("No answer from {hub}. Check the address, and that the hub is running."))?;
    let body: serde_json::Value = response.json().await.unwrap_or_default();
    if body["name"] != "morehelm" {
        return Err(format!("Something answered at {hub}, but it is not a MoreHelm hub."));
    }
    Ok(())
}

/// Refuse to install over a setup this app did not start: a re-run of the
/// installer resets the address and sandbox settings to their defaults.
fn may_install(home: &Path, started_here: bool) -> Result<(), String> {
    let has = |file: &str| home.join(file).exists();
    if started_here {
        return Ok(());
    }
    if has(".morehelm/etc/hub.env") || has("Library/LaunchAgents/dev.morehelm.server.plist") {
        return Err(format!(
            "MoreHelm is already installed on this computer. Go back and connect to it, usually \
             at http://127.0.0.1:8787. {TOKEN_HINT} Nothing was changed."
        ));
    }
    if has(".morehelm/etc/open-terminal.env")
        || has("Library/LaunchAgents/dev.morehelm.open-terminal.plist")
    {
        return Err("This computer is already set up as a device for a MoreHelm. Installing a hub \
                    here would change that setup. Go back and connect to your MoreHelm. Nothing \
                    was changed."
            .to_string());
    }
    Ok(())
}

/// The marker lets the app retry only an install of its own that stopped
/// after writing its settings.
fn settle_marker(home: &Path, marker: &Path, succeeded: bool) {
    if succeeded || may_install(home, false).is_ok() {
        let _ = std::fs::remove_file(marker);
    }
}

/// Run the bundled installer. No part of the command comes from the page.
fn run_installer(
    home: &Path,
    args: &[&str],
    mut on_line: impl FnMut(String),
) -> Result<Option<String>, String> {
    let fail = |e: std::io::Error| format!("cannot run the installer: {e}");
    let (reader, writer) = std::io::pipe().map_err(fail)?;
    let mut command = Command::new("/bin/bash");
    command
        .args(["-c", INSTALL_SCRIPT, "install.sh", "--non-interactive"])
        .args(args)
        .env("HOME", home)
        .env_remove("BASH_ENV")
        .stdin(Stdio::null())
        .stdout(writer.try_clone().map_err(fail)?)
        .stderr(writer);
    // Keep the install where the screen said it goes.
    for (key, _) in std::env::vars_os() {
        if key.to_string_lossy().starts_with("MOREHELM_") {
            command.env_remove(key);
        }
    }
    let mut child = command.spawn().map_err(fail)?;
    drop(command); // closes our copies of the pipe, so reading can end

    let mut token = None;
    let mut error = None;
    let mut reader = BufReader::new(reader);
    let mut bytes = Vec::new();
    while reader.read_until(b'\n', &mut bytes).map_err(fail)? > 0 {
        let line = String::from_utf8_lossy(&bytes).trim_end().to_string();
        bytes.clear();
        if let Some(found) = line.trim_start().strip_prefix(TOKEN_LINE) {
            token = Some(found.to_string()); // shown on its own, kept out of the log
            continue;
        }
        if let Some(found) = line.strip_prefix("ERROR: ") {
            error = Some(found.to_string());
        }
        on_line(line);
    }
    let status = child.wait().map_err(fail)?;
    if !status.success() {
        return Err(error.unwrap_or_else(|| "The installer stopped. See the details below.".to_string()));
    }
    Ok(token)
}

/// Check that a MoreHelm hub answers at the typed address.
#[tauri::command]
pub async fn check_hub(app: AppHandle, window: WebviewWindow, url: String) -> Result<String, String> {
    assert_authorized_caller(&app, &window)?;
    let hub = normalize_hub_url(&url)?;
    hub_answers(&hub).await?;
    Ok(hub.to_string())
}

#[tauri::command]
pub async fn install_local_hub(
    app: AppHandle,
    window: WebviewWindow,
    on_line: Channel<String>,
) -> Result<InstalledHub, String> {
    assert_authorized_caller(&app, &window)?;
    if !cfg!(target_os = "macos") {
        return Err("Setting up a hub from the app works on macOS only.".to_string());
    }
    if INSTALLING.swap(true, Ordering::SeqCst) {
        return Err("The installer is already running.".to_string());
    }
    let result = install(&app, on_line).await;
    INSTALLING.store(false, Ordering::SeqCst);
    result
}

async fn install(app: &AppHandle, on_line: Channel<String>) -> Result<InstalledHub, String> {
    let home = app.path().home_dir().map_err(|e| format!("no home folder: {e}"))?;
    let marker = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("no config folder: {e}"))?
        .join("local-setup-started");
    may_install(&home, marker.exists())?;
    let local = Url::parse(LOCAL_HUB_URL).map_err(|e| e.to_string())?;
    let in_use = |port| std::net::TcpStream::connect(("127.0.0.1", port)).is_ok();
    if in_use(8787) {
        return Err(match hub_answers(&local).await {
            Ok(()) => format!(
                "MoreHelm is already running on this computer. Go back and connect to \
                 http://127.0.0.1:8787. {TOKEN_HINT}"
            ),
            Err(_) => "Another program is using port 8787. Close it, then try again.".to_string(),
        });
    }
    // On a retry the program on 18080 is our own.
    if !marker.exists() && in_use(18080) {
        return Err("Another program is using port 18080, which MoreHelm needs for Open Terminal. \
                    Close it, then try again."
            .to_string());
    }
    let has_tools = Command::new("/usr/bin/xcode-select")
        .arg("-p")
        .output()
        .is_ok_and(|o| o.status.success());
    if !has_tools {
        return Err("Apple's command line tools are needed first. Open Terminal, run \
                    xcode-select --install, wait for it to finish, then try again."
            .to_string());
    }
    if let Some(dir) = marker.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("cannot create config folder: {e}"))?;
    }
    std::fs::write(&marker, "").map_err(|e| format!("cannot write config folder: {e}"))?;

    let installer_home = home.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        run_installer(&installer_home, &[], |line| {
            let _ = on_line.send(line);
        })
    })
    .await
    .map_err(|e| format!("installer task failed: {e}"))?;

    // The installer only warns when the hub does not start, so ask it.
    let result = match result {
        Ok(token) => hub_answers(&local).await.map(|()| token).map_err(|_| {
            "The install finished, but the hub did not start. The reason is in \
             ~/.morehelm/logs/server.log."
                .to_string()
        }),
        error => error,
    };
    settle_marker(&home, &marker, result.is_ok());
    let setup_token = result?;
    Ok(InstalledHub {
        hub_url: local.to_string(),
        setup_token,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{Read, Write};

    fn temp_home(name: &str) -> std::path::PathBuf {
        let home = std::env::temp_dir().join(format!("morehelm-setup-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        home
    }

    fn serve_once(body: &'static str) -> Url {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let url = format!("http://{}/", listener.local_addr().unwrap());
        std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            let _ = stream.read(&mut [0; 2048]);
            let _ = write!(
                stream,
                "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                body.len()
            );
        });
        Url::parse(&url).unwrap()
    }

    #[test]
    fn address_check_accepts_only_a_morehelm_hub() {
        tauri::async_runtime::block_on(async {
            assert!(hub_answers(&serve_once(r#"{"ok":true,"name":"morehelm"}"#)).await.is_ok());
            let other = hub_answers(&serve_once("<html>hello</html>")).await.unwrap_err();
            assert!(other.contains("not a MoreHelm hub"), "{other}");
            let nobody = Url::parse("http://127.0.0.1:1/").unwrap();
            assert!(hub_answers(&nobody).await.unwrap_err().starts_with("No answer"));
        });
    }

    #[test]
    fn never_installs_over_someone_elses_hub() {
        let home = temp_home("existing");
        assert!(may_install(&home, false).is_ok());
        std::fs::create_dir_all(home.join(".morehelm/etc")).unwrap();
        std::fs::write(home.join(".morehelm/etc/hub.env"), "PORT='9000'\n").unwrap();
        assert!(may_install(&home, false).is_err());
        assert!(may_install(&home, true).is_ok(), "a retry of our own install is allowed");
        std::fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn never_installs_over_a_computer_that_is_only_a_device() {
        for file in [".morehelm/etc/open-terminal.env", "Library/LaunchAgents/dev.morehelm.open-terminal.plist"] {
            let home = temp_home("device");
            std::fs::create_dir_all(home.join(file).parent().unwrap()).unwrap();
            std::fs::write(home.join(file), "").unwrap();
            let error = may_install(&home, false).unwrap_err();
            assert!(error.contains("as a device"), "{error}");
            std::fs::remove_dir_all(home).unwrap();
        }
    }

    #[test]
    fn a_retry_is_allowed_only_after_an_unfinished_install_that_left_files() {
        let home = temp_home("marker");
        let marker = home.join("local-setup-started");
        let after = |succeeded| {
            std::fs::write(&marker, "").unwrap();
            settle_marker(&home, &marker, succeeded);
            marker.exists()
        };
        assert!(!after(false), "nothing was written, so a later terminal install is not ours");
        std::fs::create_dir_all(home.join(".morehelm/etc")).unwrap();
        std::fs::write(home.join(".morehelm/etc/hub.env"), "").unwrap();
        assert!(after(false), "half done: the app may finish it");
        assert!(!after(true), "finished: a re-run would reset the settings");
        std::fs::remove_dir_all(home).unwrap();
    }

    /// The real bundled script, in dry-run mode: nothing is installed.
    #[cfg(target_os = "macos")]
    #[test]
    fn dry_run_streams_progress_and_keeps_the_setup_token_out_of_the_log() {
        let home = temp_home("dry-run");
        let mut log = Vec::new();
        let token = run_installer(&home, &["--dry-run"], |line| log.push(line)).unwrap();
        let log = log.join("\n");
        assert_eq!(token.as_deref(), Some("<generated-on-first-run>"), "{log}");
        assert!(log.contains("==> Checking the host"), "{log}");
        assert!(!log.contains(TOKEN_LINE), "{log}");
        assert!(!home.join(".morehelm").exists(), "{log}");

        let error = run_installer(&home, &["--dry-run", "--port", "x"], |_| {}).unwrap_err();
        assert!(error.contains("--port must be a whole number"), "{error}");
        std::fs::remove_dir_all(home).unwrap();
    }
}
