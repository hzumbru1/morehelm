//! Native OS folder drag-and-drop, `.mcpb` bundle file associations,
//! `morehelm://` deep links, single-instance argument forwarding, and
//! cold-start event buffering for the MoreHelm desktop shell.
//!
//! Security invariants:
//! - `.mcpb` bundles must have the `.mcpb` extension, be regular files (no
//!   symlinks or directories, with Unix `(dev, ino)` verification against
//!   TOCTOU swaps), and stay within `MAX_MCPB_BYTES` (25 MiB) via bounded reads.
//! - `morehelm://` URLs are checked against a strict internal route allowlist
//!   (`chat`, `artifact`, `extensions`, `settings`, `projects`) and rebuilt from
//!   validated components — arbitrary hosts, schemes, credentials, ports,
//!   queries, fragments, and traversal segments are rejected.
//! - Native OS folder drops validate that the path is an existing local
//!   directory with no NUL, control, or bidi override characters, and ONLY
//!   notify the web UI (`morehelm:desktop-folder-drop`) so the user confirms
//!   before binding — the shell never modifies sandbox config silently.
//! - Live DOM `CustomEvent` dispatch happens ONLY when the `main` webview is on
//!   the configured hub origin AND the web bridge has signaled readiness via
//!   `take_pending_desktop_events`; otherwise events stay buffered in Rust so
//!   nothing is lost on cold start and nothing leaks to foreign origins.

use std::collections::VecDeque;
use std::fs::File;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, DragDropEvent, Manager, WebviewWindow};
use url::Url;

use crate::config::resolve_hub_url;
use crate::local_agent::assert_authorized_caller;
use crate::screenshot::encode_base64;

/// Maximum `.mcpb` bundle size accepted from OS file open events (25 MiB).
pub const MAX_MCPB_BYTES: usize = 25 * 1024 * 1024;
const MAX_PENDING_EVENTS: usize = 16;
const MAX_PENDING_BUFFER_BYTES: usize = 64 * 1024 * 1024;
const MAX_DEEP_LINK_LEN: usize = 512;
const MAX_FOLDER_PATH_LEN: usize = 4096;
const MAX_TARGETS_PER_INVOCATION: usize = 8;

/// Buffered or live desktop-to-web event delivered to the configured hub SPA.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum PendingDesktopEvent {
    #[serde(rename_all = "camelCase")]
    McpbOpen {
        filename: String,
        base64: String,
        size_bytes: usize,
    },
    #[serde(rename_all = "camelCase")]
    DeepLink { url: String },
    #[serde(rename_all = "camelCase")]
    DesktopFolderDrop { path: String },
    #[serde(rename_all = "camelCase")]
    UpdateAvailable {
        version: String,
        notes: Option<String>,
    },
}

impl PendingDesktopEvent {
    pub fn event_name(&self) -> &'static str {
        match self {
            Self::McpbOpen { .. } => "morehelm:mcpb-open",
            Self::DeepLink { .. } => "morehelm:deep-link",
            Self::DesktopFolderDrop { .. } => "morehelm:desktop-folder-drop",
            Self::UpdateAvailable { .. } => "morehelm:update-available",
        }
    }

    pub fn detail_json(&self) -> serde_json::Value {
        match self {
            Self::McpbOpen {
                filename,
                base64,
                size_bytes,
            } => serde_json::json!({
                "filename": filename,
                "base64": base64,
                "sizeBytes": size_bytes,
            }),
            Self::DeepLink { url } => serde_json::json!({ "url": url }),
            Self::DesktopFolderDrop { path } => serde_json::json!({ "path": path }),
            Self::UpdateAvailable { version, notes } => serde_json::json!({
                "version": version,
                "notes": notes,
            }),
        }
    }

    fn approx_bytes(&self) -> usize {
        match self {
            Self::McpbOpen {
                filename, base64, ..
            } => filename.len().saturating_add(base64.len()),
            Self::DeepLink { url } => url.len(),
            Self::DesktopFolderDrop { path } => path.len(),
            Self::UpdateAvailable { version, notes } => {
                version.len().saturating_add(notes.as_ref().map_or(0, String::len))
            }
        }
    }
}

/// An external OS target received via macOS `RunEvent::Opened`, single-instance
/// argv forwarding, or cold-start CLI arguments.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ExternalTarget {
    McpbFile(PathBuf),
    DeepLink(String),
    SigninCode(String),
}

#[derive(Debug, Default)]
struct EventBridgeState {
    bridge_ready: bool,
    queue: VecDeque<PendingDesktopEvent>,
    buffered_bytes: usize,
}

impl EventBridgeState {
    fn push(&mut self, event: PendingDesktopEvent) {
        let size = event.approx_bytes();
        if size > MAX_PENDING_BUFFER_BYTES {
            return;
        }
        // Replace any older UpdateAvailable event so repeated checks don't queue duplicates.
        if matches!(event, PendingDesktopEvent::UpdateAvailable { .. }) {
            let mut removed_bytes = 0usize;
            self.queue.retain(|existing| {
                if matches!(existing, PendingDesktopEvent::UpdateAvailable { .. }) {
                    removed_bytes = removed_bytes.saturating_add(existing.approx_bytes());
                    false
                } else {
                    true
                }
            });
            self.buffered_bytes = self.buffered_bytes.saturating_sub(removed_bytes);
        }

        while self.queue.len() >= MAX_PENDING_EVENTS
            || self.buffered_bytes.saturating_add(size) > MAX_PENDING_BUFFER_BYTES
        {
            let Some(evicted) = self.queue.pop_front() else {
                break;
            };
            self.buffered_bytes = self.buffered_bytes.saturating_sub(evicted.approx_bytes());
        }

        self.buffered_bytes = self.buffered_bytes.saturating_add(size);
        self.queue.push_back(event);
    }

    fn take_all(&mut self) -> Vec<PendingDesktopEvent> {
        self.bridge_ready = true;
        self.buffered_bytes = 0;
        self.queue.drain(..).collect()
    }

    fn reset(&mut self, clear_events: bool) {
        self.bridge_ready = false;
        if clear_events {
            self.queue.clear();
            self.buffered_bytes = 0;
        }
    }
}

static EVENT_BRIDGE: Mutex<EventBridgeState> = Mutex::new(EventBridgeState {
    bridge_ready: false,
    queue: VecDeque::new(),
    buffered_bytes: 0,
});

/// Reset readiness state (and optionally clear buffered events) on hub change or sign-out.
pub fn reset_bridge_state(clear_events: bool) {
    if let Ok(mut state) = EVENT_BRIDGE.lock() {
        state.reset(clear_events);
    }
}

fn is_bridge_ready() -> bool {
    EVENT_BRIDGE
        .lock()
        .map(|state| state.bridge_ready)
        .unwrap_or(false)
}

fn buffer_event(event: PendingDesktopEvent) {
    if let Ok(mut state) = EVENT_BRIDGE.lock() {
        state.push(event);
    }
}

/// Build an XSS-safe JS snippet dispatching a DOM `CustomEvent` with a JSON payload.
pub fn build_custom_event_script(
    event_name: &str,
    detail: &serde_json::Value,
) -> Result<String, String> {
    if event_name.is_empty()
        || !event_name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, ':' | '-' | '_'))
    {
        return Err("invalid custom event name".to_string());
    }
    let raw_json =
        serde_json::to_string(detail).map_err(|e| format!("cannot serialize event detail: {e}"))?;
    let mut safe_json = String::with_capacity(raw_json.len());
    for ch in raw_json.chars() {
        match ch {
            '<' => safe_json.push_str("\\u003c"),
            '>' => safe_json.push_str("\\u003e"),
            '&' => safe_json.push_str("\\u0026"),
            '\u{2028}' => safe_json.push_str("\\u2028"),
            '\u{2029}' => safe_json.push_str("\\u2029"),
            other => safe_json.push(other),
        }
    }
    Ok(format!(
        "window.dispatchEvent(new CustomEvent('{event_name}', {{ detail: {safe_json} }}));"
    ))
}

/// Dispatch a desktop event live into the `main` webview when it is ready and on
/// the configured hub origin; otherwise buffer it for `take_pending_desktop_events`.
pub fn emit_or_buffer_event(app: &AppHandle, event: PendingDesktopEvent) {
    if is_bridge_ready() {
        if let (Some(hub), Some(window)) =
            (resolve_hub_url(app), app.get_webview_window("main"))
        {
            let same_origin = window
                .url()
                .ok()
                .is_some_and(|current| current.origin() == hub.origin());
            if same_origin {
                if let Ok(script) =
                    build_custom_event_script(event.event_name(), &event.detail_json())
                {
                    if window.eval(&script).is_ok() {
                        return;
                    }
                }
            }
        }
    }
    buffer_event(event);
}

/// Flush any buffered cold-start desktop events (`.mcpb` open, `morehelm://`
/// deep link, folder drop, or pending update banner) and mark the web bridge
/// ready for live `CustomEvent` dispatch.
#[tauri::command]
pub async fn take_pending_desktop_events(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<Vec<PendingDesktopEvent>, String> {
    assert_authorized_caller(&app, &window)?;
    let events = EVENT_BRIDGE
        .lock()
        .map_err(|_| "desktop event bridge state unavailable".to_string())?
        .take_all();
    Ok(events)
}

fn contains_forbidden_path_chars(s: &str) -> bool {
    s.chars().any(|c| {
        c == '\0'
            || c.is_control()
            || matches!(
                c,
                '\u{061C}'
                    | '\u{200E}'
                    | '\u{200F}'
                    | '\u{202A}'..='\u{202E}'
                    | '\u{2066}'..='\u{2069}'
            )
    })
}

fn is_safe_route_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// Strictly validate a `morehelm://` deep link against the internal route
/// allowlist and return its normalized canonical URL.
pub fn validate_deep_link_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_DEEP_LINK_LEN {
        return Err("invalid morehelm:// URL length".to_string());
    }
    if trimmed.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err("morehelm:// URL contains control or whitespace characters".to_string());
    }
    let url = Url::parse(trimmed).map_err(|_| "malformed morehelm:// URL".to_string())?;
    if url.scheme() != "morehelm" {
        return Err(format!("disallowed URL scheme: {}", url.scheme()));
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("morehelm:// URL must not contain credentials".to_string());
    }
    if url.port().is_some() {
        return Err("morehelm:// URL must not specify a port".to_string());
    }
    if url.query().is_some() || url.fragment().is_some() {
        return Err("morehelm:// URL must not include query or fragment".to_string());
    }
    let raw_path = url.path();
    if raw_path.contains('%') || raw_path.contains('\\') || raw_path.contains("..") {
        return Err("morehelm:// URL path contains forbidden characters".to_string());
    }
    let host = url
        .host_str()
        .ok_or_else(|| "morehelm:// URL missing route host".to_string())?;

    let trimmed_path = raw_path.trim_matches('/');
    let segments: Vec<&str> = if trimmed_path.is_empty() {
        Vec::new()
    } else {
        trimmed_path.split('/').collect()
    };

    match host.to_ascii_lowercase().as_str() {
        "chat" => match segments.as_slice() {
            [] => Ok("morehelm://chat".to_string()),
            [id] if is_safe_route_id(id) => Ok(format!("morehelm://chat/{id}")),
            _ => Err("invalid morehelm://chat route".to_string()),
        },
        "artifact" => match segments.as_slice() {
            [id] if is_safe_route_id(id) => Ok(format!("morehelm://artifact/{id}")),
            _ => Err("invalid morehelm://artifact route".to_string()),
        },
        "extensions" => match segments.as_slice() {
            [] => Ok("morehelm://extensions".to_string()),
            _ => Err("morehelm://extensions does not accept subpaths".to_string()),
        },
        "settings" => match segments.as_slice() {
            [] => Ok("morehelm://settings".to_string()),
            [section] if is_safe_route_id(section) => {
                Ok(format!("morehelm://settings/{section}"))
            }
            _ => Err("invalid morehelm://settings route".to_string()),
        },
        "projects" => match segments.as_slice() {
            [] => Ok("morehelm://projects".to_string()),
            [id] if is_safe_route_id(id) => Ok(format!("morehelm://projects/{id}")),
            _ => Err("invalid morehelm://projects route".to_string()),
        },
        other => Err(format!("disallowed morehelm:// route: {other}")),
    }
}

fn is_windows_verbatim_drive_path(rest: &str) -> bool {
    let bytes = rest.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && bytes[2] == b'\\'
        && !rest.contains('/')
}

fn is_windows_absolute_path(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    raw.starts_with(r"\\?\")
        || raw.starts_with('\\')
        || raw.starts_with('/')
        || (bytes.len() >= 3
            && bytes[0].is_ascii_alphabetic()
            && bytes[1] == b':'
            && (bytes[2] == b'\\' || bytes[2] == b'/'))
}

/// Validate `.mcpb` path syntax across platforms.
///
/// On Windows, allows regular local drive paths (including spaces and Unicode)
/// and local verbatim paths (`\\?\C:\...`), while rejecting UNC network paths
/// (`\\server\share\...`, `//server/share/...`, `\\?\UNC\...`), Win32 device
/// namespace paths (`\\.\...`, `\??\...`), and non-drive verbatim paths.
pub fn validate_mcpb_path_syntax(raw: &str, is_windows: bool) -> Result<(), String> {
    if raw.is_empty() || contains_forbidden_path_chars(raw) {
        return Err(".mcpb file path contains forbidden characters".to_string());
    }
    if is_windows {
        if let Some(rest) = raw.strip_prefix(r"\\?\") {
            let lower_prefix = rest.get(..4).map(str::to_ascii_lowercase);
            if rest.eq_ignore_ascii_case("unc")
                || lower_prefix.as_deref() == Some(r"unc\")
                || lower_prefix.as_deref() == Some("unc/")
            {
                return Err("UNC network paths are not allowed for .mcpb bundles".to_string());
            }
            if !is_windows_verbatim_drive_path(rest) {
                return Err(
                    "unsupported Windows verbatim path for .mcpb bundle".to_string(),
                );
            }
            return Ok(());
        }
        if raw.starts_with(r"\\.\") || raw.starts_with(r"\??\") {
            return Err("Windows device paths are not allowed for .mcpb bundles".to_string());
        }
        if raw.starts_with(r"\\") || raw.starts_with("//") {
            return Err("UNC network paths are not allowed for .mcpb bundles".to_string());
        }
    }
    Ok(())
}

fn normalize_cli_mcpb_arg(raw: &str, is_windows: bool) -> &str {
    let trimmed = raw.trim();
    if is_windows && trimmed.len() >= 2 && trimmed.starts_with('"') && trimmed.ends_with('"') {
        &trimmed[1..trimmed.len() - 1]
    } else {
        trimmed
    }
}

fn path_has_mcpb_extension(raw: &str, is_windows: bool) -> bool {
    let sep = |c: char| if is_windows { c == '\\' || c == '/' } else { c == '/' };
    if raw.ends_with(sep) {
        return false;
    }
    let name = raw.rsplit(sep).next().unwrap_or("");
    let Some((stem, ext)) = name.rsplit_once('.') else {
        return false;
    };
    !stem.is_empty() && ext.eq_ignore_ascii_case("mcpb")
}

/// Validate and load a `.mcpb` bundle file from disk into `(filename, base64, size_bytes)`.
///
/// Rejects wrong extensions, UNC/device paths, symlinks/junctions,
/// directories/special files, empty files, and files larger than
/// `MAX_MCPB_BYTES` (25 MiB).
pub fn load_mcpb_file(path: &Path) -> Result<(String, String, usize), String> {
    let raw_str = path
        .to_str()
        .ok_or_else(|| ".mcpb file path is not valid UTF-8".to_string())?;
    validate_mcpb_path_syntax(raw_str, cfg!(windows))?;
    let ext_ok = path
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("mcpb"));
    if !ext_ok {
        return Err("file does not have the .mcpb extension".to_string());
    }

    let filename = path
        .file_name()
        .and_then(|n| n.to_str())
        .ok_or_else(|| "cannot determine .mcpb filename".to_string())?;
    if filename.is_empty()
        || filename.chars().count() > 255
        || filename.len() > 1024
        || contains_forbidden_path_chars(filename)
        || filename.contains('/')
        || filename.contains('\\')
    {
        return Err("invalid .mcpb filename".to_string());
    }

    let lmeta = std::fs::symlink_metadata(path)
        .map_err(|e| format!("cannot inspect .mcpb file: {e}"))?;
    // On Windows, `is_symlink()` + `!is_file()` rejects NTFS symlinks and
    // directory junctions without blanket-blocking Windows 10/11 OneDrive
    // Known Folder Move cloud-backed regular files (which carry
    // `FILE_ATTRIBUTE_REPARSE_POINT` even when locally hydrated).
    if lmeta.file_type().is_symlink() {
        return Err("symlinks are not allowed for .mcpb bundles".to_string());
    }
    if !lmeta.file_type().is_file() {
        return Err("path must be a regular .mcpb file".to_string());
    }
    if lmeta.len() == 0 {
        return Err(".mcpb file is empty".to_string());
    }
    if lmeta.len() > MAX_MCPB_BYTES as u64 {
        return Err(format!(
            ".mcpb file exceeds {} byte limit",
            MAX_MCPB_BYTES
        ));
    }

    let canonical = std::fs::canonicalize(path)
        .map_err(|e| format!("cannot canonicalize .mcpb file path: {e}"))?;
    let canonical_str = canonical
        .to_str()
        .ok_or_else(|| "resolved .mcpb path is not valid UTF-8".to_string())?;
    validate_mcpb_path_syntax(canonical_str, cfg!(windows))?;
    let canonical_ext_ok = canonical
        .extension()
        .and_then(|e| e.to_str())
        .is_some_and(|e| e.eq_ignore_ascii_case("mcpb"));
    if !canonical_ext_ok {
        return Err("resolved .mcpb path does not have the .mcpb extension".to_string());
    }

    let file = File::open(&canonical).map_err(|e| format!("cannot open .mcpb file: {e}"))?;
    let fmeta = file
        .metadata()
        .map_err(|e| format!("cannot stat opened .mcpb file: {e}"))?;
    if !fmeta.is_file() {
        return Err("opened .mcpb target is not a regular file".to_string());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if lmeta.dev() != fmeta.dev() || lmeta.ino() != fmeta.ino() {
            return Err(".mcpb file changed while opening".to_string());
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if lmeta.creation_time() != fmeta.creation_time()
            || lmeta.last_write_time() != fmeta.last_write_time()
            || lmeta.file_size() != fmeta.file_size()
        {
            return Err(".mcpb file changed while opening".to_string());
        }
    }

    let mut bytes = Vec::with_capacity((lmeta.len() as usize).min(MAX_MCPB_BYTES));
    file.take((MAX_MCPB_BYTES as u64) + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| format!("cannot read .mcpb file: {e}"))?;
    if bytes.is_empty() {
        return Err(".mcpb file is empty".to_string());
    }
    if bytes.len() > MAX_MCPB_BYTES {
        return Err(format!(
            ".mcpb file exceeds {} byte limit",
            MAX_MCPB_BYTES
        ));
    }

    let size_bytes = bytes.len();
    let base64 = encode_base64(&bytes);
    Ok((filename.to_string(), base64, size_bytes))
}

/// Validate a natively dropped local folder path before dispatching it to the
/// web UI for user confirmation.
pub fn validate_dropped_folder(path: &Path) -> Result<String, String> {
    let raw = path
        .to_str()
        .ok_or_else(|| "dropped folder path is not valid UTF-8".to_string())?;
    if raw.is_empty() || raw.len() > MAX_FOLDER_PATH_LEN {
        return Err("dropped folder path has invalid length".to_string());
    }
    if contains_forbidden_path_chars(raw) {
        return Err("dropped folder path contains forbidden control characters".to_string());
    }
    let meta = std::fs::metadata(path)
        .map_err(|e| format!("dropped folder is not accessible: {e}"))?;
    if !meta.is_dir() {
        return Err("dropped path is not a directory".to_string());
    }
    Ok(raw.to_string())
}

/// Classify a URL received from macOS `RunEvent::Opened` (either an
/// `morehelm://` deep link or a local `file://` `.mcpb` bundle).
pub fn classify_opened_url(url: &Url) -> Option<ExternalTarget> {
    match url.scheme() {
        "morehelm" => crate::signin::parse_signin_link(url.as_str())
            .map(ExternalTarget::SigninCode)
            .or_else(|| {
                validate_deep_link_url(url.as_str())
                    .ok()
                    .map(ExternalTarget::DeepLink)
            }),
        "file" => {
            if let Some(host) = url.host_str() {
                if !host.is_empty() && !host.eq_ignore_ascii_case("localhost") {
                    return None;
                }
            }
            let path = url.to_file_path().ok()?;
            let path_str = path.to_str()?;
            if validate_mcpb_path_syntax(path_str, cfg!(windows)).is_err() {
                return None;
            }
            let ext_ok = path
                .extension()
                .and_then(|e| e.to_str())
                .is_some_and(|e| e.eq_ignore_ascii_case("mcpb"));
            if ext_ok {
                Some(ExternalTarget::McpbFile(path))
            } else {
                None
            }
        }
        _ => None,
    }
}

/// Extract `.mcpb` file paths and `morehelm://` URLs from CLI argv
/// (skipping `argv[0]`, the executable name).
pub fn parse_cli_external_targets(argv: &[String], cwd: &str) -> Vec<ExternalTarget> {
    parse_cli_external_targets_for_platform(argv, cwd, cfg!(windows))
}

fn parse_cli_external_targets_for_platform(
    argv: &[String],
    cwd: &str,
    is_windows: bool,
) -> Vec<ExternalTarget> {
    let mut out = Vec::new();
    for raw in argv.iter().skip(1) {
        if out.len() >= MAX_TARGETS_PER_INVOCATION {
            break;
        }
        let arg = normalize_cli_mcpb_arg(raw, is_windows);
        if arg.is_empty() || arg.starts_with('-') {
            continue;
        }
        let lower = arg.to_ascii_lowercase();
        if lower.starts_with("morehelm://") {
            if let Some(code) = crate::signin::parse_signin_link(arg) {
                out.push(ExternalTarget::SigninCode(code));
            } else if let Ok(canonical) = validate_deep_link_url(arg) {
                out.push(ExternalTarget::DeepLink(canonical));
            }
            continue;
        }
        if lower.starts_with("file://") {
            if let Ok(url) = Url::parse(arg) {
                if let Some(target) = classify_opened_url(&url) {
                    out.push(target);
                }
            }
            continue;
        }
        if !path_has_mcpb_extension(arg, is_windows) {
            continue;
        }
        if validate_mcpb_path_syntax(arg, is_windows).is_err() {
            continue;
        }
        let is_abs = if is_windows {
            is_windows_absolute_path(arg)
        } else {
            Path::new(arg).is_absolute()
        };
        let resolved = if !is_abs && !cwd.is_empty() {
            let joined = Path::new(cwd).join(arg);
            if joined
                .to_str()
                .is_some_and(|s| validate_mcpb_path_syntax(s, is_windows).is_ok())
            {
                joined
            } else {
                continue;
            }
        } else {
            PathBuf::from(arg)
        };
        out.push(ExternalTarget::McpbFile(resolved));
    }
    out
}

pub(crate) fn focus_main_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn dispatch_external_targets(app: &AppHandle, targets: Vec<ExternalTarget>) {
    for target in targets {
        match target {
            ExternalTarget::SigninCode(code) => crate::signin::handle_signin_code(app, &code),
            ExternalTarget::DeepLink(url) => {
                emit_or_buffer_event(app, PendingDesktopEvent::DeepLink { url });
            }
            ExternalTarget::McpbFile(path) => {
                let handle = app.clone();
                tauri::async_runtime::spawn(async move {
                    match tokio::task::spawn_blocking(move || load_mcpb_file(&path)).await {
                        Ok(Ok((filename, base64, size_bytes))) => {
                            emit_or_buffer_event(
                                &handle,
                                PendingDesktopEvent::McpbOpen {
                                    filename,
                                    base64,
                                    size_bytes,
                                },
                            );
                        }
                        Ok(Err(e)) => {
                            eprintln!("[morehelm-desktop] rejected .mcpb file: {e}");
                        }
                        Err(e) => {
                            eprintln!("[morehelm-desktop] failed to read .mcpb file: {e}");
                        }
                    }
                });
            }
        }
    }
}

/// Handle a second instance launch forwarded by `tauri-plugin-single-instance`:
/// focus the existing main window and forward any `.mcpb` files or
/// `morehelm://` URLs from CLI argv.
pub fn handle_single_instance(app: &AppHandle, argv: &[String], cwd: &str) {
    focus_main_window(app);
    let targets = parse_cli_external_targets(argv, cwd);
    if !targets.is_empty() {
        dispatch_external_targets(app, targets);
    }
}

/// Process any `.mcpb` files or `morehelm://` URLs passed on cold-start CLI
/// launch (Windows / Linux).
pub fn handle_startup_args(app: &AppHandle) {
    let argv: Vec<String> = std::env::args().collect();
    let cwd = std::env::current_dir()
        .ok()
        .and_then(|p| p.to_str().map(str::to_string))
        .unwrap_or_default();
    let targets = parse_cli_external_targets(&argv, &cwd);
    if !targets.is_empty() {
        dispatch_external_targets(app, targets);
    }
}

/// Handle macOS `RunEvent::Opened` for `.mcpb` file associations and
/// `morehelm://` deep links.
pub fn handle_run_event(app: &AppHandle, event: &tauri::RunEvent) {
    let _ = (app, event);
    #[cfg(target_os = "macos")]
    if let tauri::RunEvent::Opened { urls } = event {
        focus_main_window(app);
        let targets: Vec<ExternalTarget> = urls
            .iter()
            .take(MAX_TARGETS_PER_INVOCATION)
            .filter_map(classify_opened_url)
            .collect();
        if !targets.is_empty() {
            dispatch_external_targets(app, targets);
        }
    }
}

/// Handle native OS drag-and-drop events on the main window. When a dropped
/// path is an existing local directory, validate it and dispatch
/// `'morehelm:desktop-folder-drop'` so the web UI can ask the user to confirm
/// binding it (never modifies sandbox silently).
pub fn handle_drag_drop_event(app: &AppHandle, event: &DragDropEvent) {
    if let DragDropEvent::Drop { paths, .. } = event {
        for path in paths {
            if let Ok(validated) = validate_dropped_folder(path) {
                emit_or_buffer_event(
                    app,
                    PendingDesktopEvent::DesktopFolderDrop { path: validated },
                );
                break;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    static TEST_SEQ: AtomicU64 = AtomicU64::new(0);

    fn unique_temp_dir(prefix: &str) -> PathBuf {
        let seq = TEST_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "morehelm-{prefix}-{}-{}",
            std::process::id(),
            seq
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    #[test]
    fn deep_link_allowlist_accepts_safe_internal_routes_and_rejects_abuse() {
        assert_eq!(
            validate_deep_link_url("morehelm://chat").unwrap(),
            "morehelm://chat"
        );
        assert_eq!(
            validate_deep_link_url("morehelm://chat/conv_123-abc").unwrap(),
            "morehelm://chat/conv_123-abc"
        );
        assert_eq!(
            validate_deep_link_url("morehelm://artifact/art-99").unwrap(),
            "morehelm://artifact/art-99"
        );
        assert_eq!(
            validate_deep_link_url("morehelm://extensions").unwrap(),
            "morehelm://extensions"
        );
        assert_eq!(
            validate_deep_link_url("morehelm://settings/desktop").unwrap(),
            "morehelm://settings/desktop"
        );
        assert_eq!(
            validate_deep_link_url("morehelm://projects/proj-1").unwrap(),
            "morehelm://projects/proj-1"
        );

        // Reject foreign hosts, foreign schemes, credentials, ports, queries, fragments, traversal.
        for bad in [
            "",
            "https://evil.example/chat/1",
            "javascript:alert(1)",
            "file:///etc/passwd",
            "morehelm://evil.example/foo",
            "morehelm://admin/reset",
            "morehelm://user:pass@chat/123",
            "morehelm://chat:8080/123",
            "morehelm://chat/123?x=1",
            "morehelm://chat/123#frag",
            "morehelm://chat/../../etc/passwd",
            "morehelm://chat/a%2fb",
            "morehelm://chat/a/b",
            "morehelm://artifact",
            "morehelm://artifact/",
            "morehelm://extensions/evil",
            "morehelm://chat/bad\nid",
        ] {
            assert!(
                validate_deep_link_url(bad).is_err(),
                "expected deep link rejection for {bad:?}"
            );
        }
    }

    #[test]
    fn load_mcpb_file_validates_extension_regular_file_symlinks_and_size() {
        let dir = unique_temp_dir("mcpb");

        // Valid .mcpb bundle
        let valid_path = dir.join("my-tool.mcpb");
        std::fs::write(&valid_path, b"PK\x03\x04hello-mcpb").unwrap();
        let (filename, b64, size) = load_mcpb_file(&valid_path).expect("valid mcpb");
        assert_eq!(filename, "my-tool.mcpb");
        assert_eq!(size, 14);
        assert_eq!(b64, encode_base64(b"PK\x03\x04hello-mcpb"));

        // Wrong extension
        let wrong_ext = dir.join("not-a-bundle.zip");
        std::fs::write(&wrong_ext, b"zip").unwrap();
        assert!(load_mcpb_file(&wrong_ext).is_err());

        // Directory masquerading as .mcpb
        let fake_dir = dir.join("dir.mcpb");
        std::fs::create_dir(&fake_dir).unwrap();
        assert!(load_mcpb_file(&fake_dir).is_err());

        // Empty .mcpb
        let empty = dir.join("empty.mcpb");
        std::fs::write(&empty, b"").unwrap();
        assert!(load_mcpb_file(&empty).is_err());

        // Oversized (> 25 MiB) .mcpb — sparse/zero-filled file
        let big = dir.join("huge.mcpb");
        let f = File::create(&big).unwrap();
        f.set_len((MAX_MCPB_BYTES as u64) + 1).unwrap();
        drop(f);
        assert!(load_mcpb_file(&big).is_err());

        // Valid .mcpb bundle with spaces and Unicode characters
        let unicode_dir = dir.join("My Extensions 日本語");
        std::fs::create_dir_all(&unicode_dir).unwrap();
        let unicode_path = unicode_dir.join("日本語 ツール (v1).mcpb");
        std::fs::write(&unicode_path, b"PK\x03\x04unicode-mcpb").unwrap();
        let (u_name, u_b64, u_size) = load_mcpb_file(&unicode_path).expect("unicode mcpb");
        assert_eq!(u_name, "日本語 ツール (v1).mcpb");
        assert_eq!(u_size, 16);
        assert_eq!(u_b64, encode_base64(b"PK\x03\x04unicode-mcpb"));

        // Symlink .mcpb must be rejected
        #[cfg(unix)]
        {
            let link = dir.join("escape.mcpb");
            std::os::unix::fs::symlink(&valid_path, &link).unwrap();
            let err = load_mcpb_file(&link).expect_err("symlink must fail");
            assert!(err.contains("symlink"), "{err}");
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn windows_mcpb_paths_allow_spaces_unicode_and_verbatim_drives_while_rejecting_unc() {
        // Local Windows drive paths with spaces, Unicode, OneDrive Known Folder paths,
        // and \\?\ verbatim prefix are accepted.
        for valid in [
            r"C:\Users\demo\My Extensions\日本語 ツール.mcpb",
            r"\\?\C:\Users\demo\My Extensions\日本語 ツール.mcpb",
            r"C:\Users\demo\OneDrive\Documents\My Bundles\tool.mcpb",
            r"\\?\D:\Bundles\café extension (2).MCPB",
        ] {
            assert!(
                validate_mcpb_path_syntax(valid, true).is_ok(),
                "expected valid Windows .mcpb path: {valid}"
            );
        }

        // UNC network paths, \\?\UNC\ paths, Win32 device paths, and non-drive verbatim paths are rejected.
        for rejected in [
            r"\\?\UNC\fileserver\share\bundle.mcpb",
            r"\\?\unc\fileserver\share\bundle.mcpb",
            r"\\fileserver\share\bundle.mcpb",
            "//fileserver/share/bundle.mcpb",
            r"\\.\C:\Users\demo\bundle.mcpb",
            r"\\.\pipe\bundle.mcpb",
            r"\??\C:\Users\demo\bundle.mcpb",
            r"\\?\Volume{12345678-1234-1234-1234-123456789abc}\bundle.mcpb",
            r"\\?\C:/Users/demo/bundle.mcpb",
        ] {
            assert!(
                validate_mcpb_path_syntax(rejected, true).is_err(),
                "expected rejected Windows .mcpb path: {rejected}"
            );
        }

        // Windows Explorer argv parsing preserves spaces/Unicode/verbatim local paths and filters UNC.
        let argv = vec![
            r"C:\Users\demo\AppData\Local\MoreHelm\morehelm-desktop.exe".to_string(),
            r"C:\Users\demo\My Extensions\日本語 ツール.mcpb".to_string(),
            r"\\?\C:\Users\demo\Long Path\café bundle.mcpb".to_string(),
            r#""C:\Users\demo\Quoted Folder\tool.mcpb""#.to_string(),
            r"\\?\UNC\evil\share\remote.mcpb".to_string(),
            r"\\evil\share\remote.mcpb".to_string(),
            r"C:\Users\demo\wrong.zip".to_string(),
            r"C:\Users\demo\.mcpb".to_string(),
        ];
        let parsed = parse_cli_external_targets_for_platform(&argv, r"C:\Users\demo", true);
        assert_eq!(
            parsed,
            vec![
                ExternalTarget::McpbFile(PathBuf::from(
                    r"C:\Users\demo\My Extensions\日本語 ツール.mcpb"
                )),
                ExternalTarget::McpbFile(PathBuf::from(
                    r"\\?\C:\Users\demo\Long Path\café bundle.mcpb"
                )),
                ExternalTarget::McpbFile(PathBuf::from(
                    r"C:\Users\demo\Quoted Folder\tool.mcpb"
                )),
            ]
        );
    }

    #[test]
    fn tauri_conf_windows_file_association_uses_valid_progid_and_installers() {
        let raw = include_str!("../tauri.conf.json");
        let conf: serde_json::Value =
            serde_json::from_str(raw).expect("tauri.conf.json must be valid JSON");

        let assocs = conf["bundle"]["fileAssociations"]
            .as_array()
            .expect("bundle.fileAssociations array");
        let mcpb = assocs
            .iter()
            .find(|entry| {
                entry["ext"]
                    .as_array()
                    .is_some_and(|exts| exts.iter().any(|e| e.as_str() == Some("mcpb")))
            })
            .expect("mcpb file association");

        // Windows Registry ProgID (used by NSIS APP_ASSOCIATE and WiX MSI) must
        // be <= 39 chars, start with an ASCII letter, and contain no whitespace.
        let prog_id = mcpb["name"].as_str().expect("file association name");
        assert!(!prog_id.is_empty() && prog_id.len() <= 39, "{prog_id}");
        assert!(prog_id.as_bytes()[0].is_ascii_alphabetic(), "{prog_id}");
        assert!(
            prog_id
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '.'),
            "Windows ProgID must not contain spaces or punctuation other than '.': {prog_id}"
        );
        assert!(
            mcpb["description"]
                .as_str()
                .is_some_and(|d| !d.trim().is_empty()),
            "Windows Explorer Type column description must be non-empty"
        );

        let targets = conf["bundle"]["targets"]
            .as_array()
            .expect("bundle.targets array");
        assert!(targets.iter().any(|t| t.as_str() == Some("nsis")));
        assert!(targets.iter().any(|t| t.as_str() == Some("msi")));
        assert_eq!(
            conf["bundle"]["windows"]["nsis"]["installMode"].as_str(),
            Some("currentUser")
        );
        let icons = conf["bundle"]["icon"]
            .as_array()
            .expect("bundle.icon array");
        assert!(icons.iter().any(|i| i.as_str() == Some("icons/icon.ico")));
    }

    #[test]
    fn validate_dropped_folder_accepts_existing_dirs_and_rejects_files_and_control_chars() {
        let dir = unique_temp_dir("drop");
        let file = dir.join("readme.txt");
        std::fs::write(&file, b"hi").unwrap();

        let ok = validate_dropped_folder(&dir).expect("existing dir should validate");
        assert_eq!(ok, dir.to_str().unwrap());

        assert!(validate_dropped_folder(&file).is_err());
        assert!(validate_dropped_folder(&dir.join("missing-subdir")).is_err());
        assert!(validate_dropped_folder(Path::new("/tmp/bad\0path")).is_err());
        assert!(validate_dropped_folder(Path::new("/tmp/bad\npath")).is_err());
        assert!(validate_dropped_folder(Path::new("/tmp/bad\u{202E}path")).is_err());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parses_cli_external_targets_and_opened_urls() {
        #[cfg(windows)]
        let (cwd, abs_arg, expected_rel, expected_abs, local_file_url, expected_file_path, non_mcpb_file_url) = (
            r"C:\Users\demo\work",
            r"C:\abs\other.MCPB",
            PathBuf::from(r"C:\Users\demo\work").join("relative/ext.mcpb"),
            PathBuf::from(r"C:\abs\other.MCPB"),
            "file:///C:/Users/demo/plugin.mcpb",
            PathBuf::from(r"C:\Users\demo\plugin.mcpb"),
            "file:///C:/Users/demo/readme.txt",
        );
        #[cfg(not(windows))]
        let (cwd, abs_arg, expected_rel, expected_abs, local_file_url, expected_file_path, non_mcpb_file_url) = (
            "/Users/demo/work",
            "/abs/other.MCPB",
            PathBuf::from("/Users/demo/work/relative/ext.mcpb"),
            PathBuf::from("/abs/other.MCPB"),
            "file:///Users/demo/plugin.mcpb",
            PathBuf::from("/Users/demo/plugin.mcpb"),
            "file:///Users/demo/readme.txt",
        );

        let argv = vec![
            "morehelm-desktop".to_string(),
            "--from-autostart".to_string(),
            "morehelm://chat/conv-7".to_string(),
            "morehelm://evil.example/pwn".to_string(),
            "relative/ext.mcpb".to_string(),
            abs_arg.to_string(),
            "ignored.txt".to_string(),
        ];
        let targets = parse_cli_external_targets(&argv, cwd);
        assert_eq!(
            targets,
            vec![
                ExternalTarget::DeepLink("morehelm://chat/conv-7".to_string()),
                ExternalTarget::McpbFile(expected_rel),
                ExternalTarget::McpbFile(expected_abs),
            ]
        );

        assert_eq!(
            classify_opened_url(&Url::parse("morehelm://extensions").unwrap()),
            Some(ExternalTarget::DeepLink(
                "morehelm://extensions".to_string()
            ))
        );
        assert_eq!(
            classify_opened_url(&Url::parse(local_file_url).unwrap()),
            Some(ExternalTarget::McpbFile(expected_file_path))
        );
        assert_eq!(
            classify_opened_url(&Url::parse("file://remote.example/share/plugin.mcpb").unwrap()),
            None
        );
        assert_eq!(
            classify_opened_url(&Url::parse(non_mcpb_file_url).unwrap()),
            None
        );
        assert_eq!(
            classify_opened_url(&Url::parse("https://example.com/foo").unwrap()),
            None
        );
    }

    #[test]
    fn custom_event_script_escapes_html_and_line_separators() {
        let detail = serde_json::json!({
            "version": "0.5.0",
            "notes": "</script><img onerror=alert(1)>&\u{2028}\u{2029}'\""
        });
        let script = build_custom_event_script("morehelm:update-available", &detail)
            .expect("script");
        assert!(script.starts_with("window.dispatchEvent(new CustomEvent('morehelm:update-available',"));
        assert!(!script.contains("</script>"));
        assert!(!script.contains('\u{2028}'));
        assert!(!script.contains('\u{2029}'));
        assert!(script.contains("\\u003c/script\\u003e"));
        assert!(build_custom_event_script("bad';alert(1)//", &detail).is_err());
    }

    #[test]
    fn event_bridge_buffers_cold_start_events_and_drains_cleanly() {
        let mut state = EventBridgeState::default();
        assert!(!state.bridge_ready);

        state.push(PendingDesktopEvent::DeepLink {
            url: "morehelm://extensions".to_string(),
        });
        state.push(PendingDesktopEvent::UpdateAvailable {
            version: "0.4.1".to_string(),
            notes: Some("old".to_string()),
        });
        // A newer UpdateAvailable replaces the previous queued one instead of duplicating.
        state.push(PendingDesktopEvent::UpdateAvailable {
            version: "0.5.0".to_string(),
            notes: Some("new".to_string()),
        });

        let drained = state.take_all();
        assert!(state.bridge_ready);
        assert_eq!(drained.len(), 2);
        assert_eq!(
            drained[0],
            PendingDesktopEvent::DeepLink {
                url: "morehelm://extensions".to_string()
            }
        );
        assert_eq!(
            drained[1],
            PendingDesktopEvent::UpdateAvailable {
                version: "0.5.0".to_string(),
                notes: Some("new".to_string()),
            }
        );
        assert!(state.take_all().is_empty());

        // Reset clears readiness and optionally drops events.
        state.push(PendingDesktopEvent::DesktopFolderDrop {
            path: "/Users/demo/project".to_string(),
        });
        state.reset(true);
        assert!(!state.bridge_ready);
        assert!(state.take_all().is_empty());
    }
}
