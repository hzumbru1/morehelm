//! Desktop-shell configuration: which hub this shell talks to.
//!
//! The hub URL is not a secret, so it lives in a plain JSON file under the
//! app config directory
//! (`~/Library/Application Support/dev.overseeker.desktop/hub.json` on macOS).
//! The session token is never stored here — see `session.rs`.

use serde::{Deserialize, Serialize};
use std::path::PathBuf;
use tauri::{AppHandle, Manager};
use url::Url;

/// Environment override for the hub URL (dev convenience; wins over the file).
pub const HUB_URL_ENV: &str = "OVERSEEKER_HUB_URL";
/// Force the first-run setup page even in a debug build.
pub const FORCE_SETUP_ENV: &str = "OVERSEEKER_DESKTOP_FORCE_SETUP";
/// Debug default: the web Vite dev server (proxies `/api` to the hub on :8787).
pub const DEV_HUB_URL: &str = "http://127.0.0.1:5173";

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct DesktopConfig {
    pub hub_url: Option<String>,
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("hub.json"))
        .map_err(|e| format!("cannot resolve app config directory: {e}"))
}

pub fn load_config(app: &AppHandle) -> DesktopConfig {
    match config_path(app) {
        Ok(path) => match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
            Err(_) => DesktopConfig::default(),
        },
        Err(_) => DesktopConfig::default(),
    }
}

pub fn save_config(app: &AppHandle, config: &DesktopConfig) -> Result<(), String> {
    let path = config_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create config directory: {e}"))?;
    }
    let text =
        serde_json::to_string_pretty(config).map_err(|e| format!("cannot serialize config: {e}"))?;
    std::fs::write(&path, text).map_err(|e| format!("cannot write config file: {e}"))
}

/// Validate and normalize a user-supplied hub URL.
///
/// Accepts only `http://` / `https://` origins, rejects embedded credentials,
/// and drops any path/query/fragment — the shell always opens the hub root.
pub fn normalize_hub_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("enter a hub URL".to_string());
    }
    let mut url = Url::parse(trimmed).map_err(|_| format!("not a valid URL: {trimmed}"))?;
    match url.scheme() {
        "http" | "https" => {}
        other => {
            return Err(format!(
                "hub URL must use http:// or https://, not {other}://"
            ))
        }
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("hub URL must not contain credentials".to_string());
    }
    url.set_path("/");
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

/// The hub URL the shell should use, if one is configured.
///
/// Precedence: `OVERSEEKER_HUB_URL` env > stored config > debug default (the
/// Vite dev server, unless `OVERSEEKER_DESKTOP_FORCE_SETUP` is set).
pub fn resolve_hub_url(app: &AppHandle) -> Option<Url> {
    if let Ok(env_url) = std::env::var(HUB_URL_ENV) {
        if let Ok(url) = normalize_hub_url(&env_url) {
            return Some(url);
        }
    }
    if let Some(stored) = load_config(app).hub_url {
        if let Ok(url) = normalize_hub_url(&stored) {
            return Some(url);
        }
    }
    if cfg!(debug_assertions) && std::env::var(FORCE_SETUP_ENV).is_err() {
        return Url::parse(DEV_HUB_URL).ok();
    }
    None
}
