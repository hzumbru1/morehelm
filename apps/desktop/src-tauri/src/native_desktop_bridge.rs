//! Authenticated loopback-only (`127.0.0.1:0`) HTTP bridge exposing
//! `native_desktop` capabilities, screen capture, and input dispatch to local
//! node components (such as `node-tunnel.mjs` / Open Terminal) while
//! `MoreHelm.app` is running.
//!
//! Off unless `MOREHELM_NATIVE_DESKTOP_BRIDGE=1`. Anything that can read the
//! token file, including an agent running commands on this computer, gets screen
//! capture and input with the app's own permissions and no approval prompt.
//!
//! Security model:
//! - Binds strictly to `127.0.0.1:0` (never exposed to the LAN).
//! - Requires a fresh 256-bit per-session Bearer token verified in constant time.
//! - Writes discovery metadata (`url`, `token`, `pid`, `platform`) to
//!   `~/.morehelm/etc/native-desktop.json` with mode `0600` on Unix and deletes
//!   it on shutdown only if the stored PID still matches this process.

use std::io::{Read, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use serde::{Deserialize, Serialize};

use crate::local_agent::generate_bearer_token;
use crate::native_desktop::{
    capture_screen_internal, dispatch_input_internal, query_capabilities, NativeInputAction,
};

const MAX_REQUEST_BYTES: usize = 64 * 1024;
const IO_TIMEOUT: Duration = Duration::from_secs(10);

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BridgeDiscovery {
    pub url: String,
    pub token: String,
    pub pid: u32,
    pub platform: String,
}

pub struct BridgeHandle {
    addr: SocketAddr,
    token: String,
    discovery_path: Option<PathBuf>,
    pid: u32,
    stop: Arc<AtomicBool>,
}

impl BridgeHandle {
    pub fn addr(&self) -> SocketAddr {
        self.addr
    }

    pub fn token(&self) -> &str {
        &self.token
    }

    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        // Poke the listener so accept() wakes promptly.
        let _ = TcpStream::connect_timeout(&self.addr, Duration::from_millis(100));
        if let Some(ref path) = self.discovery_path {
            remove_discovery_if_owned(path, self.pid);
        }
    }
}

impl Drop for BridgeHandle {
    fn drop(&mut self) {
        self.stop();
    }
}

static GLOBAL_BRIDGE: OnceLock<Mutex<Option<BridgeHandle>>> = OnceLock::new();

fn global_bridge_cell() -> &'static Mutex<Option<BridgeHandle>> {
    GLOBAL_BRIDGE.get_or_init(|| Mutex::new(None))
}

fn default_discovery_path() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE"))?;
    Some(PathBuf::from(home).join(".morehelm/etc/native-desktop.json"))
}

fn opted_in(value: Option<&str>) -> bool {
    value == Some("1")
}

/// Start the bridge once in the background, only if the person turned it on.
pub fn start_in_background() {
    if !opted_in(std::env::var("MOREHELM_NATIVE_DESKTOP_BRIDGE").ok().as_deref()) {
        return;
    }
    let Ok(mut slot) = global_bridge_cell().lock() else {
        return;
    };
    if slot.is_some() {
        return;
    }
    if let Ok(handle) = start_bridge(default_discovery_path()) {
        *slot = Some(handle);
    }
}

/// Stop the global loopback native-desktop bridge and remove its discovery file.
pub fn shutdown() {
    if let Ok(mut slot) = global_bridge_cell().lock() {
        if let Some(handle) = slot.take() {
            handle.stop();
        }
    }
}

pub fn start_bridge(discovery_path: Option<PathBuf>) -> Result<BridgeHandle, String> {
    let listener = TcpListener::bind("127.0.0.1:0")
        .map_err(|e| format!("failed to bind loopback native desktop bridge: {e}"))?;
    let addr = listener
        .local_addr()
        .map_err(|e| format!("failed to inspect loopback bridge address: {e}"))?;
    let token = generate_bearer_token()?;
    let pid = std::process::id();

    if let Some(ref path) = discovery_path {
        let info = BridgeDiscovery {
            url: format!("http://{}", addr),
            token: token.clone(),
            pid,
            platform: std::env::consts::OS.to_string(),
        };
        let _ = write_discovery_file(path, &info);
    }

    let stop = Arc::new(AtomicBool::new(false));
    let thread_stop = Arc::clone(&stop);
    let thread_token = token.clone();
    std::thread::Builder::new()
        .name("morehelm-native-desktop-bridge".to_string())
        .spawn(move || {
            for incoming in listener.incoming() {
                if thread_stop.load(Ordering::SeqCst) {
                    break;
                }
                let Ok(stream) = incoming else { continue };
                let tok = thread_token.clone();
                std::thread::spawn(move || {
                    handle_connection(stream, &tok);
                });
            }
        })
        .map_err(|e| format!("failed to spawn native desktop bridge thread: {e}"))?;

    Ok(BridgeHandle {
        addr,
        token,
        discovery_path,
        pid,
        stop,
    })
}

fn write_discovery_file(path: &Path, info: &BridgeDiscovery) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let body = serde_json::to_string_pretty(info).map_err(|e| e.to_string())?;
    let tmp = path.with_extension(format!("json.{}.tmp", info.pid));
    let _ = std::fs::remove_file(&tmp);
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options
        .open(&tmp)
        .and_then(|mut file| file.write_all(format!("{body}\n").as_bytes()))
        .map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn remove_discovery_if_owned(path: &Path, expected_pid: u32) {
    let Ok(raw) = std::fs::read_to_string(path) else {
        return;
    };
    let Ok(parsed) = serde_json::from_str::<BridgeDiscovery>(&raw) else {
        return;
    };
    if parsed.pid == expected_pid {
        let _ = std::fs::remove_file(path);
    }
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn handle_connection(mut stream: TcpStream, expected_token: &str) {
    let _ = stream.set_read_timeout(Some(IO_TIMEOUT));
    let _ = stream.set_write_timeout(Some(IO_TIMEOUT));

    let mut buf = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let mut header_end = None;
    let mut content_length = 0usize;

    loop {
        match stream.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                if buf.len() + n > MAX_REQUEST_BYTES {
                    send_json(&mut stream, 413, "Payload Too Large", r#"{"error":"payload too large"}"#);
                    return;
                }
                buf.extend_from_slice(&chunk[..n]);
                if header_end.is_none() {
                    if let Some(pos) = find_header_end(&buf) {
                        header_end = Some(pos);
                        content_length = parse_content_length(&buf[..pos]);
                    }
                }
                if let Some(end) = header_end {
                    if buf.len() >= end + 4 + content_length {
                        break;
                    }
                }
            }
            Err(_) => return,
        }
    }

    let Some(end) = header_end else {
        send_json(&mut stream, 400, "Bad Request", r#"{"error":"malformed http request"}"#);
        return;
    };
    let head = String::from_utf8_lossy(&buf[..end]);
    let mut lines = head.split("\r\n");
    let Some(request_line) = lines.next() else {
        send_json(&mut stream, 400, "Bad Request", r#"{"error":"missing request line"}"#);
        return;
    };
    let mut parts = request_line.split_whitespace();
    let method = parts.next().unwrap_or("");
    let path = parts.next().unwrap_or("");

    let mut auth_header: Option<&str> = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case("authorization") {
                auth_header = Some(v.trim());
            }
        }
    }

    let expected_auth = format!("Bearer {expected_token}");
    let authorized = auth_header
        .map(|h| constant_time_eq(h.as_bytes(), expected_auth.as_bytes()))
        .unwrap_or(false);
    if !authorized {
        send_json(&mut stream, 401, "Unauthorized", r#"{"error":"unauthorized"}"#);
        return;
    }

    let body = &buf[end + 4..(end + 4 + content_length).min(buf.len())];
    match (method, path) {
        ("GET", "/health") => {
            let caps = query_capabilities();
            let json = serde_json::to_string(&caps).unwrap_or_else(|_| "{}".to_string());
            send_json(&mut stream, 200, "OK", &json);
        }
        ("POST", "/capture") => match capture_screen_internal() {
            Ok(cap) => {
                let json = serde_json::to_string(&cap).unwrap_or_else(|_| "{}".to_string());
                send_json(&mut stream, 200, "OK", &json);
            }
            Err(err) => {
                let json = serde_json::json!({ "error": err }).to_string();
                send_json(&mut stream, 500, "Internal Server Error", &json);
            }
        },
        ("POST", "/input") => {
            let action: NativeInputAction = match serde_json::from_slice(body) {
                Ok(a) => a,
                Err(err) => {
                    let json = serde_json::json!({ "error": format!("invalid input action: {err}") }).to_string();
                    send_json(&mut stream, 400, "Bad Request", &json);
                    return;
                }
            };
            match dispatch_input_internal(&action) {
                Ok(()) => send_json(&mut stream, 200, "OK", r#"{"ok":true}"#),
                Err(err) => {
                    let json = serde_json::json!({ "error": err }).to_string();
                    send_json(&mut stream, 400, "Bad Request", &json);
                }
            }
        }
        _ => send_json(&mut stream, 404, "Not Found", r#"{"error":"not found"}"#),
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn parse_content_length(headers: &[u8]) -> usize {
    let text = String::from_utf8_lossy(headers);
    for line in text.split("\r\n") {
        if let Some((k, v)) = line.split_once(':') {
            if k.eq_ignore_ascii_case("content-length") {
                if let Ok(len) = v.trim().parse::<usize>() {
                    return len.min(MAX_REQUEST_BYTES);
                }
            }
        }
    }
    0
}

fn send_json(stream: &mut TcpStream, status: u16, reason: &str, body: &str) {
    let resp = format!(
        "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
        body.len()
    );
    let _ = stream.write_all(resp.as_bytes());
    let _ = stream.flush();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn raw_http_request(addr: SocketAddr, req: &str) -> String {
        let mut s = TcpStream::connect(addr).expect("connect to loopback bridge");
        s.set_read_timeout(Some(Duration::from_secs(3))).unwrap();
        s.write_all(req.as_bytes()).unwrap();
        let mut out = String::new();
        let _ = s.read_to_string(&mut out);
        out
    }

    #[test]
    fn stays_off_unless_the_person_turned_it_on() {
        assert!(!opted_in(None));
        assert!(!opted_in(Some("")));
        assert!(!opted_in(Some("0")));
        assert!(opted_in(Some("1")));
    }

    #[test]
    fn bridge_enforces_bearer_auth_serves_health_validates_input_and_cleans_discovery() {
        let dir = std::env::temp_dir().join(format!("morehelm-bridge-test-{}", std::process::id()));
        let discovery = dir.join("native-desktop.json");
        let handle = start_bridge(Some(discovery.clone())).expect("start bridge");
        let addr = handle.addr();
        let token = handle.token().to_string();

        // Discovery file exists with matching PID & token.
        let saved: BridgeDiscovery =
            serde_json::from_str(&std::fs::read_to_string(&discovery).unwrap()).unwrap();
        assert_eq!(saved.pid, std::process::id());
        assert_eq!(saved.token, token);

        // Missing/wrong auth -> 401.
        let unauth = raw_http_request(addr, "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n");
        assert!(unauth.starts_with("HTTP/1.1 401"), "got: {unauth}");

        let wrong = raw_http_request(
            addr,
            "GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer wrong\r\n\r\n",
        );
        assert!(wrong.starts_with("HTTP/1.1 401"), "got: {wrong}");

        // Valid auth GET /health -> 200 JSON with platform.
        let ok = raw_http_request(
            addr,
            &format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {token}\r\n\r\n"),
        );
        assert!(ok.starts_with("HTTP/1.1 200"), "got: {ok}");
        assert!(ok.contains("\"platform\""));

        // Invalid input coordinates -> 400.
        let bad_body = r#"{"type":"move","x":-5,"y":10}"#;
        let bad_input = raw_http_request(
            addr,
            &format!(
                "POST /input HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {token}\r\nContent-Length: {}\r\n\r\n{bad_body}",
                bad_body.len()
            ),
        );
        assert!(bad_input.starts_with("HTTP/1.1 400"), "got: {bad_input}");
        assert!(bad_input.contains("coordinates"), "got: {bad_input}");

        // Unknown route -> 404.
        let not_found = raw_http_request(
            addr,
            &format!("GET /nope HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer {token}\r\n\r\n"),
        );
        assert!(not_found.starts_with("HTTP/1.1 404"), "got: {not_found}");

        // Stop removes discovery file owned by our PID.
        handle.stop();
        assert!(!discovery.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
