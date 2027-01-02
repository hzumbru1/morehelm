//! Support for `morehelm-join.json` drop-in auto-pair files in the Desktop app (#161).
//!
//! Mirrors the validation rules in `scripts/install/install.sh` and
//! `scripts/install/install.ps1`:
//! - JSON object with `version: 1`, `hubUrl` (https://, loopback, or Tailscale IPv4,
//!   no embedded credentials or shell characters), and `enrollmentKey` (`mhe_...`).
//! - Never returns `enrollmentKey` to the webview or echoes it in error messages.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_dialog::DialogExt;
use url::{Host, Url};

use crate::config::{load_config, save_config};
use crate::local_agent::{assert_authorized_caller, is_loopback_hub, is_safe_tailscale_ipv4};

pub const JOIN_FILE_NAME: &str = "morehelm-join.json";
const MAX_JOIN_FILE_BYTES: u64 = 64 * 1024;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct RawJoinFile {
    version: serde_json::Value,
    hub_url: Option<String>,
    enrollment_key: Option<String>,
}

/// Validated join file contents (kept strictly inside Rust; never serialized to the webview).
#[derive(Debug, Clone)]
pub struct ValidatedJoinFile {
    pub path: PathBuf,
    pub hub_url: Url,
    #[allow(dead_code)]
    enrollment_key_len: usize,
}

/// Safe summary exposed to `setup.html` / authorized webviews (never includes the key).
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JoinFileSummary {
    pub path: String,
    pub hub_url: String,
}

pub fn is_valid_enrollment_key(raw: &str) -> bool {
    let trimmed = raw.trim();
    if trimmed.len() < 20 || trimmed.len() > 256 || !trimmed.starts_with("mhe_") {
        return false;
    }
    trimmed[4..]
        .bytes()
        .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn validate_join_hub_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().any(|c| {
            c.is_control()
                || c.is_whitespace()
                || matches!(c, '$' | '`' | '"' | '\'' | ';' | '|' | '&' | '<' | '>' | '\\')
        })
    {
        return Err("The join file has no valid hub address.".to_string());
    }
    let url = Url::parse(trimmed).map_err(|_| "The join file has no valid hub address.".to_string())?;
    if !url.username().is_empty() || url.password().is_some() {
        return Err("The join file has no valid hub address.".to_string());
    }
    let allowed = match url.scheme() {
        "https" => true,
        "http" => {
            is_loopback_hub(&url)
                || matches!(url.host(), Some(Host::Ipv4(ip)) if is_safe_tailscale_ipv4(&ip.to_string()))
        }
        _ => false,
    };
    if !allowed {
        return Err(
            "The join file hub address must use https:// (or loopback / Tailscale IPv4)."
                .to_string(),
        );
    }
    if url.host_str().is_none() {
        return Err("The join file has no valid hub address.".to_string());
    }
    Ok(url)
}

pub fn parse_and_validate_join_file(path: &Path) -> Result<ValidatedJoinFile, String> {
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("Could not read join file '{}': {e}", path.display()))?;
    if !meta.is_file() {
        return Err("The selected path is not a file.".to_string());
    }
    if meta.len() > MAX_JOIN_FILE_BYTES {
        return Err("The selected join file is too large.".to_string());
    }
    let raw = std::fs::read_to_string(path)
        .map_err(|e| format!("Could not read join file '{}': {e}", path.display()))?;
    let parsed: RawJoinFile = serde_json::from_str(&raw)
        .map_err(|_| "This file is not a valid MoreHelm join file.".to_string())?;
    if parsed.version.as_u64() != Some(1) {
        return Err("This file is not a supported MoreHelm join file (expected version 1).".to_string());
    }
    let hub_raw = parsed
        .hub_url
        .as_deref()
        .ok_or_else(|| "The join file has no valid hub address.".to_string())?;
    let hub_url = validate_join_hub_url(hub_raw)?;
    let key = parsed
        .enrollment_key
        .as_deref()
        .ok_or_else(|| "The join file has no valid enrollment key.".to_string())?;
    if !is_valid_enrollment_key(key) {
        return Err("The join file has no valid enrollment key.".to_string());
    }
    let canonical = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    Ok(ValidatedJoinFile {
        path: canonical,
        hub_url,
        enrollment_key_len: key.trim().len(),
    })
}

pub fn candidate_join_file_paths(
    app_config_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Some(dir) = app_config_dir {
        out.push(dir.join(JOIN_FILE_NAME));
    }
    if let Some(dir) = exe_dir {
        let p = dir.join(JOIN_FILE_NAME);
        if !out.contains(&p) {
            out.push(p);
        }
    }
    if let Some(home) = home_dir {
        let p = home.join(".morehelm").join(JOIN_FILE_NAME);
        if !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

pub fn discover_first_valid_join_file(
    app_config_dir: Option<&Path>,
    exe_dir: Option<&Path>,
    home_dir: Option<&Path>,
) -> Option<ValidatedJoinFile> {
    for candidate in candidate_join_file_paths(app_config_dir, exe_dir, home_dir) {
        if candidate.is_file() {
            if let Ok(valid) = parse_and_validate_join_file(&candidate) {
                return Some(valid);
            }
        }
    }
    None
}

impl ValidatedJoinFile {
    pub fn summary(&self) -> JoinFileSummary {
        JoinFileSummary {
            path: self.path.to_string_lossy().into_owned(),
            hub_url: self.hub_url.as_str().trim_end_matches('/').to_string(),
        }
    }
}

#[tauri::command]
pub fn detect_join_file(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<Option<JoinFileSummary>, String> {
    assert_authorized_caller(&app, &window)?;
    let cfg_dir = app.path().app_config_dir().ok();
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf));
    let home_dir = app.path().home_dir().ok();
    Ok(
        discover_first_valid_join_file(cfg_dir.as_deref(), exe_dir.as_deref(), home_dir.as_deref())
            .map(|f| f.summary()),
    )
}

#[tauri::command]
pub fn pick_join_file(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<Option<JoinFileSummary>, String> {
    assert_authorized_caller(&app, &window)?;
    let Some(picked) = app
        .dialog()
        .file()
        .set_title("Choose morehelm-join.json")
        .add_filter("MoreHelm join file", &["json"])
        .blocking_pick_file()
    else {
        return Ok(None);
    };
    let path = picked
        .into_path()
        .map_err(|e| format!("cannot use that file: {e}"))?;
    let valid = parse_and_validate_join_file(&path)?;
    Ok(Some(valid.summary()))
}

#[tauri::command]
pub async fn install_local_agent_from_join_file(
    app: AppHandle,
    window: WebviewWindow,
    join_file_path: String,
    sandbox_mode: String,
    sandbox_network: Option<String>,
) -> Result<bool, String> {
    assert_authorized_caller(&app, &window)?;
    let valid = parse_and_validate_join_file(Path::new(join_file_path.trim()))?;
    // Persist the join file's hub URL so the desktop shell points at the same hub.
    let mut cfg = load_config(&app);
    cfg.hub_url = Some(valid.hub_url.to_string());
    save_config(&app, &cfg)?;
    let _ = crate::local_agent::grant_hub_local_agent_capability(&app, &valid.hub_url);
    crate::installer::run_join_file_installer(
        app,
        valid.hub_url,
        valid.path,
        sandbox_mode,
        sandbox_network,
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_key() -> String {
        format!("mhe_{}", "k".repeat(43))
    }

    #[test]
    fn validates_good_join_file_and_never_exposes_key_in_summary() {
        let dir = std::env::temp_dir().join(format!("morehelm-join-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join(JOIN_FILE_NAME);
        let key = sample_key();
        let payload = serde_json::json!({
            "version": 1,
            "hubUrl": "https://hub.example.com",
            "enrollmentKey": key,
        });
        std::fs::write(&file, payload.to_string()).unwrap();

        let valid = parse_and_validate_join_file(&file).unwrap();
        assert_eq!(valid.hub_url.as_str(), "https://hub.example.com/");
        let summary = valid.summary();
        let json = serde_json::to_string(&summary).unwrap();
        assert_eq!(summary.hub_url, "https://hub.example.com");
        assert!(!json.contains("mhe_"));

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_untrusted_join_files_without_leaking_key() {
        let dir = std::env::temp_dir().join(format!("morehelm-join-bad-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let key = sample_key();

        let cases = vec![
            serde_json::json!({ "version": 2, "hubUrl": "https://hub.example.com", "enrollmentKey": key }),
            serde_json::json!({ "version": 1, "hubUrl": "http://hub.example.com", "enrollmentKey": key }),
            serde_json::json!({ "version": 1, "hubUrl": "https://a:b@hub.example.com", "enrollmentKey": key }),
            serde_json::json!({ "version": 1, "hubUrl": "https://hub.example.com/$(id)", "enrollmentKey": key }),
            serde_json::json!({ "version": 1, "hubUrl": "https://hub.example.com", "enrollmentKey": "bad" }),
        ];
        for (idx, body) in cases.iter().enumerate() {
            let p = dir.join(format!("bad-{idx}.json"));
            std::fs::write(&p, body.to_string()).unwrap();
            let err = parse_and_validate_join_file(&p).unwrap_err();
            assert!(!err.contains(&key), "error leaked enrollment key: {err}");
        }

        // Tailnet plain http is allowed (matching install.sh / install.ps1).
        let tailnet = dir.join("tailnet.json");
        std::fs::write(
            &tailnet,
            serde_json::json!({ "version": 1, "hubUrl": "http://100.64.0.1:8787", "enrollmentKey": key }).to_string(),
        )
        .unwrap();
        assert!(parse_and_validate_join_file(&tailnet).is_ok());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn discovers_join_file_in_priority_order() {
        let dir = std::env::temp_dir().join(format!("morehelm-join-disc-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let cfg = dir.join("cfg");
        let exe = dir.join("exe");
        let home = dir.join("home");
        std::fs::create_dir_all(&cfg).unwrap();
        std::fs::create_dir_all(&exe).unwrap();
        std::fs::create_dir_all(home.join(".morehelm")).unwrap();

        let key = sample_key();
        std::fs::write(
            home.join(".morehelm").join(JOIN_FILE_NAME),
            serde_json::json!({ "version": 1, "hubUrl": "https://home-hub.example.com", "enrollmentKey": key }).to_string(),
        )
        .unwrap();
        let found = discover_first_valid_join_file(Some(&cfg), Some(&exe), Some(&home)).unwrap();
        assert_eq!(found.hub_url.as_str(), "https://home-hub.example.com/");

        std::fs::write(
            cfg.join(JOIN_FILE_NAME),
            serde_json::json!({ "version": 1, "hubUrl": "https://cfg-hub.example.com", "enrollmentKey": key }).to_string(),
        )
        .unwrap();
        let found2 = discover_first_valid_join_file(Some(&cfg), Some(&exe), Some(&home)).unwrap();
        assert_eq!(found2.hub_url.as_str(), "https://cfg-hub.example.com/");

        let _ = std::fs::remove_dir_all(&dir);
    }
}
