//! Read-only Windows WSL2 distribution discovery (`wsl.exe -l -q`).
//!
//! `wsl.exe -l -q` emits UTF-16LE text (often with BOM, sometimes without BOM,
//! and occasionally UTF-8 under newer WSL builds). On non-Windows hosts or
//! Windows hosts without WSL installed, `list_wsl_distros` returns an empty list.

use std::collections::HashSet;

use tauri::{AppHandle, WebviewWindow};

use crate::local_agent::assert_authorized_caller;

#[cfg_attr(not(windows), allow(dead_code))]
const MAX_DISTRO_NAME_LEN: usize = 128;

#[cfg_attr(not(windows), allow(dead_code))]
fn looks_like_utf16le(bytes: &[u8]) -> bool {
    if bytes.len() < 2 || bytes.len() % 2 != 0 {
        return false;
    }
    let pairs = bytes.len() / 2;
    let zero_high_bytes = bytes.chunks_exact(2).filter(|pair| pair[1] == 0).count();
    zero_high_bytes * 2 >= pairs
}

#[cfg_attr(not(windows), allow(dead_code))]
fn decode_wsl_output_bytes(bytes: &[u8]) -> String {
    if let Some(rest) = bytes.strip_prefix(&[0xFF, 0xFE]) {
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    if let Some(rest) = bytes.strip_prefix(&[0xFE, 0xFF]) {
        let units: Vec<u16> = rest
            .chunks_exact(2)
            .map(|c| u16::from_be_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    if looks_like_utf16le(bytes) {
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|c| u16::from_le_bytes([c[0], c[1]]))
            .collect();
        return String::from_utf16_lossy(&units);
    }
    let utf8_bytes = bytes.strip_prefix(&[0xEF, 0xBB, 0xBF]).unwrap_or(bytes);
    String::from_utf8_lossy(utf8_bytes).into_owned()
}

#[cfg_attr(not(windows), allow(dead_code))]
fn is_valid_wsl_distro_name(line: &str) -> bool {
    if line.is_empty() || line.len() > MAX_DISTRO_NAME_LEN {
        return false;
    }
    if line.chars().any(|c| c.is_control()) {
        return false;
    }
    let lower = line.to_ascii_lowercase();
    if lower.starts_with("windows subsystem for linux")
        || lower.starts_with("the windows subsystem for linux")
        || lower.starts_with("wsl:")
    {
        return false;
    }
    true
}

/// Parse raw stdout bytes from `wsl.exe -l -q` into a deduplicated list of
/// distribution names (default distro first).
#[cfg_attr(not(windows), allow(dead_code))]
pub fn parse_wsl_list_output(bytes: &[u8]) -> Vec<String> {
    if bytes.is_empty() {
        return Vec::new();
    }
    let decoded = decode_wsl_output_bytes(bytes);
    let mut seen = HashSet::new();
    let mut distros = Vec::new();
    for raw_line in decoded.lines() {
        let cleaned = raw_line
            .replace('\0', "")
            .trim_matches(|c: char| c.is_whitespace() || c == '\u{FEFF}')
            .to_string();
        if !is_valid_wsl_distro_name(&cleaned) {
            continue;
        }
        if seen.insert(cleaned.to_ascii_lowercase()) {
            distros.push(cleaned);
        }
    }
    distros
}

#[cfg(windows)]
fn discover_wsl_distros_blocking() -> Vec<String> {
    use std::io::Read;
    use std::os::windows::process::CommandExt;
    use std::path::PathBuf;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};

    use crate::local_agent::CREATE_NO_WINDOW;

    const WSL_TIMEOUT: Duration = Duration::from_secs(5);
    const MAX_STDOUT_BYTES: usize = 64 * 1024;

    let wsl_exe = std::env::var_os("SystemRoot")
        .map(|root| PathBuf::from(root).join("System32").join("wsl.exe"))
        .filter(|p| p.is_file())
        .unwrap_or_else(|| PathBuf::from("wsl.exe"));

    let mut cmd = Command::new(wsl_exe);
    cmd.args(["-l", "-q"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(_) => return Vec::new(),
    };

    let stdout_handle = child.stdout.take().map(|mut out| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            let mut chunk = [0u8; 4096];
            loop {
                match out.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        if buf.len() < MAX_STDOUT_BYTES {
                            let take = (MAX_STDOUT_BYTES - buf.len()).min(n);
                            buf.extend_from_slice(&chunk[..take]);
                        }
                    }
                    Err(_) => break,
                }
            }
            buf
        })
    });

    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break Some(status),
            Ok(None) => {
                if start.elapsed() >= WSL_TIMEOUT {
                    let _ = child.kill();
                    let _ = child.wait();
                    break None;
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };

    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    if status.map(|s| s.success()).unwrap_or(false) {
        parse_wsl_list_output(&stdout)
    } else {
        Vec::new()
    }
}

#[cfg(not(windows))]
fn discover_wsl_distros_blocking() -> Vec<String> {
    Vec::new()
}

/// Return installed WSL2 distribution names on Windows (empty elsewhere).
#[tauri::command]
pub async fn list_wsl_distros(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<Vec<String>, String> {
    assert_authorized_caller(&app, &window)?;
    tokio::task::spawn_blocking(discover_wsl_distros_blocking)
        .await
        .map_err(|e| format!("WSL discovery failed: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn to_utf16le(text: &str, with_bom: bool) -> Vec<u8> {
        let mut out = Vec::new();
        if with_bom {
            out.extend_from_slice(&[0xFF, 0xFE]);
        }
        for unit in text.encode_utf16() {
            out.extend_from_slice(&unit.to_le_bytes());
        }
        out
    }

    #[test]
    fn parses_utf16le_with_and_without_bom() {
        let with_bom = to_utf16le("Ubuntu-24.04\r\nDebian\r\n\r\n", true);
        assert_eq!(parse_wsl_list_output(&with_bom), vec!["Ubuntu-24.04", "Debian"]);

        let without_bom = to_utf16le("Ubuntu 22.04 LTS\r\nAlpine\r\n", false);
        assert_eq!(
            parse_wsl_list_output(&without_bom),
            vec!["Ubuntu 22.04 LTS", "Alpine"]
        );
    }

    #[test]
    fn parses_utf8_deduplicates_and_filters_invalid_banners() {
        let utf8 = b"\xEF\xBB\xBFUbuntu\nDebian\nUbuntu\n  \nWindows Subsystem for Linux has no installed distributions.\n";
        assert_eq!(parse_wsl_list_output(utf8), vec!["Ubuntu", "Debian"]);
        assert!(parse_wsl_list_output(b"").is_empty());
        assert!(parse_wsl_list_output(&to_utf16le("  \r\n\0", true)).is_empty());
    }

    #[test]
    fn rejects_overlong_and_control_char_distro_lines() {
        let too_long = format!("{}\nDebian\n", "a".repeat(MAX_DISTRO_NAME_LEN + 1));
        assert_eq!(parse_wsl_list_output(too_long.as_bytes()), vec!["Debian"]);
        let with_ctrl = b"Bad\x07Name\nUbuntu\n";
        assert_eq!(parse_wsl_list_output(with_ctrl), vec!["Ubuntu"]);
    }
}
