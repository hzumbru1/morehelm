//! Android shell: connect to a hub the person already runs, nothing else.
//!
//! The first screen is the desktop shell's `setup.html`; after that the webview
//! shows the hub, and sign-in and the session cookie stay in the webview. None
//! of the desktop modules (tray, shortcuts, updater, local agent, keychain) are
//! part of this build. See `docs/android.md`.

#![cfg(any(mobile, test))]

// The desktop build tests the rest of this module; the phone tests only the address rule.
#[cfg_attr(test, allow(dead_code))]
mod hub_url;

use url::Url;

/// Release builds block plain http (the Android default), so refuse it here
/// with a reason instead of leaving the webview to show a network error.
fn phone_hub_url(raw: &str, allow_http: bool) -> Result<Url, String> {
    let url = hub_url::normalize_hub_url(raw)?;
    if url.scheme() != "https" && !allow_http {
        return Err("The app needs an https:// address. On Tailscale, run \
                    `tailscale serve` on the hub and use the https address it shows."
            .to_string());
    }
    Ok(url)
}

#[cfg(mobile)]
mod commands {
    use super::{hub_url, phone_hub_url};
    use tauri::{AppHandle, Manager};

    fn stored_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
        app.path()
            .app_config_dir()
            .map(|dir| dir.join("hub-url"))
            .map_err(|e| format!("cannot resolve app config directory: {e}"))
    }

    #[derive(serde::Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct Status {
        hub_url: Option<String>,
        mobile: bool,
    }

    #[tauri::command]
    pub fn get_desktop_status(app: AppHandle) -> Result<Status, String> {
        let hub_url = std::fs::read_to_string(stored_path(&app)?).ok();
        Ok(Status {
            hub_url,
            mobile: true,
        })
    }

    #[tauri::command]
    pub fn set_hub_url(app: AppHandle, url: String) -> Result<String, String> {
        let hub = phone_hub_url(&url, cfg!(debug_assertions))?.to_string();
        let path = stored_path(&app)?;
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| format!("cannot save the address: {e}"))?;
        }
        std::fs::write(path, &hub).map_err(|e| format!("cannot save the address: {e}"))?;
        Ok(hub)
    }

    #[tauri::command]
    pub async fn check_hub(url: String) -> Result<String, String> {
        let hub = phone_hub_url(&url, cfg!(debug_assertions))?;
        hub_url::hub_answers(&hub).await?;
        Ok(hub.to_string())
    }
}

#[cfg(mobile)]
#[tauri::mobile_entry_point]
pub fn run() {
    tauri::Builder::default()
        .invoke_handler(tauri::generate_handler![
            commands::get_desktop_status,
            commands::set_hub_url,
            commands::check_hub,
        ])
        .setup(|app| {
            tauri::WebviewWindowBuilder::new(
                app,
                "main",
                tauri::WebviewUrl::App("setup.html".into()),
            )
            .build()?;
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running MoreHelm");
}

#[cfg(test)]
mod tests {
    use super::phone_hub_url;

    #[test]
    fn a_release_phone_build_only_takes_https() {
        assert_eq!(
            phone_hub_url("https://hub.example.com/x?y", false).unwrap().as_str(),
            "https://hub.example.com/"
        );
        assert!(phone_hub_url("http://hub.example.com:8787", false).is_err());
        assert!(phone_hub_url("http://hub.example.com:8787", true).is_ok());
        assert!(phone_hub_url("file:///etc/passwd", true).is_err());
    }
}
