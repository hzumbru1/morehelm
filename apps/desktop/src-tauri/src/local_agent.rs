//! Local agent auto-bootstrap, silent Open Terminal daemon management, and
//! loopback local model-server discovery for the MoreHelm desktop shell.
//!
//! Security invariants:
//! - Bearer tokens are 256-bit OS-CSPRNG values stored strictly in the OS
//!   keychain (`keyring` crate, service `dev.morehelm.desktop`, account
//!   `local-open-terminal-token`) — never written to plaintext files on disk
//!   and never passed on the command line (always via `OPEN_TERMINAL_API_KEY`).
//! - Spawned `open-terminal` processes run completely silently with zero
//!   visible console windows (`CREATE_NO_WINDOW` `0x08000000` on Windows,
//!   detached process group + null stdio on macOS/Linux).
//! - Remote IPC access is granted strictly at runtime to the exact configured
//!   hub origin (never wildcards), and every Tauri command additionally verifies
//!   the calling window's current origin before executing.
//! - Local model-server discovery probes only a fixed 4-port loopback
//!   allowlist (`127.0.0.1`: 8888, 11434, 1234, 8000) with redirects disabled,
//!   proxies bypassed, and strict response-size & timeout caps.

use std::collections::HashSet;
use std::ffi::{OsStr, OsString};
use std::net::Ipv4Addr;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use reqwest::Client;
use serde::{Deserialize, Serialize};
use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Manager, WebviewWindow};
use url::{Host, Url};

use crate::config::resolve_hub_url;
use crate::sandbox::{
    build_sandboxed_open_terminal_command, cleanup_stale_open_terminal_container,
    detect_sandbox_capabilities, resolve_sandbox_backend, validate_existing_workspace_root,
    HostPlatform, ResolvedSandboxBackend, SandboxCapabilities, SandboxConfig, SandboxMode,
};
use crate::session::KEYCHAIN_SERVICE;

/// Default bind host for a local Open Terminal agent.
pub const DEFAULT_LOCAL_AGENT_HOST: &str = "127.0.0.1";
/// Default TCP port for a local Open Terminal agent.
pub const DEFAULT_LOCAL_AGENT_PORT: u16 = 18080;
/// OS keychain account name for the persistent local Open Terminal bearer token.
pub const LOCAL_AGENT_TOKEN_ACCOUNT: &str = "local-open-terminal-token";
/// Windows process creation flag that suppresses console windows (`CREATE_NO_WINDOW`).
#[cfg_attr(not(windows), allow(dead_code))]
pub const CREATE_NO_WINDOW: u32 = 0x0800_0000;

const TOKEN_BYTES: usize = 32;
const HEALTH_POLL_INTERVAL_MS: u64 = 250;
const HEALTH_POLL_ATTEMPTS: usize = 40; // 10s for local binary / OS-native sandbox
const CONTAINER_HEALTH_POLL_ATTEMPTS: usize = 480; // 120s for container image pull & startup
const HEALTH_REQUEST_TIMEOUT_MS: u64 = 1_500;
const MODEL_PROBE_TIMEOUT_MS: u64 = 1_500;
const MAX_PROBE_RESPONSE_BYTES: usize = 2 * 1024 * 1024;
const MAX_DETECTED_MODELS: usize = 200;
const MAX_MODEL_ID_LEN: usize = 200;
const MAX_STDERR_SNIPPET_CHARS: usize = 600;

static CAPABILITY_SEQ: AtomicU64 = AtomicU64::new(1);
static LOCAL_OPEN_TERMINAL_RUNNING: AtomicBool = AtomicBool::new(false);

struct ManagedOpenTerminal {
    child: Child,
    container_runtime: Option<PathBuf>,
}

static MANAGED_OPEN_TERMINAL: OnceLock<Mutex<Option<ManagedOpenTerminal>>> = OnceLock::new();

fn managed_open_terminal_slot() -> &'static Mutex<Option<ManagedOpenTerminal>> {
    MANAGED_OPEN_TERMINAL.get_or_init(|| Mutex::new(None))
}

fn store_managed_open_terminal(child: Child, container_runtime: Option<PathBuf>) {
    if let Ok(mut guard) = managed_open_terminal_slot().lock() {
        if let Some(mut prev) = guard.take() {
            let _ = prev.child.kill();
            let _ = prev.child.wait();
        }
        *guard = Some(ManagedOpenTerminal {
            child,
            container_runtime,
        });
    }
}

pub fn local_open_terminal_pid_path(home: &Path) -> PathBuf {
    home.join(".morehelm").join("run").join("terminal.pid")
}

pub fn local_open_terminal_stop_signal_path(home: &Path) -> PathBuf {
    home.join(".morehelm").join("run").join("terminal.stop")
}

pub fn local_open_terminal_user_stopped_path(home: &Path) -> PathBuf {
    home.join(".morehelm")
        .join("run")
        .join("terminal.user-stopped")
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OpenTerminalAutostartPlan {
    SkipAlreadyRunning,
    SkipUserStopped,
    SkipNotConfigured,
    StartInstalledService,
    SpawnManagedBinary,
}

/// Decide whether launching MoreHelm Desktop should automatically start a
/// previously paired local Open Terminal instance on this computer.
pub fn resolve_autostart_plan(
    home: &Path,
    is_running: bool,
    service_installed: bool,
    has_keychain_token: bool,
    has_binary: bool,
) -> OpenTerminalAutostartPlan {
    if is_running {
        return OpenTerminalAutostartPlan::SkipAlreadyRunning;
    }
    if local_open_terminal_user_stopped_path(home).exists() {
        return OpenTerminalAutostartPlan::SkipUserStopped;
    }
    if service_installed {
        return OpenTerminalAutostartPlan::StartInstalledService;
    }
    let has_installer_key = home.join(".morehelm").join("open-terminal.key").is_file();
    if has_keychain_token && has_binary && !has_installer_key {
        return OpenTerminalAutostartPlan::SpawnManagedBinary;
    }
    OpenTerminalAutostartPlan::SkipNotConfigured
}

fn write_local_open_terminal_user_stopped_marker() {
    if let Some(home) = current_home_dir() {
        let marker = local_open_terminal_user_stopped_path(&home);
        if let Some(parent) = marker.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&marker, b"stopped\n");
    }
}

fn clear_local_open_terminal_user_stopped_marker() {
    if let Some(home) = current_home_dir() {
        let _ = std::fs::remove_file(local_open_terminal_user_stopped_path(&home));
    }
}

pub fn is_local_open_terminal_running_cached() -> bool {
    LOCAL_OPEN_TERMINAL_RUNNING.load(Ordering::Relaxed)
}

pub fn set_local_open_terminal_running_cached(running: bool) {
    LOCAL_OPEN_TERMINAL_RUNNING.store(running, Ordering::Relaxed);
}

fn current_home_dir() -> Option<PathBuf> {
    std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from)
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ToolStatus {
    pub installed: bool,
    pub path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalAgentStatus {
    pub uv: ToolStatus,
    pub open_terminal: ToolStatus,
    pub opencode: ToolStatus,
    pub running: bool,
    pub healthy: bool,
    pub base_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tailscale_url: Option<String>,
    pub hostname: String,
    pub has_token: bool,
    pub sandbox_capabilities: SandboxCapabilities,
    /// This app can run the full installer itself (`install_local_agent`).
    pub installer: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct StartLocalAgentResult {
    pub ok: bool,
    pub base_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    pub hostname: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub tailscale_url: Option<String>,
    pub installed: bool,
    pub running: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DetectedLocalModelServer {
    pub kind: String,
    pub provider: String,
    pub label: String,
    pub port: u16,
    pub base_url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reachable_url: Option<String>,
    pub model_count: usize,
    pub models: Vec<String>,
}

/// Launch configuration for spawning `open-terminal` silently in the background.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OpenTerminalLaunchSpec {
    pub binary: PathBuf,
    pub host: String,
    pub port: u16,
    pub token: String,
    pub cors_origin: Option<String>,
    pub augmented_path: Option<OsString>,
}

/// Format the exact Tauri remote capability URL pattern for a hub origin:
/// e.g. `https://hub.example.com/*` or `http://127.0.0.1:8787/*`.
pub fn hub_remote_url_pattern(hub: &Url) -> String {
    let mut origin = format!("{}://{}", hub.scheme(), hub.host_str().unwrap_or(""));
    if let Some(port) = hub.port() {
        origin.push_str(&format!(":{port}"));
    }
    format!("{origin}/*")
}

/// Build the runtime Tauri capability granting ONLY the hub-authorized desktop
/// commands (local agent, updates, autostart, shortcuts, pending desktop events)
/// to the exact configured hub origin on the `main` window — never wildcards.
pub fn build_hub_local_agent_capability(hub: &Url) -> CapabilityBuilder {
    let seq = CAPABILITY_SEQ.fetch_add(1, Ordering::Relaxed);
    CapabilityBuilder::new(format!("hub-local-agent-{seq}"))
        .local(false)
        .remote(hub_remote_url_pattern(hub))
        .window("main")
        .permission("allow-check-local-agent-status")
        .permission("allow-start-local-agent")
        .permission("allow-install-local-agent")
        .permission("allow-detect-local-model-servers")
        .permission("allow-check-for-updates")
        .permission("allow-install-desktop-update")
        .permission("allow-get-autostart-enabled")
        .permission("allow-set-autostart-enabled")
        .permission("allow-get-desktop-shortcuts")
        .permission("allow-set-desktop-shortcuts")
        .permission("allow-reset-desktop-shortcuts")
        .permission("allow-take-pending-desktop-events")
        .permission("allow-open-popout-window")
        .permission("allow-get-offline-speech-status")
        .permission("allow-transcribe-offline-audio")
        .permission("allow-prepare-offline-speech-model")
        .permission("allow-set-active-runs-count")
        .permission("allow-list-wsl-distros")
}

/// Register a runtime Tauri capability granting ONLY the 3 local-agent
/// commands to the exact configured hub origin on the `main` window.
pub fn grant_hub_local_agent_capability(app: &AppHandle, hub: &Url) -> Result<(), String> {
    app.add_capability(build_hub_local_agent_capability(hub))
        .map_err(|e| format!("cannot grant hub local-agent capability: {e}"))
}

/// True when `window_url` is either the shell's own local asset origin
/// (`tauri://localhost` / `http(s)://tauri.localhost`) or matches the
/// currently configured hub origin. Fail-closed for every other URL (such as
/// an external OIDC IdP page).
pub fn is_authorized_origin(window_url: &Url, configured_hub: Option<&Url>) -> bool {
    if is_tauri_local_url(window_url) {
        return true;
    }
    match configured_hub {
        Some(hub) => window_url.origin() == hub.origin(),
        None => false,
    }
}

fn is_tauri_local_url(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost") && url.port().is_none(),
        "http" | "https" => url.host_str() == Some("tauri.localhost") && url.port().is_none(),
        _ => false,
    }
}

pub(crate) fn assert_authorized_caller(
    app: &AppHandle,
    window: &WebviewWindow,
) -> Result<(), String> {
    if window.label() != "main" {
        return Err("desktop bridge commands are restricted to the main window".to_string());
    }
    let current_url = window
        .url()
        .map_err(|e| format!("cannot inspect calling window origin: {e}"))?;
    let configured_hub = resolve_hub_url(app);
    if !is_authorized_origin(&current_url, configured_hub.as_ref()) {
        return Err("desktop bridge commands are not authorized for this page origin".to_string());
    }
    Ok(())
}

/// Encode raw bytes as lowercase hexadecimal.
pub fn encode_hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

/// Generate a fresh 256-bit (64-char hex) bearer token from the OS CSPRNG.
pub fn generate_bearer_token() -> Result<String, String> {
    let mut buf = [0u8; TOKEN_BYTES];
    getrandom::fill(&mut buf)
        .map_err(|e| format!("OS random generator unavailable: {e}"))?;
    Ok(encode_hex(&buf))
}

/// Validate a stored or generated bearer token before reuse.
pub fn is_valid_bearer_token(token: &str) -> bool {
    let len = token.len();
    (32..=512).contains(&len)
        && token
            .bytes()
            .all(|b| b.is_ascii_graphic())
}

fn local_token_keychain_entry() -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, LOCAL_AGENT_TOKEN_ACCOUNT)
        .map_err(|e| format!("OS keychain unavailable: {e}"))
}

fn has_stored_local_agent_token() -> bool {
    local_token_keychain_entry()
        .ok()
        .and_then(|entry| entry.get_password().ok())
        .is_some_and(|tok| is_valid_bearer_token(&tok))
}

/// Retrieve the persistent per-machine bearer token from the OS keychain, or
/// generate and persist a fresh 256-bit token if none exists. Never writes
/// plaintext tokens to disk.
fn get_or_create_local_agent_token() -> Result<String, String> {
    let entry = local_token_keychain_entry()?;
    if let Ok(existing) = entry.get_password() {
        if is_valid_bearer_token(&existing) {
            return Ok(existing);
        }
    }
    let fresh = generate_bearer_token()?;
    entry
        .set_password(&fresh)
        .map_err(|e| format!("cannot save local agent token to OS keychain: {e}"))?;
    Ok(fresh)
}

/// Collect deduplicated standard executable search directories across macOS,
/// Linux, and Windows (`PATH`, `~/.local/bin`, `~/.opencode/bin`,
/// `~/.morehelm/bin`, `/opt/homebrew/bin`, `%LOCALAPPDATA%`, etc.).
pub fn candidate_bin_dirs(
    home: Option<&Path>,
    local_app_data: Option<&Path>,
    path_env: Option<&OsStr>,
    is_windows: bool,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();

    let mut push = |dir: PathBuf| {
        if dir.as_os_str().is_empty() {
            return;
        }
        let key = if is_windows {
            dir.to_string_lossy().to_ascii_lowercase()
        } else {
            dir.to_string_lossy().into_owned()
        };
        if seen.insert(key) {
            dirs.push(dir);
        }
    };

    if let Some(raw_path) = path_env {
        let sep = if is_windows { ';' } else { ':' };
        let text = raw_path.to_string_lossy();
        for segment in text.split(sep) {
            let trimmed = segment.trim().trim_matches('"');
            if !trimmed.is_empty() {
                push(PathBuf::from(trimmed));
            }
        }
    }

    if let Some(home_dir) = home {
        push(home_dir.join(".morehelm").join("bin"));
        // Where install.sh and install.ps1 put their own OpenCode.
        let own = home_dir.join(".morehelm").join("opencode");
        push(if is_windows {
            own.join("node_modules").join("@opencode").join("cli").join("bin")
        } else {
            own.join("bin")
        });
        push(home_dir.join(".local").join("bin"));
        push(home_dir.join(".opencode").join("bin"));
        push(home_dir.join(".cargo").join("bin"));
    }

    if is_windows {
        if let Some(lad) = local_app_data {
            push(lad.join("Programs").join("uv"));
            push(lad.join("uv").join("bin"));
            push(lad.join("opencode").join("bin"));
            push(lad.join("Microsoft").join("WinGet").join("Links"));
        }
    } else {
        push(PathBuf::from("/opt/homebrew/bin"));
        push(PathBuf::from("/usr/local/bin"));
        push(PathBuf::from("/Applications/Docker.app/Contents/Resources/bin"));
        push(PathBuf::from("/usr/bin"));
        push(PathBuf::from("/bin"));
    }

    dirs
}

fn current_candidate_bin_dirs() -> Vec<PathBuf> {
    let home = std::env::var_os("HOME")
        .or_else(|| std::env::var_os("USERPROFILE"))
        .map(PathBuf::from);
    let local_app_data = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
    let path_env = std::env::var_os("PATH");
    candidate_bin_dirs(
        home.as_deref(),
        local_app_data.as_deref(),
        path_env.as_deref(),
        cfg!(windows),
    )
}

/// Locate an executable tool in the given candidate directories.
pub fn find_tool_in_dirs(tool: &str, dirs: &[PathBuf], is_windows: bool) -> Option<PathBuf> {
    let names: Vec<String> = if is_windows {
        vec![
            format!("{tool}.exe"),
            format!("{tool}.cmd"),
            format!("{tool}.bat"),
            tool.to_string(),
        ]
    } else {
        vec![tool.to_string()]
    };

    for dir in dirs {
        for name in &names {
            let candidate = dir.join(name);
            if is_executable_file(&candidate, is_windows) {
                return Some(candidate);
            }
        }
    }
    None
}

fn is_executable_file(path: &Path, is_windows: bool) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    if is_windows {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

fn tool_status(tool: &str, dirs: &[PathBuf]) -> ToolStatus {
    match find_tool_in_dirs(tool, dirs, cfg!(windows)) {
        Some(path) => ToolStatus {
            installed: true,
            path: Some(path.to_string_lossy().into_owned()),
        },
        None => ToolStatus {
            installed: false,
            path: None,
        },
    }
}

/// Join candidate directories into a platform `PATH` string so child processes
/// launched from GUI bundles inherit user tool paths (`~/.local/bin`, etc.).
pub fn build_augmented_path(dirs: &[PathBuf]) -> Option<OsString> {
    std::env::join_paths(dirs.iter()).ok()
}

/// Build a silent, detached `open-terminal` launch command.
///
/// - Never passes the bearer token on the command line (always via
///   `OPEN_TERMINAL_API_KEY` env var).
/// - Suppresses console windows on Windows (`CREATE_NO_WINDOW`) and detaches
///   into a fresh process group on Unix with null stdio.
pub fn build_open_terminal_command(spec: &OpenTerminalLaunchSpec) -> Command {
    let mut cmd = Command::new(&spec.binary);
    cmd.args([
        "run",
        "--host",
        &spec.host,
        "--port",
        &spec.port.to_string(),
    ]);
    cmd.env("OPEN_TERMINAL_API_KEY", &spec.token);
    cmd.env("OPEN_TERMINAL_HOST", &spec.host);
    cmd.env("OPEN_TERMINAL_PORT", spec.port.to_string());
    if let Some(origin) = &spec.cors_origin {
        cmd.env("OPEN_TERMINAL_CORS_ALLOWED_ORIGINS", origin);
    }
    if let Some(path) = &spec.augmented_path {
        cmd.env("PATH", path);
    }
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::null());
    cmd.stderr(Stdio::null());

    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        cmd.process_group(0);
    }

    cmd
}

/// True when `ip` is a usable Tailscale CGNAT IPv4 address (`100.64.0.0/10`),
/// excluding Tailscale MagicDNS (`100.100.100.100`) and cloud IMDS
/// (`100.100.100.200`).
pub fn is_safe_tailscale_ipv4(raw: &str) -> bool {
    let Ok(ip) = raw.trim().parse::<Ipv4Addr>() else {
        return false;
    };
    let octets = ip.octets();
    let in_cgnat = octets[0] == 100 && (64..=127).contains(&octets[1]);
    let is_reserved = ip == Ipv4Addr::new(100, 100, 100, 100)
        || ip == Ipv4Addr::new(100, 100, 100, 200);
    in_cgnat && !is_reserved
}

/// True when the URL points to this machine's loopback interface.
pub fn is_loopback_hub(hub: &Url) -> bool {
    match hub.host() {
        Some(Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(Host::Ipv4(ip)) => ip.is_loopback(),
        Some(Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

/// Choose the bind host and advertised base URL for the local Open Terminal.
///
/// - Never binds `0.0.0.0`.
/// - When talking to a loopback hub (or when no Tailscale IP is available),
///   binds `127.0.0.1:18080`.
/// - When talking to a remote hub and a safe Tailscale IPv4 is present, binds
///   strictly to the WireGuard Tailscale interface (`<tailscale-ip>:18080`) so
///   the remote hub can reach this computer without exposing LAN/Wi-Fi.
pub fn select_bind_host(
    hub_url: Option<&Url>,
    tailscale_ipv4: Option<&str>,
    port: u16,
) -> (String, String, Option<String>) {
    let safe_ts = tailscale_ipv4
        .map(str::trim)
        .filter(|ip| is_safe_tailscale_ipv4(ip));
    let tailscale_url = safe_ts.map(|ip| format!("http://{ip}:{port}"));
    let remote_hub = hub_url.is_some_and(|hub| !is_loopback_hub(hub));

    if remote_hub {
        if let Some(ip) = safe_ts {
            return (
                ip.to_string(),
                format!("http://{ip}:{port}"),
                tailscale_url,
            );
        }
    }

    (
        DEFAULT_LOCAL_AGENT_HOST.to_string(),
        format!("http://{DEFAULT_LOCAL_AGENT_HOST}:{port}"),
        tailscale_url,
    )
}

/// Candidate `tailscale.exe` locations on Windows (x64, ARM64, WOW64, Store/per-user).
pub fn windows_tailscale_candidates(
    program_files: Option<&Path>,
    program_w6432: Option<&Path>,
    program_files_x86: Option<&Path>,
    local_app_data: Option<&Path>,
) -> Vec<PathBuf> {
    let mut out = vec![PathBuf::from("tailscale.exe")];
    let mut seen = HashSet::new();
    seen.insert("tailscale.exe".to_string());
    let mut push_dir = |dir: Option<&Path>| {
        if let Some(d) = dir {
            let trimmed = d.to_string_lossy().trim().trim_end_matches(['\\', '/']).to_string();
            if trimmed.is_empty() {
                return;
            }
            let full = format!(r"{trimmed}\Tailscale\tailscale.exe");
            let key = full.to_ascii_lowercase();
            if seen.insert(key) {
                out.push(PathBuf::from(full));
            }
        }
    };
    push_dir(program_files);
    push_dir(program_w6432);
    push_dir(program_files_x86);
    push_dir(local_app_data);
    out
}

/// Best-effort read-only detection of this machine's Tailscale IPv4 via the
/// local `tailscale` CLI (silently returns `None` when not installed/logged in).
fn detect_tailscale_ipv4() -> Option<String> {
    let candidates: Vec<PathBuf> = if cfg!(target_os = "macos") {
        vec![
            PathBuf::from("tailscale"),
            PathBuf::from("/Applications/Tailscale.app/Contents/MacOS/Tailscale"),
        ]
    } else if cfg!(windows) {
        let pf = std::env::var_os("ProgramFiles").map(PathBuf::from);
        let pw64 = std::env::var_os("ProgramW6432").map(PathBuf::from);
        let pfx86 = std::env::var_os("ProgramFiles(x86)").map(PathBuf::from);
        let lad = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
        windows_tailscale_candidates(
            pf.as_deref(),
            pw64.as_deref(),
            pfx86.as_deref(),
            lad.as_deref(),
        )
    } else {
        vec![
            PathBuf::from("tailscale"),
            PathBuf::from("/usr/bin/tailscale"),
            PathBuf::from("/usr/local/bin/tailscale"),
        ]
    };

    for bin in candidates {
        let mut cmd = Command::new(&bin);
        cmd.args(["ip", "-4"]);
        cmd.stdin(Stdio::null());
        cmd.stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        if let Ok(output) = cmd.output() {
            if output.status.success() {
                if let Some(line) = String::from_utf8_lossy(&output.stdout).lines().next() {
                    let candidate = line.trim();
                    if is_safe_tailscale_ipv4(candidate) {
                        return Some(candidate.to_string());
                    }
                }
            }
        }
    }
    None
}

/// Sanitize a host name into a short, readable device display name.
pub fn sanitize_hostname(raw: &str) -> String {
    let cleaned: String = raw
        .trim()
        .chars()
        .filter(|c| !c.is_control())
        .collect();
    let short = cleaned
        .split('.')
        .next()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or(cleaned.trim());
    let truncated: String = short.chars().take(80).collect();
    if truncated.is_empty() {
        "This computer".to_string()
    } else {
        truncated
    }
}

fn detect_hostname() -> String {
    if let Ok(val) = std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")) {
        let cleaned = sanitize_hostname(&val);
        if cleaned != "This computer" {
            return cleaned;
        }
    }
    let mut cmd = Command::new("hostname");
    cmd.stdin(Stdio::null());
    cmd.stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }
    if let Ok(output) = cmd.output() {
        if output.status.success() {
            return sanitize_hostname(&String::from_utf8_lossy(&output.stdout));
        }
    }
    "This computer".to_string()
}

fn loopback_client(timeout_ms: u64) -> Result<Client, String> {
    Client::builder()
        .timeout(Duration::from_millis(timeout_ms))
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy()
        .user_agent(concat!("MoreHelm-Desktop/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("cannot build local probe HTTP client: {e}"))
}

async fn check_health_url(client: &Client, base_url: &str) -> bool {
    let url = format!("{}/health", base_url.trim_end_matches('/'));
    match client.get(&url).send().await {
        Ok(res) => res.status().is_success(),
        Err(_) => false,
    }
}

/// Outcome of verifying a bearer token against Open Terminal's authenticated
/// `GET /agents` endpoint.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum OpenTerminalAuthCheck {
    Authenticated,
    Unauthorized,
    UnexpectedStatus(u16),
    Unreachable,
}

/// Verify that `base_url` is an Open Terminal instance accepting `token`
/// (prevents silently registering a mismatched keychain token against an
/// already-running CLI-managed Open Terminal or an unrelated service answering
/// 200 on `/health`).
async fn verify_open_terminal_auth(
    client: &Client,
    base_url: &str,
    token: &str,
) -> OpenTerminalAuthCheck {
    let url = format!("{}/agents", base_url.trim_end_matches('/'));
    match client
        .get(&url)
        .header("authorization", format!("Bearer {token}"))
        .send()
        .await
    {
        Ok(res) => {
            let status = res.status();
            if status.is_success() {
                OpenTerminalAuthCheck::Authenticated
            } else if status == reqwest::StatusCode::UNAUTHORIZED
                || status == reqwest::StatusCode::FORBIDDEN
            {
                OpenTerminalAuthCheck::Unauthorized
            } else {
                OpenTerminalAuthCheck::UnexpectedStatus(status.as_u16())
            }
        }
        Err(_) => OpenTerminalAuthCheck::Unreachable,
    }
}

/// Inspect a server that already answered 2xx on `/health` and turn the
/// authenticated `/agents` check into a `StartLocalAgentResult` when usable
/// or into a clear, fail-closed error when another key/service owns the port.
async fn check_already_running_agent(
    client: &Client,
    base_url: &str,
    token: &str,
    hostname: &str,
    tailscale_url: Option<String>,
) -> Option<StartLocalAgentResult> {
    if !check_health_url(client, base_url).await {
        return None;
    }
    match verify_open_terminal_auth(client, base_url, token).await {
        OpenTerminalAuthCheck::Authenticated => Some(StartLocalAgentResult {
            ok: true,
            base_url: base_url.to_string(),
            token: Some(token.to_string()),
            hostname: hostname.to_string(),
            tailscale_url,
            installed: true,
            running: true,
            error: None,
        }),
        OpenTerminalAuthCheck::Unauthorized => Some(StartLocalAgentResult {
            ok: false,
            base_url: base_url.to_string(),
            token: None,
            hostname: hostname.to_string(),
            tailscale_url,
            installed: true,
            running: true,
            error: Some(format!(
                "An Open Terminal service is already running at {base_url} with a different token. Stop that service or pair this computer using the 1-command installer or manual token."
            )),
        }),
        OpenTerminalAuthCheck::UnexpectedStatus(code) => Some(StartLocalAgentResult {
            ok: false,
            base_url: base_url.to_string(),
            token: None,
            hostname: hostname.to_string(),
            tailscale_url,
            installed: true,
            running: false,
            error: Some(format!(
                "Another service is already listening at {base_url} (HTTP {code} on /agents). Free port {DEFAULT_LOCAL_AGENT_PORT} and try again."
            )),
        }),
        OpenTerminalAuthCheck::Unreachable => Some(StartLocalAgentResult {
            ok: false,
            base_url: base_url.to_string(),
            token: None,
            hostname: hostname.to_string(),
            tailscale_url,
            installed: true,
            running: false,
            error: Some(format!(
                "Could not verify Open Terminal authentication at {base_url}."
            )),
        }),
    }
}

/// Read a JSON HTTP response body up to `MAX_PROBE_RESPONSE_BYTES` bytes.
async fn read_bounded_json(mut response: reqwest::Response) -> Option<serde_json::Value> {
    if !response.status().is_success() {
        return None;
    }
    if let Some(len) = response.content_length() {
        if len as usize > MAX_PROBE_RESPONSE_BYTES {
            return None;
        }
    }
    let mut buf = Vec::new();
    while let Ok(Some(chunk)) = response.chunk().await {
        if buf.len().saturating_add(chunk.len()) > MAX_PROBE_RESPONSE_BYTES {
            return None;
        }
        buf.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&buf).ok()
}

/// Strip Unicode bidi controls and reject ASCII control characters from a
/// model ID reported by a local server.
pub fn sanitize_model_id(raw: &str) -> Option<String> {
    let cleaned: String = raw
        .chars()
        .filter(|&c| {
            !matches!(
                c,
                '\u{061C}'
                    | '\u{200E}'
                    | '\u{200F}'
                    | '\u{202A}'..='\u{202E}'
                    | '\u{2066}'..='\u{2069}'
            )
        })
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty()
        || trimmed.len() > MAX_MODEL_ID_LEN
        || trimmed.bytes().any(|b| b < 0x20 || b == 0x7f)
    {
        return None;
    }
    Some(trimmed.to_string())
}

fn push_unique_model(out: &mut Vec<String>, seen: &mut HashSet<String>, raw: &str) {
    if out.len() >= MAX_DETECTED_MODELS {
        return;
    }
    if let Some(id) = sanitize_model_id(raw) {
        if seen.insert(id.clone()) {
            out.push(id);
        }
    }
}

/// Parse model IDs from an Ollama `/api/tags` JSON body.
pub fn parse_ollama_tags(body: &serde_json::Value) -> Option<Vec<String>> {
    let models = body.get("models")?.as_array()?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in models {
        if let Some(name) = item
            .get("name")
            .or_else(|| item.get("model"))
            .and_then(|v| v.as_str())
        {
            push_unique_model(&mut out, &mut seen, name);
        }
    }
    Some(out)
}

/// Parse model IDs from an OpenAI-compatible `/v1/models` JSON body.
pub fn parse_openai_models(
    body: &serde_json::Value,
    require_owned_by: Option<&str>,
) -> Option<Vec<String>> {
    let data = body.get("data")?.as_array()?;
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in data {
        if let Some(expected_owner) = require_owned_by {
            if let Some(owner) = item.get("owned_by").and_then(|v| v.as_str()) {
                if !owner.eq_ignore_ascii_case(expected_owner) {
                    continue;
                }
            }
        }
        if let Some(id) = item.get("id").and_then(|v| v.as_str()) {
            push_unique_model(&mut out, &mut seen, id);
        }
    }
    Some(out)
}

/// Parse model IDs from an LM Studio `/api/v1/models` (or `/v1/models`) body.
pub fn parse_lmstudio_models(body: &serde_json::Value) -> Option<Vec<String>> {
    if let Some(models) = body.get("models").and_then(|v| v.as_array()) {
        let mut out = Vec::new();
        let mut seen = HashSet::new();
        for item in models {
            if let Some(id) = item
                .get("key")
                .or_else(|| item.get("id"))
                .and_then(|v| v.as_str())
            {
                push_unique_model(&mut out, &mut seen, id);
            }
        }
        return Some(out);
    }
    parse_openai_models(body, None)
}

async fn probe_unsloth(
    client: &Client,
    base_url: &str,
    port: u16,
    tailscale_ip: Option<&str>,
) -> Option<DetectedLocalModelServer> {
    let models_url = format!("{base_url}/v1/models");
    let mut models: Option<Vec<String>> = None;
    if let Ok(resp) = client.get(&models_url).send().await {
        if let Some(json) = read_bounded_json(resp).await {
            models = parse_openai_models(&json, None);
        }
    }
    // Also check Unsloth Studio's `/api/capabilities` marker if `/v1/models`
    // answered empty or wasn't present yet (e.g. server running with no model loaded).
    if models.is_none() {
        let cap_url = format!("{base_url}/api/capabilities");
        let resp = client.get(&cap_url).send().await.ok()?;
        let json = read_bounded_json(resp).await?;
        if !json.is_object() {
            return None;
        }
        models = Some(Vec::new());
    }
    let models = models?;
    Some(DetectedLocalModelServer {
        kind: "unsloth".to_string(),
        provider: "unsloth".to_string(),
        label: "Unsloth Studio".to_string(),
        port,
        base_url: base_url.to_string(),
        reachable_url: tailscale_ip.map(|ip| format!("http://{ip}:{port}")),
        model_count: models.len(),
        models,
    })
}

async fn probe_ollama(
    client: &Client,
    base_url: &str,
    port: u16,
    tailscale_ip: Option<&str>,
) -> Option<DetectedLocalModelServer> {
    let resp = client.get(format!("{base_url}/api/tags")).send().await.ok()?;
    let json = read_bounded_json(resp).await?;
    let models = parse_ollama_tags(&json)?;
    Some(DetectedLocalModelServer {
        kind: "ollama".to_string(),
        provider: "ollama".to_string(),
        label: "Ollama".to_string(),
        port,
        base_url: base_url.to_string(),
        reachable_url: tailscale_ip.map(|ip| format!("http://{ip}:{port}")),
        model_count: models.len(),
        models,
    })
}

async fn probe_lmstudio(
    client: &Client,
    base_url: &str,
    port: u16,
    tailscale_ip: Option<&str>,
) -> Option<DetectedLocalModelServer> {
    let mut models: Option<Vec<String>> = None;
    if let Ok(resp) = client.get(format!("{base_url}/api/v1/models")).send().await {
        if let Some(json) = read_bounded_json(resp).await {
            models = parse_lmstudio_models(&json);
        }
    }
    if models.is_none() {
        let resp = client.get(format!("{base_url}/v1/models")).send().await.ok()?;
        let json = read_bounded_json(resp).await?;
        models = parse_openai_models(&json, None);
    }
    let models = models?;
    Some(DetectedLocalModelServer {
        kind: "lmstudio".to_string(),
        provider: "lmstudio".to_string(),
        label: "LM Studio".to_string(),
        port,
        base_url: base_url.to_string(),
        reachable_url: tailscale_ip.map(|ip| format!("http://{ip}:{port}")),
        model_count: models.len(),
        models,
    })
}

async fn probe_vllm(
    client: &Client,
    base_url: &str,
    port: u16,
    tailscale_ip: Option<&str>,
) -> Option<DetectedLocalModelServer> {
    let health = client.get(format!("{base_url}/health")).send().await.ok()?;
    if !health.status().is_success() {
        return None;
    }
    let resp = client.get(format!("{base_url}/v1/models")).send().await.ok()?;
    let json = read_bounded_json(resp).await?;
    let models = parse_openai_models(&json, Some("vllm"))?;
    Some(DetectedLocalModelServer {
        kind: "vllm".to_string(),
        provider: "vllm".to_string(),
        label: "vLLM".to_string(),
        port,
        base_url: base_url.to_string(),
        reachable_url: tailscale_ip.map(|ip| format!("http://{ip}:{port}")),
        model_count: models.len(),
        models,
    })
}

/// True on platforms where `installer::install_local_agent` can run the node
/// installer directly from the desktop app (Windows and macOS).
pub fn supports_local_agent_installer() -> bool {
    cfg!(any(windows, target_os = "macos"))
}

/// Check installed/running status of `uv`, `open-terminal`, and `opencode`
/// across standard PATHs and whether local Open Terminal is healthy on
/// `127.0.0.1:18080` (or the selected Tailscale bind address).
#[tauri::command]
pub async fn check_local_agent_status(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<LocalAgentStatus, String> {
    assert_authorized_caller(&app, &window)?;
    let hub = resolve_hub_url(&app);
    let (uv, open_terminal, opencode, sandbox_capabilities, tailscale_ipv4, hostname, has_token) =
        tokio::task::spawn_blocking(move || {
            let dirs = current_candidate_bin_dirs();
            (
                tool_status("uv", &dirs),
                tool_status("open-terminal", &dirs),
                tool_status("opencode", &dirs),
                detect_sandbox_capabilities(&dirs),
                detect_tailscale_ipv4(),
                detect_hostname(),
                has_stored_local_agent_token(),
            )
        })
        .await
        .map_err(|e| format!("failed to inspect local agent tools: {e}"))?;

    let (_, base_url, tailscale_url) = select_bind_host(
        hub.as_ref(),
        tailscale_ipv4.as_deref(),
        DEFAULT_LOCAL_AGENT_PORT,
    );

    let client = loopback_client(HEALTH_REQUEST_TIMEOUT_MS)?;
    // Probe `base_url` directly so `healthy`/`running` accurately reflects the
    // address that will be registered (never reporting healthy for an
    // unreachable Tailscale URL just because loopback is listening).
    let healthy = check_health_url(&client, &base_url).await;
    if LOCAL_OPEN_TERMINAL_RUNNING.swap(healthy, Ordering::Relaxed) != healthy {
        crate::tray::refresh_tray_menu(&app);
    }

    Ok(LocalAgentStatus {
        uv,
        open_terminal,
        opencode,
        running: healthy,
        healthy,
        base_url,
        tailscale_url,
        hostname,
        has_token,
        sandbox_capabilities,
        installer: supports_local_agent_installer(),
    })
}

fn health_poll_attempts_for_backend(backend: &ResolvedSandboxBackend) -> usize {
    match backend {
        ResolvedSandboxBackend::Container(_) => CONTAINER_HEALTH_POLL_ATTEMPTS,
        _ => HEALTH_POLL_ATTEMPTS,
    }
}

fn open_local_agent_stderr_log() -> Option<(PathBuf, std::fs::File)> {
    let base_tmp = std::env::temp_dir();
    #[cfg(unix)]
    let file_name = match crate::sandbox::current_process_uid() {
        Some(uid) => format!("morehelm-local-agent-stderr-{uid}.log"),
        None => "morehelm-local-agent-stderr.log".to_string(),
    };
    #[cfg(not(unix))]
    let file_name = "morehelm-local-agent-stderr.log".to_string();

    let path = base_tmp.join(file_name);
    if let Ok(meta) = std::fs::symlink_metadata(&path) {
        if meta.file_type().is_symlink() {
            let _ = std::fs::remove_file(&path);
        }
    }

    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let file = opts.open(&path).ok()?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600));
    }
    Some((path, file))
}

fn sanitize_stderr_snippet(raw: &str, token: &str, max_chars: usize) -> Option<String> {
    let redacted = if !token.is_empty() {
        raw.replace(token, "[redacted]")
    } else {
        raw.to_string()
    };
    let lines: Vec<String> = redacted
        .lines()
        .map(|line| {
            line.chars()
                .filter(|c| !c.is_control() || *c == '\t')
                .collect::<String>()
                .trim()
                .to_string()
        })
        .filter(|line| !line.is_empty())
        .collect();
    if lines.is_empty() {
        return None;
    }
    let joined = lines.join(" | ");
    let char_count = joined.chars().count();
    if char_count <= max_chars {
        Some(joined)
    } else {
        let tail: String = joined.chars().skip(char_count - max_chars).collect();
        Some(format!("...{tail}"))
    }
}

fn read_sanitized_stderr_snippet(path: Option<&Path>, token: &str) -> Option<String> {
    let path = path?;
    let bytes = std::fs::read(path).ok()?;
    if bytes.is_empty() {
        return None;
    }
    // Bound in-memory decoding to the last 8 KiB.
    let slice = if bytes.len() > 8192 {
        &bytes[bytes.len() - 8192..]
    } else {
        &bytes[..]
    };
    let text = String::from_utf8_lossy(slice);
    sanitize_stderr_snippet(&text, token, MAX_STDERR_SNIPPET_CHARS)
}

/// Retrieve/generate the persistent keychain bearer token, spawn `open-terminal`
/// silently in the background with zero visible terminal windows, wait for
/// `/health`, and return connection info so the SPA can register this computer.
#[tauri::command]
pub async fn start_local_agent(
    app: AppHandle,
    window: WebviewWindow,
    sandbox: Option<SandboxConfig>,
) -> Result<StartLocalAgentResult, String> {
    assert_authorized_caller(&app, &window)?;
    let sandbox_cfg = sandbox.unwrap_or_default();
    let hub = resolve_hub_url(&app);
    let cors_origin = hub.as_ref().map(|u| {
        let mut origin = format!("{}://{}", u.scheme(), u.host_str().unwrap_or(""));
        if let Some(port) = u.port() {
            origin.push_str(&format!(":{port}"));
        }
        origin
    });

    let (dirs, open_terminal_path, sandbox_caps, tailscale_ipv4, hostname) =
        tokio::task::spawn_blocking(move || {
            let dirs = current_candidate_bin_dirs();
            let ot = find_tool_in_dirs("open-terminal", &dirs, cfg!(windows));
            let caps = detect_sandbox_capabilities(&dirs);
            let ts = detect_tailscale_ipv4();
            let host = detect_hostname();
            (dirs, ot, caps, ts, host)
        })
        .await
        .map_err(|e| format!("failed to inspect local environment: {e}"))?;

    let (bind_host, base_url, tailscale_url) = select_bind_host(
        hub.as_ref(),
        tailscale_ipv4.as_deref(),
        DEFAULT_LOCAL_AGENT_PORT,
    );

    // Fail closed on invalid/nonexistent sandbox workspace or unsupported
    // network/backend before doing anything else (never silently downgrade).
    let resolved_backend = if sandbox_cfg.mode != SandboxMode::None {
        let Some(raw_root) = sandbox_cfg.workspace_root.as_deref() else {
            return Ok(StartLocalAgentResult {
                ok: false,
                base_url,
                token: None,
                hostname,
                tailscale_url,
                installed: open_terminal_path.is_some(),
                running: false,
                error: Some(
                    "Sandbox mode requires a workspace root directory; configure workspaceRoot or switch this device to No Sandbox."
                        .to_string(),
                ),
            });
        };
        if let Err(err) = validate_existing_workspace_root(raw_root) {
            return Ok(StartLocalAgentResult {
                ok: false,
                base_url,
                token: None,
                hostname,
                tailscale_url,
                installed: open_terminal_path.is_some(),
                running: false,
                error: Some(err),
            });
        }
        match resolve_sandbox_backend(&sandbox_cfg, &sandbox_caps, HostPlatform::current()) {
            Ok(backend) => backend,
            Err(err) => {
                return Ok(StartLocalAgentResult {
                    ok: false,
                    base_url,
                    token: None,
                    hostname,
                    tailscale_url,
                    installed: open_terminal_path.is_some(),
                    running: false,
                    error: Some(err),
                });
            }
        }
    } else {
        ResolvedSandboxBackend::None
    };

    let binary = match (&resolved_backend, open_terminal_path) {
        (ResolvedSandboxBackend::Container(_), existing) => {
            existing.unwrap_or_else(|| PathBuf::from("open-terminal"))
        }
        (_, Some(path)) => path,
        (_, None) => {
            return Ok(StartLocalAgentResult {
                ok: false,
                base_url,
                token: None,
                hostname,
                tailscale_url,
                installed: false,
                running: false,
                error: Some(
                    "Open Terminal is not installed on this computer yet. Run the 1-command installer below to install and pair it.".to_string(),
                ),
            });
        }
    };

    let token = match tokio::task::spawn_blocking(get_or_create_local_agent_token).await {
        Ok(Ok(token)) => token,
        Ok(Err(err)) => {
            return Ok(StartLocalAgentResult {
                ok: false,
                base_url,
                token: None,
                hostname,
                tailscale_url,
                installed: true,
                running: false,
                error: Some(err),
            });
        }
        Err(err) => {
            return Ok(StartLocalAgentResult {
                ok: false,
                base_url,
                token: None,
                hostname,
                tailscale_url,
                installed: true,
                running: false,
                error: Some(format!("keychain lookup failed: {err}")),
            });
        }
    };

    clear_local_open_terminal_user_stopped_marker();

    let client = loopback_client(HEALTH_REQUEST_TIMEOUT_MS)?;
    if sandbox_cfg.mode == SandboxMode::None {
        if let Some(existing) = check_already_running_agent(
            &client,
            &base_url,
            &token,
            &hostname,
            tailscale_url.clone(),
        )
        .await
        {
            return Ok(existing);
        }
    } else if check_health_url(&client, &base_url).await {
        return Ok(StartLocalAgentResult {
            ok: false,
            base_url: base_url.clone(),
            token: None,
            hostname,
            tailscale_url,
            installed: true,
            running: true,
            error: Some(format!(
                "An Open Terminal service is already listening at {base_url}. Stop it before launching in sandboxed mode so sandbox isolation is enforced."
            )),
        });
    }

    let poll_attempts = health_poll_attempts_for_backend(&resolved_backend);
    let timeout_secs = (poll_attempts as u64 * HEALTH_POLL_INTERVAL_MS) / 1000;
    let container_runtime = match &resolved_backend {
        ResolvedSandboxBackend::Container(rt) => Some(rt.clone()),
        _ => None,
    };

    let spec = OpenTerminalLaunchSpec {
        binary,
        host: bind_host,
        port: DEFAULT_LOCAL_AGENT_PORT,
        token: token.clone(),
        cors_origin,
        augmented_path: build_augmented_path(&dirs),
    };

    let cleanup_rt_before_spawn = container_runtime.clone();
    let spawn_result = tokio::task::spawn_blocking(move || {
        if let Some(rt) = cleanup_rt_before_spawn.as_deref() {
            cleanup_stale_open_terminal_container(rt);
        }
        let mut cmd =
            build_sandboxed_open_terminal_command(&spec, &sandbox_cfg, &sandbox_caps)?;
        let stderr_log_path = if let Some((path, file)) = open_local_agent_stderr_log() {
            cmd.stderr(Stdio::from(file));
            Some(path)
        } else {
            None
        };
        let child = cmd
            .spawn()
            .map_err(|e| format!("cannot start Open Terminal in background: {e}"))?;
        Ok::<_, String>((child, stderr_log_path))
    })
    .await
    .map_err(|e| format!("background spawn task failed: {e}"))?;

    let (mut child, stderr_log_path) = match spawn_result {
        Ok(pair) => pair,
        Err(err) => {
            return Ok(StartLocalAgentResult {
                ok: false,
                base_url,
                token: None,
                hostname,
                tailscale_url,
                installed: true,
                running: false,
                error: Some(err),
            });
        }
    };

    for _ in 0..poll_attempts {
        if check_health_url(&client, &base_url).await {
            match verify_open_terminal_auth(&client, &base_url, &token).await {
                OpenTerminalAuthCheck::Authenticated => {
                    store_managed_open_terminal(child, container_runtime);
                    set_local_open_terminal_running_cached(true);
                    crate::tray::refresh_tray_menu(&app);
                    return Ok(StartLocalAgentResult {
                        ok: true,
                        base_url,
                        token: Some(token),
                        hostname,
                        tailscale_url,
                        installed: true,
                        running: true,
                        error: None,
                    });
                }
                OpenTerminalAuthCheck::Unauthorized => {
                    let _ = child.kill();
                    let _ = child.wait();
                    if let Some(rt) = container_runtime.clone() {
                        let _ = tokio::task::spawn_blocking(move || {
                            cleanup_stale_open_terminal_container(&rt);
                        })
                        .await;
                    }
                    return Ok(StartLocalAgentResult {
                        ok: false,
                        base_url,
                        token: None,
                        hostname,
                        tailscale_url,
                        installed: true,
                        running: false,
                        error: Some(
                            "Open Terminal started, but rejected the desktop keychain token."
                                .to_string(),
                        ),
                    });
                }
                OpenTerminalAuthCheck::UnexpectedStatus(code) => {
                    let _ = child.kill();
                    let _ = child.wait();
                    if let Some(rt) = container_runtime.clone() {
                        let _ = tokio::task::spawn_blocking(move || {
                            cleanup_stale_open_terminal_container(&rt);
                        })
                        .await;
                    }
                    return Ok(StartLocalAgentResult {
                        ok: false,
                        base_url,
                        token: None,
                        hostname,
                        tailscale_url,
                        installed: true,
                        running: false,
                        error: Some(format!(
                            "Unexpected response (HTTP {code}) while verifying Open Terminal authentication."
                        )),
                    });
                }
                OpenTerminalAuthCheck::Unreachable => {}
            }
        }
        if let Ok(Some(status)) = child.try_wait() {
            let stderr_detail = read_sanitized_stderr_snippet(stderr_log_path.as_deref(), &token);
            let error_msg = match stderr_detail {
                Some(detail) => format!(
                    "Open Terminal exited early (status: {status}): {detail}"
                ),
                None => format!(
                    "Open Terminal exited early (status: {status}). Check that port {} is free.",
                    DEFAULT_LOCAL_AGENT_PORT
                ),
            };
            return Ok(StartLocalAgentResult {
                ok: false,
                base_url,
                token: None,
                hostname,
                tailscale_url,
                installed: true,
                running: false,
                error: Some(error_msg),
            });
        }
        tokio::time::sleep(Duration::from_millis(HEALTH_POLL_INTERVAL_MS)).await;
    }

    // Do not leak an orphaned background child or container if startup failed to become healthy.
    let _ = child.kill();
    let _ = child.wait();
    if let Some(rt) = container_runtime {
        let _ = tokio::task::spawn_blocking(move || {
            cleanup_stale_open_terminal_container(&rt);
        })
        .await;
    }

    let stderr_detail = read_sanitized_stderr_snippet(stderr_log_path.as_deref(), &token);
    let timeout_msg = match stderr_detail {
        Some(detail) => format!(
            "Open Terminal did not become healthy on port {} within {timeout_secs} seconds ({detail}).",
            DEFAULT_LOCAL_AGENT_PORT
        ),
        None => format!(
            "Open Terminal did not become healthy on port {} within {timeout_secs} seconds.",
            DEFAULT_LOCAL_AGENT_PORT
        ),
    };

    Ok(StartLocalAgentResult {
        ok: false,
        base_url,
        token: None,
        hostname,
        tailscale_url,
        installed: true,
        running: false,
        error: Some(timeout_msg),
    })
}

/// Quick loopback probe for local model servers on the fixed allowlist:
/// Unsloth Studio (8888), Ollama (11434), LM Studio (1234), and vLLM (8000).
#[tauri::command]
pub async fn detect_local_model_servers(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<Vec<DetectedLocalModelServer>, String> {
    assert_authorized_caller(&app, &window)?;
    let tailscale_ipv4 = tokio::task::spawn_blocking(detect_tailscale_ipv4)
        .await
        .ok()
        .flatten();
    let client = loopback_client(MODEL_PROBE_TIMEOUT_MS)?;
    let ts = tailscale_ipv4.as_deref();

    let (unsloth, ollama, lmstudio, vllm) = tokio::join!(
        probe_unsloth(&client, "http://127.0.0.1:8888", 8888, ts),
        probe_ollama(&client, "http://127.0.0.1:11434", 11434, ts),
        probe_lmstudio(&client, "http://127.0.0.1:1234", 1234, ts),
        probe_vllm(&client, "http://127.0.0.1:8000", 8000, ts),
    );

    Ok([unsloth, ollama, lmstudio, vllm]
        .into_iter()
        .flatten()
        .collect())
}

/// Cache TTL for `tailscale ip -4` probes invoked by the tray status poller so
/// the desktop shell does not spawn a CLI subprocess every 15 seconds.
pub const TAILSCALE_IPV4_CACHE_TTL: Duration = Duration::from_secs(5 * 60);

#[derive(Debug, Default)]
struct TailscaleIpv4Cache {
    value: Option<String>,
    fetched_at: Option<Instant>,
}

impl TailscaleIpv4Cache {
    fn get_or_fetch_at(
        &mut self,
        now: Instant,
        force_refresh: bool,
        fetch: impl FnOnce() -> Option<String>,
    ) -> Option<String> {
        if !force_refresh {
            if let Some(fetched_at) = self.fetched_at {
                if now.saturating_duration_since(fetched_at) < TAILSCALE_IPV4_CACHE_TTL {
                    return self.value.clone();
                }
            }
        }
        let next = fetch();
        self.value = next.clone();
        self.fetched_at = Some(now);
        next
    }

    fn invalidate(&mut self) {
        self.fetched_at = None;
    }
}

static TAILSCALE_IPV4_CACHE: OnceLock<Mutex<TailscaleIpv4Cache>> = OnceLock::new();

fn tailscale_ipv4_cache() -> &'static Mutex<TailscaleIpv4Cache> {
    TAILSCALE_IPV4_CACHE.get_or_init(|| Mutex::new(TailscaleIpv4Cache::default()))
}

/// True when Open Terminal bind-host discovery needs to inspect Tailscale IPv4.
/// Loopback hubs always bind Open Terminal to `127.0.0.1`, so spawning
/// `tailscale ip -4` is unnecessary.
pub fn should_query_tailscale_for_hub(hub: Option<&Url>) -> bool {
    !hub.is_some_and(is_loopback_hub)
}

fn cached_tailscale_ipv4(force_refresh: bool) -> Option<String> {
    let now = Instant::now();
    match tailscale_ipv4_cache().lock() {
        Ok(mut cache) => cache.get_or_fetch_at(now, force_refresh, detect_tailscale_ipv4),
        Err(_) => detect_tailscale_ipv4(),
    }
}

fn invalidate_tailscale_ipv4_cache() {
    if let Ok(mut cache) = tailscale_ipv4_cache().lock() {
        cache.invalidate();
    }
}

/// Probe whether local Open Terminal is answering `/health` on its selected
/// bind address (or loopback fallback) and update the cached tray status.
pub async fn probe_local_open_terminal_running(app: &AppHandle) -> (bool, bool) {
    let hub = resolve_hub_url(app);
    let needs_tailscale = should_query_tailscale_for_hub(hub.as_ref());
    let tailscale_ipv4 = if needs_tailscale {
        tokio::task::spawn_blocking(|| cached_tailscale_ipv4(false))
            .await
            .ok()
            .flatten()
    } else {
        None
    };
    let (_, base_url, _) = select_bind_host(
        hub.as_ref(),
        tailscale_ipv4.as_deref(),
        DEFAULT_LOCAL_AGENT_PORT,
    );
    let Ok(client) = loopback_client(HEALTH_REQUEST_TIMEOUT_MS) else {
        return (is_local_open_terminal_running_cached(), false);
    };
    let loopback_url = format!("http://{DEFAULT_LOCAL_AGENT_HOST}:{DEFAULT_LOCAL_AGENT_PORT}");
    let mut healthy = check_health_url(&client, &base_url).await;
    if !healthy && base_url != loopback_url {
        healthy = check_health_url(&client, &loopback_url).await;
    }
    let prev = LOCAL_OPEN_TERMINAL_RUNNING.swap(healthy, Ordering::Relaxed);
    // If a non-loopback probe just transitioned from healthy -> unhealthy,
    // invalidate the Tailscale cache once so a renewed tailnet IP is picked up
    // on the next poll without spawning on every offline tick.
    if needs_tailscale && prev && !healthy {
        invalidate_tailscale_ipv4_cache();
    }
    (healthy, prev != healthy)
}

/// Periodically refresh Open Terminal status and Windows taskbar theme in the tray.
/// On initial startup, if this computer already has an installed Open Terminal
/// service (or desktop-managed pairing) that is stopped and was not explicitly
/// stopped by the user, start it automatically so the workstation comes online.
pub fn spawn_local_agent_status_poller(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let (running, mut changed) = probe_local_open_terminal_running(&app).await;
        if !running && maybe_autostart_local_open_terminal(&app).await {
            changed = true;
        }
        crate::tray::refresh_tray_icon_for_theme(&app);
        if changed {
            crate::tray::refresh_tray_menu(&app);
        }
        loop {
            tokio::time::sleep(Duration::from_secs(15)).await;
            let (_, changed) = probe_local_open_terminal_running(&app).await;
            crate::tray::refresh_tray_icon_for_theme(&app);
            if changed {
                crate::tray::refresh_tray_menu(&app);
            }
        }
    });
}

/// Verify a Windows `tasklist.exe /FI "PID eq <pid>" /FO CSV /NH` output line
/// refers to `expected_pid` and an Open Terminal-related executable image
/// (`open-terminal`, `python*`, `docker`, or `podman`) so a stale/recycled PID
/// file can never terminate an unrelated application.
pub fn is_open_terminal_windows_tasklist_csv(csv: &str, expected_pid: u32) -> bool {
    let expected = expected_pid.to_string();
    for line in csv.lines() {
        let trimmed = line.trim();
        if !trimmed.starts_with('"') {
            continue;
        }
        let mut fields = trimmed.split("\",\"");
        let Some(raw_image) = fields.next() else {
            continue;
        };
        let Some(raw_pid) = fields.next() else {
            continue;
        };
        let image = raw_image.trim_start_matches('"').trim_end_matches('"');
        let pid_str = raw_pid.trim_start_matches('"').trim_end_matches('"');
        if pid_str != expected {
            continue;
        }
        let lower = image.to_ascii_lowercase();
        let base = lower.strip_suffix(".exe").unwrap_or(&lower);
        let is_python = base == "python"
            || (base.starts_with("python")
                && base.len() > 6
                && base[6..].bytes().all(|b| b.is_ascii_digit() || b == b'.'));
        if base == "open-terminal" || base == "docker" || base == "podman" || is_python {
            return true;
        }
    }
    false
}

#[cfg(windows)]
fn windows_pid_matches_open_terminal(pid: u32) -> bool {
    use std::os::windows::process::CommandExt;

    let filter = format!("PID eq {pid}");
    let mut cmd = Command::new("tasklist.exe");
    cmd.args(["/FI", &filter, "/FO", "CSV", "/NH"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    match cmd.output() {
        Ok(out) if out.status.success() => {
            is_open_terminal_windows_tasklist_csv(&String::from_utf8_lossy(&out.stdout), pid)
        }
        _ => false,
    }
}

#[cfg(windows)]
fn stop_windows_scheduled_open_terminal() {
    use std::os::windows::process::CommandExt;

    if let Some(home) = current_home_dir() {
        let stop_path = local_open_terminal_stop_signal_path(&home);
        if let Some(parent) = stop_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&stop_path, b"stop\n");
        std::thread::sleep(Duration::from_millis(900));

        let pid_path = local_open_terminal_pid_path(&home);
        if let Ok(raw) = std::fs::read_to_string(&pid_path) {
            if let Ok(pid) = raw.trim().parse::<u32>() {
                if pid > 0 && windows_pid_matches_open_terminal(pid) {
                    let mut kill_cmd = Command::new("taskkill.exe");
                    kill_cmd
                        .args(["/PID", &pid.to_string(), "/T", "/F"])
                        .stdin(Stdio::null())
                        .stdout(Stdio::null())
                        .stderr(Stdio::null())
                        .creation_flags(CREATE_NO_WINDOW);
                    let _ = kill_cmd.status();
                }
            }
            let _ = std::fs::remove_file(&pid_path);
        }
        let _ = std::fs::remove_file(&stop_path);
    }

    let mut schtasks = Command::new("schtasks.exe");
    schtasks
        .args(["/End", "/TN", "MoreHelm Open Terminal"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);
    let _ = schtasks.status();
}

#[cfg(target_os = "macos")]
fn stop_macos_launchd_open_terminal() {
    if let Some(uid) = crate::sandbox::current_process_uid() {
        let target = format!("gui/{uid}/dev.morehelm.open-terminal");
        let _ = Command::new("/bin/launchctl")
            .args(["bootout", &target])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status();
    }
}

#[cfg(target_os = "linux")]
fn stop_linux_systemd_open_terminal() {
    let _ = Command::new("systemctl")
        .args(["--user", "stop", "morehelm-open-terminal.service"])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

fn is_open_terminal_service_installed(home: &Path) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if home
            .join(".morehelm")
            .join("run")
            .join("task-terminal.vbs")
            .is_file()
        {
            return true;
        }
        let mut query = Command::new("schtasks.exe");
        query
            .args(["/Query", "/TN", "MoreHelm Open Terminal"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        return query.status().is_ok_and(|s| s.success());
    }
    #[cfg(target_os = "macos")]
    {
        return home
            .join("Library")
            .join("LaunchAgents")
            .join("dev.morehelm.open-terminal.plist")
            .is_file();
    }
    #[cfg(target_os = "linux")]
    {
        return home
            .join(".config")
            .join("systemd")
            .join("user")
            .join("morehelm-open-terminal.service")
            .is_file();
    }
    #[cfg(not(any(windows, target_os = "macos", target_os = "linux")))]
    {
        let _ = home;
        false
    }
}

fn try_start_installed_open_terminal_service() -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        if let Some(home) = current_home_dir() {
            let _ = std::fs::remove_file(local_open_terminal_stop_signal_path(&home));
        }
        let mut schtasks = Command::new("schtasks.exe");
        schtasks
            .args(["/Run", "/TN", "MoreHelm Open Terminal"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .creation_flags(CREATE_NO_WINDOW);
        if schtasks.status().is_ok_and(|s| s.success()) {
            return true;
        }
    }
    #[cfg(target_os = "macos")]
    {
        if let (Some(home), Some(uid)) = (current_home_dir(), crate::sandbox::current_process_uid())
        {
            let plist = home
                .join("Library")
                .join("LaunchAgents")
                .join("dev.morehelm.open-terminal.plist");
            if plist.is_file() {
                let domain = format!("gui/{uid}");
                let _ = Command::new("/bin/launchctl")
                    .args(["bootstrap", &domain])
                    .arg(&plist)
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                let label = format!("gui/{uid}/dev.morehelm.open-terminal");
                let _ = Command::new("/bin/launchctl")
                    .args(["kickstart", "-k", &label])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                return true;
            }
        }
    }
    #[cfg(target_os = "linux")]
    {
        if Command::new("systemctl")
            .args(["--user", "start", "morehelm-open-terminal.service"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok_and(|s| s.success())
        {
            return true;
        }
    }
    false
}

fn spawn_managed_open_terminal_blocking(
    hub: Option<Url>,
    cors_origin: Option<String>,
) -> Result<(), String> {
    let dirs = current_candidate_bin_dirs();
    let Some(binary) = find_tool_in_dirs("open-terminal", &dirs, cfg!(windows)) else {
        return Err("Open Terminal is not installed on this computer.".to_string());
    };
    let token = get_or_create_local_agent_token()?;
    let tailscale_ipv4 = detect_tailscale_ipv4();
    let (bind_host, _, _) = select_bind_host(
        hub.as_ref(),
        tailscale_ipv4.as_deref(),
        DEFAULT_LOCAL_AGENT_PORT,
    );
    let spec = OpenTerminalLaunchSpec {
        binary,
        host: bind_host,
        port: DEFAULT_LOCAL_AGENT_PORT,
        token,
        cors_origin,
        augmented_path: build_augmented_path(&dirs),
    };
    let mut cmd = build_open_terminal_command(&spec);
    let child = cmd
        .spawn()
        .map_err(|e| format!("cannot start Open Terminal: {e}"))?;
    store_managed_open_terminal(child, None);
    Ok(())
}

async fn maybe_autostart_local_open_terminal(app: &AppHandle) -> bool {
    let plan = tokio::task::spawn_blocking(|| -> OpenTerminalAutostartPlan {
        let Some(home) = current_home_dir() else {
            return OpenTerminalAutostartPlan::SkipNotConfigured;
        };
        let service_installed = is_open_terminal_service_installed(&home);
        if service_installed {
            return resolve_autostart_plan(&home, false, true, false, false);
        }
        let dirs = current_candidate_bin_dirs();
        let has_binary = find_tool_in_dirs("open-terminal", &dirs, cfg!(windows)).is_some();
        let has_keychain_token = has_binary && has_stored_local_agent_token();
        resolve_autostart_plan(&home, false, false, has_keychain_token, has_binary)
    })
    .await
    .unwrap_or(OpenTerminalAutostartPlan::SkipNotConfigured);

    let started = match plan {
        OpenTerminalAutostartPlan::StartInstalledService => {
            tokio::task::spawn_blocking(try_start_installed_open_terminal_service)
                .await
                .unwrap_or(false)
        }
        OpenTerminalAutostartPlan::SpawnManagedBinary => {
            let hub = resolve_hub_url(app);
            let cors_origin = hub.as_ref().map(|u| {
                let mut origin = format!("{}://{}", u.scheme(), u.host_str().unwrap_or(""));
                if let Some(port) = u.port() {
                    origin.push_str(&format!(":{port}"));
                }
                origin
            });
            tokio::task::spawn_blocking(move || {
                spawn_managed_open_terminal_blocking(hub, cors_origin)
            })
            .await
            .ok()
            .and_then(|res| res.ok())
            .is_some()
        }
        OpenTerminalAutostartPlan::SkipAlreadyRunning
        | OpenTerminalAutostartPlan::SkipUserStopped
        | OpenTerminalAutostartPlan::SkipNotConfigured => return false,
    };

    if !started {
        return false;
    }

    for _ in 0..16 {
        let (running, _) = probe_local_open_terminal_running(app).await;
        if running {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    false
}

/// Stop any desktop-managed or user-service Open Terminal running on this
/// computer and refresh the system tray menu.
pub async fn stop_local_open_terminal_from_tray(app: AppHandle) -> Result<(), String> {
    tokio::task::spawn_blocking(|| {
        write_local_open_terminal_user_stopped_marker();
        if let Ok(mut guard) = managed_open_terminal_slot().lock() {
            if let Some(mut managed) = guard.take() {
                let _ = managed.child.kill();
                let _ = managed.child.wait();
                if let Some(rt) = managed.container_runtime.as_deref() {
                    cleanup_stale_open_terminal_container(rt);
                }
            }
        }
        #[cfg(windows)]
        stop_windows_scheduled_open_terminal();
        #[cfg(target_os = "macos")]
        stop_macos_launchd_open_terminal();
        #[cfg(target_os = "linux")]
        stop_linux_systemd_open_terminal();

        let dirs = current_candidate_bin_dirs();
        let caps = detect_sandbox_capabilities(&dirs);
        if let Some(rt) = caps.docker.as_deref().or(caps.podman.as_deref()) {
            cleanup_stale_open_terminal_container(rt);
        }
    })
    .await
    .map_err(|e| format!("cannot stop Open Terminal: {e}"))?;

    tokio::time::sleep(Duration::from_millis(350)).await;
    let _ = probe_local_open_terminal_running(&app).await;
    crate::tray::refresh_tray_menu(&app);
    Ok(())
}

/// Start Open Terminal from the system tray (via the user's installed
/// Scheduled Task / launchd / systemd service when present, otherwise spawning
/// the local binary silently).
pub async fn start_local_open_terminal_from_tray(app: AppHandle) -> Result<(), String> {
    clear_local_open_terminal_user_stopped_marker();
    let hub = resolve_hub_url(&app);
    let cors_origin = hub.as_ref().map(|u| {
        let mut origin = format!("{}://{}", u.scheme(), u.host_str().unwrap_or(""));
        if let Some(port) = u.port() {
            origin.push_str(&format!(":{port}"));
        }
        origin
    });

    let started_via_service = tokio::task::spawn_blocking(try_start_installed_open_terminal_service)
        .await
        .map_err(|e| format!("cannot start Open Terminal service: {e}"))?;

    if !started_via_service {
        let hub_clone = hub.clone();
        let spawn_res = tokio::task::spawn_blocking(move || {
            spawn_managed_open_terminal_blocking(hub_clone, cors_origin)
        })
        .await
        .map_err(|e| format!("cannot spawn Open Terminal: {e}"))?;
        spawn_res?;
    }

    for _ in 0..16 {
        let (running, _) = probe_local_open_terminal_running(&app).await;
        if running {
            break;
        }
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
    crate::tray::refresh_tray_menu(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use std::net::TcpListener;

    #[test]
    fn finds_the_opencode_the_installers_put_under_morehelm() {
        let home = Path::new("/h");
        let own = home.join(".morehelm").join("opencode");
        let windows = candidate_bin_dirs(Some(home), None, None, true);
        assert!(windows.contains(&own.join("node_modules").join("@opencode").join("cli").join("bin")));
        assert!(candidate_bin_dirs(Some(home), None, None, false).contains(&own.join("bin")));
    }

    #[test]
    fn tray_poller_skips_tailscale_for_loopback_hubs_and_caches_non_loopback_with_ttl() {
        let loopback = Url::parse("http://127.0.0.1:8787/").unwrap();
        let localhost = Url::parse("http://localhost:8787/").unwrap();
        let remote = Url::parse("https://hub.example.ts.net/").unwrap();
        assert!(!should_query_tailscale_for_hub(Some(&loopback)));
        assert!(!should_query_tailscale_for_hub(Some(&localhost)));
        assert!(should_query_tailscale_for_hub(Some(&remote)));
        assert!(should_query_tailscale_for_hub(None));

        let mut cache = TailscaleIpv4Cache::default();
        let t0 = Instant::now();
        let mut calls = 0usize;

        let first = cache.get_or_fetch_at(t0, false, || {
            calls += 1;
            Some("100.64.0.1".to_string())
        });
        assert_eq!(first.as_deref(), Some("100.64.0.1"));
        assert_eq!(calls, 1);

        // Within TTL: returns cached value without spawning tailscale.
        let cached = cache.get_or_fetch_at(t0 + Duration::from_secs(60), false, || {
            calls += 1;
            Some("100.64.0.2".to_string())
        });
        assert_eq!(cached.as_deref(), Some("100.64.0.1"));
        assert_eq!(calls, 1);

        // After TTL: refreshes cleanly.
        let refreshed = cache.get_or_fetch_at(t0 + TAILSCALE_IPV4_CACHE_TTL, false, || {
            calls += 1;
            Some("100.64.0.2".to_string())
        });
        assert_eq!(refreshed.as_deref(), Some("100.64.0.2"));
        assert_eq!(calls, 2);

        // Explicit invalidation triggers refresh on next lookup.
        cache.invalidate();
        let after_inval =
            cache.get_or_fetch_at(t0 + TAILSCALE_IPV4_CACHE_TTL + Duration::from_secs(5), false, || {
                calls += 1;
                None
            });
        assert_eq!(after_inval, None);
        assert_eq!(calls, 3);
    }

    #[test]
    fn generate_bearer_token_produces_unique_256_bit_hex() {
        let t1 = generate_bearer_token().expect("token 1");
        let t2 = generate_bearer_token().expect("token 2");
        assert_eq!(t1.len(), 64);
        assert_eq!(t2.len(), 64);
        assert_ne!(t1, t2);
        assert!(t1.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));
        assert!(is_valid_bearer_token(&t1));
    }

    #[test]
    fn is_valid_bearer_token_rejects_short_or_control_chars() {
        assert!(!is_valid_bearer_token(""));
        assert!(!is_valid_bearer_token("too-short"));
        assert!(!is_valid_bearer_token(&format!("{} \n", "a".repeat(40))));
        assert!(!is_valid_bearer_token(&"a".repeat(600)));
        assert!(is_valid_bearer_token(&"a".repeat(64)));
    }

    #[test]
    fn candidate_bin_dirs_includes_unix_standard_paths_without_duplicates() {
        let home = PathBuf::from("/Users/demo");
        let path = OsString::from("/opt/homebrew/bin:/custom/bin:/opt/homebrew/bin");
        let dirs = candidate_bin_dirs(Some(&home), None, Some(&path), false);
        assert!(dirs.contains(&PathBuf::from("/custom/bin")));
        assert!(dirs.contains(&PathBuf::from("/Users/demo/.local/bin")));
        assert!(dirs.contains(&PathBuf::from("/Users/demo/.opencode/bin")));
        assert!(dirs.contains(&PathBuf::from("/Users/demo/.morehelm/bin")));
        assert!(dirs.contains(&PathBuf::from("/opt/homebrew/bin")));
        assert!(dirs.contains(&PathBuf::from("/usr/local/bin")));
        let homebrew_count = dirs
            .iter()
            .filter(|d| *d == &PathBuf::from("/opt/homebrew/bin"))
            .count();
        assert_eq!(homebrew_count, 1);
    }

    #[test]
    fn candidate_bin_dirs_includes_windows_standard_paths() {
        let home = PathBuf::from(r"C:\Users\demo");
        let lad = PathBuf::from(r"C:\Users\demo\AppData\Local");
        let path = OsString::from(r"C:\Windows\System32;C:\Users\demo\.local\bin");
        let dirs = candidate_bin_dirs(Some(&home), Some(&lad), Some(&path), true);
        assert!(dirs.contains(&PathBuf::from(r"C:\Windows\System32")));
        assert!(dirs.contains(&home.join(".local").join("bin")));
        assert!(dirs.contains(&home.join(".opencode").join("bin")));
        assert!(dirs.contains(&lad.join("Programs").join("uv")));
        assert!(dirs.contains(&lad.join("uv").join("bin")));
        assert!(dirs.contains(&lad.join("opencode").join("bin")));
        assert!(dirs.contains(&lad.join("Microsoft").join("WinGet").join("Links")));
    }

    #[test]
    fn find_tool_in_dirs_locates_executable_and_skips_missing() {
        let dir = std::env::temp_dir().join(format!(
            "morehelm-local-agent-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp test dir");

        let tool_path = dir.join("open-terminal");
        std::fs::write(&tool_path, "#!/bin/sh\necho ok\n").expect("write stub tool");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut perms = std::fs::metadata(&tool_path).unwrap().permissions();
            perms.set_mode(0o755);
            std::fs::set_permissions(&tool_path, perms).unwrap();
        }

        let found = find_tool_in_dirs("open-terminal", &[dir.clone()], false);
        assert_eq!(found.as_deref(), Some(tool_path.as_path()));
        assert!(find_tool_in_dirs("nonexistent-tool-xyz", &[dir.clone()], false).is_none());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn build_open_terminal_command_passes_token_only_via_env_never_argv() {
        let spec = OpenTerminalLaunchSpec {
            binary: PathBuf::from("/Users/demo/.local/bin/open-terminal"),
            host: "127.0.0.1".to_string(),
            port: 18080,
            token: "secret-keychain-token-value-0123456789abcdef".to_string(),
            cors_origin: Some("https://hub.example.com".to_string()),
            augmented_path: Some(OsString::from("/Users/demo/.local/bin:/usr/bin")),
        };
        let cmd = build_open_terminal_command(&spec);
        assert_eq!(
            cmd.get_program(),
            OsStr::new("/Users/demo/.local/bin/open-terminal")
        );
        let args: Vec<&OsStr> = cmd.get_args().collect();
        assert_eq!(
            args,
            vec![
                OsStr::new("run"),
                OsStr::new("--host"),
                OsStr::new("127.0.0.1"),
                OsStr::new("--port"),
                OsStr::new("18080"),
            ]
        );
        // Secret must never appear in CLI args.
        for arg in &args {
            assert!(!arg.to_string_lossy().contains("secret-keychain-token"));
        }

        let envs: std::collections::HashMap<OsString, Option<OsString>> = cmd
            .get_envs()
            .map(|(k, v)| (k.to_os_string(), v.map(OsStr::to_os_string)))
            .collect();
        assert_eq!(
            envs.get(OsStr::new("OPEN_TERMINAL_API_KEY")).and_then(|v| v.as_deref()),
            Some(OsStr::new("secret-keychain-token-value-0123456789abcdef"))
        );
        assert_eq!(
            envs.get(OsStr::new("OPEN_TERMINAL_HOST")).and_then(|v| v.as_deref()),
            Some(OsStr::new("127.0.0.1"))
        );
        assert_eq!(
            envs.get(OsStr::new("OPEN_TERMINAL_PORT")).and_then(|v| v.as_deref()),
            Some(OsStr::new("18080"))
        );
        assert_eq!(
            envs.get(OsStr::new("OPEN_TERMINAL_CORS_ALLOWED_ORIGINS"))
                .and_then(|v| v.as_deref()),
            Some(OsStr::new("https://hub.example.com"))
        );
    }

    #[test]
    fn select_bind_host_uses_loopback_for_local_hub_and_tailscale_for_remote_hub() {
        let local_hub = Url::parse("http://127.0.0.1:8787/").unwrap();
        let remote_hub = Url::parse("https://hub.example.ts.net/").unwrap();

        let (host, base, ts) = select_bind_host(Some(&local_hub), Some("100.64.12.34"), 18080);
        assert_eq!(host, "127.0.0.1");
        assert_eq!(base, "http://127.0.0.1:18080");
        assert_eq!(ts.as_deref(), Some("http://100.64.12.34:18080"));

        let (host, base, ts) = select_bind_host(Some(&remote_hub), Some("100.64.12.34"), 18080);
        assert_eq!(host, "100.64.12.34");
        assert_eq!(base, "http://100.64.12.34:18080");
        assert_eq!(ts.as_deref(), Some("http://100.64.12.34:18080"));

        // Reject Alibaba IMDS (100.100.100.200) and MagicDNS (100.100.100.100) and non-CGNAT IPs.
        assert!(!is_safe_tailscale_ipv4("100.100.100.200"));
        assert!(!is_safe_tailscale_ipv4("100.100.100.100"));
        assert!(!is_safe_tailscale_ipv4("169.254.169.254"));
        assert!(!is_safe_tailscale_ipv4("0.0.0.0"));
        let (host, base, ts) = select_bind_host(Some(&remote_hub), Some("100.100.100.200"), 18080);
        assert_eq!(host, "127.0.0.1");
        assert_eq!(base, "http://127.0.0.1:18080");
        assert_eq!(ts, None);
    }

    #[test]
    fn authorized_origin_allows_local_and_exact_hub_only() {
        let hub = Url::parse("https://hub.example.com:8443/").unwrap();
        assert!(is_authorized_origin(
            &Url::parse("tauri://localhost/setup.html").unwrap(),
            None
        ));
        assert!(is_authorized_origin(
            &Url::parse("http://tauri.localhost/setup.html").unwrap(),
            None
        ));
        assert!(is_authorized_origin(
            &Url::parse("https://hub.example.com:8443/devices").unwrap(),
            Some(&hub)
        ));
        assert!(!is_authorized_origin(
            &Url::parse("https://hub.example.com/devices").unwrap(),
            Some(&hub)
        ));
        assert!(!is_authorized_origin(
            &Url::parse("https://idp.example.com/oauth/authorize").unwrap(),
            Some(&hub)
        ));
        assert!(!is_authorized_origin(
            &Url::parse("https://evil.example/").unwrap(),
            None
        ));
        // Non-standard ports or foreign hosts on tauri:// and tauri.localhost must be rejected.
        assert!(!is_authorized_origin(
            &Url::parse("http://tauri.localhost:9999/setup.html").unwrap(),
            Some(&hub)
        ));
        assert!(!is_authorized_origin(
            &Url::parse("https://tauri.localhost:8443/setup.html").unwrap(),
            Some(&hub)
        ));
        assert!(!is_authorized_origin(
            &Url::parse("tauri://evil.example/setup.html").unwrap(),
            Some(&hub)
        ));
        assert!(!is_authorized_origin(
            &Url::parse("tauri://localhost:1234/setup.html").unwrap(),
            Some(&hub)
        ));
    }

    #[test]
    fn hub_remote_url_pattern_keeps_exact_origin_only() {
        let hub = Url::parse("https://hub.example.com:8787/foo?bar=1").unwrap();
        assert_eq!(hub_remote_url_pattern(&hub), "https://hub.example.com:8787/*");
        let std_https = Url::parse("https://hub.example.com/").unwrap();
        assert_eq!(hub_remote_url_pattern(&std_https), "https://hub.example.com/*");
    }

    #[test]
    fn sanitize_hostname_strips_domain_and_control_chars() {
        assert_eq!(sanitize_hostname("workstation.example.com\n"), "workstation");
        assert_eq!(sanitize_hostname("   "), "This computer");
        assert_eq!(sanitize_hostname("studio-mac.local"), "studio-mac");
    }

    #[test]
    fn model_server_parsers_extract_and_sanitize_ids() {
        let ollama = serde_json::json!({
            "models": [
                { "name": "qwen3:8b" },
                { "name": "qwen3:8b" },
                { "model": "llama3.3:70b\u{202E}" },
                { "name": "bad\x07model" }
            ]
        });
        assert_eq!(
            parse_ollama_tags(&ollama).unwrap(),
            vec!["qwen3:8b".to_string(), "llama3.3:70b".to_string()]
        );

        let lmstudio = serde_json::json!({
            "models": [
                { "key": "qwen/qwen3-32b" },
                { "id": "mistral/devstral" }
            ]
        });
        assert_eq!(
            parse_lmstudio_models(&lmstudio).unwrap(),
            vec!["qwen/qwen3-32b".to_string(), "mistral/devstral".to_string()]
        );

        let vllm = serde_json::json!({
            "data": [
                { "id": "meta-llama/Llama-3.3-70B", "owned_by": "vllm" },
                { "id": "other/model", "owned_by": "someone-else" }
            ]
        });
        assert_eq!(
            parse_openai_models(&vllm, Some("vllm")).unwrap(),
            vec!["meta-llama/Llama-3.3-70B".to_string()]
        );
    }

    #[tokio::test]
    async fn probe_ollama_reads_mock_loopback_http_server() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral loopback");
        let port = listener.local_addr().unwrap().port();
        let server_thread = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req_buf = [0u8; 512];
                let _ = std::io::Read::read(&mut stream, &mut req_buf);
                let body = r#"{"models":[{"name":"qwen3:8b"},{"name":"gemma3:27b"}]}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let client = loopback_client(2_000).expect("client");
        let base_url = format!("http://127.0.0.1:{port}");
        let detected = probe_ollama(&client, &base_url, port, None)
            .await
            .expect("should detect mock ollama");
        assert_eq!(detected.kind, "ollama");
        assert_eq!(detected.model_count, 2);
        assert_eq!(detected.models, vec!["qwen3:8b", "gemma3:27b"]);
        let _ = server_thread.join();
    }

    #[test]
    fn payload_structs_serialize_camel_case_cleanly() {
        let result = StartLocalAgentResult {
            ok: false,
            base_url: "http://127.0.0.1:18080".to_string(),
            token: None,
            hostname: "workstation".to_string(),
            tailscale_url: None,
            installed: false,
            running: false,
            error: Some("not installed".to_string()),
        };
        let value = serde_json::to_value(&result).unwrap();
        assert_eq!(value["ok"], false);
        assert_eq!(value["baseUrl"], "http://127.0.0.1:18080");
        assert!(value.get("token").is_none());
        assert_eq!(value["installed"], false);
        assert_eq!(value["running"], false);
        assert_eq!(value["error"], "not installed");

        let status = LocalAgentStatus {
            uv: ToolStatus {
                installed: true,
                path: Some("/usr/local/bin/uv".to_string()),
            },
            open_terminal: ToolStatus {
                installed: true,
                path: Some("/usr/local/bin/open-terminal".to_string()),
            },
            opencode: ToolStatus {
                installed: false,
                path: None,
            },
            running: true,
            healthy: true,
            base_url: "http://127.0.0.1:18080".to_string(),
            tailscale_url: None,
            hostname: "workstation".to_string(),
            has_token: true,
            sandbox_capabilities: SandboxCapabilities {
                docker: Some(PathBuf::from("/usr/local/bin/docker")),
                podman: None,
                seatbelt: true,
                bwrap: None,
            },
            installer: false,
        };
        let status_json = serde_json::to_value(&status).unwrap();
        assert_eq!(status_json["sandboxCapabilities"]["docker"], "/usr/local/bin/docker");
        assert_eq!(status_json["sandboxCapabilities"]["seatbelt"], true);
        assert!(status_json["sandboxCapabilities"]["podman"].is_null());
        assert!(status_json["sandboxCapabilities"]["bwrap"].is_null());
    }

    #[test]
    fn windows_no_window_flag_matches_win32_constant() {
        assert_eq!(CREATE_NO_WINDOW, 0x0800_0000);
    }

    #[test]
    fn local_agent_installer_is_supported_on_windows_and_macos() {
        assert_eq!(
            supports_local_agent_installer(),
            cfg!(any(windows, target_os = "macos"))
        );
        #[cfg(target_os = "macos")]
        assert!(supports_local_agent_installer());
    }

    #[test]
    fn windows_tailscale_candidates_include_arm64_wow64_and_local_app_data() {
        let paths = windows_tailscale_candidates(
            Some(Path::new(r"C:\Program Files (x86)")),
            Some(Path::new(r"C:\Program Files")),
            Some(Path::new(r"C:\Program Files (x86)")),
            Some(Path::new(r"C:\Users\alice\AppData\Local")),
        );
        assert!(paths.contains(&PathBuf::from("tailscale.exe")));
        assert!(paths.contains(&PathBuf::from(r"C:\Program Files\Tailscale\tailscale.exe")));
        assert!(paths.contains(&PathBuf::from(r"C:\Program Files (x86)\Tailscale\tailscale.exe")));
        assert!(paths.contains(&PathBuf::from(
            r"C:\Users\alice\AppData\Local\Tailscale\tailscale.exe"
        )));
    }

    #[test]
    fn local_open_terminal_stop_signal_and_pid_paths_live_under_morehelm_run() {
        let home = Path::new("/Users/alice");
        assert_eq!(
            local_open_terminal_pid_path(home),
            PathBuf::from("/Users/alice/.morehelm/run/terminal.pid")
        );
        assert_eq!(
            local_open_terminal_stop_signal_path(home),
            PathBuf::from("/Users/alice/.morehelm/run/terminal.stop")
        );
        assert_eq!(
            local_open_terminal_user_stopped_path(home),
            PathBuf::from("/Users/alice/.morehelm/run/terminal.user-stopped")
        );
    }

    #[test]
    fn autostart_plan_starts_installed_service_and_respects_user_stopped_marker() {
        let tmp = std::env::temp_dir().join(format!(
            "morehelm-autostart-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp);
        std::fs::create_dir_all(tmp.join(".morehelm").join("run")).unwrap();

        // Already running -> skip.
        assert_eq!(
            resolve_autostart_plan(&tmp, true, true, true, true),
            OpenTerminalAutostartPlan::SkipAlreadyRunning
        );
        // Not configured anywhere -> skip.
        assert_eq!(
            resolve_autostart_plan(&tmp, false, false, false, false),
            OpenTerminalAutostartPlan::SkipNotConfigured
        );
        // Installed OS service -> start installed service.
        assert_eq!(
            resolve_autostart_plan(&tmp, false, true, false, false),
            OpenTerminalAutostartPlan::StartInstalledService
        );
        // Desktop-managed binary + keychain token (no installer key file) -> spawn managed binary.
        assert_eq!(
            resolve_autostart_plan(&tmp, false, false, true, true),
            OpenTerminalAutostartPlan::SpawnManagedBinary
        );
        // Installer key file present without OS service detected -> do not spawn mismatched keychain token.
        std::fs::write(tmp.join(".morehelm").join("open-terminal.key"), "secret-key\n").unwrap();
        assert_eq!(
            resolve_autostart_plan(&tmp, false, false, true, true),
            OpenTerminalAutostartPlan::SkipNotConfigured
        );
        // Explicit user-stopped marker always wins over auto-start.
        std::fs::write(local_open_terminal_user_stopped_path(&tmp), "stopped\n").unwrap();
        assert_eq!(
            resolve_autostart_plan(&tmp, false, true, true, true),
            OpenTerminalAutostartPlan::SkipUserStopped
        );

        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn local_open_terminal_cached_status_tracks_updates() {
        set_local_open_terminal_running_cached(true);
        assert!(is_local_open_terminal_running_cached());
        set_local_open_terminal_running_cached(false);
        assert!(!is_local_open_terminal_running_cached());
    }

    #[test]
    fn windows_tasklist_csv_parser_only_matches_open_terminal_images_for_expected_pid() {
        assert!(is_open_terminal_windows_tasklist_csv(
            "\"open-terminal.exe\",\"4242\",\"Console\",\"1\",\"18,432 K\"\r\n",
            4242
        ));
        assert!(is_open_terminal_windows_tasklist_csv(
            "\"python.exe\",\"4242\",\"Console\",\"1\",\"42,000 K\"\n",
            4242
        ));
        assert!(is_open_terminal_windows_tasklist_csv(
            "\"python3.12.exe\",\"4242\",\"Console\",\"1\",\"42,000 K\"",
            4242
        ));
        assert!(is_open_terminal_windows_tasklist_csv(
            "\"docker.exe\",\"4242\",\"Console\",\"1\",\"12,000 K\"",
            4242
        ));
        assert!(is_open_terminal_windows_tasklist_csv(
            "\"podman.exe\",\"4242\",\"Console\",\"1\",\"12,000 K\"",
            4242
        ));
        // Wrong PID, unrelated recycled process, or "no tasks" message must be rejected.
        assert!(!is_open_terminal_windows_tasklist_csv(
            "\"open-terminal.exe\",\"9999\",\"Console\",\"1\",\"18,432 K\"",
            4242
        ));
        assert!(!is_open_terminal_windows_tasklist_csv(
            "\"notepad.exe\",\"4242\",\"Console\",\"1\",\"8,000 K\"",
            4242
        ));
        assert!(!is_open_terminal_windows_tasklist_csv(
            "\"explorer.exe\",\"4242\",\"Console\",\"1\",\"80,000 K\"",
            4242
        ));
        assert!(!is_open_terminal_windows_tasklist_csv(
            "INFO: No tasks are running which match the specified criteria.\r\n",
            4242
        ));
    }

    #[test]
    fn health_poll_window_extends_to_120s_for_containers_and_redacts_stderr_token() {
        assert_eq!(
            health_poll_attempts_for_backend(&ResolvedSandboxBackend::None),
            HEALTH_POLL_ATTEMPTS
        );
        assert_eq!(
            health_poll_attempts_for_backend(&ResolvedSandboxBackend::MacOsSeatbelt),
            HEALTH_POLL_ATTEMPTS
        );
        assert_eq!(
            health_poll_attempts_for_backend(&ResolvedSandboxBackend::Container(PathBuf::from(
                "/usr/local/bin/docker"
            ))),
            CONTAINER_HEALTH_POLL_ATTEMPTS
        );
        assert_eq!(
            (CONTAINER_HEALTH_POLL_ATTEMPTS as u64 * HEALTH_POLL_INTERVAL_MS) / 1000,
            120
        );

        let token = "secret-bearer-token-9876543210abcdef";
        let raw = format!("docker: Error response from daemon\nwith token {token}\x07\nCannot connect\n");
        let snippet = sanitize_stderr_snippet(&raw, token, 200).expect("stderr snippet");
        assert!(snippet.contains("Error response from daemon"));
        assert!(snippet.contains("Cannot connect"));
        assert!(snippet.contains("[redacted]"));
        assert!(!snippet.contains(token));
        assert!(!snippet.contains('\x07'));
        assert!(sanitize_stderr_snippet("   \n\t\n", token, 200).is_none());
    }

    #[tokio::test]
    async fn probe_unsloth_reads_openai_models_and_rejects_redirects() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind ephemeral loopback");
        let port = listener.local_addr().unwrap().port();
        let server_thread = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut req_buf = [0u8; 512];
                let _ = std::io::Read::read(&mut stream, &mut req_buf);
                let body = r#"{"data":[{"id":"unsloth/Qwen3-32B"}]}"#;
                let resp = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                    body.len(),
                    body
                );
                let _ = stream.write_all(resp.as_bytes());
            }
        });

        let client = loopback_client(2_000).expect("client");
        let base_url = format!("http://127.0.0.1:{port}");
        let detected = probe_unsloth(&client, &base_url, port, Some("100.64.5.6"))
            .await
            .expect("should detect mock unsloth");
        assert_eq!(detected.kind, "unsloth");
        assert_eq!(detected.model_count, 1);
        assert_eq!(detected.models, vec!["unsloth/Qwen3-32B"]);
        assert_eq!(
            detected.reachable_url.as_deref(),
            Some(format!("http://100.64.5.6:{port}").as_str())
        );
        let _ = server_thread.join();

        // Redirects must never be followed during loopback probing.
        let redirect_listener = TcpListener::bind("127.0.0.1:0").expect("bind redirect listener");
        let redirect_port = redirect_listener.local_addr().unwrap().port();
        let redirect_thread = std::thread::spawn(move || {
            if let Ok((mut stream, _)) = redirect_listener.accept() {
                let mut req_buf = [0u8; 512];
                let _ = std::io::Read::read(&mut stream, &mut req_buf);
                let resp = "HTTP/1.1 302 Found\r\nLocation: http://169.254.169.254/latest/meta-data\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
                let _ = stream.write_all(resp.as_bytes());
            }
        });
        let redirect_url = format!("http://127.0.0.1:{redirect_port}");
        assert!(probe_ollama(&client, &redirect_url, redirect_port, None)
            .await
            .is_none());
        let _ = redirect_thread.join();
    }

    #[tokio::test]
    async fn already_running_server_requires_matching_bearer_token_on_agents() {
        let expected_token = "matching-keychain-token-0123456789abcdef";

        let spawn_mock = |expected_auth: String, agents_404: bool| {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock open-terminal");
            let port = listener.local_addr().unwrap().port();
            let handle = std::thread::spawn(move || {
                // Handle two requests: /health then /agents
                for _ in 0..2 {
                    if let Ok((mut stream, _)) = listener.accept() {
                        let mut buf = [0u8; 2048];
                        let n = std::io::Read::read(&mut stream, &mut buf).unwrap_or(0);
                        let req = String::from_utf8_lossy(&buf[..n]);
                        let first_line = req.lines().next().unwrap_or("");
                        let resp = if first_line.starts_with("GET /health ") {
                            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 11\r\nConnection: close\r\n\r\n{\"ok\":true}".to_string()
                        } else if first_line.starts_with("GET /agents ") {
                            if agents_404 {
                                "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                            } else {
                                let has_auth = req.lines().any(|line| {
                                    let lower = line.to_ascii_lowercase();
                                    lower.starts_with("authorization:")
                                        && line
                                            .split_once(':')
                                            .map(|(_, v)| v.trim())
                                            == Some(expected_auth.as_str())
                                });
                                if has_auth {
                                    "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: 13\r\nConnection: close\r\n\r\n{\"agents\":[]}".to_string()
                                } else {
                                    "HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                                }
                            }
                        } else {
                            "HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n".to_string()
                        };
                        let _ = stream.write_all(resp.as_bytes());
                    }
                }
            });
            (port, handle)
        };

        let client = loopback_client(2_000).expect("client");

        // Case 1: /health 200 + /agents 200 with matching Bearer token -> ok: true + token returned.
        let (ok_port, ok_thread) = spawn_mock(format!("Bearer {expected_token}"), false);
        let ok_base = format!("http://127.0.0.1:{ok_port}");
        let ok_res = check_already_running_agent(&client, &ok_base, expected_token, "devbox", None)
            .await
            .expect("should detect running server");
        assert!(ok_res.ok);
        assert!(ok_res.running);
        assert_eq!(ok_res.token.as_deref(), Some(expected_token));
        assert!(ok_res.error.is_none());
        let _ = ok_thread.join();

        // Case 2: /health 200 + /agents 401 (different key) -> ok: false, token omitted, clear error.
        let (bad_port, bad_thread) = spawn_mock("Bearer different-installer-key".to_string(), false);
        let bad_base = format!("http://127.0.0.1:{bad_port}");
        let bad_res =
            check_already_running_agent(&client, &bad_base, expected_token, "devbox", None)
                .await
                .expect("should report auth mismatch");
        assert!(!bad_res.ok);
        assert!(bad_res.running);
        assert!(bad_res.token.is_none());
        assert!(bad_res
            .error
            .as_deref()
            .unwrap_or("")
            .contains("different token"));
        let _ = bad_thread.join();

        // Case 3: /health 200 + /agents 404 (unrelated HTTP server) -> ok: false, token omitted.
        let (other_port, other_thread) = spawn_mock(String::new(), true);
        let other_base = format!("http://127.0.0.1:{other_port}");
        let other_res =
            check_already_running_agent(&client, &other_base, expected_token, "devbox", None)
                .await
                .expect("should reject unrelated service");
        assert!(!other_res.ok);
        assert!(!other_res.running);
        assert!(other_res.token.is_none());
        assert!(other_res.error.as_deref().unwrap_or("").contains("HTTP 404"));
        let _ = other_thread.join();
    }

    #[test]
    fn runtime_hub_capability_grants_remote_origin_and_blocks_foreign_origins() {
        let mut ctx = crate::app_context();
        let authority = ctx.runtime_authority_mut();
        let hub = Url::parse("https://hub.example.ts.net/").unwrap();
        authority
            .add_capability(build_hub_local_agent_capability(&hub))
            .expect("add runtime hub capability");

        let allowed_urls = [
            "https://hub.example.ts.net",
            "https://hub.example.ts.net/",
            "https://hub.example.ts.net/settings?tab=devices",
        ];
        for raw in allowed_urls {
            let origin = tauri::ipc::Origin::Remote {
                url: Url::parse(raw).unwrap(),
            };
            for cmd in [
                "check_local_agent_status",
                "start_local_agent",
                "detect_local_model_servers",
                "check_for_updates",
                "install_desktop_update",
                "get_autostart_enabled",
                "set_autostart_enabled",
                "get_desktop_shortcuts",
                "set_desktop_shortcuts",
                "reset_desktop_shortcuts",
                "take_pending_desktop_events",
                "open_popout_window",
                "get_offline_speech_status",
                "transcribe_offline_audio",
                "prepare_offline_speech_model",
                "set_active_runs_count",
                "list_wsl_distros",
            ] {
                assert!(
                    authority.resolve_access(cmd, "main", "main", &origin).is_some(),
                    "expected {cmd} allowed on {raw}"
                );
            }
            // Setup/session commands must stay denied on remote hub origins.
            for denied in [
                "desktop_login",
                "desktop_logout",
                "set_hub_url",
                "continue_without_sign_in",
                "get_desktop_status",
                "check_hub",
                "install_local_hub",
            ] {
                assert!(
                    authority.resolve_access(denied, "main", "main", &origin).is_none(),
                    "{denied} must not be allowed on remote origin {raw}"
                );
            }
        }

        let foreign = tauri::ipc::Origin::Remote {
            url: Url::parse("https://evil.example/").unwrap(),
        };
        for cmd in [
            "start_local_agent",
            "install_desktop_update",
            "set_autostart_enabled",
            "set_desktop_shortcuts",
            "take_pending_desktop_events",
            "open_popout_window",
            "get_offline_speech_status",
            "transcribe_offline_audio",
            "prepare_offline_speech_model",
            "set_active_runs_count",
            "list_wsl_distros",
        ] {
            assert!(
                authority.resolve_access(cmd, "main", "main", &foreign).is_none(),
                "{cmd} must be denied on foreign origin"
            );
            assert!(
                authority
                    .resolve_access(cmd, "popout-conv-1", "popout-conv-1", &tauri::ipc::Origin::Remote {
                        url: Url::parse("https://hub.example.ts.net/").unwrap(),
                    })
                    .is_none(),
                "{cmd} must be denied on non-main popout windows"
            );
        }

        let local_hub = Url::parse("http://127.0.0.1:8787/").unwrap();
        authority
            .add_capability(build_hub_local_agent_capability(&local_hub))
            .expect("add loopback hub capability");
        let local_origin = tauri::ipc::Origin::Remote {
            url: Url::parse("http://127.0.0.1:8787/").unwrap(),
        };
        assert!(
            authority
                .resolve_access("start_local_agent", "main", "main", &local_origin)
                .is_some()
        );
    }
}
