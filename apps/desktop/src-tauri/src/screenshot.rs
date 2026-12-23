//! Screenshot-to-chat capture.
//!
//! Captures a user-selected screen region or window using the OS native tool
//! (`screencapture -i -x` on macOS, `grim`/`slurp` or `gnome-screenshot` on
//! Linux, or Windows native snipping via `explorer.exe ms-screenclip:` +
//! clipboard image polling on Windows), uploads the PNG to the hub's single-use
//! `/api/account/pending-screenshot` staging route with the keychain session
//! cookie + CSRF token, deletes the temp file immediately in all exit paths,
//! and navigates the main or quick-entry window to `/?screenshot=<id>` or
//! `/?quick=1&screenshot=<id>` (preferring a same-origin CustomEvent when the
//! webview is already on the hub origin).

use std::path::{Path, PathBuf};
use std::process::Command;
#[cfg(any(target_os = "windows", test))]
use std::process::Stdio;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

use tauri::{AppHandle, Manager};
use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};
use url::Url;

use crate::config::resolve_hub_url;
use crate::session::{hub_client, stored_session_token, SESSION_COOKIE_NAME};

/// Menu accelerator label for screenshot-to-chat.
pub const SCREENSHOT_SHORTCUT_LABEL: &str = "CmdOrCtrl+Shift+S";

/// Maximum accepted screenshot size (matches hub `MAX_PENDING_SCREENSHOT_BYTES`).
pub const MAX_SCREENSHOT_BYTES: usize = 5 * 1024 * 1024;

const PNG_MAGIC: [u8; 8] = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/// Global shortcut: Cmd+Shift+S on macOS, Ctrl+Shift+S elsewhere.
pub fn screenshot_shortcut() -> Shortcut {
    #[cfg(target_os = "macos")]
    let modifiers = Modifiers::SUPER;
    #[cfg(not(target_os = "macos"))]
    let modifiers = Modifiers::CONTROL;
    Shortcut::new(Some(modifiers | Modifiers::SHIFT), Code::KeyS)
}

/// Build the hub deep-link URL that delivers a staged screenshot id into the
/// chat composer (`/?screenshot=<id>`).
pub fn screenshot_handoff_url(hub: &Url, screenshot_id: &str) -> Result<Url, String> {
    validate_screenshot_id(screenshot_id)?;
    let mut url = hub.clone();
    url.set_query(Some(&format!("screenshot={screenshot_id}")));
    Ok(url)
}

/// Build the hub deep-link URL that delivers a staged screenshot id directly
/// back into the quick-entry window (`/?quick=1&screenshot=<id>`).
pub fn quick_entry_screenshot_handoff_url(hub: &Url, screenshot_id: &str) -> Result<Url, String> {
    validate_screenshot_id(screenshot_id)?;
    let mut url = hub.clone();
    url.set_query(Some(&format!("quick=1&screenshot={screenshot_id}")));
    Ok(url)
}

fn validate_screenshot_id(screenshot_id: &str) -> Result<(), String> {
    if screenshot_id.is_empty()
        || !screenshot_id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return Err("invalid screenshot id".to_string());
    }
    Ok(())
}

/// Validate captured PNG bytes before upload.
pub fn validate_png_bytes(bytes: &[u8]) -> Result<(), String> {
    if bytes.is_empty() {
        return Err("screenshot is empty".to_string());
    }
    if bytes.len() > MAX_SCREENSHOT_BYTES {
        return Err(format!(
            "screenshot exceeds {} byte limit",
            MAX_SCREENSHOT_BYTES
        ));
    }
    if bytes.len() < PNG_MAGIC.len() || bytes[..PNG_MAGIC.len()] != PNG_MAGIC {
        return Err("captured file is not a valid PNG".to_string());
    }
    Ok(())
}

/// Minimal RFC 4648 standard base64 encoder (avoids adding an extra crate).
pub fn encode_base64(input: &[u8]) -> String {
    const TABLE: &[u8; 64] =
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((triple >> 18) & 0x3f) as usize] as char);
        out.push(TABLE[((triple >> 12) & 0x3f) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((triple >> 6) & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
        if chunk.len() > 2 {
            out.push(TABLE[(triple & 0x3f) as usize] as char);
        } else {
            out.push('=');
        }
    }
    out
}

static CAPTURE_SEQ: AtomicU64 = AtomicU64::new(0);
static ACTIVE_CAPTURE_GEN: AtomicU64 = AtomicU64::new(0);

/// Mode-0700 per-capture private directory under `app_cache_dir()` (fallback
/// temp_dir) that automatically deletes itself and any captured PNG on drop
/// (NEW-17).
struct PrivateCaptureDir {
    path: PathBuf,
}

impl PrivateCaptureDir {
    fn create(base: &Path) -> Result<Self, String> {
        let _ = std::fs::create_dir_all(base);
        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let seq = CAPTURE_SEQ.fetch_add(1, Ordering::Relaxed);
        let path = base.join(format!(
            "overseeker-shot-{}-{}-{}",
            std::process::id(),
            stamp,
            seq
        ));
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            std::fs::DirBuilder::new()
                .mode(0o700)
                .create(&path)
                .map_err(|e| format!("cannot create private capture directory: {e}"))?;
        }
        #[cfg(not(unix))]
        {
            std::fs::create_dir(&path)
                .map_err(|e| format!("cannot create private capture directory: {e}"))?;
        }
        Ok(Self { path })
    }

    fn file_path(&self) -> PathBuf {
        self.path.join("capture.png")
    }
}

impl Drop for PrivateCaptureDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.path);
    }
}

/// Run `program` with `args` plus a path inside a mode-0700 directory that
/// deletes itself on drop, then read the PNG back (NEW-17, NEW-37).
/// Returns `Ok(None)` when the tool exits without capturing, which is what
/// pressing Esc looks like.
#[cfg(any(target_os = "macos", target_os = "linux", test))]
fn capture_to_private_file(
    cache_base: &Path,
    program: &str,
    args: &[&str],
) -> Result<Option<Vec<u8>>, String> {
    let capture_dir = PrivateCaptureDir::create(cache_base)?;
    let path = capture_dir.file_path();
    let status = Command::new(program)
        .args(args)
        .arg(&path)
        .status()
        .map_err(|e| format!("cannot launch {program}: {e}"))?;
    if !status.success() {
        return Ok(None);
    }
    match std::fs::read(&path) {
        Ok(data) if !data.is_empty() => {
            validate_png_bytes(&data)?;
            Ok(Some(data))
        }
        _ => Ok(None),
    }
}

/// What a capture helper printed, and whether it succeeded. The Linux
/// selection logic takes its command runner as a parameter and works with
/// this instead of `std::process::Output`, so the fallback decisions can
/// be tested on any platform without a compositor or the tools installed.
#[cfg(any(target_os = "linux", test))]
struct CaptureCommandOutput {
    success: bool,
    stdout: Vec<u8>,
}

#[cfg(any(target_os = "linux", test))]
fn run_capture_command(program: &str, args: &[&str]) -> std::io::Result<CaptureCommandOutput> {
    let out = Command::new(program).args(args).output()?;
    Ok(CaptureCommandOutput {
        success: out.status.success(),
        stdout: out.stdout,
    })
}

/// Outcome of the `slurp`/`grim` route, keeping "the user said no" apart
/// from "this session can't do it that way" — only the second one should
/// fall through to another tool.
#[cfg(any(target_os = "linux", test))]
#[derive(Debug)]
enum SlurpGrimOutcome {
    Captured(Vec<u8>),
    /// `slurp` exited without a selection, which is how Esc arrives.
    Cancelled,
    /// A tool is missing, or `grim` couldn't capture what was selected.
    Unavailable(String),
}

/// Select a region with `slurp` and capture it with `grim`, reading the PNG
/// from stdout so it never lands in world-readable `/tmp`.
#[cfg(any(target_os = "linux", test))]
fn capture_with_slurp_and_grim(
    run: impl Fn(&str, &[&str]) -> std::io::Result<CaptureCommandOutput>,
) -> Result<SlurpGrimOutcome, String> {
    let selection = match run("slurp", &[]) {
        Ok(selection) => selection,
        Err(e) => {
            return Ok(SlurpGrimOutcome::Unavailable(format!(
                "cannot launch slurp: {e}"
            )))
        }
    };
    if !selection.success {
        return Ok(SlurpGrimOutcome::Cancelled);
    }
    let geometry = String::from_utf8_lossy(&selection.stdout).trim().to_string();
    if geometry.is_empty() {
        return Ok(SlurpGrimOutcome::Cancelled);
    }

    let captured = match run("grim", &["-g", &geometry, "-"]) {
        Ok(captured) => captured,
        Err(e) => {
            return Ok(SlurpGrimOutcome::Unavailable(format!(
                "cannot launch grim: {e}"
            )))
        }
    };
    if !captured.success || captured.stdout.is_empty() {
        // grim doesn't take user input, so a failure here is the compositor
        // or the tool, never a cancellation. Reporting it as unavailable
        // lets the caller offer another tool instead of doing nothing.
        return Ok(SlurpGrimOutcome::Unavailable(
            "grim did not capture the selected region".to_string(),
        ));
    }
    // A capture that isn't a usable PNG (oversized, say) stays an error
    // rather than a fallback: the user already picked a region, and
    // quietly asking them to pick it again would hide the real problem.
    validate_png_bytes(&captured.stdout)?;
    Ok(SlurpGrimOutcome::Captured(captured.stdout))
}

/// Is this a GNOME session? `XDG_CURRENT_DESKTOP` is a colon-separated list
/// (`GNOME`, `ubuntu:GNOME`, `GNOME-Classic:GNOME`) and
/// `XDG_SESSION_DESKTOP` names the session itself (`gnome`, `ubuntu`), so
/// either one can be the field that gives it away.
#[cfg(any(target_os = "linux", test))]
fn is_gnome_desktop(current_desktop: Option<&str>, session_desktop: Option<&str>) -> bool {
    [current_desktop, session_desktop]
        .into_iter()
        .flatten()
        .flat_map(|value| value.split(':'))
        .any(|token| {
            let token = token.trim().to_ascii_lowercase();
            token == "gnome" || token == "ubuntu" || token.starts_with("gnome-")
        })
}

/// Linux capture: `slurp`/`grim` where the compositor supports them, and
/// `gnome-screenshot -a` everywhere else (#76).
///
/// GNOME's compositor doesn't offer the wlroots protocols `slurp` and
/// `grim` need, so on GNOME Wayland the old code either hard-failed because
/// `slurp` wasn't installed or mistook its failure exit for the user
/// pressing Esc — the shortcut simply did nothing. A GNOME session
/// therefore goes straight to `gnome-screenshot`, since there's no way to
/// tell an installed-but-unsupported `slurp` apart from a cancellation.
/// Other Wayland sessions still prefer `slurp`/`grim`, but a missing tool
/// or a failed capture now falls through to `gnome-screenshot` instead of
/// giving up, while a genuine cancellation still ends the capture quietly.
/// X11 sessions use `gnome-screenshot` as they always have.
///
/// Compiled under `test` on every platform so a macOS `cargo test` still
/// typechecks this glue; only Linux calls it.
#[cfg(any(target_os = "linux", test))]
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn capture_linux_png(cache_base: &Path) -> Result<Option<Vec<u8>>, String> {
    let wayland = std::env::var_os("WAYLAND_DISPLAY").is_some_and(|value| !value.is_empty());
    let gnome = is_gnome_desktop(
        std::env::var("XDG_CURRENT_DESKTOP").ok().as_deref(),
        std::env::var("XDG_SESSION_DESKTOP").ok().as_deref(),
    );

    let mut slurp_grim_failure = None;
    if wayland && !gnome {
        match capture_with_slurp_and_grim(run_capture_command)? {
            SlurpGrimOutcome::Captured(bytes) => return Ok(Some(bytes)),
            SlurpGrimOutcome::Cancelled => return Ok(None),
            SlurpGrimOutcome::Unavailable(reason) => {
                eprintln!("[overseeker-desktop] {reason}; falling back to gnome-screenshot");
                slurp_grim_failure = Some(reason);
            }
        }
    }

    capture_to_private_file(cache_base, "gnome-screenshot", &["-a", "-f"]).map_err(|e| {
        match slurp_grim_failure {
            // Name both failures, or the log reads as though gnome-screenshot
            // was the only thing tried.
            Some(reason) => format!("{reason}; gnome-screenshot fallback also failed: {e}"),
            None => e,
        }
    })
}

/// Maximum timeout (in milliseconds) to wait for a Windows snipping clipboard
/// image update before treating the capture as cancelled.
#[cfg(any(target_os = "windows", test))]
const WINDOWS_CAPTURE_TIMEOUT_MS: u64 = 60_000;

/// Encode a PowerShell script as UTF-16LE standard Base64 for
/// `powershell.exe -EncodedCommand`, eliminating all Windows `CreateProcessW`
/// newline/quote escaping hazards.
#[cfg(any(target_os = "windows", test))]
fn encode_powershell_command(script: &str) -> String {
    let mut utf16le = Vec::with_capacity(script.len() * 2);
    for unit in script.encode_utf16() {
        utf16le.extend_from_slice(&unit.to_le_bytes());
    }
    encode_base64(&utf16le)
}

/// PowerShell script that captures the baseline Win32 clipboard sequence number,
/// signals `READY`, polls `GetClipboardSequenceNumber()` +
/// `System.Windows.Forms.Clipboard::GetImage()` for up to 60s (with early
/// cancel detection when `ScreenClippingHost` or a newly launched
/// `SnippingTool` overlay exits), and saves the PNG to
/// `$env:OVERSEEKER_SCREENSHOT_OUT` without interpolating any path into script
/// source.
#[cfg(any(target_os = "windows", test))]
fn windows_powershell_clipboard_script() -> &'static str {
    concat!(
        "$ErrorActionPreference = 'Stop'\n",
        "Add-Type -AssemblyName System.Windows.Forms\n",
        "Add-Type -AssemblyName System.Drawing\n",
        "Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class OverseekerClipSeq { [DllImport(\"user32.dll\")] public static extern uint GetClipboardSequenceNumber(); }'\n",
        "$outPath = $env:OVERSEEKER_SCREENSHOT_OUT\n",
        "if ([string]::IsNullOrWhiteSpace($outPath)) { exit 2 }\n",
        "$timeoutMs = 60000\n",
        "if ($env:OVERSEEKER_SCREENSHOT_TIMEOUT_MS) { [void][int]::TryParse($env:OVERSEEKER_SCREENSHOT_TIMEOUT_MS, [ref]$timeoutMs) }\n",
        "$initialSeq = [OverseekerClipSeq]::GetClipboardSequenceNumber()\n",
        "$initialSnipIds = @(Get-Process -Name SnippingTool -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Id)\n",
        "[Console]::Out.WriteLine('READY')\n",
        "[Console]::Out.Flush()\n",
        "$seenOverlay = $false\n",
        "$overlayGoneTicks = 0\n",
        "$sw = [System.Diagnostics.Stopwatch]::StartNew()\n",
        "while ($sw.ElapsedMilliseconds -lt $timeoutMs) {\n",
        "  Start-Sleep -Milliseconds 150\n",
        "  $seq = [OverseekerClipSeq]::GetClipboardSequenceNumber()\n",
        "  if ($seq -ne $initialSeq) {\n",
        "    try {\n",
        "      if ([System.Windows.Forms.Clipboard]::ContainsImage()) {\n",
        "        $img = [System.Windows.Forms.Clipboard]::GetImage()\n",
        "        if ($null -ne $img) {\n",
        "          try {\n",
        "            $img.Save($outPath, [System.Drawing.Imaging.ImageFormat]::Png)\n",
        "          } finally {\n",
        "            $img.Dispose()\n",
        "          }\n",
        "          [Console]::Out.WriteLine('CAPTURED')\n",
        "          [Console]::Out.Flush()\n",
        "          exit 0\n",
        "        }\n",
        "      }\n",
        "    } catch {\n",
        "    }\n",
        "  }\n",
        "  $overlay = @(Get-Process -Name ScreenClippingHost -ErrorAction SilentlyContinue)\n",
        "  $newSnip = @(Get-Process -Name SnippingTool -ErrorAction SilentlyContinue | Where-Object { $initialSnipIds -notcontains $_.Id })\n",
        "  if ($overlay.Count -gt 0 -or $newSnip.Count -gt 0) {\n",
        "    $seenOverlay = $true\n",
        "    $overlayGoneTicks = 0\n",
        "  } elseif ($seenOverlay) {\n",
        "    $overlayGoneTicks++\n",
        "    if ($overlayGoneTicks -ge 10) { break }\n",
        "  }\n",
        "}\n",
        "[Console]::Out.WriteLine('TIMEOUT')\n",
        "[Console]::Out.Flush()\n",
        "exit 0\n"
    )
}

/// Build the `explorer.exe ms-screenclip:` launch command with
/// `CREATE_NO_WINDOW` on Windows.
#[cfg(any(target_os = "windows", test))]
fn build_windows_snip_launch_command() -> Command {
    let mut cmd = Command::new("explorer.exe");
    cmd.arg("ms-screenclip:");
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::null());
    cmd.stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::local_agent::CREATE_NO_WINDOW);
    }
    cmd
}

/// Build the hidden STA PowerShell clipboard-polling command using
/// `-EncodedCommand` (UTF-16LE Base64), passing the private PNG destination
/// strictly via `OVERSEEKER_SCREENSHOT_OUT`.
#[cfg(any(target_os = "windows", test))]
fn build_windows_clipboard_poll_command(out_path: &Path, timeout_ms: u64) -> Command {
    let encoded = encode_powershell_command(windows_powershell_clipboard_script());
    let mut cmd = Command::new("powershell.exe");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-WindowStyle",
        "Hidden",
        "-STA",
        "-EncodedCommand",
        &encoded,
    ]);
    cmd.env("OVERSEEKER_SCREENSHOT_OUT", out_path);
    cmd.env("OVERSEEKER_SCREENSHOT_TIMEOUT_MS", timeout_ms.to_string());
    cmd.stdin(Stdio::null());
    cmd.stdout(Stdio::piped());
    cmd.stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(crate::local_agent::CREATE_NO_WINDOW);
    }
    cmd
}

#[cfg(any(target_os = "windows", test))]
#[derive(Debug, PartialEq, Eq)]
enum WindowsCaptureOutcome {
    Captured,
    Cancelled,
    Failed(String),
}

#[cfg(any(target_os = "windows", test))]
fn classify_windows_poll_output(
    success: bool,
    stdout: &str,
    stderr: &str,
) -> WindowsCaptureOutcome {
    let lines: Vec<&str> = stdout.lines().map(str::trim).collect();
    if success && lines.iter().any(|&line| line == "CAPTURED") {
        return WindowsCaptureOutcome::Captured;
    }
    if success && lines.iter().any(|&line| line == "TIMEOUT") {
        return WindowsCaptureOutcome::Cancelled;
    }
    let detail = stderr.trim();
    if detail.is_empty() {
        WindowsCaptureOutcome::Failed(
            "Windows clipboard screenshot capture exited unexpectedly".to_string(),
        )
    } else {
        WindowsCaptureOutcome::Failed(format!(
            "Windows clipboard screenshot capture failed: {}",
            detail.chars().take(240).collect::<String>()
        ))
    }
}

#[cfg(any(target_os = "windows", test))]
fn capture_windows_png_with_runner(
    cache_base: &Path,
    runner: impl FnOnce(&Path) -> Result<WindowsCaptureOutcome, String>,
) -> Result<Option<Vec<u8>>, String> {
    let capture_dir = PrivateCaptureDir::create(cache_base)?;
    let out_path = capture_dir.file_path();
    match runner(&out_path)? {
        WindowsCaptureOutcome::Captured => {
            let data = std::fs::read(&out_path)
                .map_err(|e| format!("cannot read captured Windows screenshot: {e}"))?;
            validate_png_bytes(&data)?;
            Ok(Some(data))
        }
        WindowsCaptureOutcome::Cancelled => Ok(None),
        WindowsCaptureOutcome::Failed(err) => Err(err),
    }
}

#[cfg(target_os = "windows")]
fn capture_windows_png(cache_base: &Path) -> Result<Option<Vec<u8>>, String> {
    use std::io::{BufRead, BufReader, Read};

    capture_windows_png_with_runner(cache_base, |out_path| {
        let mut child = build_windows_clipboard_poll_command(out_path, WINDOWS_CAPTURE_TIMEOUT_MS)
            .spawn()
            .map_err(|e| format!("cannot start Windows clipboard watcher: {e}"))?;

        let Some(stdout) = child.stdout.take() else {
            let _ = child.kill();
            let _ = child.wait();
            return Err("Windows clipboard watcher stdout unavailable".to_string());
        };
        let mut reader = BufReader::new(stdout);
        let mut ready_line = String::new();
        let read_bytes = reader
            .read_line(&mut ready_line)
            .map_err(|e| format!("cannot read Windows clipboard watcher readiness: {e}"))?;
        if read_bytes == 0 || ready_line.trim() != "READY" {
            let status = child.wait();
            let mut err_text = String::new();
            if let Some(mut stderr) = child.stderr.take() {
                let _ = stderr.read_to_string(&mut err_text);
            }
            return Ok(classify_windows_poll_output(
                status.map(|s| s.success()).unwrap_or(false),
                &ready_line,
                &err_text,
            ));
        }

        // Launch the native Windows Snipping Tool overlay after baseline
        // clipboard sequence capture so there is no race condition.
        if let Err(e) = build_windows_snip_launch_command().spawn() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(format!("cannot launch Windows Snipping Tool (ms-screenclip:): {e}"));
        }

        let mut rest_stdout = String::new();
        let _ = reader.read_to_string(&mut rest_stdout);
        let status = child
            .wait()
            .map_err(|e| format!("Windows clipboard watcher wait failed: {e}"))?;
        let mut err_text = String::new();
        if let Some(mut stderr) = child.stderr.take() {
            let _ = stderr.read_to_string(&mut err_text);
        }
        Ok(classify_windows_poll_output(
            status.success(),
            &rest_stdout,
            &err_text,
        ))
    })
}

/// Run the platform's interactive region/window capture.
/// Returns `Ok(None)` when the user cancels (Esc) without capturing.
fn capture_interactive_png(cache_base: &Path) -> Result<Option<Vec<u8>>, String> {
    #[cfg(target_os = "macos")]
    {
        capture_to_private_file(cache_base, "screencapture", &["-i", "-x"])
    }
    #[cfg(target_os = "linux")]
    {
        capture_linux_png(cache_base)
    }
    #[cfg(target_os = "windows")]
    {
        capture_windows_png(cache_base)
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", target_os = "windows")))]
    {
        let _ = cache_base;
        Err("native screenshot capture is not implemented on this OS yet".to_string())
    }
}

async fn upload_pending_screenshot(
    hub: &Url,
    session_token: &str,
    png_bytes: &[u8],
) -> Result<String, String> {
    let client = hub_client()?;

    // Obtain a matching double-submit CSRF cookie + token first.
    let csrf_url = hub
        .join("api/auth/csrf")
        .map_err(|e| format!("bad hub URL: {e}"))?;
    let csrf_res = client
        .get(csrf_url)
        .header("cookie", format!("{SESSION_COOKIE_NAME}={session_token}"))
        .send()
        .await
        .map_err(|e| format!("cannot fetch CSRF token: {e}"))?;
    if !csrf_res.status().is_success() {
        return Err(format!(
            "CSRF handshake failed (HTTP {})",
            csrf_res.status().as_u16()
        ));
    }
    let csrf_body: serde_json::Value = csrf_res
        .json()
        .await
        .map_err(|e| format!("invalid CSRF response: {e}"))?;
    let csrf_token = csrf_body
        .get("csrfToken")
        .and_then(|v| v.as_str())
        .ok_or_else(|| "CSRF response missing csrfToken".to_string())?;

    let upload_url = hub
        .join("api/account/pending-screenshot")
        .map_err(|e| format!("bad hub URL: {e}"))?;
    let cookie_header = format!("{SESSION_COOKIE_NAME}={session_token}; overseeker_csrf={csrf_token}");
    let res = client
        .post(upload_url)
        .header("cookie", cookie_header)
        .header("x-csrf-token", csrf_token)
        .json(&serde_json::json!({
            "dataBase64": encode_base64(png_bytes),
            "filename": "desktop-screenshot.png"
        }))
        .send()
        .await
        .map_err(|e| format!("screenshot upload failed: {e}"))?;
    if !res.status().is_success() {
        return Err(format!(
            "screenshot upload rejected (HTTP {})",
            res.status().as_u16()
        ));
    }
    let body: serde_json::Value = res
        .json()
        .await
        .map_err(|e| format!("invalid screenshot upload response: {e}"))?;
    body.get("id")
        .and_then(|v| v.as_str())
        .map(str::to_string)
        .ok_or_else(|| "screenshot upload response missing id".to_string())
}

/// Trigger interactive screenshot capture on a background thread and hand the
/// resulting PNG off to the main webview's chat composer.
pub fn capture_and_send(app: &AppHandle) {
    capture_and_deliver(app, "main", false);
}

/// Trigger interactive screenshot capture from Quick Entry: hides Quick Entry
/// while selecting a region, uploads the PNG to `/api/account/pending-screenshot`,
/// and delivers the staged id straight back into the Quick Entry window (or
/// main window if Quick Entry is unavailable) via the same zero-IPC CustomEvent
/// / URL handoff.
pub fn capture_and_open_screenshot(app: &AppHandle) {
    capture_and_deliver(app, crate::quick_entry::QUICK_ENTRY_WINDOW_LABEL, true);
}

fn capture_and_deliver(app: &AppHandle, target_window: &'static str, restore_on_cancel: bool) {
    let my_gen = ACTIVE_CAPTURE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        let Some(hub) = resolve_hub_url(&handle) else {
            eprintln!("[overseeker-desktop] screenshot skipped: hub URL is not configured");
            return;
        };
        let Some(token) = stored_session_token(&hub) else {
            eprintln!("[overseeker-desktop] screenshot skipped: no saved keychain session");
            if let Some(window) = handle.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
            return;
        };

        let cache_base = handle
            .path()
            .app_cache_dir()
            .unwrap_or_else(|_| std::env::temp_dir());
        let captured =
            match tokio::task::spawn_blocking(move || capture_interactive_png(&cache_base)).await {
                Ok(Ok(Some(bytes))) => bytes,
                Ok(Ok(None)) => {
                    if restore_on_cancel && ACTIVE_CAPTURE_GEN.load(Ordering::SeqCst) == my_gen {
                        if let Some(window) = handle.get_webview_window(target_window) {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                    return; // user cancelled
                }
                Ok(Err(e)) => {
                    eprintln!("[overseeker-desktop] screenshot capture failed: {e}");
                    if restore_on_cancel && ACTIVE_CAPTURE_GEN.load(Ordering::SeqCst) == my_gen {
                        if let Some(window) = handle.get_webview_window(target_window) {
                            let _ = window.show();
                            let _ = window.set_focus();
                        }
                    }
                    return;
                }
                Err(e) => {
                    eprintln!("[overseeker-desktop] screenshot task failed: {e}");
                    return;
                }
            };

        if ACTIVE_CAPTURE_GEN.load(Ordering::SeqCst) != my_gen {
            return;
        }

        let id = match upload_pending_screenshot(&hub, &token, &captured).await {
            Ok(id) => id,
            Err(e) => {
                eprintln!("[overseeker-desktop] {e}");
                if restore_on_cancel {
                    if let Some(window) = handle.get_webview_window(target_window) {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
                return;
            }
        };

        let is_quick_entry = target_window == crate::quick_entry::QUICK_ENTRY_WINDOW_LABEL;
        let resolved_window = handle
            .get_webview_window(target_window)
            .or_else(|| handle.get_webview_window("main"));
        let target_url = if is_quick_entry && handle.get_webview_window(target_window).is_some() {
            quick_entry_screenshot_handoff_url(&hub, &id)
        } else {
            screenshot_handoff_url(&hub, &id)
        };

        if let (Ok(target), Some(window)) = (target_url, resolved_window) {
            // Prefer same-origin CustomEvent delivery when the target webview
            // is already on `hub.origin()` so active chat/quick-entry draft state
            // is preserved without a full SPA reload (NEW-23).
            let same_origin = window
                .url()
                .ok()
                .is_some_and(|current| current.origin() == hub.origin());
            let dispatched = same_origin
                && window
                    .eval(&format!(
                        "window.dispatchEvent(new CustomEvent('overseeker:screenshot', {{ detail: {{ id: '{id}' }} }}));"
                    ))
                    .is_ok();
            if !dispatched {
                let _ = window.navigate(target);
            }
            let _ = window.show();
            let _ = window.set_focus();
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn encodes_base64_standard_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn validates_png_magic_and_size() {
        assert!(validate_png_bytes(&[]).is_err());
        assert!(validate_png_bytes(b"not a png").is_err());
        let mut valid = PNG_MAGIC.to_vec();
        valid.extend_from_slice(&[0u8; 16]);
        assert!(validate_png_bytes(&valid).is_ok());
    }

    #[test]
    fn builds_screenshot_handoff_url_safely() {
        let hub = Url::parse("https://hub.example.com/").unwrap();
        let url = screenshot_handoff_url(&hub, "abc_123-XYZ").unwrap();
        assert_eq!(url.as_str(), "https://hub.example.com/?screenshot=abc_123-XYZ");
        assert!(screenshot_handoff_url(&hub, "").is_err());
        assert!(screenshot_handoff_url(&hub, "../evil&x=1").is_err());

        let qe_url = quick_entry_screenshot_handoff_url(&hub, "abc_123-XYZ").unwrap();
        assert_eq!(
            qe_url.as_str(),
            "https://hub.example.com/?quick=1&screenshot=abc_123-XYZ"
        );
        assert!(quick_entry_screenshot_handoff_url(&hub, "../evil").is_err());
    }

    #[test]
    fn private_capture_dir_cleans_up_on_drop() {
        let base = std::env::temp_dir();
        let created_path = {
            let dir = PrivateCaptureDir::create(&base).unwrap();
            let file = dir.file_path();
            std::fs::write(&file, b"png").unwrap();
            assert!(file.exists());
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                let mode = std::fs::metadata(&dir.path).unwrap().permissions().mode() & 0o777;
                assert_eq!(mode, 0o700);
            }
            dir.path.clone()
        };
        assert!(!created_path.exists());
    }

    fn png_bytes() -> Vec<u8> {
        let mut bytes = PNG_MAGIC.to_vec();
        bytes.extend_from_slice(&[0u8; 16]);
        bytes
    }

    fn command_output(success: bool, stdout: &[u8]) -> CaptureCommandOutput {
        CaptureCommandOutput {
            success,
            stdout: stdout.to_vec(),
        }
    }

    fn missing_tool() -> std::io::Error {
        std::io::Error::from(std::io::ErrorKind::NotFound)
    }

    #[test]
    fn recognizes_gnome_sessions_from_either_desktop_variable() {
        for (current, session) in [
            (Some("GNOME"), Some("gnome")),
            (Some("ubuntu:GNOME"), Some("ubuntu")),
            (Some("GNOME-Classic:GNOME"), Some("gnome-classic")),
            (Some("GNOME"), None),
            (None, Some("gnome")),
            (None, Some("ubuntu")),
            (Some("gnome"), None),
        ] {
            assert!(is_gnome_desktop(current, session), "{current:?} / {session:?}");
        }
        for (current, session) in [
            (Some("sway"), Some("sway")),
            (Some("Hyprland"), Some("hyprland")),
            (Some("KDE"), Some("plasma")),
            (Some("XFCE"), Some("xfce")),
            (Some("notgnome"), None),
            (Some(""), Some("")),
            (None, None),
        ] {
            assert!(!is_gnome_desktop(current, session), "{current:?} / {session:?}");
        }
    }

    #[test]
    fn a_missing_slurp_is_unavailable_rather_than_a_failure() {
        // The GNOME Wayland regression (#76): slurp usually isn't installed
        // there at all, and this used to be a hard error, so the shortcut
        // did nothing. Unavailable is what sends the caller to
        // gnome-screenshot.
        let calls = std::cell::RefCell::new(Vec::new());
        let outcome = capture_with_slurp_and_grim(|program, _args| {
            calls.borrow_mut().push(program.to_string());
            Err(missing_tool())
        })
        .unwrap();
        assert!(
            matches!(outcome, SlurpGrimOutcome::Unavailable(_)),
            "{outcome:?}"
        );
        assert_eq!(calls.into_inner(), vec!["slurp".to_string()]);
    }

    #[test]
    fn cancelling_the_selection_stays_a_cancellation() {
        // Esc must not fall through to gnome-screenshot and ask again.
        for selection in [command_output(false, b""), command_output(true, b"\n")] {
            let selection = std::cell::RefCell::new(Some(selection));
            let outcome = capture_with_slurp_and_grim(|program, _args| {
                assert_eq!(program, "slurp");
                Ok(selection.borrow_mut().take().unwrap())
            })
            .unwrap();
            assert!(matches!(outcome, SlurpGrimOutcome::Cancelled), "{outcome:?}");
        }
    }

    #[test]
    fn grim_trouble_falls_back_instead_of_doing_nothing() {
        let missing = capture_with_slurp_and_grim(|program, _args| match program {
            "slurp" => Ok(command_output(true, b"10,20 300x200\n")),
            _ => Err(missing_tool()),
        })
        .unwrap();
        assert!(
            matches!(missing, SlurpGrimOutcome::Unavailable(_)),
            "{missing:?}"
        );

        // grim takes no user input, so a failure exit can't be a cancellation.
        for captured in [command_output(false, b""), command_output(true, b"")] {
            let captured = std::cell::RefCell::new(Some(captured));
            let outcome = capture_with_slurp_and_grim(|program, _args| match program {
                "slurp" => Ok(command_output(true, b"10,20 300x200\n")),
                _ => Ok(captured.borrow_mut().take().unwrap()),
            })
            .unwrap();
            assert!(
            matches!(outcome, SlurpGrimOutcome::Unavailable(_)),
            "{outcome:?}"
        );
        }
    }

    #[test]
    fn captures_the_selected_region_through_stdout() {
        let outcome = capture_with_slurp_and_grim(|program, args| match program {
            "slurp" => Ok(command_output(true, b" 10,20 300x200\n")),
            "grim" => {
                assert_eq!(args, ["-g", "10,20 300x200", "-"]);
                Ok(command_output(true, &png_bytes()))
            }
            other => panic!("unexpected program {other}"),
        })
        .unwrap();
        match outcome {
            SlurpGrimOutcome::Captured(bytes) => assert_eq!(bytes, png_bytes()),
            other => panic!("expected a capture, got {other:?}"),
        }
    }

    #[test]
    fn an_unusable_capture_is_an_error_not_a_second_selection() {
        let outcome = capture_with_slurp_and_grim(|program, _args| match program {
            "slurp" => Ok(command_output(true, b"10,20 300x200\n")),
            _ => Ok(command_output(true, b"not a png at all")),
        });
        assert!(outcome.is_err(), "{outcome:?}");
    }

    #[test]
    fn windows_snip_and_clipboard_commands_are_silent_sta_and_safe() {
        use std::ffi::OsStr;

        let snip = build_windows_snip_launch_command();
        assert_eq!(snip.get_program(), OsStr::new("explorer.exe"));
        let snip_args: Vec<&OsStr> = snip.get_args().collect();
        assert_eq!(snip_args, vec![OsStr::new("ms-screenclip:")]);

        let out_path = PathBuf::from(r"C:\Users\demo\AppData\Local\overseeker\capture'test.png");
        let ps = build_windows_clipboard_poll_command(&out_path, WINDOWS_CAPTURE_TIMEOUT_MS);
        assert_eq!(ps.get_program(), OsStr::new("powershell.exe"));
        let ps_args: Vec<String> = ps
            .get_args()
            .map(|a| a.to_string_lossy().into_owned())
            .collect();
        assert!(ps_args.contains(&"-NoProfile".to_string()));
        assert!(ps_args.contains(&"-NonInteractive".to_string()));
        assert!(ps_args.contains(&"-WindowStyle".to_string()));
        assert!(ps_args.contains(&"Hidden".to_string()));
        assert!(ps_args.contains(&"-STA".to_string()));
        assert!(ps_args.contains(&"-EncodedCommand".to_string()));
        assert!(!ps_args.contains(&"-Command".to_string()));

        // EncodedCommand must be pure ASCII Base64 UTF-16LE with no raw newlines or quotes.
        let encoded_idx = ps_args
            .iter()
            .position(|a| a == "-EncodedCommand")
            .expect("-EncodedCommand flag");
        let encoded_arg = &ps_args[encoded_idx + 1];
        assert!(encoded_arg
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/' | '=')));
        assert_eq!(
            encoded_arg,
            &encode_powershell_command(windows_powershell_clipboard_script())
        );
        // Verify UTF-16LE encoding vector: "A" (0x41, 0x00) -> "QQA="
        assert_eq!(encode_powershell_command("A"), "QQA=");

        let script = windows_powershell_clipboard_script();
        assert!(script.contains("GetClipboardSequenceNumber"));
        assert!(script.contains("System.Windows.Forms.Clipboard]::GetImage()"));
        assert!(script.contains("OVERSEEKER_SCREENSHOT_OUT"));
        assert!(script.contains("ScreenClippingHost"));
        assert!(script.contains("SnippingTool"));
        // Output path must come via env var, never interpolated into script text.
        assert!(!script.contains("capture'test.png"));

        let envs: std::collections::HashMap<_, _> = ps
            .get_envs()
            .map(|(k, v)| (k.to_os_string(), v.map(|val| val.to_os_string())))
            .collect();
        assert_eq!(
            envs.get(OsStr::new("OVERSEEKER_SCREENSHOT_OUT"))
                .and_then(|v| v.as_deref()),
            Some(out_path.as_os_str())
        );
        assert_eq!(
            envs.get(OsStr::new("OVERSEEKER_SCREENSHOT_TIMEOUT_MS"))
                .and_then(|v| v.as_deref()),
            Some(OsStr::new("60000"))
        );
    }

    #[test]
    fn windows_capture_runner_validates_png_enforces_size_and_cleans_temp_file_on_all_paths() {
        let base = std::env::temp_dir();

        // 1. Successful valid PNG capture -> returns bytes and removes temp dir.
        let mut seen_path = None;
        let captured = capture_windows_png_with_runner(&base, |path| {
            seen_path = Some(path.to_path_buf());
            std::fs::write(path, png_bytes()).unwrap();
            Ok(WindowsCaptureOutcome::Captured)
        })
        .expect("valid windows png");
        assert_eq!(captured, Some(png_bytes()));
        let path1 = seen_path.unwrap();
        assert!(!path1.exists());
        assert!(!path1.parent().unwrap().exists());

        // 2. Timeout / cancel -> returns Ok(None) and removes temp dir.
        let mut cancel_path = None;
        let cancelled = capture_windows_png_with_runner(&base, |path| {
            cancel_path = Some(path.to_path_buf());
            Ok(WindowsCaptureOutcome::Cancelled)
        })
        .expect("timeout is cancellation");
        assert!(cancelled.is_none());
        assert!(!cancel_path.unwrap().parent().unwrap().exists());

        // 3. Oversized (> MAX_SCREENSHOT_BYTES) -> returns Err and removes temp dir.
        let mut big_path = None;
        let oversized = capture_windows_png_with_runner(&base, |path| {
            big_path = Some(path.to_path_buf());
            let mut buf = PNG_MAGIC.to_vec();
            buf.resize(MAX_SCREENSHOT_BYTES + 1, 0);
            std::fs::write(path, buf).unwrap();
            Ok(WindowsCaptureOutcome::Captured)
        });
        assert!(oversized.is_err());
        assert!(!big_path.unwrap().parent().unwrap().exists());

        // 4. Output classifier handles CAPTURED, TIMEOUT, and error paths.
        assert_eq!(
            classify_windows_poll_output(true, "READY\nCAPTURED\n", ""),
            WindowsCaptureOutcome::Captured
        );
        assert_eq!(
            classify_windows_poll_output(true, "TIMEOUT\n", ""),
            WindowsCaptureOutcome::Cancelled
        );
        assert!(matches!(
            classify_windows_poll_output(false, "", "clipboard error"),
            WindowsCaptureOutcome::Failed(_)
        ));
    }
}
