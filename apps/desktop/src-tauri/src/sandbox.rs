//! Fail-closed container and OS-native sandbox launchers for the local
//! `open-terminal` agent in Overseeker Desktop.
//!
//! Security invariants:
//! - `SandboxMode::None` (No Sandbox) is first-class and launches
//!   `open-terminal` directly on the host so live desktop workflows (such as
//!   SolidWorks / Autodesk COM automation) continue working unmodified.
//! - Whenever `SandboxMode` is `ReadOnly` or `Workspace`, launching MUST fail
//!   closed with an actionable remediation error if the workspace root is
//!   missing/unsafe or if no requested/supported sandbox backend is available.
//!   It NEVER silently downgrades to unsandboxed execution.
//! - Container and `bwrap` invocations always pass argv arrays via
//!   `Command::arg` / `Command::args` — never shell interpolation.
//! - macOS Seatbelt (`.sb`) profile generation rejects control characters and
//!   newlines, escapes `\` and `"` inside SBPL string literals, denies reads
//!   and writes of credential directories (`~/.ssh`, `~/.aws`, `~/.gnupg`,
//!   `~/Library/Keychains`, `~/.overseeker/etc`, `~/.overseeker/data`,
//!   `~/.kube`, `~/.docker`, `~/.config/gh`, `~/.netrc`, `~/.npmrc`,
//!   `~/.pypirc`), restricts writes strictly to `workspace_root` (in
//!   `Workspace` mode) and `temp_dir` (in `ReadOnly` mode: `temp_dir` only),
//!   redirects XDG data/state/cache dirs into `temp_dir`, allows child
//!   signaling within the same sandbox, and denies non-loopback
//!   `network-outbound` when `SandboxNetwork::None` while keeping loopback
//!   connects and local bind/listen working.
//! - The `OPEN_TERMINAL_API_KEY` bearer token is passed strictly via process
//!   environment inheritance (`-e OPEN_TERMINAL_API_KEY` for containers,
//!   `Command::env` for all backends) and NEVER appears in CLI arguments.

use std::collections::HashSet;
use std::ffi::OsStr;
use std::fs::OpenOptions;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};

use crate::local_agent::{
    build_open_terminal_command, encode_hex, find_tool_in_dirs, OpenTerminalLaunchSpec,
};
#[cfg(windows)]
use crate::local_agent::CREATE_NO_WINDOW;

/// Default container image for sandboxed Open Terminal instances.
/// Overridable via the `OPEN_TERMINAL_IMAGE` environment variable.
pub const DEFAULT_OPEN_TERMINAL_CONTAINER_IMAGE: &str = "ghcr.io/open-webui/open-terminal:latest";

/// Fixed container name used for sandboxed Open Terminal containers so
/// restarts and reinstalls can clean up any stale orphan container cleanly.
pub const OPEN_TERMINAL_CONTAINER_NAME: &str = "overseeker-open-terminal";

/// Maximum duration to wait when probing whether Docker / Podman daemon is
/// reachable during capability detection (`docker info` / `podman info`).
pub const CONTAINER_DAEMON_PROBE_TIMEOUT: Duration = Duration::from_secs(2);

/// Maximum duration to wait when stopping/removing a stale container before
/// relaunching.
const CONTAINER_CLEANUP_TIMEOUT: Duration = Duration::from_secs(5);

/// Clear actionable error returned whenever unimplemented `allowlist` network
/// mode is requested.
pub const ALLOWLIST_UNSUPPORTED_ERROR: &str = "Network allowlist mode is not yet enforced; use 'none' (macOS Seatbelt loopback-only) or 'full' (filesystem-isolated).";

/// Clear actionable error returned when Container mode is paired with
/// `network: 'none'`.
pub const CONTAINER_NETWORK_NONE_ERROR: &str = "Container sandbox does not support network 'none' (a container with --network=none cannot answer host health/hub requests); use network 'full' (filesystem-isolated with loopback/Tailscale -p port binding), or macOS Seatbelt for loopback-only network 'none'.";

/// Clear actionable error returned when Linux `bwrap` mode is paired with
/// `network: 'none'`.
pub const BWRAP_NETWORK_NONE_ERROR: &str = "Linux bubblewrap (bwrap) sandbox does not support network 'none' (--unshare-net isolates loopback and blocks host/hub health probes); use network 'full' (filesystem-isolated with loopback/Tailscale binding), or macOS Seatbelt for loopback-only network 'none'.";

/// Hardcoded system path for macOS Seatbelt (`sandbox-exec`).
pub const MACOS_SANDBOX_EXEC_PATH: &str = "/usr/bin/sandbox-exec";

/// Verified system paths for Linux `bubblewrap` (`bwrap`).
pub const VERIFIED_BWRAP_PATHS: &[&str] = &["/usr/bin/bwrap", "/bin/bwrap"];

/// Isolation level for a device node's Open Terminal runtime.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxMode {
    #[default]
    None,
    ReadOnly,
    Workspace,
}

/// Sandbox execution backend preference.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxBackend {
    #[default]
    Auto,
    Container,
    OsNative,
}

/// Outbound network policy for a sandboxed Open Terminal runtime.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxNetwork {
    #[default]
    None,
    Allowlist,
    Full,
}

/// Per-launch sandbox configuration passed into the desktop local-agent starter.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SandboxConfig {
    #[serde(default)]
    pub mode: SandboxMode,
    #[serde(default)]
    pub backend: SandboxBackend,
    #[serde(default)]
    pub network: SandboxNetwork,
    #[serde(default)]
    pub workspace_root: Option<PathBuf>,
}

impl Default for SandboxConfig {
    fn default() -> Self {
        Self {
            mode: SandboxMode::None,
            backend: SandboxBackend::Auto,
            network: SandboxNetwork::None,
            workspace_root: None,
        }
    }
}

/// Sandbox runtimes detected on this host.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub struct SandboxCapabilities {
    pub docker: Option<PathBuf>,
    pub podman: Option<PathBuf>,
    pub seatbelt: bool,
    pub bwrap: Option<PathBuf>,
}

/// Target operating system used for deterministic backend resolution and
/// cross-platform unit testing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HostPlatform {
    MacOs,
    Linux,
    Windows,
    Other,
}

impl HostPlatform {
    pub fn current() -> Self {
        if cfg!(target_os = "macos") {
            Self::MacOs
        } else if cfg!(target_os = "linux") {
            Self::Linux
        } else if cfg!(target_os = "windows") {
            Self::Windows
        } else {
            Self::Other
        }
    }
}

/// Concrete backend chosen after validating configuration and capabilities.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResolvedSandboxBackend {
    None,
    Container(PathBuf),
    MacOsSeatbelt,
    LinuxBwrap(PathBuf),
}

fn is_executable_system_file(path: &Path) -> bool {
    let Ok(meta) = std::fs::metadata(path) else {
        return false;
    };
    if !meta.is_file() {
        return false;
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

/// True only for verified system `bwrap` binary locations.
pub fn is_verified_system_bwrap(path: &Path) -> bool {
    path.to_str()
        .is_some_and(|s| VERIFIED_BWRAP_PATHS.contains(&s))
}

fn run_short_silent_command(program: &Path, args: &[&str], timeout: Duration) -> bool {
    let mut cmd = Command::new(program);
    cmd.args(args);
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

    let Ok(mut child) = cmd.spawn() else {
        return false;
    };
    let deadline = Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// Probe whether a Docker or Podman daemon is actually reachable by running
/// `<runtime> info` with a bounded timeout so stopped Docker Desktop installs
/// fall back cleanly to OS-native sandboxing under `Auto`.
pub fn is_container_daemon_reachable(runtime: &Path, timeout: Duration) -> bool {
    run_short_silent_command(runtime, &["info"], timeout)
}

/// Best-effort stop/remove of any stale `overseeker-open-terminal` container
/// before launching or after a failed startup so containers are never orphaned.
pub fn cleanup_stale_open_terminal_container(runtime: &Path) {
    let _ = run_short_silent_command(
        runtime,
        &["rm", "-f", OPEN_TERMINAL_CONTAINER_NAME],
        CONTAINER_CLEANUP_TIMEOUT,
    );
}

/// Detect available container (`docker`/`podman` with live daemon probe) and
/// OS-native (`sandbox-exec`/`bwrap`) sandbox capabilities on this host.
pub fn detect_sandbox_capabilities(dirs: &[PathBuf]) -> SandboxCapabilities {
    let docker = find_tool_in_dirs("docker", dirs, cfg!(windows))
        .filter(|p| is_container_daemon_reachable(p, CONTAINER_DAEMON_PROBE_TIMEOUT));
    let podman = find_tool_in_dirs("podman", dirs, cfg!(windows))
        .filter(|p| is_container_daemon_reachable(p, CONTAINER_DAEMON_PROBE_TIMEOUT));
    let seatbelt = cfg!(target_os = "macos")
        && is_executable_system_file(Path::new(MACOS_SANDBOX_EXEC_PATH));
    let bwrap = if cfg!(target_os = "linux") {
        VERIFIED_BWRAP_PATHS
            .iter()
            .map(PathBuf::from)
            .find(|p| is_executable_system_file(p))
    } else {
        None
    };

    SandboxCapabilities {
        docker,
        podman,
        seatbelt,
        bwrap,
    }
}

/// Cached effective process UID on Unix (without external `libc` dependency).
#[cfg(unix)]
pub(crate) fn current_process_uid() -> Option<u32> {
    static CACHED_UID: OnceLock<Option<u32>> = OnceLock::new();
    *CACHED_UID.get_or_init(|| {
        use std::os::unix::fs::{MetadataExt, OpenOptionsExt};
        let mut rand_bytes = [0u8; 8];
        if getrandom::fill(&mut rand_bytes).is_ok() {
            let probe = std::env::temp_dir().join(format!(
                ".overseeker-uid-probe-{}",
                encode_hex(&rand_bytes)
            ));
            if let Ok(file) = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&probe)
            {
                let uid = file.metadata().ok().map(|m| m.uid());
                drop(file);
                let _ = std::fs::remove_file(&probe);
                if uid.is_some() {
                    return uid;
                }
            }
        }
        std::env::var("HOME")
            .ok()
            .and_then(|h| std::fs::metadata(h).ok())
            .map(|m| m.uid())
    })
}

fn strip_windows_verbatim_prefix(raw: &str) -> Result<&str, String> {
    if let Some(rest) = raw.strip_prefix(r"\\?\") {
        let lower_prefix = rest.get(..4).map(str::to_ascii_lowercase);
        if rest.eq_ignore_ascii_case("unc")
            || lower_prefix.as_deref() == Some(r"unc\")
            || lower_prefix.as_deref() == Some("unc/")
        {
            return Err(
                "Sandbox workspace root must be an absolute path (relative, UNC, and '~' paths are rejected)."
                    .to_string(),
            );
        }
        if !is_windows_drive_abs(rest) {
            return Err(
                "Sandbox workspace root must be an absolute path (relative, UNC, and '~' paths are rejected)."
                    .to_string(),
            );
        }
        return Ok(rest);
    }
    Ok(raw)
}

fn is_windows_drive_abs(raw: &str) -> bool {
    let bytes = raw.as_bytes();
    bytes.len() >= 3
        && bytes[0].is_ascii_alphabetic()
        && bytes[1] == b':'
        && (bytes[2] == b'\\' || bytes[2] == b'/')
}

fn strip_trailing_separators(raw: &str, is_windows: bool) -> String {
    if is_windows {
        let prefix = &raw[..3];
        let rest = raw[3..].trim_end_matches(['\\', '/']);
        if rest.is_empty() {
            prefix.to_string()
        } else {
            format!("{prefix}{rest}")
        }
    } else {
        let trimmed = raw.trim_end_matches('/');
        if trimmed.is_empty() {
            "/".to_string()
        } else {
            trimmed.to_string()
        }
    }
}

fn check_not_root_or_home_str(raw: &str) -> Result<String, String> {
    if raw.is_empty() || raw.trim().is_empty() {
        return Err("Sandbox workspace root must not be empty.".to_string());
    }
    if raw.chars().any(|c| c.is_control() || c == '\0') {
        return Err(
            "Sandbox workspace root must not contain control characters or newlines.".to_string(),
        );
    }

    let raw = strip_windows_verbatim_prefix(raw)?;

    let is_win = is_windows_drive_abs(raw);
    let is_posix = raw.starts_with('/') && !raw.starts_with("//");
    if !is_win && !is_posix {
        return Err(
            "Sandbox workspace root must be an absolute path (relative, UNC, and '~' paths are rejected)."
                .to_string(),
        );
    }

    // Reject path traversal (`..`) and unnormalized current-dir (`.`) segments.
    let segments: Vec<&str> = if is_win {
        raw[3..]
            .split(['\\', '/'])
            .filter(|s| !s.is_empty())
            .collect()
    } else {
        raw.split('/').filter(|s| !s.is_empty()).collect()
    };

    for seg in &segments {
        if *seg == ".." {
            return Err(
                "Sandbox workspace root must not contain '..' path traversal components."
                    .to_string(),
            );
        }
        if *seg == "." {
            return Err(
                "Sandbox workspace root must be normalized without '.' path components."
                    .to_string(),
            );
        }
    }

    // Reject filesystem roots (`/` or `C:\` / `C:/`).
    if segments.is_empty() {
        return Err(
            "Refusing to mount filesystem root as sandbox workspace; choose a dedicated project directory."
                .to_string(),
        );
    }

    // Reject bare home directories (`/Users/<user>`, `/home/<user>`, `/root`, `C:\Users\<user>`),
    // case-insensitively so case-insensitive filesystems (macOS APFS, Windows NTFS) cannot bypass.
    if is_win {
        if segments[0].eq_ignore_ascii_case("users") && segments.len() <= 2 {
            return Err(
                "Refusing to mount a Windows home directory as sandbox workspace; choose a dedicated project subdirectory."
                    .to_string(),
            );
        }
    } else {
        let is_bare_home = (segments[0].eq_ignore_ascii_case("users") && segments.len() <= 2)
            || (segments[0].eq_ignore_ascii_case("home") && segments.len() <= 2)
            || (segments[0].eq_ignore_ascii_case("root") && segments.len() == 1);
        if is_bare_home {
            return Err(
                "Refusing to mount a home directory as sandbox workspace; choose a dedicated project subdirectory."
                    .to_string(),
            );
        }
    }

    let normalized = strip_trailing_separators(raw, is_win);

    // Also reject exact matches against the current process's $HOME / $USERPROFILE
    // (case-insensitive for APFS / NTFS parity).
    for var in ["HOME", "USERPROFILE"] {
        if let Ok(home_val) = std::env::var(var) {
            let trimmed_home = home_val.trim();
            if trimmed_home.is_empty() {
                continue;
            }
            let home_is_win = is_windows_drive_abs(trimmed_home);
            let norm_home = strip_trailing_separators(trimmed_home, home_is_win);
            let matches_home = if is_win || home_is_win {
                normalized
                    .replace('/', "\\")
                    .eq_ignore_ascii_case(&norm_home.replace('/', "\\"))
            } else {
                normalized.eq_ignore_ascii_case(&norm_home)
            };
            if matches_home {
                return Err(
                    "Refusing to mount your home directory ($HOME / $USERPROFILE) as sandbox workspace; choose a dedicated project subdirectory."
                        .to_string(),
                );
            }
        }
    }

    Ok(normalized)
}

/// Validate a sandbox workspace root path.
///
/// Rejects empty paths, relative paths, `..` traversal components, control
/// characters / newlines, filesystem roots (`/` or `C:\`), bare home
/// directories (`/Users/<user>`, `/home/<user>`, `C:\Users\<user>`, `/root`,
/// `$HOME`, `$USERPROFILE`), and existing symlinks whose canonical target
/// escapes to root or a home directory.
pub fn validate_workspace_root(path: &Path) -> Result<PathBuf, String> {
    let raw = path
        .to_str()
        .ok_or_else(|| "Sandbox workspace root must be valid UTF-8.".to_string())?;

    if path
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Err(
            "Sandbox workspace root must not contain '..' path traversal components.".to_string(),
        );
    }

    let normalized = check_not_root_or_home_str(raw)?;
    let normalized_path = PathBuf::from(&normalized);

    // If the path (or symlink) exists on disk, canonicalize it to block symlink
    // escapes pointing to `/` or `$HOME`, strip any Windows `\\?\` verbatim
    // prefix (still rejecting `\\?\UNC\`), and verify it is a directory.
    if std::fs::symlink_metadata(&normalized_path).is_ok() {
        let canonical = std::fs::canonicalize(&normalized_path).map_err(|e| {
            format!(
                "Sandbox workspace root could not be resolved (broken symlink or inaccessible): {e}"
            )
        })?;
        let canonical_str = canonical
            .to_str()
            .ok_or_else(|| "Canonical sandbox workspace root must be valid UTF-8.".to_string())?;
        let stripped_canonical = strip_windows_verbatim_prefix(canonical_str)?;
        let checked_canonical = check_not_root_or_home_str(stripped_canonical)?;
        let meta = std::fs::metadata(&canonical).map_err(|e| {
            format!("Sandbox workspace root metadata unavailable: {e}")
        })?;
        if !meta.is_dir() {
            return Err("Sandbox workspace root must be a directory.".to_string());
        }
        return Ok(PathBuf::from(checked_canonical));
    }

    Ok(normalized_path)
}

/// Validate a sandbox workspace root path AND require that it already exists on
/// disk as a directory, returning its canonicalized path (with Windows `\\?\`
/// stripped) so Seatbelt profiles, `current_dir`, `bwrap`, and Docker `-v`
/// always see a real canonical directory (e.g. `/private/tmp/...` on macOS).
pub fn validate_existing_workspace_root(path: &Path) -> Result<PathBuf, String> {
    let validated = validate_workspace_root(path)?;
    if std::fs::symlink_metadata(&validated).is_err() {
        return Err(format!(
            "Sandbox workspace root '{}' does not exist. Create the directory first or choose an existing project directory.",
            validated.display()
        ));
    }
    let canonical = std::fs::canonicalize(&validated).map_err(|e| {
        format!(
            "Sandbox workspace root '{}' could not be resolved: {e}",
            validated.display()
        )
    })?;
    let canonical_str = canonical
        .to_str()
        .ok_or_else(|| "Canonical sandbox workspace root must be valid UTF-8.".to_string())?;
    let stripped = strip_windows_verbatim_prefix(canonical_str)?;
    let checked = check_not_root_or_home_str(stripped)?;
    let meta = std::fs::metadata(&canonical)
        .map_err(|e| format!("Sandbox workspace root metadata unavailable: {e}"))?;
    if !meta.is_dir() {
        return Err("Sandbox workspace root must be a directory.".to_string());
    }
    Ok(PathBuf::from(checked))
}

fn validate_temp_dir(path: &Path) -> Result<PathBuf, String> {
    let raw = path
        .to_str()
        .ok_or_else(|| "Sandbox temp directory must be valid UTF-8.".to_string())?;
    if raw.is_empty() || raw.trim().is_empty() {
        return Err("Sandbox temp directory must not be empty.".to_string());
    }
    if raw.chars().any(|c| c.is_control() || c == '\0') {
        return Err(
            "Sandbox temp directory must not contain control characters or newlines.".to_string(),
        );
    }
    if !raw.starts_with('/') || raw.starts_with("//") {
        return Err("Sandbox temp directory must be an absolute POSIX path.".to_string());
    }
    let segments: Vec<&str> = raw.split('/').filter(|s| !s.is_empty()).collect();
    if segments.is_empty() {
        return Err("Refusing to allow writes to filesystem root '/' as temp directory.".to_string());
    }
    if segments.iter().any(|s| *s == ".." || *s == ".") {
        return Err(
            "Sandbox temp directory must not contain '.' or '..' components.".to_string(),
        );
    }
    Ok(PathBuf::from(strip_trailing_separators(raw, false)))
}

fn escape_sbpl_string(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("SBPL string literal must not be empty.".to_string());
    }
    if raw.chars().any(|c| c.is_control() || c == '\0') {
        return Err(
            "SBPL string literal must not contain control characters or newlines.".to_string(),
        );
    }
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str(r"\\"),
            '"' => out.push_str(r#"\""#),
            _ => out.push(ch),
        }
    }
    Ok(out)
}

/// Generate a macOS Seatbelt (`.sb`) profile for running `open-terminal`.
///
/// - Rejects `SandboxMode::None`, `SandboxNetwork::Allowlist`, control
///   characters/newlines, and invalid workspace/temp paths.
/// - Properly escapes `\` and `"` in all SBPL string literals.
/// - Denies reads and writes of `~/.ssh`, `~/.aws`, `~/.gnupg`,
///   `~/Library/Keychains`, `~/.overseeker/etc`, `~/.overseeker/data`,
///   `~/.kube`, `~/.docker`, `~/.config/gh`, `~/.netrc`, `~/.npmrc`, and
///   `~/.pypirc`.
/// - Restricts file writes strictly to `workspace_root` (in `Workspace` mode)
///   plus `temp_dir` (in `ReadOnly` mode: `temp_dir` only) and PTY/TTY/null
///   device nodes.
/// - Allows child signaling within the same sandbox (`(target same-sandbox)`).
/// - When `network == SandboxNetwork::None`, allows local bind/inbound, local
///   Unix sockets, and loopback outbound (`localhost:*`) while denying all
///   non-loopback outbound network traffic.
pub fn generate_seatbelt_profile(
    mode: SandboxMode,
    network: SandboxNetwork,
    workspace_root: &Path,
    temp_dir: &Path,
) -> Result<String, String> {
    if mode == SandboxMode::None {
        return Err(
            "Seatbelt profile generation requires a sandboxed mode (read-only or workspace)."
                .to_string(),
        );
    }
    if network == SandboxNetwork::Allowlist {
        return Err(ALLOWLIST_UNSUPPORTED_ERROR.to_string());
    }

    let validated_workspace = validate_workspace_root(workspace_root)?;
    let validated_temp = validate_temp_dir(temp_dir)?;

    let ws_str = validated_workspace
        .to_str()
        .ok_or_else(|| "Workspace root must be valid UTF-8.".to_string())?;
    let temp_str = validated_temp
        .to_str()
        .ok_or_else(|| "Temp directory must be valid UTF-8.".to_string())?;

    let escaped_ws = escape_sbpl_string(ws_str)?;
    let escaped_temp = escape_sbpl_string(temp_str)?;

    // Also resolve canonical temp_dir if it exists and differs (e.g. macOS
    // `/var/folders/...` -> `/private/var/folders/...` or `/tmp/...` -> `/private/tmp/...`).
    let canonical_temp_escaped = std::fs::canonicalize(&validated_temp)
        .ok()
        .and_then(|p| p.to_str().map(str::to_owned))
        .filter(|s| s != temp_str && !s.is_empty() && s != "/")
        .map(|s| escape_sbpl_string(&s))
        .transpose()?;

    let mut write_targets = Vec::new();
    if mode == SandboxMode::Workspace {
        write_targets.push(format!("  (subpath \"{escaped_ws}\")"));
    }
    write_targets.push(format!("  (subpath \"{escaped_temp}\")"));
    if let Some(canon_temp) = canonical_temp_escaped {
        write_targets.push(format!("  (subpath \"{canon_temp}\")"));
    }
    write_targets.push("  (literal \"/dev/null\")".to_string());
    write_targets.push("  (literal \"/dev/zero\")".to_string());
    write_targets.push("  (literal \"/dev/tty\")".to_string());
    write_targets.push("  (literal \"/dev/ptmx\")".to_string());
    write_targets.push("  (regex #\"^/dev/ttys[0-9]+$\")".to_string());

    const HOME_SECRET_SUBPATHS: &[&str] = &[
        ".ssh",
        ".aws",
        ".gnupg",
        "Library/Keychains",
        ".overseeker/etc",
        ".overseeker/data",
        ".kube",
        ".docker",
        ".config/gh",
        ".netrc",
        ".npmrc",
        ".pypirc",
    ];

    let mut home_deny_lines = vec![
        "  (regex #\"^/Users/[^/]+/\\.ssh(/|$)\")".to_string(),
        "  (regex #\"^/Users/[^/]+/\\.aws(/|$)\")".to_string(),
        "  (regex #\"^/Users/[^/]+/\\.gnupg(/|$)\")".to_string(),
        "  (regex #\"^/Users/[^/]+/Library/Keychains(/|$)\")".to_string(),
        "  (regex #\"^/Users/[^/]+/\\.overseeker/etc(/|$)\")".to_string(),
        "  (regex #\"^/Users/[^/]+/\\.overseeker/data(/|$)\")".to_string(),
        "  (regex #\"^/Users/[^/]+/\\.kube(/|$)\")".to_string(),
        "  (regex #\"^/Users/[^/]+/\\.docker(/|$)\")".to_string(),
        "  (regex #\"^/Users/[^/]+/\\.config/gh(/|$)\")".to_string(),
        "  (regex #\"^/Users/[^/]+/\\.netrc(/|$)\")".to_string(),
        "  (regex #\"^/Users/[^/]+/\\.npmrc(/|$)\")".to_string(),
        "  (regex #\"^/Users/[^/]+/\\.pypirc(/|$)\")".to_string(),
    ];

    if let Ok(home_raw) = std::env::var("HOME") {
        let trimmed = home_raw.trim();
        if trimmed.starts_with('/')
            && !trimmed.starts_with("//")
            && trimmed != "/"
            && !trimmed.chars().any(|c| c.is_control() || c == '\0')
        {
            let norm_home = strip_trailing_separators(trimmed, false);
            let mut home_variants = Vec::new();
            if norm_home != "/" {
                home_variants.push(norm_home.clone());
                if let Ok(canon) = std::fs::canonicalize(&norm_home) {
                    if let Some(canon_str) = canon.to_str() {
                        let norm_canon = strip_trailing_separators(canon_str, false);
                        if norm_canon != "/" && norm_canon != norm_home {
                            home_variants.push(norm_canon);
                        }
                    }
                }
            }
            for home_base in home_variants {
                for secret_sub in HOME_SECRET_SUBPATHS {
                    let full = format!("{home_base}/{secret_sub}");
                    if let Ok(escaped) = escape_sbpl_string(&full) {
                        home_deny_lines.push(format!("  (subpath \"{escaped}\")"));
                    }
                }
            }
        }
    }

    let network_block = match network {
        SandboxNetwork::None => concat!(
            ";; Allow open-terminal HTTP server bind/listen on local interfaces,\n",
            ";; local Unix IPC, and loopback outbound (health, Ollama/Unsloth,\n",
            ";; local hub MCP callbacks), while denying external/LAN egress.\n",
            "(allow network-bind)\n",
            "(allow network-inbound)\n",
            "(allow network* (local unix))\n",
            "(deny network-outbound)\n",
            "(allow network-outbound (remote unix-socket))\n",
            "(allow network-outbound (remote ip \"localhost:*\"))"
        ),
        SandboxNetwork::Full => concat!(
            ";; Allow open-terminal HTTP server bind/listen and outbound network access.\n",
            "(allow network-bind)\n",
            "(allow network-inbound)\n",
            "(allow network* (local unix))\n",
            "(allow network-outbound)"
        ),
        SandboxNetwork::Allowlist => unreachable!(),
    };

    let mode_label = match mode {
        SandboxMode::ReadOnly => "read-only",
        SandboxMode::Workspace => "workspace",
        SandboxMode::None => unreachable!(),
    };

    Ok(format!(
        "(version 1)\n\
         ;; Overseeker macOS Seatbelt profile (mode: {mode_label})\n\
         (deny default)\n\
         \n\
         ;; Process & runtime primitives required by open-terminal\n\
         (allow process-exec)\n\
         (allow process-fork)\n\
         (allow signal (target same-sandbox))\n\
         (allow sysctl-read)\n\
         (allow mach-lookup)\n\
         (allow ipc-posix-shm)\n\
         (allow file-ioctl (literal \"/dev/ptmx\") (literal \"/dev/tty\") (regex #\"^/dev/ttys[0-9]+$\"))\n\
         \n\
         ;; Allow system/runtime reads while keeping writes strictly scoped\n\
         (allow file-read*)\n\
         (allow file-write*\n\
         {writes})\n\
         \n\
         ;; Always deny access to user credential stores (last rule wins)\n\
         (deny file-read* file-write*\n\
         {denies})\n\
         \n\
         {network_block}\n",
        writes = write_targets.join("\n"),
        denies = home_deny_lines.join("\n"),
    ))
}

/// Resolve which concrete backend will execute for `(cfg, caps, platform)`.
/// Fails closed whenever `cfg.mode != SandboxMode::None` and the requested
/// network policy or sandbox backend is unsupported or unavailable.
pub fn resolve_sandbox_backend(
    cfg: &SandboxConfig,
    caps: &SandboxCapabilities,
    platform: HostPlatform,
) -> Result<ResolvedSandboxBackend, String> {
    if cfg.mode == SandboxMode::None {
        return Ok(ResolvedSandboxBackend::None);
    }

    if cfg.network == SandboxNetwork::Allowlist {
        return Err(ALLOWLIST_UNSUPPORTED_ERROR.to_string());
    }

    match cfg.backend {
        SandboxBackend::Container => {
            let Some(runtime) = caps.docker.as_ref().or(caps.podman.as_ref()) else {
                return Err(
                    "Container sandbox requested, but neither Docker nor Podman is available and running. Start or install Docker Desktop / Podman, choose OS-native sandbox (macOS/Linux), or switch this device to No Sandbox."
                        .to_string(),
                );
            };
            if cfg.network == SandboxNetwork::None {
                return Err(CONTAINER_NETWORK_NONE_ERROR.to_string());
            }
            Ok(ResolvedSandboxBackend::Container(runtime.clone()))
        }
        SandboxBackend::OsNative => match platform {
            HostPlatform::Windows => Err(
                "OS-native sandbox is not supported on Windows; select Container mode (Docker Desktop / WSL2) or switch this device to No Sandbox."
                    .to_string(),
            ),
            HostPlatform::MacOs => {
                if caps.seatbelt {
                    Ok(ResolvedSandboxBackend::MacOsSeatbelt)
                } else {
                    Err(
                        "macOS OS-native sandbox (/usr/bin/sandbox-exec) is unavailable on this host. Install Docker/Podman for Container mode or switch this device to No Sandbox."
                            .to_string(),
                    )
                }
            }
            HostPlatform::Linux => {
                let Some(bwrap) = caps.bwrap.as_ref() else {
                    return Err(
                        "Linux OS-native sandbox requires bubblewrap (/usr/bin/bwrap), which was not found. Install bubblewrap, select Container mode (Docker/Podman), or switch this device to No Sandbox."
                            .to_string(),
                    );
                };
                if !is_verified_system_bwrap(bwrap) {
                    return Err(format!(
                        "Refusing to execute unverified bwrap binary at '{}'; only verified system paths (/usr/bin/bwrap or /bin/bwrap) are allowed.",
                        bwrap.display()
                    ));
                }
                if cfg.network == SandboxNetwork::None {
                    return Err(BWRAP_NETWORK_NONE_ERROR.to_string());
                }
                Ok(ResolvedSandboxBackend::LinuxBwrap(bwrap.clone()))
            }
            HostPlatform::Other => Err(
                "OS-native sandbox is not supported on this operating system; select Container mode (Docker/Podman) or switch this device to No Sandbox."
                    .to_string(),
            ),
        },
        SandboxBackend::Auto => {
            if cfg.network == SandboxNetwork::None {
                return match platform {
                    HostPlatform::MacOs if caps.seatbelt => {
                        Ok(ResolvedSandboxBackend::MacOsSeatbelt)
                    }
                    HostPlatform::MacOs => {
                        if caps.docker.is_some() || caps.podman.is_some() {
                            Err(CONTAINER_NETWORK_NONE_ERROR.to_string())
                        } else {
                            Err(
                                "No sandbox backend is available on macOS (Docker, Podman, and /usr/bin/sandbox-exec were not found). Install Docker Desktop / Podman or switch this device to No Sandbox."
                                    .to_string(),
                            )
                        }
                    }
                    HostPlatform::Linux => {
                        if caps.docker.is_some() || caps.podman.is_some() {
                            Err(CONTAINER_NETWORK_NONE_ERROR.to_string())
                        } else if let Some(bwrap) = caps.bwrap.as_ref() {
                            if !is_verified_system_bwrap(bwrap) {
                                return Err(format!(
                                    "Refusing to execute unverified bwrap binary at '{}'; only verified system paths (/usr/bin/bwrap or /bin/bwrap) are allowed.",
                                    bwrap.display()
                                ));
                            }
                            Err(BWRAP_NETWORK_NONE_ERROR.to_string())
                        } else {
                            Err(
                                "No sandbox backend is available on Linux (Docker, Podman, and /usr/bin/bwrap were not found). Install Docker/Podman or bubblewrap, or switch this device to No Sandbox."
                                    .to_string(),
                            )
                        }
                    }
                    HostPlatform::Windows => {
                        if caps.docker.is_some() || caps.podman.is_some() {
                            Err(CONTAINER_NETWORK_NONE_ERROR.to_string())
                        } else {
                            Err(
                                "No sandbox backend is available on Windows (Docker/Podman not found, and OS-native sandbox is not supported on Windows). Install Docker Desktop (WSL2) for Container mode or switch this device to No Sandbox."
                                    .to_string(),
                            )
                        }
                    }
                    HostPlatform::Other => Err(
                        "No sandbox backend is available (Docker, Podman, and OS-native sandbox were not found). Install Docker Desktop / Podman or switch this device to No Sandbox."
                            .to_string(),
                    ),
                };
            }

            // `network == Full`: prefer Container when Docker/Podman daemon is reachable,
            // otherwise fall back to OS-native Seatbelt (macOS) or bwrap (Linux).
            if let Some(runtime) = caps.docker.as_ref().or(caps.podman.as_ref()) {
                return Ok(ResolvedSandboxBackend::Container(runtime.clone()));
            }
            match platform {
                HostPlatform::MacOs if caps.seatbelt => Ok(ResolvedSandboxBackend::MacOsSeatbelt),
                HostPlatform::Linux => {
                    if let Some(bwrap) = caps.bwrap.as_ref() {
                        if !is_verified_system_bwrap(bwrap) {
                            return Err(format!(
                                "Refusing to execute unverified bwrap binary at '{}'; only verified system paths (/usr/bin/bwrap or /bin/bwrap) are allowed.",
                                bwrap.display()
                            ));
                        }
                        Ok(ResolvedSandboxBackend::LinuxBwrap(bwrap.clone()))
                    } else {
                        Err(
                            "No sandbox backend is available on Linux (Docker, Podman, and /usr/bin/bwrap were not found). Install Docker/Podman or bubblewrap, or switch this device to No Sandbox."
                                .to_string(),
                        )
                    }
                }
                HostPlatform::Windows => Err(
                    "No sandbox backend is available on Windows (Docker/Podman not found, and OS-native sandbox is not supported on Windows). Install Docker Desktop (WSL2) for Container mode or switch this device to No Sandbox."
                        .to_string(),
                ),
                _ => Err(
                    "No sandbox backend is available (Docker, Podman, and OS-native sandbox were not found). Install Docker Desktop / Podman or switch this device to No Sandbox."
                        .to_string(),
                ),
            }
        }
    }
}

fn resolve_container_image() -> String {
    if let Ok(raw) = std::env::var("OPEN_TERMINAL_IMAGE") {
        let trimmed = raw.trim();
        if !trimmed.is_empty()
            && !trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
        {
            return trimmed.to_string();
        }
    }
    DEFAULT_OPEN_TERMINAL_CONTAINER_IMAGE.to_string()
}

fn apply_silent_background_stdio(cmd: &mut Command) {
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
}

fn validate_bind_host_arg(host: &str) -> Result<&str, String> {
    let trimmed = host.trim();
    if trimmed.is_empty()
        || trimmed
            .chars()
            .any(|c| c.is_control() || c.is_whitespace())
    {
        return Err("Invalid bind host for sandboxed Open Terminal.".to_string());
    }
    Ok(trimmed)
}

fn build_container_command(
    runtime: &Path,
    spec: &OpenTerminalLaunchSpec,
    cfg: &SandboxConfig,
    workspace_root: &Path,
) -> Result<Command, String> {
    let bind_host = validate_bind_host_arg(&spec.host)?;
    let port_str = spec.port.to_string();
    let mount_access = match cfg.mode {
        SandboxMode::ReadOnly => "ro",
        SandboxMode::Workspace => "rw",
        SandboxMode::None => {
            return Err("Container command requires a sandboxed mode.".to_string());
        }
    };
    match cfg.network {
        SandboxNetwork::Full => {}
        SandboxNetwork::Allowlist => {
            return Err(ALLOWLIST_UNSUPPORTED_ERROR.to_string());
        }
        SandboxNetwork::None => {
            return Err(CONTAINER_NETWORK_NONE_ERROR.to_string());
        }
    }

    let volume_arg = format!("{}:/workspace:{mount_access}", workspace_root.display());
    let container_host = "0.0.0.0";
    let publish_host = if bind_host.contains(':') && !bind_host.starts_with('[') {
        format!("[{bind_host}]")
    } else {
        bind_host.to_string()
    };
    let image = resolve_container_image();

    let mut cmd = Command::new(runtime);
    cmd.args([
        "run",
        "--rm",
        "--name",
        OPEN_TERMINAL_CONTAINER_NAME,
        "--entrypoint",
        "open-terminal",
        "--cap-drop=ALL",
        "--security-opt=no-new-privileges",
        "--read-only",
        "--tmpfs",
        "/tmp:rw,noexec,nosuid,size=512m",
        "--tmpfs",
        "/home/user:rw,nosuid,size=256m",
        "--pids-limit",
        "256",
        "--memory",
        "2g",
        "-p",
        &format!("{publish_host}:{port_str}:{port_str}"),
        "-v",
        &volume_arg,
        "-w",
        "/workspace",
        "-e",
        "HOME=/tmp",
        "-e",
        "XDG_DATA_HOME=/tmp/.local/share",
        "-e",
        "XDG_STATE_HOME=/tmp/.local/state",
        "-e",
        "XDG_CACHE_HOME=/tmp/.cache",
    ]);

    // Pass secrets strictly by env-name inheritance (`-e KEY`, never `-e KEY=VAL`).
    cmd.args(["-e", "OPEN_TERMINAL_API_KEY"]);
    cmd.args(["-e", "OPEN_TERMINAL_HOST"]);
    cmd.args(["-e", "OPEN_TERMINAL_PORT"]);
    if spec.cors_origin.is_some() {
        cmd.args(["-e", "OPEN_TERMINAL_CORS_ALLOWED_ORIGINS"]);
    }

    cmd.arg(&image);
    cmd.args([
        "run",
        "--host",
        container_host,
        "--port",
        &port_str,
    ]);

    cmd.env("OPEN_TERMINAL_API_KEY", &spec.token);
    cmd.env("OPEN_TERMINAL_HOST", container_host);
    cmd.env("OPEN_TERMINAL_PORT", &port_str);
    if let Some(origin) = &spec.cors_origin {
        cmd.env("OPEN_TERMINAL_CORS_ALLOWED_ORIGINS", origin);
    }
    if let Some(path) = &spec.augmented_path {
        cmd.env("PATH", path);
    }

    apply_silent_background_stdio(&mut cmd);
    Ok(cmd)
}

fn ensure_private_dir(path: &Path) -> Result<(), String> {
    if let Ok(meta) = std::fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(format!(
                "Refusing to use symlinked sandbox directory '{}'.",
                path.display()
            ));
        }
        if !meta.is_dir() {
            return Err(format!(
                "Expected sandbox directory at '{}', found non-directory.",
                path.display()
            ));
        }
    } else {
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            let mut builder = std::fs::DirBuilder::new();
            builder.recursive(true).mode(0o700);
            builder.create(path).map_err(|e| {
                format!(
                    "cannot create private sandbox directory '{}': {e}",
                    path.display()
                )
            })?;
        }
        #[cfg(not(unix))]
        {
            std::fs::create_dir_all(path).map_err(|e| {
                format!(
                    "cannot create private sandbox directory '{}': {e}",
                    path.display()
                )
            })?;
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o700)).map_err(|e| {
            format!(
                "cannot enforce 0700 permissions on sandbox directory '{}': {e}",
                path.display()
            )
        })?;
    }
    Ok(())
}

fn prepare_seatbelt_xdg_dirs(temp_dir: &Path) -> Result<(PathBuf, PathBuf, PathBuf), String> {
    let base = temp_dir.join("overseeker-sandbox-xdg");
    let data = base.join("data");
    let state = base.join("state");
    let cache = base.join("cache");
    ensure_private_dir(&base)?;
    ensure_private_dir(&data)?;
    ensure_private_dir(&state)?;
    ensure_private_dir(&cache)?;
    Ok((data, state, cache))
}

fn write_private_seatbelt_profile_file(profile: &str) -> Result<PathBuf, String> {
    let base_tmp = std::env::temp_dir();
    let mut rand_bytes = [0u8; 16];
    getrandom::fill(&mut rand_bytes)
        .map_err(|e| format!("OS random generator unavailable for Seatbelt profile: {e}"))?;
    let tmp_path = base_tmp.join(format!(
        ".overseeker-seatbelt-{}.sb.tmp",
        encode_hex(&rand_bytes)
    ));

    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }

    let mut file = opts
        .open(&tmp_path)
        .map_err(|e| format!("cannot create private Seatbelt profile file: {e}"))?;

    let write_result = (|| -> Result<PathBuf, String> {
        #[cfg(unix)]
        let final_name = {
            use std::os::unix::fs::{MetadataExt, PermissionsExt};
            std::fs::set_permissions(&tmp_path, std::fs::Permissions::from_mode(0o600)).map_err(
                |e| format!("cannot enforce 0600 permissions on Seatbelt profile: {e}"),
            )?;
            let uid = file
                .metadata()
                .map(|m| m.uid())
                .ok()
                .or_else(current_process_uid);
            match uid {
                Some(uid) => format!("overseeker-seatbelt-{uid}.sb"),
                None => "overseeker-seatbelt.sb".to_string(),
            }
        };
        #[cfg(not(unix))]
        let final_name = "overseeker-seatbelt.sb".to_string();

        file.write_all(profile.as_bytes())
            .map_err(|e| format!("cannot write Seatbelt profile: {e}"))?;
        file.flush()
            .map_err(|e| format!("cannot flush Seatbelt profile: {e}"))?;
        drop(file);

        let final_path = base_tmp.join(final_name);
        std::fs::rename(&tmp_path, &final_path)
            .map_err(|e| format!("cannot atomically install Seatbelt profile: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&final_path, std::fs::Permissions::from_mode(0o600));
        }
        Ok(final_path)
    })();

    if write_result.is_err() {
        let _ = std::fs::remove_file(&tmp_path);
    }
    write_result
}

fn build_seatbelt_command(
    spec: &OpenTerminalLaunchSpec,
    cfg: &SandboxConfig,
    workspace_root: &Path,
) -> Result<Command, String> {
    let temp_dir = std::env::temp_dir();
    let profile = generate_seatbelt_profile(cfg.mode, cfg.network, workspace_root, &temp_dir)?;
    let profile_path = write_private_seatbelt_profile_file(&profile)?;
    let (xdg_data, xdg_state, xdg_cache) = prepare_seatbelt_xdg_dirs(&temp_dir)?;
    let port_str = spec.port.to_string();

    let mut cmd = Command::new(MACOS_SANDBOX_EXEC_PATH);
    cmd.arg("-f");
    cmd.arg(&profile_path);
    cmd.arg(&spec.binary);
    cmd.args(["run", "--host", &spec.host, "--port", &port_str]);

    cmd.current_dir(workspace_root);
    cmd.env("OPEN_TERMINAL_API_KEY", &spec.token);
    cmd.env("OPEN_TERMINAL_HOST", &spec.host);
    cmd.env("OPEN_TERMINAL_PORT", &port_str);
    cmd.env("TMPDIR", &temp_dir);
    cmd.env("XDG_DATA_HOME", &xdg_data);
    cmd.env("XDG_STATE_HOME", &xdg_state);
    cmd.env("XDG_CACHE_HOME", &xdg_cache);
    if let Some(origin) = &spec.cors_origin {
        cmd.env("OPEN_TERMINAL_CORS_ALLOWED_ORIGINS", origin);
    }
    if let Some(path) = &spec.augmented_path {
        cmd.env("PATH", path);
    }

    apply_silent_background_stdio(&mut cmd);
    Ok(cmd)
}

fn resolve_linux_home_for_bwrap() -> PathBuf {
    if let Ok(raw) = std::env::var("HOME") {
        let trimmed = raw.trim();
        if trimmed.starts_with('/')
            && !trimmed.starts_with("//")
            && trimmed != "/"
            && !trimmed.chars().any(|c| c.is_control() || c == '\0')
        {
            return PathBuf::from(strip_trailing_separators(trimmed, false));
        }
    }
    PathBuf::from("/home/sandbox")
}

fn is_bwrap_denied_home_subpath(home: &Path, candidate: &Path) -> bool {
    const DENIED_SUBPATHS: &[&str] = &[
        ".ssh",
        ".aws",
        ".gnupg",
        "Library/Keychains",
        ".overseeker/etc",
        ".overseeker/data",
        ".kube",
        ".docker",
        ".config/gh",
        ".netrc",
        ".npmrc",
        ".pypirc",
    ];
    for denied in DENIED_SUBPATHS {
        let denied_path = home.join(denied);
        if candidate == denied_path
            || candidate.starts_with(&denied_path)
            || denied_path.starts_with(candidate)
        {
            return true;
        }
    }
    false
}

/// Collect deduplicated read-only tool/runtime directories under `home` needed
/// inside `bwrap` (where `--tmpfs $HOME` hides all user secrets).
///
/// Includes `binary.parent()`, the canonicalized tool/uv tree of `binary`
/// (resolving `uv` symlinks like `~/.overseeker/bin/open-terminal ->
/// ~/.overseeker/uv/tools/open-terminal/bin/open-terminal`), and existing
/// runtime directories (`.overseeker/bin`, `.overseeker/uv`, `.local/bin`,
/// `.local/share/uv`, `.opencode/bin`, `.config/opencode`) while strictly
/// excluding `~/.ssh`, `~/.aws`, `~/.gnupg`, `~/.overseeker/etc`, and other
/// secret stores.
pub fn collect_bwrap_ro_runtime_dirs(
    home: &Path,
    binary: &Path,
    workspace_root: &Path,
) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    let mut seen = HashSet::new();

    let mut try_push = |candidate: PathBuf| {
        if !candidate.starts_with(home) || candidate == home {
            return;
        }
        if candidate.starts_with(workspace_root) {
            return;
        }
        if is_bwrap_denied_home_subpath(home, &candidate) {
            return;
        }
        // If the candidate resolves via symlink into a denied path, skip it.
        if let Ok(canon) = std::fs::canonicalize(&candidate) {
            if is_bwrap_denied_home_subpath(home, &canon) {
                return;
            }
        }
        if seen.insert(candidate.clone()) {
            dirs.push(candidate);
        }
    };

    if let Some(bin_parent) = binary.parent() {
        try_push(bin_parent.to_path_buf());
    }

    // Canonicalize `binary` so symlinked uv tools resolve their real runtime tree.
    if let Ok(canon_bin) = std::fs::canonicalize(binary) {
        if canon_bin.starts_with(home) {
            let overseeker_uv = home.join(".overseeker").join("uv");
            let local_uv = home.join(".local").join("share").join("uv");
            if canon_bin.starts_with(&overseeker_uv) {
                try_push(overseeker_uv);
            } else if canon_bin.starts_with(&local_uv) {
                try_push(local_uv);
            } else if let Some(parent) = canon_bin.parent() {
                if parent.file_name() == Some(OsStr::new("bin")) {
                    if let Some(grandparent) = parent.parent() {
                        if grandparent != home
                            && grandparent != home.join(".overseeker")
                            && grandparent != home.join(".local")
                            && grandparent != home.join(".local").join("share")
                            && grandparent != home.join(".config")
                        {
                            try_push(grandparent.to_path_buf());
                        } else {
                            try_push(parent.to_path_buf());
                        }
                    } else {
                        try_push(parent.to_path_buf());
                    }
                } else {
                    try_push(parent.to_path_buf());
                }
            }
        }
    }

    for rel in [
        ".overseeker/bin",
        ".overseeker/uv",
        ".local/bin",
        ".local/share/uv",
        ".opencode/bin",
        ".config/opencode",
    ] {
        let candidate = home.join(rel);
        if candidate.is_dir() {
            try_push(candidate);
        }
    }

    dirs
}

fn build_bwrap_command(
    bwrap: &Path,
    spec: &OpenTerminalLaunchSpec,
    cfg: &SandboxConfig,
    workspace_root: &Path,
) -> Result<Command, String> {
    if !is_verified_system_bwrap(bwrap) {
        return Err(format!(
            "Refusing to execute unverified bwrap binary at '{}'; only verified system paths (/usr/bin/bwrap or /bin/bwrap) are allowed.",
            bwrap.display()
        ));
    }

    match cfg.network {
        SandboxNetwork::Full => {}
        SandboxNetwork::Allowlist => {
            return Err(ALLOWLIST_UNSUPPORTED_ERROR.to_string());
        }
        SandboxNetwork::None => {
            return Err(BWRAP_NETWORK_NONE_ERROR.to_string());
        }
    }

    let home = resolve_linux_home_for_bwrap();
    let port_str = spec.port.to_string();
    let ws_bind_flag = match cfg.mode {
        SandboxMode::ReadOnly => "--ro-bind",
        SandboxMode::Workspace => "--bind",
        SandboxMode::None => {
            return Err("bwrap command requires a sandboxed mode.".to_string());
        }
    };

    let mut cmd = Command::new(bwrap);
    cmd.args([
        "--unshare-pid",
        "--unshare-ipc",
        "--unshare-uts",
        "--die-with-parent",
        "--ro-bind",
        "/",
        "/",
        "--dev",
        "/dev",
        "--proc",
        "/proc",
        "--tmpfs",
        "/tmp",
        "--dir",
        "/tmp/overseeker-sandbox-xdg",
        "--dir",
        "/tmp/overseeker-sandbox-xdg/data",
        "--dir",
        "/tmp/overseeker-sandbox-xdg/state",
        "--dir",
        "/tmp/overseeker-sandbox-xdg/cache",
    ]);
    cmd.arg("--tmpfs");
    cmd.arg(&home);

    // Mount only explicit read-only tool/uv/opencode directories under $HOME
    // while keeping ~/.ssh, ~/.aws, ~/.gnupg, and ~/.overseeker/etc masked.
    for ro_dir in collect_bwrap_ro_runtime_dirs(&home, &spec.binary, workspace_root) {
        cmd.arg("--ro-bind");
        cmd.arg(&ro_dir);
        cmd.arg(&ro_dir);
    }

    cmd.arg(ws_bind_flag);
    cmd.arg(workspace_root);
    cmd.arg(workspace_root);
    cmd.arg("--chdir");
    cmd.arg(workspace_root);

    cmd.arg("--");
    cmd.arg(&spec.binary);
    cmd.args(["run", "--host", &spec.host, "--port", &port_str]);

    cmd.env("OPEN_TERMINAL_API_KEY", &spec.token);
    cmd.env("OPEN_TERMINAL_HOST", &spec.host);
    cmd.env("OPEN_TERMINAL_PORT", &port_str);
    cmd.env("TMPDIR", "/tmp");
    cmd.env("XDG_DATA_HOME", "/tmp/overseeker-sandbox-xdg/data");
    cmd.env("XDG_STATE_HOME", "/tmp/overseeker-sandbox-xdg/state");
    cmd.env("XDG_CACHE_HOME", "/tmp/overseeker-sandbox-xdg/cache");
    if let Some(origin) = &spec.cors_origin {
        cmd.env("OPEN_TERMINAL_CORS_ALLOWED_ORIGINS", origin);
    }
    if let Some(path) = &spec.augmented_path {
        cmd.env("PATH", path);
    }

    apply_silent_background_stdio(&mut cmd);
    Ok(cmd)
}

/// Build an `open-terminal` launch `Command` honoring `cfg` for an explicit
/// `HostPlatform` (used both at runtime via `HostPlatform::current()` and in
/// cross-platform unit tests).
pub fn build_sandboxed_open_terminal_command_for_platform(
    spec: &OpenTerminalLaunchSpec,
    cfg: &SandboxConfig,
    caps: &SandboxCapabilities,
    platform: HostPlatform,
) -> Result<Command, String> {
    if cfg.mode == SandboxMode::None {
        return Ok(build_open_terminal_command(spec));
    }

    let raw_root = cfg.workspace_root.as_deref().ok_or_else(|| {
        "Sandbox mode requires a workspace root directory; configure workspaceRoot or switch this device to No Sandbox."
            .to_string()
    })?;
    let workspace_root = validate_workspace_root(raw_root)?;
    let resolved = resolve_sandbox_backend(cfg, caps, platform)?;

    match resolved {
        ResolvedSandboxBackend::None => Ok(build_open_terminal_command(spec)),
        ResolvedSandboxBackend::Container(runtime) => {
            build_container_command(&runtime, spec, cfg, &workspace_root)
        }
        ResolvedSandboxBackend::MacOsSeatbelt => {
            build_seatbelt_command(spec, cfg, &workspace_root)
        }
        ResolvedSandboxBackend::LinuxBwrap(bwrap) => {
            build_bwrap_command(&bwrap, spec, cfg, &workspace_root)
        }
    }
}

/// Build an `open-terminal` launch `Command` honoring `cfg` on the current host.
///
/// - `SandboxMode::None` delegates directly to `build_open_terminal_command`.
/// - `SandboxMode::ReadOnly` and `SandboxMode::Workspace` fail closed unless
///   `workspace_root` exists on disk as a valid directory and a supported
///   sandbox backend + network mode is available.
pub fn build_sandboxed_open_terminal_command(
    spec: &OpenTerminalLaunchSpec,
    cfg: &SandboxConfig,
    caps: &SandboxCapabilities,
) -> Result<Command, String> {
    if cfg.mode == SandboxMode::None {
        return Ok(build_open_terminal_command(spec));
    }
    let raw_root = cfg.workspace_root.as_deref().ok_or_else(|| {
        "Sandbox mode requires a workspace root directory; configure workspaceRoot or switch this device to No Sandbox."
            .to_string()
    })?;
    let canonical_root = validate_existing_workspace_root(raw_root)?;
    let mut canonical_cfg = cfg.clone();
    canonical_cfg.workspace_root = Some(canonical_root);
    build_sandboxed_open_terminal_command_for_platform(
        spec,
        &canonical_cfg,
        caps,
        HostPlatform::current(),
    )
}

/// Helper for tests and callers to check whether an `OsStr` slice contains a
/// consecutive pair of arguments.
#[cfg(test)]
fn has_arg_pair(args: &[&OsStr], first: &str, second: &str) -> bool {
    args.windows(2)
        .any(|w| w[0] == OsStr::new(first) && w[1] == OsStr::new(second))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashMap;
    use std::ffi::OsString;

    fn sample_spec() -> OpenTerminalLaunchSpec {
        OpenTerminalLaunchSpec {
            binary: PathBuf::from("/usr/local/bin/open-terminal"),
            host: "127.0.0.1".to_string(),
            port: 18080,
            token: "super-secret-sandbox-token-0123456789abcdef".to_string(),
            cors_origin: Some("https://hub.example.com".to_string()),
            augmented_path: Some(OsString::from("/usr/local/bin:/usr/bin:/bin")),
        }
    }

    fn cmd_env_map(cmd: &Command) -> HashMap<OsString, Option<OsString>> {
        cmd.get_envs()
            .map(|(k, v)| (k.to_os_string(), v.map(OsStr::to_os_string)))
            .collect()
    }

    #[test]
    fn test_sandbox_none_builds_direct_open_terminal_command() {
        let spec = sample_spec();
        let cfg = SandboxConfig::default();
        assert_eq!(cfg.mode, SandboxMode::None);
        assert_eq!(cfg.backend, SandboxBackend::Auto);
        assert_eq!(cfg.network, SandboxNetwork::None);
        assert_eq!(cfg.workspace_root, None);

        // Even with zero sandbox backends available, No Sandbox mode works
        // directly (required for SolidWorks / Autodesk COM automation).
        let caps = SandboxCapabilities::default();
        let cmd = build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &cfg,
            &caps,
            HostPlatform::Windows,
        )
        .expect("SandboxMode::None must launch bare open-terminal");

        assert_eq!(
            cmd.get_program(),
            OsStr::new("/usr/local/bin/open-terminal")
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
        let envs = cmd_env_map(&cmd);
        assert_eq!(
            envs.get(OsStr::new("OPEN_TERMINAL_API_KEY"))
                .and_then(|v| v.as_deref()),
            Some(OsStr::new(spec.token.as_str()))
        );
    }

    #[test]
    fn test_sandbox_workspace_fails_closed_when_no_backend_available() {
        let spec = sample_spec();
        let empty_caps = SandboxCapabilities::default();
        let workspace_cfg = SandboxConfig {
            mode: SandboxMode::Workspace,
            backend: SandboxBackend::Auto,
            network: SandboxNetwork::None,
            workspace_root: Some(PathBuf::from("/Users/demo/projects/cad-bracket")),
        };

        // Windows with no Docker/Podman under Auto -> fail closed with remediation.
        let win_auto_err = build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &workspace_cfg,
            &empty_caps,
            HostPlatform::Windows,
        )
        .expect_err("Windows without Docker/Podman must fail closed");
        assert!(
            win_auto_err.contains("Docker Desktop") && win_auto_err.contains("No Sandbox"),
            "unexpected Windows Auto error: {win_auto_err}"
        );

        // Windows with explicit OsNative -> exact required remediation message.
        let win_os_cfg = SandboxConfig {
            backend: SandboxBackend::OsNative,
            ..workspace_cfg.clone()
        };
        let win_os_err = build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &win_os_cfg,
            &empty_caps,
            HostPlatform::Windows,
        )
        .expect_err("Windows OsNative must fail closed");
        assert_eq!(
            win_os_err,
            "OS-native sandbox is not supported on Windows; select Container mode (Docker Desktop / WSL2) or switch this device to No Sandbox."
        );

        // Linux with no Docker/Podman/bwrap -> fail closed.
        let linux_err = build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &workspace_cfg,
            &empty_caps,
            HostPlatform::Linux,
        )
        .expect_err("Linux without Docker/Podman/bwrap must fail closed");
        assert!(
            linux_err.contains("bwrap") && linux_err.contains("No Sandbox"),
            "unexpected Linux error: {linux_err}"
        );

        // Explicit Container without Docker/Podman even if seatbelt is true -> fail closed.
        let container_cfg = SandboxConfig {
            backend: SandboxBackend::Container,
            ..workspace_cfg.clone()
        };
        let mac_only_caps = SandboxCapabilities {
            seatbelt: true,
            ..Default::default()
        };
        let container_err = build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &container_cfg,
            &mac_only_caps,
            HostPlatform::MacOs,
        )
        .expect_err("Explicit Container backend without docker/podman must fail closed");
        assert!(container_err.contains("Docker") && container_err.contains("Podman"));

        // Missing workspace_root when sandboxed -> fail closed even if docker exists.
        let no_root_cfg = SandboxConfig {
            mode: SandboxMode::ReadOnly,
            backend: SandboxBackend::Auto,
            network: SandboxNetwork::None,
            workspace_root: None,
        };
        let docker_caps = SandboxCapabilities {
            docker: Some(PathBuf::from("/usr/local/bin/docker")),
            ..Default::default()
        };
        let no_root_err = build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &no_root_cfg,
            &docker_caps,
            HostPlatform::MacOs,
        )
        .expect_err("missing workspace_root must fail closed");
        assert!(no_root_err.contains("workspace root"));
    }

    #[test]
    fn test_validate_workspace_root_rejects_root_home_relative_and_control_chars() {
        let rejected = [
            "",
            "   ",
            "relative/dir",
            "./workspace",
            "~/workspace",
            "~",
            "/",
            "///",
            r"C:\",
            "C:/",
            "C:relative",
            r"\\server\share\dir",
            "/Users",
            "/Users/demo",
            "/Users/demo/",
            "/users/demo",
            "/USERS/DEMO/",
            "/home",
            "/home/demo",
            "/home/demo/",
            "/HOME/demo",
            "/root",
            "/ROOT",
            r"C:\Users",
            r"C:\Users\demo",
            r"C:\Users\demo\",
            "C:/Users/demo",
            "/Users/demo/../etc",
            "/Users/demo/projects/../secret",
            "/Users/demo/./projects",
            r"C:\Users\demo\..\Windows",
            "/Users/demo/proj\n(allow default)",
            "/Users/demo/proj\rname",
            "/Users/demo/proj\tname",
            "/Users/demo/proj\x00name",
        ];

        for candidate in rejected {
            assert!(
                validate_workspace_root(Path::new(candidate)).is_err(),
                "expected validate_workspace_root to reject {:?}",
                candidate
            );
        }

        // Current $HOME (including case variants on macOS APFS) must always be rejected.
        if let Ok(home) = std::env::var("HOME") {
            if !home.trim().is_empty() {
                assert!(
                    validate_workspace_root(Path::new(&home)).is_err(),
                    "expected current $HOME to be rejected"
                );
                assert!(
                    validate_workspace_root(Path::new(&home.to_ascii_lowercase())).is_err(),
                    "expected lowercase $HOME to be rejected"
                );
                assert!(
                    validate_workspace_root(Path::new(&home.to_ascii_uppercase())).is_err(),
                    "expected uppercase $HOME to be rejected"
                );
            }
        }

        // Valid dedicated subdirectories succeed.
        assert_eq!(
            validate_workspace_root(Path::new("/Users/demo/projects/cad-app/")).unwrap(),
            PathBuf::from("/Users/demo/projects/cad-app")
        );
        assert_eq!(
            validate_workspace_root(Path::new(r"C:\Users\demo\projects\cad-app\")).unwrap(),
            PathBuf::from(r"C:\Users\demo\projects\cad-app")
        );
        assert_eq!(
            validate_workspace_root(Path::new("/srv/workspaces/team-a")).unwrap(),
            PathBuf::from("/srv/workspaces/team-a")
        );

        // Symlink escape pointing to `/` must be rejected when resolving existing paths.
        #[cfg(unix)]
        {
            use std::os::unix::fs::symlink;
            let tmp_dir = std::env::temp_dir().join(format!(
                "overseeker-sandbox-symlink-test-{}",
                std::process::id()
            ));
            let _ = std::fs::remove_dir_all(&tmp_dir);
            std::fs::create_dir_all(&tmp_dir).unwrap();
            let escape_link = tmp_dir.join("escape-root");
            symlink("/", &escape_link).unwrap();
            assert!(
                validate_workspace_root(&escape_link).is_err(),
                "symlink pointing to / must be rejected"
            );
            let _ = std::fs::remove_dir_all(&tmp_dir);
        }
    }

    #[test]
    fn test_validate_workspace_root_strips_windows_verbatim_prefix_and_rejects_unc() {
        // Crit #4: Rust `fs::canonicalize` on Windows returns `\\?\C:\...` verbatim paths.
        assert_eq!(
            validate_workspace_root(Path::new(r"\\?\C:\Projects\app")).unwrap(),
            PathBuf::from(r"C:\Projects\app")
        );
        assert_eq!(
            validate_workspace_root(Path::new(r"\\?\C:\Projects\app\")).unwrap(),
            PathBuf::from(r"C:\Projects\app")
        );
        assert!(
            validate_workspace_root(Path::new(r"\\?\C:\")).is_err(),
            "verbatim drive root must be rejected"
        );
        assert!(
            validate_workspace_root(Path::new(r"\\?\C:\Users\demo")).is_err(),
            "verbatim bare Windows home directory must be rejected"
        );
        assert!(
            validate_workspace_root(Path::new(r"\\?\UNC\srv\share")).is_err(),
            "verbatim UNC share path must be rejected"
        );
        assert!(
            validate_workspace_root(Path::new(r"\\?\unc\srv\share\sub")).is_err(),
            "lowercase verbatim UNC share path must be rejected"
        );

        // Passing a verbatim Windows workspace to Docker `-v` emits clean `C:\Projects\app:/workspace:rw`.
        let spec = sample_spec();
        let cfg = SandboxConfig {
            mode: SandboxMode::Workspace,
            backend: SandboxBackend::Container,
            network: SandboxNetwork::Full,
            workspace_root: Some(PathBuf::from(r"\\?\C:\Projects\app")),
        };
        let caps = SandboxCapabilities {
            docker: Some(PathBuf::from(r"C:\Program Files\Docker\docker.exe")),
            ..Default::default()
        };
        let cmd = build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &cfg,
            &caps,
            HostPlatform::Windows,
        )
        .expect("build Windows container command from verbatim path");
        let args: Vec<&OsStr> = cmd.get_args().collect();
        assert!(has_arg_pair(&args, "-v", r"C:\Projects\app:/workspace:rw"));
    }

    #[test]
    fn test_validate_existing_workspace_root_requires_existing_directory() {
        let missing = Path::new("/tmp/overseeker-definitely-nonexistent-workspace-99999");
        let err = validate_existing_workspace_root(missing)
            .expect_err("nonexistent workspace root must fail closed");
        assert!(err.contains("does not exist"), "unexpected error: {err}");

        let tmp_dir = std::env::temp_dir().join(format!(
            "overseeker-sandbox-existing-ws-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&tmp_dir);
        std::fs::create_dir_all(&tmp_dir).unwrap();
        let resolved = validate_existing_workspace_root(&tmp_dir)
            .expect("existing temp workspace should validate and canonicalize");
        assert_eq!(resolved, std::fs::canonicalize(&tmp_dir).unwrap());
        let _ = std::fs::remove_dir_all(&tmp_dir);
    }

    #[test]
    fn test_seatbelt_profile_escapes_quotes_rejects_newlines_and_denies_secrets() {
        let quoted_ws = Path::new(r#"/Users/demo/my "quoted" \ (work) dir"#);
        let temp_dir = Path::new("/tmp/overseeker-sb-temp");

        let ws_profile = generate_seatbelt_profile(
            SandboxMode::Workspace,
            SandboxNetwork::None,
            quoted_ws,
            temp_dir,
        )
        .expect("workspace Seatbelt profile");

        assert!(ws_profile.starts_with("(version 1)\n"));
        assert!(ws_profile.contains("(deny default)"));
        assert!(ws_profile.contains("(allow signal (target same-sandbox))"));
        assert!(!ws_profile.contains("(allow signal (target self))"));
        assert!(ws_profile.contains(r#"(literal "/dev/tty")"#));
        assert!(ws_profile.contains(
            r#"(allow file-ioctl (literal "/dev/ptmx") (literal "/dev/tty") (regex #"^/dev/ttys[0-9]+$"))"#
        ));
        assert!(
            ws_profile.contains(r#"(subpath "/Users/demo/my \"quoted\" \\ (work) dir")"#),
            "expected escaped workspace subpath in profile:\n{ws_profile}"
        );
        assert!(ws_profile.contains(r#"(subpath "/tmp/overseeker-sb-temp")"#));
        // Denies ~/.ssh, ~/.aws, ~/.gnupg, ~/Library/Keychains, ~/.overseeker/{etc,data},
        // ~/.kube, ~/.docker, ~/.config/gh, ~/.netrc, ~/.npmrc, ~/.pypirc
        for needle in [
            "\\.ssh",
            "\\.aws",
            "\\.gnupg",
            "Library/Keychains",
            "\\.overseeker/etc",
            "\\.overseeker/data",
            "\\.kube",
            "\\.docker",
            "\\.config/gh",
            "\\.netrc",
            "\\.npmrc",
            "\\.pypirc",
        ] {
            assert!(
                ws_profile.contains(needle),
                "expected Seatbelt deny rule for {needle}:\n{ws_profile}"
            );
        }
        // Loopback-only network: 'none' keeps bind/inbound + localhost:* outbound while denying external egress.
        assert!(ws_profile.contains("(allow network-bind)"));
        assert!(ws_profile.contains("(allow network-inbound)"));
        assert!(ws_profile.contains("(deny network-outbound)"));
        assert!(ws_profile.contains("(allow network-outbound (remote unix-socket))"));
        assert!(ws_profile.contains(r#"(allow network-outbound (remote ip "localhost:*"))"#));

        // Allowlist network must fail closed in generate_seatbelt_profile.
        let allowlist_err = generate_seatbelt_profile(
            SandboxMode::Workspace,
            SandboxNetwork::Allowlist,
            quoted_ws,
            temp_dir,
        )
        .expect_err("allowlist must fail closed in Seatbelt profile generation");
        assert_eq!(allowlist_err, ALLOWLIST_UNSUPPORTED_ERROR);

        // ReadOnly mode must NOT allow writes to workspace_root, only temp_dir.
        let ro_profile = generate_seatbelt_profile(
            SandboxMode::ReadOnly,
            SandboxNetwork::Full,
            Path::new("/Users/demo/projects/read-only-repo"),
            temp_dir,
        )
        .expect("read-only Seatbelt profile");
        assert!(
            !ro_profile.contains("/Users/demo/projects/read-only-repo"),
            "read-only profile must not grant file-write* to workspace_root:\n{ro_profile}"
        );
        assert!(ro_profile.contains(r#"(subpath "/tmp/overseeker-sb-temp")"#));
        assert!(ro_profile.contains("(allow network-outbound)"));
        assert!(!ro_profile.contains("(deny network-outbound)"));

        // Newlines and control chars in workspace or temp dir must be rejected.
        assert!(generate_seatbelt_profile(
            SandboxMode::Workspace,
            SandboxNetwork::None,
            Path::new("/Users/demo/bad\n(allow default)"),
            temp_dir,
        )
        .is_err());
        assert!(generate_seatbelt_profile(
            SandboxMode::Workspace,
            SandboxNetwork::None,
            Path::new("/Users/demo/projects/ok"),
            Path::new("/tmp/bad\rdir"),
        )
        .is_err());

        // Building a macOS OsNative command writes atomically to a fixed 0o600 profile
        // path (no leaked temp files across launches) and redirects XDG dirs into TMPDIR.
        let spec = sample_spec();
        let cfg = SandboxConfig {
            mode: SandboxMode::Workspace,
            backend: SandboxBackend::OsNative,
            network: SandboxNetwork::None,
            workspace_root: Some(PathBuf::from("/Users/demo/projects/seatbelt-app")),
        };
        let caps = SandboxCapabilities {
            seatbelt: true,
            ..Default::default()
        };
        let cmd1 = build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &cfg,
            &caps,
            HostPlatform::MacOs,
        )
        .expect("build macOS Seatbelt command 1");
        let cmd2 = build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &cfg,
            &caps,
            HostPlatform::MacOs,
        )
        .expect("build macOS Seatbelt command 2");

        assert_eq!(cmd1.get_program(), OsStr::new(MACOS_SANDBOX_EXEC_PATH));
        let args1: Vec<&OsStr> = cmd1.get_args().collect();
        let args2: Vec<&OsStr> = cmd2.get_args().collect();
        assert_eq!(args1[0], OsStr::new("-f"));
        let profile_path1 = PathBuf::from(args1[1]);
        let profile_path2 = PathBuf::from(args2[1]);
        assert_eq!(
            profile_path1, profile_path2,
            "Seatbelt profile must reuse one atomic fixed path instead of leaking temp files"
        );
        assert!(profile_path1.exists(), "Seatbelt profile file should exist");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&profile_path1)
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o600, "Seatbelt profile must have 0600 permissions");
        }
        let envs = cmd_env_map(&cmd1);
        for (env_key, suffix) in [
            ("XDG_DATA_HOME", "overseeker-sandbox-xdg/data"),
            ("XDG_STATE_HOME", "overseeker-sandbox-xdg/state"),
            ("XDG_CACHE_HOME", "overseeker-sandbox-xdg/cache"),
        ] {
            let val = envs
                .get(OsStr::new(env_key))
                .and_then(|v| v.as_deref())
                .expect("XDG env var must be redirected under Seatbelt");
            let val_path = PathBuf::from(val);
            assert!(
                val.to_string_lossy().ends_with(suffix),
                "expected {env_key} to end with {suffix}, got {:?}",
                val
            );
            assert!(val_path.is_dir(), "{env_key} directory must exist");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let dir_mode = std::fs::metadata(&val_path).unwrap().permissions().mode() & 0o777;
                assert_eq!(dir_mode, 0o700, "{env_key} directory must have 0700 permissions");
            }
        }
        for arg in &args1 {
            assert!(!arg.to_string_lossy().contains(&spec.token));
        }
        let _ = std::fs::remove_file(&profile_path1);
    }

    #[test]
    fn test_allowlist_and_unreachable_network_none_fail_closed_and_auto_resolution_matches_network()
    {
        let spec = sample_spec();
        let ws = Some(PathBuf::from("/Users/demo/projects/bracket"));
        let all_caps = SandboxCapabilities {
            docker: Some(PathBuf::from("/usr/local/bin/docker")),
            podman: None,
            seatbelt: true,
            bwrap: Some(PathBuf::from("/usr/bin/bwrap")),
        };

        // 1. Allowlist MUST fail closed across every backend & platform.
        for (platform, backend) in [
            (HostPlatform::MacOs, SandboxBackend::Auto),
            (HostPlatform::MacOs, SandboxBackend::OsNative),
            (HostPlatform::MacOs, SandboxBackend::Container),
            (HostPlatform::Linux, SandboxBackend::Auto),
            (HostPlatform::Linux, SandboxBackend::OsNative),
            (HostPlatform::Windows, SandboxBackend::Container),
        ] {
            let cfg = SandboxConfig {
                mode: SandboxMode::Workspace,
                backend,
                network: SandboxNetwork::Allowlist,
                workspace_root: ws.clone(),
            };
            let err = resolve_sandbox_backend(&cfg, &all_caps, platform)
                .expect_err("allowlist must always fail closed");
            assert_eq!(err, ALLOWLIST_UNSUPPORTED_ERROR);
        }

        // 2. Container + network: 'none' MUST fail closed before spawning.
        let container_none_cfg = SandboxConfig {
            mode: SandboxMode::Workspace,
            backend: SandboxBackend::Container,
            network: SandboxNetwork::None,
            workspace_root: ws.clone(),
        };
        let container_none_err = build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &container_none_cfg,
            &all_caps,
            HostPlatform::Linux,
        )
        .expect_err("Container + network: 'none' must fail closed");
        assert_eq!(container_none_err, CONTAINER_NETWORK_NONE_ERROR);

        // 3. Linux bwrap + network: 'none' MUST fail closed before spawning.
        let bwrap_none_cfg = SandboxConfig {
            mode: SandboxMode::Workspace,
            backend: SandboxBackend::OsNative,
            network: SandboxNetwork::None,
            workspace_root: ws.clone(),
        };
        let bwrap_none_err = build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &bwrap_none_cfg,
            &all_caps,
            HostPlatform::Linux,
        )
        .expect_err("Linux bwrap + network: 'none' must fail closed");
        assert_eq!(bwrap_none_err, BWRAP_NETWORK_NONE_ERROR);

        // 4. Auto on macOS + network: 'none' MUST prefer Seatbelt even when Docker is available.
        let mac_auto_none_cfg = SandboxConfig {
            mode: SandboxMode::Workspace,
            backend: SandboxBackend::Auto,
            network: SandboxNetwork::None,
            workspace_root: ws.clone(),
        };
        assert_eq!(
            resolve_sandbox_backend(&mac_auto_none_cfg, &all_caps, HostPlatform::MacOs).unwrap(),
            ResolvedSandboxBackend::MacOsSeatbelt
        );

        // 5. Auto on macOS/Linux + network: 'full' prefers Container when Docker is available,
        //    and falls back to OS-native Seatbelt / bwrap when Docker/Podman is unavailable/stopped.
        let auto_full_cfg = SandboxConfig {
            mode: SandboxMode::Workspace,
            backend: SandboxBackend::Auto,
            network: SandboxNetwork::Full,
            workspace_root: ws.clone(),
        };
        assert_eq!(
            resolve_sandbox_backend(&auto_full_cfg, &all_caps, HostPlatform::MacOs).unwrap(),
            ResolvedSandboxBackend::Container(PathBuf::from("/usr/local/bin/docker"))
        );
        let no_container_caps = SandboxCapabilities {
            docker: None,
            podman: None,
            seatbelt: true,
            bwrap: Some(PathBuf::from("/usr/bin/bwrap")),
        };
        assert_eq!(
            resolve_sandbox_backend(&auto_full_cfg, &no_container_caps, HostPlatform::MacOs)
                .unwrap(),
            ResolvedSandboxBackend::MacOsSeatbelt
        );
        assert_eq!(
            resolve_sandbox_backend(&auto_full_cfg, &no_container_caps, HostPlatform::Linux)
                .unwrap(),
            ResolvedSandboxBackend::LinuxBwrap(PathBuf::from("/usr/bin/bwrap"))
        );
    }

    #[test]
    fn test_container_command_hardened_entrypoint_tmpfs_xdg_name_and_ipv6() {
        let spec = sample_spec();
        let cfg = SandboxConfig {
            mode: SandboxMode::Workspace,
            backend: SandboxBackend::Container,
            network: SandboxNetwork::Full,
            workspace_root: Some(PathBuf::from("/Users/demo/projects/bracket")),
        };
        let caps = SandboxCapabilities {
            docker: Some(PathBuf::from("/usr/local/bin/docker")),
            ..Default::default()
        };

        let cmd = build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &cfg,
            &caps,
            HostPlatform::Linux,
        )
        .expect("build hardened container command");

        assert_eq!(cmd.get_program(), OsStr::new("/usr/local/bin/docker"));
        let args: Vec<&OsStr> = cmd.get_args().collect();
        assert_eq!(args[0], OsStr::new("run"));
        assert!(args.contains(&OsStr::new("--rm")));
        assert!(has_arg_pair(&args, "--name", OPEN_TERMINAL_CONTAINER_NAME));
        assert!(has_arg_pair(&args, "--entrypoint", "open-terminal"));
        assert!(args.contains(&OsStr::new("--cap-drop=ALL")));
        assert!(args.contains(&OsStr::new("--security-opt=no-new-privileges")));
        assert!(args.contains(&OsStr::new("--read-only")));
        assert!(has_arg_pair(
            &args,
            "--tmpfs",
            "/tmp:rw,noexec,nosuid,size=512m"
        ));
        assert!(has_arg_pair(
            &args,
            "--tmpfs",
            "/home/user:rw,nosuid,size=256m"
        ));
        assert!(has_arg_pair(&args, "--pids-limit", "256"));
        assert!(has_arg_pair(&args, "--memory", "2g"));
        assert!(!args.contains(&OsStr::new("--network=none")));
        assert!(has_arg_pair(&args, "-p", "127.0.0.1:18080:18080"));
        assert!(has_arg_pair(&args, "-e", "HOME=/tmp"));
        assert!(has_arg_pair(&args, "-e", "XDG_DATA_HOME=/tmp/.local/share"));
        assert!(has_arg_pair(&args, "-e", "XDG_STATE_HOME=/tmp/.local/state"));
        assert!(has_arg_pair(&args, "-e", "XDG_CACHE_HOME=/tmp/.cache"));
        assert!(has_arg_pair(&args, "-e", "OPEN_TERMINAL_API_KEY"));

        // Verify tail argv passes `run --host 0.0.0.0 --port 18080` directly to
        // `--entrypoint open-terminal` (NEVER double `open-terminal open-terminal`!).
        let tail = &args[args.len() - 6..];
        assert_eq!(
            tail,
            &[
                OsStr::new(DEFAULT_OPEN_TERMINAL_CONTAINER_IMAGE),
                OsStr::new("run"),
                OsStr::new("--host"),
                OsStr::new("0.0.0.0"),
                OsStr::new("--port"),
                OsStr::new("18080"),
            ]
        );

        // Token must NEVER appear in CLI argv — only in process env.
        for arg in &args {
            assert!(
                !arg.to_string_lossy().contains(&spec.token),
                "bearer token leaked into container CLI argv"
            );
        }
        let envs = cmd_env_map(&cmd);
        assert_eq!(
            envs.get(OsStr::new("OPEN_TERMINAL_API_KEY"))
                .and_then(|v| v.as_deref()),
            Some(OsStr::new(spec.token.as_str()))
        );

        // IPv6 bind host (`::1`) must be wrapped in `[...]` for Docker `-p`.
        let ipv6_spec = OpenTerminalLaunchSpec {
            host: "::1".to_string(),
            ..spec
        };
        let podman_caps = SandboxCapabilities {
            podman: Some(PathBuf::from("/usr/bin/podman")),
            ..Default::default()
        };
        let ipv6_cmd = build_sandboxed_open_terminal_command_for_platform(
            &ipv6_spec,
            &cfg,
            &podman_caps,
            HostPlatform::Linux,
        )
        .expect("build IPv6 podman command");
        assert_eq!(ipv6_cmd.get_program(), OsStr::new("/usr/bin/podman"));
        let ipv6_args: Vec<&OsStr> = ipv6_cmd.get_args().collect();
        assert!(has_arg_pair(&ipv6_args, "-p", "[::1]:18080:18080"));
    }

    #[test]
    fn test_container_read_only_mounts_workspace_ro_while_workspace_mounts_rw() {
        let spec = sample_spec();
        let caps = SandboxCapabilities {
            docker: Some(PathBuf::from("/usr/local/bin/docker")),
            ..Default::default()
        };
        let root = PathBuf::from("/Users/demo/projects/gearbox");

        let ro_cfg = SandboxConfig {
            mode: SandboxMode::ReadOnly,
            backend: SandboxBackend::Auto,
            network: SandboxNetwork::Full,
            workspace_root: Some(root.clone()),
        };
        let ro_cmd = build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &ro_cfg,
            &caps,
            HostPlatform::MacOs,
        )
        .expect("read-only container command");
        let ro_args: Vec<&OsStr> = ro_cmd.get_args().collect();
        assert!(has_arg_pair(
            &ro_args,
            "-v",
            "/Users/demo/projects/gearbox:/workspace:ro"
        ));

        let rw_cfg = SandboxConfig {
            mode: SandboxMode::Workspace,
            ..ro_cfg
        };
        let rw_cmd = build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &rw_cfg,
            &caps,
            HostPlatform::MacOs,
        )
        .expect("workspace container command");
        let rw_args: Vec<&OsStr> = rw_cmd.get_args().collect();
        assert!(has_arg_pair(
            &rw_args,
            "-v",
            "/Users/demo/projects/gearbox:/workspace:rw"
        ));
    }

    #[test]
    fn test_bwrap_command_uses_argv_array_ro_root_tmpfs_home_and_xdg_dirs() {
        let spec = sample_spec();
        let ws = PathBuf::from("/srv/work/project-with spaces");
        let caps = SandboxCapabilities {
            bwrap: Some(PathBuf::from("/usr/bin/bwrap")),
            ..Default::default()
        };
        let cfg = SandboxConfig {
            mode: SandboxMode::Workspace,
            backend: SandboxBackend::OsNative,
            network: SandboxNetwork::Full,
            workspace_root: Some(ws.clone()),
        };

        let cmd = build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &cfg,
            &caps,
            HostPlatform::Linux,
        )
        .expect("build bwrap command");

        assert_eq!(cmd.get_program(), OsStr::new("/usr/bin/bwrap"));
        let args: Vec<&OsStr> = cmd.get_args().collect();
        assert!(args.contains(&OsStr::new("--unshare-pid")));
        assert!(args.contains(&OsStr::new("--unshare-ipc")));
        assert!(args.contains(&OsStr::new("--unshare-uts")));
        assert!(args.contains(&OsStr::new("--die-with-parent")));
        assert!(!args.contains(&OsStr::new("--unshare-net")));
        assert!(args
            .windows(3)
            .any(|w| w == [OsStr::new("--ro-bind"), OsStr::new("/"), OsStr::new("/")]));
        assert!(has_arg_pair(&args, "--dir", "/tmp/overseeker-sandbox-xdg/data"));
        assert!(has_arg_pair(&args, "--dir", "/tmp/overseeker-sandbox-xdg/state"));
        assert!(has_arg_pair(&args, "--dir", "/tmp/overseeker-sandbox-xdg/cache"));
        let home = resolve_linux_home_for_bwrap();
        assert!(has_arg_pair(&args, "--tmpfs", &home.to_string_lossy()));
        assert!(args.windows(3).any(|w| {
            w == [
                OsStr::new("--bind"),
                ws.as_os_str(),
                ws.as_os_str(),
            ]
        }));
        let sep_idx = args
            .iter()
            .position(|a| *a == OsStr::new("--"))
            .expect("expected '--' argv separator");
        assert_eq!(
            &args[sep_idx + 1..],
            &[
                OsStr::new("/usr/local/bin/open-terminal"),
                OsStr::new("run"),
                OsStr::new("--host"),
                OsStr::new("127.0.0.1"),
                OsStr::new("--port"),
                OsStr::new("18080"),
            ]
        );
        let envs = cmd_env_map(&cmd);
        assert_eq!(
            envs.get(OsStr::new("XDG_DATA_HOME")).and_then(|v| v.as_deref()),
            Some(OsStr::new("/tmp/overseeker-sandbox-xdg/data"))
        );
        assert_eq!(
            envs.get(OsStr::new("XDG_STATE_HOME")).and_then(|v| v.as_deref()),
            Some(OsStr::new("/tmp/overseeker-sandbox-xdg/state"))
        );
        assert_eq!(
            envs.get(OsStr::new("XDG_CACHE_HOME")).and_then(|v| v.as_deref()),
            Some(OsStr::new("/tmp/overseeker-sandbox-xdg/cache"))
        );
        for arg in &args {
            assert!(!arg.to_string_lossy().contains(&spec.token));
        }

        // ReadOnly mode uses --ro-bind for workspace_root.
        let ro_cfg = SandboxConfig {
            mode: SandboxMode::ReadOnly,
            network: SandboxNetwork::Full,
            ..cfg.clone()
        };
        let ro_cmd = build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &ro_cfg,
            &caps,
            HostPlatform::Linux,
        )
        .expect("build read-only bwrap command");
        let ro_args: Vec<&OsStr> = ro_cmd.get_args().collect();
        assert!(!ro_args.contains(&OsStr::new("--unshare-net")));
        assert!(ro_args.windows(3).any(|w| {
            w == [
                OsStr::new("--ro-bind"),
                ws.as_os_str(),
                ws.as_os_str(),
            ]
        }));

        // Unverified bwrap outside /usr/bin/bwrap or /bin/bwrap must be rejected.
        let bad_caps = SandboxCapabilities {
            bwrap: Some(PathBuf::from("/tmp/untrusted/bwrap")),
            ..Default::default()
        };
        assert!(build_sandboxed_open_terminal_command_for_platform(
            &spec,
            &cfg,
            &bad_caps,
            HostPlatform::Linux,
        )
        .is_err());
    }

    #[cfg(unix)]
    #[test]
    fn test_bwrap_runtime_dirs_canonicalizes_uv_symlink_and_excludes_secrets() {
        use std::os::unix::fs::symlink;

        let base = std::env::temp_dir().join(format!(
            "overseeker-bwrap-dirs-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let fake_home = std::fs::canonicalize(&base).unwrap();

        let ot_bin_dir = fake_home.join(".overseeker/bin");
        let uv_tool_bin = fake_home.join(".overseeker/uv/tools/open-terminal/bin");
        let local_uv = fake_home.join(".local/share/uv");
        let opencode_bin = fake_home.join(".opencode/bin");
        let opencode_cfg = fake_home.join(".config/opencode");
        let ws = fake_home.join("projects/app");
        for d in [
            &ot_bin_dir,
            &uv_tool_bin,
            &local_uv,
            &opencode_bin,
            &opencode_cfg,
            &ws,
            &fake_home.join(".ssh"),
            &fake_home.join(".aws"),
            &fake_home.join(".gnupg"),
            &fake_home.join(".overseeker/etc"),
            &fake_home.join(".overseeker/data"),
        ] {
            std::fs::create_dir_all(d).unwrap();
        }
        let real_bin = uv_tool_bin.join("open-terminal");
        std::fs::write(&real_bin, "#!/bin/sh\nexit 0\n").unwrap();
        let symlink_bin = ot_bin_dir.join("open-terminal");
        symlink(&real_bin, &symlink_bin).unwrap();

        let ro_dirs = collect_bwrap_ro_runtime_dirs(&fake_home, &symlink_bin, &ws);
        assert!(ro_dirs.contains(&ot_bin_dir));
        assert!(ro_dirs.contains(&fake_home.join(".overseeker/uv")));
        assert!(ro_dirs.contains(&local_uv));
        assert!(ro_dirs.contains(&opencode_bin));
        assert!(ro_dirs.contains(&opencode_cfg));
        for secret in [
            fake_home.join(".ssh"),
            fake_home.join(".aws"),
            fake_home.join(".gnupg"),
            fake_home.join(".overseeker/etc"),
            fake_home.join(".overseeker/data"),
        ] {
            assert!(
                !ro_dirs.contains(&secret),
                "secret dir must never be mounted in bwrap: {}",
                secret.display()
            );
        }

        let _ = std::fs::remove_dir_all(&base);
    }

    #[cfg(unix)]
    #[test]
    fn test_is_container_daemon_reachable_probes_info_with_timeout() {
        use std::os::unix::fs::PermissionsExt;

        let dir = std::env::temp_dir().join(format!(
            "overseeker-daemon-probe-test-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let ok_stub = dir.join("docker-ok");
        std::fs::write(&ok_stub, "#!/bin/sh\n[ \"$1\" = \"info\" ] && exit 0 || exit 1\n").unwrap();
        std::fs::set_permissions(&ok_stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(is_container_daemon_reachable(&ok_stub, Duration::from_secs(2)));

        let stopped_stub = dir.join("docker-stopped");
        std::fs::write(&stopped_stub, "#!/bin/sh\nexit 1\n").unwrap();
        std::fs::set_permissions(&stopped_stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!is_container_daemon_reachable(&stopped_stub, Duration::from_secs(2)));

        let hung_stub = dir.join("docker-hung");
        std::fs::write(&hung_stub, "#!/bin/sh\nsleep 5\nexit 0\n").unwrap();
        std::fs::set_permissions(&hung_stub, std::fs::Permissions::from_mode(0o755)).unwrap();
        let start = Instant::now();
        assert!(!is_container_daemon_reachable(&hung_stub, Duration::from_millis(200)));
        assert!(
            start.elapsed() < Duration::from_secs(2),
            "daemon probe must enforce timeout promptly"
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_sandbox_serde_kebab_and_camel_case_contract() {
        let cfg: SandboxConfig = serde_json::from_str(
            r#"{"mode":"read-only","backend":"os-native","network":"allowlist","workspaceRoot":"/Users/demo/work"}"#,
        )
        .expect("deserialize SandboxConfig");
        assert_eq!(cfg.mode, SandboxMode::ReadOnly);
        assert_eq!(cfg.backend, SandboxBackend::OsNative);
        assert_eq!(cfg.network, SandboxNetwork::Allowlist);
        assert_eq!(
            cfg.workspace_root.as_deref(),
            Some(Path::new("/Users/demo/work"))
        );

        let caps = SandboxCapabilities {
            docker: Some(PathBuf::from("/usr/local/bin/docker")),
            podman: None,
            seatbelt: true,
            bwrap: None,
        };
        let json = serde_json::to_value(&caps).unwrap();
        assert_eq!(json["docker"], "/usr/local/bin/docker");
        assert!(json["podman"].is_null());
        assert_eq!(json["seatbelt"], true);
        assert!(json["bwrap"].is_null());
    }
}
