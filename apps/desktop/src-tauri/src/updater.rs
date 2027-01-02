//! Built-in updater hooks (`tauri-plugin-updater`).
//!
//! Primary feed: `{hub}/updates/latest.json` served by the hub the shell is
//! signed into (see `apps/server/src/routes/updates.ts` and
//! `docs/desktop-shell.md`), so private/air-gapped hubs stay self-contained.
//! Fallback feed: when the hub has not published a private feed (404), the
//! updater checks GitHub Releases (`hzumbru1/morehelm`) for a signed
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

use std::collections::HashSet;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;

use reqwest::Client;
use serde::Serialize;
use tauri::{AppHandle, WebviewWindow};
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_updater::{Updater, UpdaterExt};
use url::Url;

use crate::config::{self, DEV_HUB_URL};
use crate::deep_link::{emit_or_buffer_event, PendingDesktopEvent};
use crate::local_agent::assert_authorized_caller;

const GITHUB_STATIC_FEED_URL: &str =
    "https://github.com/hzumbru1/morehelm/releases/latest/download/latest.json";
const GITHUB_LATEST_RELEASE_PAGE_URL: &str =
    "https://github.com/hzumbru1/morehelm/releases/latest";
const GITHUB_RELEASES_API_URL: &str =
    "https://api.github.com/repos/hzumbru1/morehelm/releases?per_page=5";
const GITHUB_FEED_PREFIX: &str = "/hzumbru1/morehelm/releases/download/";
const GITHUB_TAG_PREFIX: &str = "/hzumbru1/morehelm/releases/tag/";
const GITHUB_TIMEOUT_SECS: u64 = 10;
const MAX_GITHUB_RESPONSE_BYTES: usize = 512 * 1024;

/// Wait briefly after startup before running the first silent background check.
pub const INITIAL_BACKGROUND_CHECK_DELAY_SECS: u64 = 15;
/// Periodic interval between silent background update checks (6 hours).
pub const BACKGROUND_CHECK_INTERVAL_SECS: u64 = 6 * 60 * 60;

#[derive(Debug, Clone, PartialEq, Eq)]
struct PendingSignedUpdate {
    version: String,
    notes: Option<String>,
    endpoint: Url,
}

#[derive(Debug, Default)]
struct UpdateAnnouncementTracker {
    announced_versions: HashSet<String>,
}

impl UpdateAnnouncementTracker {
    fn should_announce(&mut self, version: &str) -> bool {
        let normalized = version.trim();
        if normalized.is_empty() {
            return false;
        }
        self.announced_versions.insert(normalized.to_string())
    }

    fn clear(&mut self) {
        self.announced_versions.clear();
    }
}

static PENDING_SIGNED_UPDATE: OnceLock<Mutex<Option<PendingSignedUpdate>>> = OnceLock::new();
static ANNOUNCEMENT_TRACKER: OnceLock<Mutex<UpdateAnnouncementTracker>> = OnceLock::new();
static UPDATE_INSTALL_IN_PROGRESS: AtomicBool = AtomicBool::new(false);

fn pending_update_lock() -> &'static Mutex<Option<PendingSignedUpdate>> {
    PENDING_SIGNED_UPDATE.get_or_init(|| Mutex::new(None))
}

fn announcement_tracker_lock() -> &'static Mutex<UpdateAnnouncementTracker> {
    ANNOUNCEMENT_TRACKER.get_or_init(|| Mutex::new(UpdateAnnouncementTracker::default()))
}

struct InstallGuard;
impl Drop for InstallGuard {
    fn drop(&mut self) {
        UPDATE_INSTALL_IN_PROGRESS.store(false, Ordering::SeqCst);
    }
}

fn set_pending_signed_update(update: Option<PendingSignedUpdate>) {
    if let Ok(mut guard) = pending_update_lock().lock() {
        *guard = update;
    }
}

fn get_pending_signed_update() -> Option<PendingSignedUpdate> {
    pending_update_lock()
        .lock()
        .ok()
        .and_then(|guard| guard.clone())
}

/// Version string of a verified pending signed update discovered in this session,
/// used by the tray menu to show a non-intrusive "Restart to Update" option.
pub fn pending_update_version() -> Option<String> {
    get_pending_signed_update().map(|u| u.version)
}

fn should_announce_update(version: &str) -> bool {
    announcement_tracker_lock()
        .lock()
        .map(|mut tracker| tracker.should_announce(version))
        .unwrap_or(false)
}

/// Clear any cached pending signed update endpoint and session announcement
/// dedup state (called when switching hubs via `set_hub_url`), and refresh the
/// tray menu so stale update triggers from a previous hub are removed.
pub fn reset_pending_update_state(app: &AppHandle) {
    clear_pending_update_caches();
    crate::tray::refresh_tray_menu(app);
}

fn clear_pending_update_caches() {
    set_pending_signed_update(None);
    if let Ok(mut tracker) = announcement_tracker_lock().lock() {
        tracker.clear();
    }
}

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

#[derive(Debug, Clone, PartialEq, Eq)]
enum PreReleaseId {
    Numeric(u64),
    AlphaNumeric(String),
}

impl Ord for PreReleaseId {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        use std::cmp::Ordering;
        match (self, other) {
            (PreReleaseId::Numeric(a), PreReleaseId::Numeric(b)) => a.cmp(b),
            (PreReleaseId::AlphaNumeric(a), PreReleaseId::AlphaNumeric(b)) => a.cmp(b),
            // SemVer 2.0.0 §11.4.3: numeric identifiers always have lower precedence
            // than non-numeric identifiers.
            (PreReleaseId::Numeric(_), PreReleaseId::AlphaNumeric(_)) => Ordering::Less,
            (PreReleaseId::AlphaNumeric(_), PreReleaseId::Numeric(_)) => Ordering::Greater,
        }
    }
}

impl PartialOrd for PreReleaseId {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct SemVer {
    major: u64,
    minor: u64,
    patch: u64,
    prerelease: Vec<PreReleaseId>,
}

impl Ord for SemVer {
    fn cmp(&self, other: &Self) -> std::cmp::Ordering {
        use std::cmp::Ordering;
        match (self.major, self.minor, self.patch).cmp(&(other.major, other.minor, other.patch)) {
            Ordering::Equal => {}
            non_eq => return non_eq,
        }
        // SemVer 2.0.0 §11.3: a normal version has higher precedence than a
        // pre-release version with the same major.minor.patch.
        match (self.prerelease.is_empty(), other.prerelease.is_empty()) {
            (true, true) => Ordering::Equal,
            (true, false) => Ordering::Greater,
            (false, true) => Ordering::Less,
            (false, false) => self.prerelease.cmp(&other.prerelease),
        }
    }
}

impl PartialOrd for SemVer {
    fn partial_cmp(&self, other: &Self) -> Option<std::cmp::Ordering> {
        Some(self.cmp(other))
    }
}

fn parse_semver(raw: &str) -> Option<SemVer> {
    let trimmed = raw.trim().strip_prefix('v').unwrap_or(raw.trim());
    // Strip build metadata (`+...`) which is ignored for precedence (SemVer 2.0.0 §10),
    // while still rejecting a dangling `+` or invalid characters in build metadata.
    let without_build = match trimmed.split_once('+') {
        Some((before, build)) => {
            if build.is_empty()
                || build.split('.').any(|part| {
                    part.is_empty()
                        || !part
                            .bytes()
                            .all(|b| b.is_ascii_alphanumeric() || b == b'-')
                })
            {
                return None;
            }
            before
        }
        None => trimmed,
    };

    let (core, pre_str) = match without_build.split_once('-') {
        Some((core, pre)) => (core, Some(pre)),
        None => (without_build, None),
    };

    let mut parts = core.split('.');
    let major = parts.next()?.parse::<u64>().ok()?;
    let minor = parts.next()?.parse::<u64>().ok()?;
    let patch = parts.next()?.parse::<u64>().ok()?;
    if parts.next().is_some() {
        return None;
    }

    let mut prerelease = Vec::new();
    if let Some(pre) = pre_str {
        if pre.is_empty() {
            return None;
        }
        for ident in pre.split('.') {
            if ident.is_empty()
                || !ident
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            {
                return None;
            }
            if ident.bytes().all(|b| b.is_ascii_digit()) {
                let n = ident.parse::<u64>().ok()?;
                prerelease.push(PreReleaseId::Numeric(n));
            } else {
                prerelease.push(PreReleaseId::AlphaNumeric(ident.to_string()));
            }
        }
    }

    Some(SemVer {
        major,
        minor,
        patch,
        prerelease,
    })
}

fn is_newer_version(candidate: &str, current: &str) -> bool {
    match (parse_semver(candidate), parse_semver(current)) {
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
            .filter(|s| parse_semver(s).is_some())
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
        .user_agent(concat!("MoreHelm-Desktop/", env!("CARGO_PKG_VERSION")))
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

fn is_target_not_found_error(err: &str) -> bool {
    err.contains("not found in the response `platforms` object")
        || err.contains("were found in the response `platforms` object")
}

fn should_fallback_to_github(has_configured_hub: bool, hub_err: &str) -> bool {
    if !has_configured_hub {
        return true;
    }
    hub_err.contains("Could not fetch a valid release JSON")
        || hub_err.contains("error decoding response body")
        || hub_err.contains("expected value at line")
        || is_target_not_found_error(hub_err)
}

fn is_allowed_github_redirect_host(host: &str) -> bool {
    matches!(
        host,
        "github.com" | "objects.githubusercontent.com" | "release-assets.githubusercontent.com"
    )
}

fn parse_static_feed_version(body: &serde_json::Value) -> Option<String> {
    let raw = body.get("version").and_then(|v| v.as_str())?.trim();
    parse_semver(raw)?;
    Some(raw.strip_prefix('v').unwrap_or(raw).to_string())
}

fn resolve_manual_or_up_to_date(
    remote_version: &str,
    current: &str,
    release_url: Url,
) -> ResolvedUpdate {
    if is_newer_version(remote_version, current) {
        ResolvedUpdate::ManualAvailable {
            version: remote_version.to_string(),
            release_url,
        }
    } else {
        ResolvedUpdate::UpToDate {
            version: current.to_string(),
        }
    }
}

async fn fetch_static_feed_version(feed_url: &Url) -> Option<String> {
    let redirect_policy = reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            return attempt.error("too many redirects");
        }
        let url = attempt.url();
        if url.scheme() != "https"
            || url.port().is_some()
            || !url.host_str().is_some_and(is_allowed_github_redirect_host)
        {
            return attempt.error("disallowed redirect host");
        }
        attempt.follow()
    });
    let client = Client::builder()
        .timeout(Duration::from_secs(GITHUB_TIMEOUT_SECS))
        .redirect(redirect_policy)
        .user_agent(concat!("MoreHelm-Desktop/", env!("CARGO_PKG_VERSION")))
        .build()
        .ok()?;
    let mut response = client
        .get(feed_url.clone())
        .header("accept", "application/json")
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
    parse_static_feed_version(&json)
}

async fn resolve_github_fallback(
    app: &AppHandle,
    hub_err: String,
) -> Result<ResolvedUpdate, String> {
    let current = app.package_info().version.to_string();

    // Try GitHub's static latest-release download URL first: it does not count
    // against GitHub's 60 req/hr unauthenticated REST API quota behind shared NAT.
    if let Ok(static_feed_url) = Url::parse(GITHUB_STATIC_FEED_URL) {
        match check_endpoint(app, static_feed_url.clone()).await {
            Ok(result) => return Ok(result),
            Err(static_err) if is_target_not_found_error(&static_err) => {
                // This bundle format (e.g., Linux .deb) has no in-app updater
                // artifact in latest.json: compare the feed version directly so
                // newer releases point cleanly to GitHub Releases and up-to-date
                // installs report UpToDate without burning REST API quota.
                if let Some(remote_version) = fetch_static_feed_version(&static_feed_url).await {
                    if let Ok(release_url) = Url::parse(GITHUB_LATEST_RELEASE_PAGE_URL) {
                        return Ok(resolve_manual_or_up_to_date(
                            &remote_version,
                            &current,
                            release_url,
                        ));
                    }
                }
                if let Some(gh) = resolve_github_release_feed().await {
                    if let Some(release_url) = gh.release_url {
                        return Ok(resolve_manual_or_up_to_date(
                            &gh.version,
                            &current,
                            release_url,
                        ));
                    }
                    return Ok(ResolvedUpdate::UpToDate { version: current });
                }
                return Err(static_err);
            }
            Err(_) => {
                // Fall through to the GitHub Releases API (e.g. prerelease-only repos).
            }
        }
    }

    let Some(gh) = resolve_github_release_feed().await else {
        return Err(hub_err);
    };
    if let Some(gh_feed_url) = gh.feed_url {
        match check_endpoint(app, gh_feed_url).await {
            Ok(result) => return Ok(result),
            Err(err) if is_target_not_found_error(&err) => {
                if let Some(release_url) = gh.release_url {
                    return Ok(resolve_manual_or_up_to_date(
                        &gh.version,
                        &current,
                        release_url,
                    ));
                }
                return Ok(ResolvedUpdate::UpToDate { version: current });
            }
            Err(err) => return Err(err),
        }
    }
    if let Some(release_url) = gh.release_url {
        return Ok(resolve_manual_or_up_to_date(
            &gh.version,
            &current,
            release_url,
        ));
    }
    Ok(ResolvedUpdate::UpToDate { version: current })
}

async fn resolve_update(app: &AppHandle) -> Result<ResolvedUpdate, String> {
    if !updater_configured(app) {
        return Ok(ResolvedUpdate::NotConfigured);
    }
    let Some(hub_endpoint) = feed_endpoint(app) else {
        return Ok(ResolvedUpdate::NotConfigured);
    };
    let has_configured_hub = config::resolve_hub_url(app).is_some();

    match check_endpoint(app, hub_endpoint).await {
        Ok(result) => Ok(result),
        Err(hub_err) if should_fallback_to_github(has_configured_hub, &hub_err) => {
            resolve_github_fallback(app, hub_err).await
        }
        Err(hub_err) => Err(hub_err),
    }
}

/// Run one silent background update check: record any signed update, refresh
/// the tray menu, and emit `'morehelm:update-available'` once per version per
/// session without interrupting active work.
async fn run_background_update_check_once(app: &AppHandle) {
    match resolve_update(app).await {
        Ok(ResolvedUpdate::SignedAvailable {
            version,
            notes,
            endpoint,
        }) => {
            set_pending_signed_update(Some(PendingSignedUpdate {
                version: version.clone(),
                notes: notes.clone(),
                endpoint,
            }));
            crate::tray::refresh_tray_menu(app);
            if should_announce_update(&version) {
                emit_or_buffer_event(
                    app,
                    PendingDesktopEvent::UpdateAvailable { version, notes },
                );
            }
        }
        Ok(ResolvedUpdate::UpToDate { .. }) => {
            if pending_update_version().is_some() {
                set_pending_signed_update(None);
                crate::tray::refresh_tray_menu(app);
            }
        }
        Ok(ResolvedUpdate::NotConfigured | ResolvedUpdate::ManualAvailable { .. }) | Err(_) => {}
    }
}

/// Spawn the silent startup + periodic (6-hour) update checker.
///
/// Waits ~15 seconds after startup so launch and session restore finish cleanly,
/// then checks immediately and repeats every 6 hours using `resolve_update`.
pub fn spawn_background_update_checker(handle: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(INITIAL_BACKGROUND_CHECK_DELAY_SECS)).await;
        loop {
            run_background_update_check_once(&handle).await;
            tokio::time::sleep(Duration::from_secs(BACKGROUND_CHECK_INTERVAL_SECS)).await;
        }
    });
}

/// Check for an update. Returns `NotConfigured` until a hub is configured;
/// never downloads anything on its own.
#[tauri::command]
pub async fn check_for_updates(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<UpdateStatus, String> {
    assert_authorized_caller(&app, &window)?;
    match resolve_update(&app).await? {
        ResolvedUpdate::NotConfigured => Ok(UpdateStatus::NotConfigured),
        ResolvedUpdate::UpToDate { version } => {
            if pending_update_version().is_some() {
                set_pending_signed_update(None);
                crate::tray::refresh_tray_menu(&app);
            }
            Ok(UpdateStatus::UpToDate { version })
        }
        ResolvedUpdate::SignedAvailable {
            version,
            notes,
            endpoint,
        } => {
            set_pending_signed_update(Some(PendingSignedUpdate {
                version: version.clone(),
                notes: notes.clone(),
                endpoint,
            }));
            crate::tray::refresh_tray_menu(&app);
            Ok(UpdateStatus::Available { version, notes })
        }
        ResolvedUpdate::ManualAvailable { version, .. } => Ok(UpdateStatus::Available {
            version,
            notes: Some("Download this release from GitHub Releases.".to_string()),
        }),
    }
}

/// Download, verify (minisign signature against configured pubkey), install,
/// and restart into a pending signed desktop update on explicit user action.
#[tauri::command]
pub async fn install_desktop_update(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<(), String> {
    assert_authorized_caller(&app, &window)?;
    if UPDATE_INSTALL_IN_PROGRESS
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("an update installation is already in progress".to_string());
    }
    let _guard = InstallGuard;

    let endpoint = if let Some(pending) = get_pending_signed_update() {
        pending.endpoint
    } else {
        match resolve_update(&app).await? {
            ResolvedUpdate::SignedAvailable { endpoint, .. } => endpoint,
            ResolvedUpdate::UpToDate { version } => {
                return Err(format!("MoreHelm {version} is already up to date"));
            }
            ResolvedUpdate::NotConfigured => {
                return Err("automatic updates are not configured for this hub".to_string());
            }
            ResolvedUpdate::ManualAvailable { version, .. } => {
                return Err(format!(
                    "MoreHelm {version} must be downloaded manually from GitHub Releases"
                ));
            }
        }
    };

    install_update_checked(&app, endpoint).await
}

/// Tray trigger for the non-intrusive "Restart to Update" item.
pub async fn install_pending_update_interactive(app: AppHandle) {
    if let Some(pending) = get_pending_signed_update() {
        install_update(app, pending.endpoint).await;
    } else {
        check_for_updates_interactive(app).await;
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
                .title("MoreHelm — Updates")
                .show(|_| {});
        }
        Ok(ResolvedUpdate::UpToDate { version }) => {
            app.dialog()
                .message(format!("MoreHelm {version} is up to date."))
                .title("MoreHelm — Updates")
                .show(|_| {});
        }
        Ok(ResolvedUpdate::SignedAvailable {
            version,
            notes,
            endpoint,
        }) => {
            let mut message = format!("MoreHelm {version} is available.");
            if let Some(notes) = notes {
                if !notes.trim().is_empty() {
                    message.push_str(&format!("\n\n{notes}"));
                }
            }
            message.push_str("\n\nDownload and install it now? The app will restart.");
            let handle = app.clone();
            app.dialog()
                .message(message)
                .title("MoreHelm — Update available")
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
                "MoreHelm {version} is available on GitHub Releases.\n\n\
                 Open the download page in your browser?"
            );
            let handle = app.clone();
            app.dialog()
                .message(message)
                .title("MoreHelm — Update available")
                .buttons(MessageDialogButtons::OkCancel)
                .show(move |confirmed| {
                    if confirmed {
                        let _ = handle.opener().open_url(release_url.as_str(), None::<String>);
                    }
                });
        }
        Err(e) => {
            // The raw error goes to the log; the dialog gets plain words.
            eprintln!("[morehelm-desktop] update check failed: {e}");
            app.dialog()
                .message(plain_check_failure_message(&e))
                .title("MoreHelm — Updates")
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
        "MoreHelm couldn't check for updates: this hub has not published \
         an update feed yet. Once the person who manages the hub publishes \
         a release, checking here will find it."
            .to_string()
    } else {
        "MoreHelm couldn't check for updates. The hub may be unreachable, \
         or the connection failed — try again later."
            .to_string()
    }
}

async fn install_update_checked(app: &AppHandle, endpoint: Url) -> Result<(), String> {
    if !updater_configured(app) {
        return Err("automatic updates are not configured".to_string());
    }
    let updater = build_updater_for_endpoint(app, endpoint)?;
    let Some(update) = updater
        .check()
        .await
        .map_err(|e| format!("update verification failed: {e}"))?
    else {
        set_pending_signed_update(None);
        crate::tray::refresh_tray_menu(app);
        return Err("no newer signed update is currently available".to_string());
    };
    update
        .download_and_install(|_, _| {}, || {})
        .await
        .map_err(|e| format!("update download failed: {e}"))?;
    crate::confirm_planned_exit();
    app.restart();
}

/// Download, verify (signature against the configured pubkey) and install an
/// available update, then restart into it. Only called after explicit user action.
async fn install_update(app: AppHandle, endpoint: Url) {
    if UPDATE_INSTALL_IN_PROGRESS
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return;
    }
    let _guard = InstallGuard;
    if let Err(e) = install_update_checked(&app, endpoint).await {
        eprintln!("[morehelm-desktop] update install failed: {e}");
        app.dialog()
            .message(e)
            .title("MoreHelm — Updates")
            .show(|_| {});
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
                "html_url": "https://github.com/hzumbru1/morehelm/releases/tag/v0.9.9",
                "assets": []
            },
            {
                "tag_name": "v0.3.1",
                "draft": false,
                "prerelease": true,
                "html_url": "https://github.com/hzumbru1/morehelm/releases/tag/v0.3.1",
                "assets": [
                    {
                        "name": "latest.json",
                        "browser_download_url": "https://github.com/hzumbru1/morehelm/releases/download/v0.3.1/latest.json"
                    }
                ]
            }
        ]);
        let info = parse_github_releases_payload(&payload).expect("should parse release");
        assert_eq!(info.version, "0.3.1");
        assert_eq!(
            info.feed_url.as_ref().map(Url::as_str),
            Some("https://github.com/hzumbru1/morehelm/releases/download/v0.3.1/latest.json")
        );
        assert_eq!(
            info.release_url.as_ref().map(Url::as_str),
            Some("https://github.com/hzumbru1/morehelm/releases/tag/v0.3.1")
        );

        let spoofed = serde_json::json!([
            {
                "tag_name": "v0.3.2",
                "draft": false,
                "html_url": "https://evil.example/releases/tag/v0.3.2",
                "assets": [
                    {
                        "name": "latest.json",
                        "browser_download_url": "https://evil.example/hzumbru1/morehelm/releases/download/v0.3.2/latest.json"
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

    #[test]
    fn background_update_announcements_dedupe_per_version_per_session() {
        let mut tracker = UpdateAnnouncementTracker::default();
        assert!(!tracker.should_announce(""));
        assert!(!tracker.should_announce("   "));
        assert!(tracker.should_announce("0.5.0"));
        assert!(!tracker.should_announce("0.5.0"));
        assert!(!tracker.should_announce(" 0.5.0 "));
        // A newer release published later in the same session announces once.
        assert!(tracker.should_announce("0.5.1"));
        assert!(!tracker.should_announce("0.5.1"));
        // Clearing tracker (e.g. on hub switch) allows re-announcing from the new hub.
        tracker.clear();
        assert!(tracker.should_announce("0.5.0"));
    }

    #[test]
    fn clear_pending_update_caches_drops_stale_hub_endpoint_and_dedup() {
        let endpoint = Url::parse("https://old-hub.example.com/updates/latest.json").unwrap();
        set_pending_signed_update(Some(PendingSignedUpdate {
            version: "0.5.0".to_string(),
            notes: Some("Old hub notes".to_string()),
            endpoint,
        }));
        assert_eq!(pending_update_version().as_deref(), Some("0.5.0"));
        assert!(should_announce_update("0.5.0"));
        assert!(!should_announce_update("0.5.0"));

        clear_pending_update_caches();
        assert!(pending_update_version().is_none());
        assert!(should_announce_update("0.5.0"));
        clear_pending_update_caches();
    }

    #[test]
    fn background_check_schedule_matches_expected_cadence() {
        assert_eq!(INITIAL_BACKGROUND_CHECK_DELAY_SECS, 15);
        assert_eq!(BACKGROUND_CHECK_INTERVAL_SECS, 6 * 60 * 60);
    }

    #[test]
    fn github_fallback_handles_missing_hub_unpublished_feeds_and_target_mismatch() {
        assert!(should_fallback_to_github(
            false,
            "update check failed: error sending request for url (http://127.0.0.1:8787/updates/latest.json)"
        ));
        assert!(should_fallback_to_github(
            true,
            "update check failed: Could not fetch a valid release JSON from the remote"
        ));
        assert!(should_fallback_to_github(
            true,
            "update check failed: error decoding response body"
        ));
        assert!(should_fallback_to_github(
            true,
            "update check failed: None of the fallback platforms `[\"linux-x86_64-deb\", \"linux-x86_64\"]` were found in the response `platforms` object"
        ));
        assert!(!should_fallback_to_github(
            true,
            "update check failed: error sending request for url (https://hub.example.com/updates/latest.json)"
        ));
        assert!(is_target_not_found_error(
            "the platform `linux-x86_64-deb` was not found in the response `platforms` object"
        ));
        assert!(is_target_not_found_error(
            "None of the fallback platforms `[\"linux-x86_64-deb\", \"linux-x86_64\"]` were found in the response `platforms` object"
        ));
        assert_eq!(
            GITHUB_STATIC_FEED_URL,
            "https://github.com/hzumbru1/morehelm/releases/latest/download/latest.json"
        );
        assert_eq!(
            parse_static_feed_version(&serde_json::json!({ "version": "v0.14.0" })).as_deref(),
            Some("0.14.0")
        );
        assert_eq!(
            parse_static_feed_version(&serde_json::json!({ "version": "not-a-semver" })),
            None
        );
        assert!(is_allowed_github_redirect_host("github.com"));
        assert!(is_allowed_github_redirect_host(
            "release-assets.githubusercontent.com"
        ));
        assert!(!is_allowed_github_redirect_host("evil.example.com"));

        let release_url = Url::parse(GITHUB_LATEST_RELEASE_PAGE_URL).unwrap();
        assert!(matches!(
            resolve_manual_or_up_to_date("0.14.0", "0.13.0", release_url.clone()),
            ResolvedUpdate::ManualAvailable { ref version, .. } if version == "0.14.0"
        ));
        assert!(matches!(
            resolve_manual_or_up_to_date("0.13.0", "0.13.0", release_url),
            ResolvedUpdate::UpToDate { ref version } if version == "0.13.0"
        ));
    }

    #[test]
    fn semver_ordering_handles_prereleases_numeric_ids_and_build_metadata() {
        // Core prerelease ordering examples.
        assert!(is_newer_version("0.18.0-alpha.2", "0.18.0-alpha.1"));
        assert!(!is_newer_version("0.18.0-alpha.1", "0.18.0-alpha.2"));
        assert!(!is_newer_version("0.18.0-alpha.2", "0.18.0-alpha.2"));
        assert!(is_newer_version("0.18.0-alpha.10", "0.18.0-alpha.2"));
        assert!(is_newer_version("0.18.0", "0.18.0-rc.1"));
        assert!(!is_newer_version("0.18.0-rc.1", "0.18.0"));
        assert!(is_newer_version("v0.18.0-alpha.2", "0.18.0-alpha.1"));

        // Full SemVer 2.0.0 §11 precedence chain.
        let chain = [
            "1.0.0-alpha",
            "1.0.0-alpha.1",
            "1.0.0-alpha.beta",
            "1.0.0-beta",
            "1.0.0-beta.2",
            "1.0.0-beta.11",
            "1.0.0-rc.1",
            "1.0.0",
        ];
        for pair in chain.windows(2) {
            assert!(
                is_newer_version(pair[1], pair[0]),
                "expected {} > {}",
                pair[1],
                pair[0]
            );
            assert!(
                !is_newer_version(pair[0], pair[1]),
                "expected {} not > {}",
                pair[0],
                pair[1]
            );
        }

        // Numeric prerelease identifiers have lower precedence than alphanumeric.
        assert!(is_newer_version("1.0.0-alpha", "1.0.0-1"));
        assert!(!is_newer_version("1.0.0-1", "1.0.0-alpha"));

        // Build metadata does not affect precedence.
        assert!(!is_newer_version("0.18.0+build.2", "0.18.0+build.1"));
        assert!(!is_newer_version("0.18.0+build.1", "0.18.0+build.2"));
        assert!(is_newer_version("0.18.0-alpha.2+sha.abc", "0.18.0-alpha.1+sha.def"));

        // Malformed versions are rejected.
        for bad in [
            "",
            "0.18",
            "0.18.0-",
            "0.18.0-alpha..1",
            "0.18.0-alpha.",
            "0.18.0-alpha$1",
            "0.18.0+",
        ] {
            assert!(parse_semver(bad).is_none(), "expected invalid semver: {bad:?}");
            assert!(!is_newer_version(bad, "0.17.0"));
            assert!(!is_newer_version("0.18.0", bad));
        }
    }
}
