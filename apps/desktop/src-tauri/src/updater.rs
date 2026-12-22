//! Built-in updater hooks (`tauri-plugin-updater`).
//!
//! Primary feed: `{hub}/updates/latest.json` served by the hub the shell is
//! signed into (see `apps/server/src/routes/updates.ts` and
//! `docs/desktop-shell.md`), so private/air-gapped hubs stay self-contained.
//! Fallback feed: when the hub has not published a private feed (404), the
//! updater checks GitHub Releases (`hzumbru1/overseeker`) for a signed
//! `latest.json` manifest (working for Early Alpha `v0.*` prereleases too).
//!
//! Trust: every artifact is minisign-signed at build time and verified by
//! the plugin against the public key in `tauri.conf.json` before install —
//! that signature, not the transport, is the trust anchor, which is why the
//! feed may be served over plain HTTP from a local hub
//! (`dangerousInsecureTransportProtocol` in the config) and why
//! `requireSignedVersion` is on: the signature's trusted comment must carry
//! the version the feed announces, so a tampered feed cannot pair an
//! inflated version with an older signed artifact and force a downgrade.

use std::time::Duration;

use reqwest::Client;
use serde::Serialize;
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Updater, UpdaterExt};
use url::Url;

use crate::config::{self, DEV_HUB_URL};

const GITHUB_RELEASES_API_URL: &str =
    "https://api.github.com/repos/hzumbru1/overseeker/releases?per_page=5";
const GITHUB_FEED_PREFIX: &str = "/hzumbru1/overseeker/releases/download/";
const GITHUB_TAG_PREFIX: &str = "/hzumbru1/overseeker/releases/tag/";
const GITHUB_TIMEOUT_SECS: u64 = 10;
const MAX_GITHUB_RESPONSE_BYTES: usize = 512 * 1024;

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum UpdateStatus {
    UpToDate { version: String },
    Available { version: String, notes: Option<String> },
    NotConfigured,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct GitHubReleaseInfo {
    version: String,
    feed_url: Option<Url>,
    release_url: Option<Url>,
}

#[derive(Debug, Clone)]
enum ResolvedUpdate {
    NotConfigured,
    UpToDate {
        version: String,
    },
    SignedAvailable {
        version: String,
        notes: Option<String>,
        endpoint: Url,
    },
    ManualAvailable {
        version: String,
        release_url: Url,
    },
}

/// The update-feed URL for a hub origin: `<hub>/updates/latest.json`.
pub fn feed_url_for_hub(hub: &Url) -> Url {
    let mut url = hub.clone();
    url.set_path("/updates/latest.json");
    url.set_query(None);
    url.set_fragment(None);
    url
}

/// The feed endpoint to check, if the updater is usable at all.
///
/// The configured hub wins; before setup (no hub yet) the static endpoint
/// from `tauri.conf.json` is the fallback. In a debug build pointed at the
/// Vite dev server there is no feed — the dev server is not a hub — so the
/// updater reports `NotConfigured` instead of failing on Vite's SPA fallback.
fn feed_endpoint(app: &AppHandle) -> Option<Url> {
    if let Some(hub) = config::resolve_hub_url(app) {
        if cfg!(debug_assertions)
            && Url::parse(DEV_HUB_URL).is_ok_and(|dev| hub == dev)
        {
            return None;
        }
        return Some(feed_url_for_hub(&hub));
    }
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|value| value.get("endpoints"))
        .and_then(|value| value.as_array())
        .and_then(|endpoints| endpoints.iter().find_map(|v| v.as_str()))
        .and_then(|url| Url::parse(url).ok())
}

/// True when the updater has a real signing key and a feed endpoint to check.
pub fn updater_configured(app: &AppHandle) -> bool {
    let pubkey_ok = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|value| value.get("pubkey"))
        .and_then(|value| value.as_str())
        .map(|pubkey| !pubkey.is_empty())
        .unwrap_or(false);
    pubkey_ok && feed_endpoint(app).is_some()
}

/// Build the updater for this app against one explicit feed endpoint.
fn build_updater_for_endpoint(app: &AppHandle, endpoint: Url) -> Result<Updater, String> {
    app.updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|e| format!("invalid update feed endpoint: {e}"))?
        .build()
        .map_err(|e| format!("updater unavailable: {e}"))
}

fn parse_semver_triplet(raw: &str) -> Option<(u64, u64, u64)> {
    let trimmed = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
    let core = trimmed.split(['-', '+']).next()?;
    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }
    Some((major, minor, patch))
}

fn is_newer_version(candidate: &str, current: &str) -> bool {
    match (parse_semver_triplet(candidate), parse_semver_triplet(current)) {
        (Some(cand), Some(curr)) => cand > curr,
        _ => false,
    }
}

fn validate_github_url(raw: &str, required_prefix: &str) -> Option<Url> {
    let url = Url::parse(raw.trim()).ok()?;
    if url.scheme() != "https" || url.host_str() != Some("github.com") || url.port().is_some() {
        return None;
    }
    if !url.path().starts_with(required_prefix) {
        return None;
    }
    Some(url)
}

fn parse_github_releases_payload(body: &serde_json::Value) -> Option<GitHubReleaseInfo> {
    let releases = body.as_array()?;
    for rel in releases {
        if rel.get("draft").and_then(|v| v.as_bool()) == Some(true) {
            continue;
        }
        let Some(tag) = rel
            .get("tag_name")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| parse_semver_triplet(s).is_some())
        else {
            continue;
        };
        let version = tag.strip_prefix('v').unwrap_or(tag).to_string();
        let release_url = rel
            .get("html_url")
            .and_then(|v| v.as_str())
            .and_then(|u| validate_github_url(u, GITHUB_TAG_PREFIX));
        let feed_url = rel
            .get("assets")
            .and_then(|v| v.as_array())
            .and_then(|assets| {
                assets.iter().find_map(|asset| {
                    let name = asset.get("name").and_then(|v| v.as_str())?;
                    if name != "latest.json" {
                        return None;
                    }
                    let raw_url = asset.get("browser_download_url").and_then(|v| v.as_str())?;
                    validate_github_url(raw_url, GITHUB_FEED_PREFIX)
                })
            });
        return Some(GitHubReleaseInfo {
            version,
            feed_url,
            release_url,
        });
    }
    None
}

async fn resolve_github_release_feed() -> Option<GitHubReleaseInfo> {
    let client = Client::builder()
        .timeout(Duration::from_secs(GITHUB_TIMEOUT_SECS))
        .redirect(reqwest::redirect::Policy::none())
        .user_agent(concat!("Overseeker-Desktop/", env!("CARGO_PKG_VERSION")))
        .build()
        .ok()?;
    let mut response = client
        .get(GITHUB_RELEASES_API_URL)
        .header("accept", "application/vnd.github+json")
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    if let Some(len) = response.content_length() {
        if len as usize > MAX_GITHUB_RESPONSE_BYTES {
            return None;
        }
    }
    let mut buf = Vec::new();
    while let Ok(Some(chunk)) = response.chunk().await {
        if buf.len().saturating_add(chunk.len()) > MAX_GITHUB_RESPONSE_BYTES {
            return None;
        }
        buf.extend_from_slice(&chunk);
    }
    let json: serde_json::Value = serde_json::from_slice(&buf).ok()?;
    parse_github_releases_payload(&json)
}

async fn check_endpoint(app: &AppHandle, endpoint: Url) -> Result<ResolvedUpdate, String> {
    let updater = build_updater_for_endpoint(app, endpoint.clone())?;
    match updater.check().await {
        Ok(Some(update)) => Ok(ResolvedUpdate::SignedAvailable {
            version: update.version.clone(),
            notes: update.body.clone(),
            endpoint,
        }),
        Ok(None) => Ok(ResolvedUpdate::UpToDate {
            version: app.package_info().version.to_string(),
        }),
        Err(e) => Err(format!("update check failed: {e}")),
    }
}

async fn resolve_update(app: &AppHandle) -> Result<ResolvedUpdate, String> {
    if !updater_configured(app) {
        return Ok(ResolvedUpdate::NotConfigured);
    }
    let Some(hub_endpoint) = feed_endpoint(app) else {
        return Ok(ResolvedUpdate::NotConfigured);
    };

    match check_endpoint(app, hub_endpoint).await {
        Ok(result) => Ok(result),
        Err(hub_err) if hub_err.contains("Could not fetch a valid release JSON") => {
            // Hub has not published a private feed yet — fall back to the
            // newest GitHub Release (including Early Alpha prereleases).
            let Some(gh) = resolve_github_release_feed().await else {
                return Err(hub_err);
            };
            if let Some(gh_feed_url) = gh.feed_url {
                return check_endpoint(app, gh_feed_url).await;
            }
            let current = app.package_info().version.to_string();
            if is_newer_version(&gh.version, &current) {
                if let Some(release_url) = gh.release_url {
                    return Ok(ResolvedUpdate::ManualAvailable {
                        version: gh.version,
                        release_url,
                    });
                }
            }
            Ok(ResolvedUpdate::UpToDate { version: current })
        }
        Err(hub_err) => Err(hub_err),
    }
}

/// Check for an update. Returns `NotConfigured` until a hub is configured;
/// never downloads anything on its own.
#[tauri::command]
pub async fn check_for_updates(app: AppHandle) -> Result<UpdateStatus, String> {
    match resolve_update(&app).await? {
        ResolvedUpdate::NotConfigured => Ok(UpdateStatus::NotConfigured),
        ResolvedUpdate::UpToDate { version } => Ok(UpdateStatus::UpToDate { version }),
        ResolvedUpdate::SignedAvailable { version, notes, .. } => {
            Ok(UpdateStatus::Available { version, notes })
        }
        ResolvedUpdate::ManualAvailable { version, .. } => Ok(UpdateStatus::Available {
            version,
            notes: Some("Download this release from GitHub Releases.".to_string()),
        }),
    }
}

/// Menu entry point (the menu bar's *Check for Updates…* and the tray
/// menu's): check, then tell the user what happened with a native
/// dialog. An available update is installed only after an explicit
/// OK in the confirmation dialog.
pub async fn check_for_updates_interactive(app: AppHandle) {
    match resolve_update(&app).await {
        Ok(ResolvedUpdate::NotConfigured) => {
            app.dialog()
                .message(
                    "Automatic updates are not set up yet: this hub has no update feed. \
                     Ask the person who manages the hub to publish a release — \
                     see docs/desktop-shell.md.",
                )
                .title("Overseeker — Updates")
                .show(|_| {});
        }
        Ok(ResolvedUpdate::UpToDate { version }) => {
            app.dialog()
                .message(format!("Overseeker {version} is up to date."))
                .title("Overseeker — Updates")
                .show(|_| {});
        }
        Ok(ResolvedUpdate::SignedAvailable {
            version,
            notes,
            endpoint,
        }) => {
            let mut message = format!("Overseeker {version} is available.");
            if let Some(notes) = notes {
                if !notes.trim().is_empty() {
                    message.push_str(&format!("\n\n{notes}"));
                }
            }
            message.push_str("\n\nDownload and install it now? The app will restart.");
            let handle = app.clone();
            app.dialog()
                .message(message)
                .title("Overseeker — Update available")
                .buttons(MessageDialogButtons::OkCancel)
                .show(move |confirmed| {
                    if confirmed {
                        tauri::async_runtime::spawn(async move {
                            install_update(handle, endpoint).await;
                        });
                    }
                });
        }
        Ok(ResolvedUpdate::ManualAvailable {
            version,
            release_url,
        }) => {
            let message = format!(
                "Overseeker {version} is available on GitHub Releases.\n\n\
                 Open the download page in your browser?"
            );
            let handle = app.clone();
            app.dialog()
                .message(message)
                .title("Overseeker — Update available")
                .buttons(MessageDialogButtons::OkCancel)
                .show(move |confirmed| {
                    if confirmed {
                        let _ = handle.opener().open_url(release_url.as_str(), None::<String>);
                    }
                });
        }
        Err(e) => {
            // The raw error goes to the log; the dialog gets plain words.
            eprintln!("[overseeker-desktop] update check failed: {e}");
            app.dialog()
                .message(plain_check_failure_message(&e))
                .title("Overseeker — Updates")
                .show(|_| {});
        }
    }
}

/// Plain-language explanation of a failed check, for the native dialog —
/// never the raw error (that goes to the log instead). The updater's
/// `ReleaseNotFound` ("Could not fetch a valid release JSON…") is what a
/// hub with nothing published produces: its feed route answers 404 until
/// the operator publishes a release, so that case gets its own wording.
fn plain_check_failure_message(error: &str) -> String {
    if error.contains("Could not fetch a valid release JSON") {
        "Overseeker couldn't check for updates: this hub has not published \
         an update feed yet. Once the person who manages the hub publishes \
         a release, checking here will find it."
            .to_string()
    } else {
        "Overseeker couldn't check for updates. The hub may be unreachable, \
         or the connection failed — try again later."
            .to_string()
    }
}

/// Download, verify (signature against the configured pubkey) and install an
/// available update, then restart into it. Only called after the user
/// confirms in the dialog above.
async fn install_update(app: AppHandle, endpoint: Url) {
    if !updater_configured(&app) {
        return;
    }
    let Ok(updater) = build_updater_for_endpoint(&app, endpoint) else {
        return;
    };
    let Ok(Some(update)) = updater.check().await else {
        return;
    };
    match update.download_and_install(|_, _| {}, || {}).await {
        Ok(()) => app.restart(),
        Err(e) => {
            eprintln!("[overseeker-desktop] update install failed: {e}");
            app.dialog()
                .message(format!("Update download failed: {e}"))
                .title("Overseeker — Updates")
                .show(|_| {});
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn feed_url_keeps_origin_and_replaces_path() {
        let hub = Url::parse("https://host.example.ts.net:8787/some/path?x=1#frag").unwrap();
        assert_eq!(
            feed_url_for_hub(&hub).as_str(),
            "https://host.example.ts.net:8787/updates/latest.json"
        );
    }

    #[test]
    fn check_failure_message_explains_unpublished_feed() {
        let message = plain_check_failure_message(
            "update check failed: Could not fetch a valid release JSON from the remote",
        );
        assert!(
            message.contains("has not published an update feed yet"),
            "{message}"
        );
    }

    #[test]
    fn check_failure_message_never_dumps_the_raw_error() {
        let raw = "update check failed: error sending request for url                    (http://127.0.0.1:8787/updates/latest.json)";
        let message = plain_check_failure_message(raw);
        assert!(!message.contains(raw), "{message}");
        assert!(message.contains("couldn't check for updates"), "{message}");
    }

    #[test]
    fn feed_url_works_for_plain_http_loopback_hubs() {
        let hub = Url::parse("http://127.0.0.1:8787/").unwrap();
        assert_eq!(
            feed_url_for_hub(&hub).as_str(),
            "http://127.0.0.1:8787/updates/latest.json"
        );
    }

    #[test]
    fn parses_github_release_feed_skips_drafts_and_rejects_foreign_urls() {
        let payload = serde_json::json!([
            {
                "tag_name": "v0.9.9",
                "draft": true,
                "prerelease": true,
                "html_url": "https://github.com/hzumbru1/overseeker/releases/tag/v0.9.9",
                "assets": []
            },
            {
                "tag_name": "v0.3.1",
                "draft": false,
                "prerelease": true,
                "html_url": "https://github.com/hzumbru1/overseeker/releases/tag/v0.3.1",
                "assets": [
                    {
                        "name": "latest.json",
                        "browser_download_url": "https://github.com/hzumbru1/overseeker/releases/download/v0.3.1/latest.json"
                    }
                ]
            }
        ]);
        let info = parse_github_releases_payload(&payload).expect("should parse release");
        assert_eq!(info.version, "0.3.1");
        assert_eq!(
            info.feed_url.as_ref().map(Url::as_str),
            Some("https://github.com/hzumbru1/overseeker/releases/download/v0.3.1/latest.json")
        );
        assert_eq!(
            info.release_url.as_ref().map(Url::as_str),
            Some("https://github.com/hzumbru1/overseeker/releases/tag/v0.3.1")
        );

        let spoofed = serde_json::json!([
            {
                "tag_name": "v0.3.2",
                "draft": false,
                "html_url": "https://evil.example/releases/tag/v0.3.2",
                "assets": [
                    {
                        "name": "latest.json",
                        "browser_download_url": "https://evil.example/hzumbru1/overseeker/releases/download/v0.3.2/latest.json"
                    }
                ]
            }
        ]);
        let info_spoofed = parse_github_releases_payload(&spoofed).expect("parses version");
        assert!(info_spoofed.feed_url.is_none());
        assert!(info_spoofed.release_url.is_none());

        assert!(is_newer_version("0.3.1", "0.3.0"));
        assert!(!is_newer_version("0.3.0", "0.3.0"));
        assert!(!is_newer_version("0.2.9", "0.3.0"));
    }
}
