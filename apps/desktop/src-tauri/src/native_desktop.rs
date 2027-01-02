//! Native Rust desktop screen capture and input control inside `MoreHelm.app` (#149).
//!
//! Runs directly inside the desktop application process so macOS attributes
//! Screen Recording and Accessibility (TCC) permissions to `MoreHelm.app`
//! itself rather than a separate Python / `open-terminal` service.
//!
//! No capability grants these commands, so no page can call them. Capture plus
//! input is full control of the computer: grant them only together with an
//! approval step the person sees.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, WebviewWindow};

const MAX_CAPTURE_PNG_BYTES: usize = 16 * 1024 * 1024;
const MAX_COORD: f64 = 32_768.0;
const MAX_SCROLL_DELTA: i32 = 1_000;
const MAX_TYPE_TEXT_LEN: usize = 4_096;
const PNG_MAGIC: [u8; 8] = [0x89, b'P', b'N', b'G', 0x0d, 0x0a, 0x1a, 0x0a];

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeDesktopCapabilities {
    pub platform: &'static str,
    pub capture_supported: bool,
    pub input_supported: bool,
    pub screen_recording_granted: bool,
    pub accessibility_granted: bool,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NativeScreenCapture {
    pub width: u32,
    pub height: u32,
    pub mime_type: &'static str,
    pub data_base64: String,
    pub bytes: usize,
}

#[derive(Debug, Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum MouseButton {
    Left,
    Right,
    Middle,
}

#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum NativeInputAction {
    Move {
        x: f64,
        y: f64,
    },
    Click {
        x: f64,
        y: f64,
        #[serde(default = "default_mouse_button")]
        button: MouseButton,
        #[serde(default)]
        double: bool,
    },
    Scroll {
        x: f64,
        y: f64,
        #[serde(default)]
        delta_x: i32,
        #[serde(default)]
        delta_y: i32,
    },
    TypeText {
        text: String,
    },
}

fn default_mouse_button() -> MouseButton {
    MouseButton::Left
}

pub fn validate_point(x: f64, y: f64) -> Result<(f64, f64), String> {
    if !x.is_finite() || !y.is_finite() || x < 0.0 || y < 0.0 || x > MAX_COORD || y > MAX_COORD {
        return Err("coordinates must be finite values within display bounds".to_string());
    }
    Ok((x, y))
}

pub fn validate_input_action(action: &NativeInputAction) -> Result<(), String> {
    match action {
        NativeInputAction::Move { x, y } => {
            validate_point(*x, *y)?;
        }
        NativeInputAction::Click { x, y, .. } => {
            validate_point(*x, *y)?;
        }
        NativeInputAction::Scroll {
            x,
            y,
            delta_x,
            delta_y,
        } => {
            validate_point(*x, *y)?;
            if delta_x.abs() > MAX_SCROLL_DELTA || delta_y.abs() > MAX_SCROLL_DELTA {
                return Err(format!(
                    "scroll delta must be within -{MAX_SCROLL_DELTA}..={MAX_SCROLL_DELTA}"
                ));
            }
        }
        NativeInputAction::TypeText { text } => {
            if text.is_empty() || text.len() > MAX_TYPE_TEXT_LEN {
                return Err(format!(
                    "text length must be between 1 and {MAX_TYPE_TEXT_LEN} bytes"
                ));
            }
            if text
                .chars()
                .any(|c| c == '\0' || (c.is_control() && !matches!(c, '\n' | '\r' | '\t')))
            {
                return Err("text contains unsupported control characters".to_string());
            }
        }
    }
    Ok(())
}

/// Validate PNG magic header, size cap, and extract `(width, height)` from IHDR.
pub fn parse_and_validate_png(bytes: &[u8]) -> Result<(u32, u32), String> {
    if bytes.len() < 24 || bytes.len() > MAX_CAPTURE_PNG_BYTES {
        return Err("captured PNG is empty, truncated, or exceeds size limit".to_string());
    }
    if bytes[..8] != PNG_MAGIC || &bytes[12..16] != b"IHDR" {
        return Err("captured file is not a valid PNG image".to_string());
    }
    let width = u32::from_be_bytes([bytes[16], bytes[17], bytes[18], bytes[19]]);
    let height = u32::from_be_bytes([bytes[20], bytes[21], bytes[22], bytes[23]]);
    if width == 0 || height == 0 || width > 32_768 || height > 32_768 {
        return Err("captured PNG has invalid dimensions".to_string());
    }
    Ok((width, height))
}

/// Standard RFC 4648 base64 encoder (avoids adding a new crate dependency).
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

struct TempCaptureFile {
    path: PathBuf,
}

impl TempCaptureFile {
    fn create_in(dir: &Path) -> Result<Self, String> {
        let mut nonce = [0u8; 8];
        getrandom::fill(&mut nonce)
            .map_err(|e| format!("cannot generate capture filename: {e}"))?;
        let hex: String = nonce.iter().map(|b| format!("{b:02x}")).collect();
        std::fs::create_dir_all(dir)
            .map_err(|e| format!("cannot create private capture directory: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700));
        }
        Ok(Self {
            path: dir.join(format!("native-capture-{hex}.png")),
        })
    }
}

impl Drop for TempCaptureFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.path);
    }
}

pub fn query_capabilities() -> NativeDesktopCapabilities {
    #[cfg(target_os = "macos")]
    {
        let perms = crate::macos_permissions::query_macos_permissions_status();
        NativeDesktopCapabilities {
            platform: "macos",
            capture_supported: true,
            input_supported: true,
            screen_recording_granted: perms.screen_recording,
            accessibility_granted: perms.accessibility,
        }
    }
    #[cfg(target_os = "windows")]
    {
        NativeDesktopCapabilities {
            platform: "windows",
            capture_supported: false,
            input_supported: false,
            screen_recording_granted: true,
            accessibility_granted: true,
        }
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        NativeDesktopCapabilities {
            platform: "linux",
            capture_supported: false,
            input_supported: false,
            screen_recording_granted: false,
            accessibility_granted: false,
        }
    }
}

#[cfg(target_os = "macos")]
mod platform {
    use super::{MouseButton, NativeInputAction, TempCaptureFile};
    use std::ffi::c_void;
    use std::path::Path;
    use std::process::Command;
    use std::ptr;

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CGPoint {
        x: f64,
        y: f64,
    }

    const K_CG_HID_EVENT_TAP: u32 = 0;
    const K_CG_EVENT_LEFT_MOUSE_DOWN: u32 = 1;
    const K_CG_EVENT_LEFT_MOUSE_UP: u32 = 2;
    const K_CG_EVENT_RIGHT_MOUSE_DOWN: u32 = 3;
    const K_CG_EVENT_RIGHT_MOUSE_UP: u32 = 4;
    const K_CG_EVENT_MOUSE_MOVED: u32 = 5;
    const K_CG_EVENT_OTHER_MOUSE_DOWN: u32 = 25;
    const K_CG_EVENT_OTHER_MOUSE_UP: u32 = 26;
    const K_CG_SCROLL_EVENT_UNIT_PIXEL: u32 = 0;
    const K_CG_MOUSE_EVENT_CLICK_STATE: u32 = 1;

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGEventCreateMouseEvent(
            source: *const c_void,
            mouse_type: u32,
            mouse_cursor_position: CGPoint,
            mouse_button: u32,
        ) -> *mut c_void;
        fn CGEventSetIntegerValueField(event: *mut c_void, field: u32, value: i64);
        fn CGEventCreateScrollWheelEvent(
            source: *const c_void,
            units: u32,
            wheel_count: u32,
            wheel1: i32,
            wheel2: i32,
        ) -> *mut c_void;
        fn CGEventCreateKeyboardEvent(
            source: *const c_void,
            virtual_key: u16,
            key_down: bool,
        ) -> *mut c_void;
        fn CGEventKeyboardSetUnicodeString(
            event: *mut c_void,
            string_length: usize,
            unicode_string: *const u16,
        );
        fn CGEventPost(tap: u32, event: *mut c_void);
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: *const c_void);
    }

    pub fn capture_png(temp_dir: &Path) -> Result<Vec<u8>, String> {
        let perms = crate::macos_permissions::query_macos_permissions_status();
        if !perms.screen_recording {
            return Err(
                "Screen Recording permission is not granted for MoreHelm. Open macOS Permissions from the MoreHelm menu bar icon to enable it."
                    .to_string(),
            );
        }
        let tmp = TempCaptureFile::create_in(temp_dir)?;
        let status = Command::new("/usr/sbin/screencapture")
            .args(["-x", "-t", "png"])
            .arg(&tmp.path)
            .status()
            .map_err(|e| format!("failed to run macOS screencapture: {e}"))?;
        if !status.success() {
            return Err(format!(
                "macOS screencapture failed with status {:?}",
                status.code()
            ));
        }
        std::fs::read(&tmp.path).map_err(|e| format!("failed to read captured screenshot: {e}"))
    }

    fn post_mouse(event_type: u32, pt: CGPoint, button: u32, click_state: Option<i64>) {
        // SAFETY: CoreGraphics C API creating, posting, and releasing a CGEventRef.
        unsafe {
            let ev = CGEventCreateMouseEvent(ptr::null(), event_type, pt, button);
            if ev.is_null() {
                return;
            }
            if let Some(state) = click_state {
                CGEventSetIntegerValueField(ev, K_CG_MOUSE_EVENT_CLICK_STATE, state);
            }
            CGEventPost(K_CG_HID_EVENT_TAP, ev);
            CFRelease(ev);
        }
    }

    pub fn dispatch_input(action: &NativeInputAction) -> Result<(), String> {
        let perms = crate::macos_permissions::query_macos_permissions_status();
        if !perms.accessibility {
            return Err(
                "Accessibility permission is not granted for MoreHelm. Open macOS Permissions from the MoreHelm menu bar icon to enable it."
                    .to_string(),
            );
        }
        match action {
            NativeInputAction::Move { x, y } => {
                post_mouse(K_CG_EVENT_MOUSE_MOVED, CGPoint { x: *x, y: *y }, 0, None);
            }
            NativeInputAction::Click {
                x,
                y,
                button,
                double,
            } => {
                let pt = CGPoint { x: *x, y: *y };
                let (down, up, btn_id) = match button {
                    MouseButton::Left => (K_CG_EVENT_LEFT_MOUSE_DOWN, K_CG_EVENT_LEFT_MOUSE_UP, 0),
                    MouseButton::Right => {
                        (K_CG_EVENT_RIGHT_MOUSE_DOWN, K_CG_EVENT_RIGHT_MOUSE_UP, 1)
                    }
                    MouseButton::Middle => {
                        (K_CG_EVENT_OTHER_MOUSE_DOWN, K_CG_EVENT_OTHER_MOUSE_UP, 2)
                    }
                };
                let clicks = if *double { 2 } else { 1 };
                for click_idx in 1..=clicks {
                    post_mouse(down, pt, btn_id, Some(click_idx));
                    post_mouse(up, pt, btn_id, Some(click_idx));
                }
            }
            NativeInputAction::Scroll {
                x,
                y,
                delta_x,
                delta_y,
            } => {
                post_mouse(K_CG_EVENT_MOUSE_MOVED, CGPoint { x: *x, y: *y }, 0, None);
                // SAFETY: CoreGraphics scroll event created, posted, and released immediately.
                unsafe {
                    let ev = CGEventCreateScrollWheelEvent(
                        ptr::null(),
                        K_CG_SCROLL_EVENT_UNIT_PIXEL,
                        2,
                        *delta_y,
                        *delta_x,
                    );
                    if !ev.is_null() {
                        CGEventPost(K_CG_HID_EVENT_TAP, ev);
                        CFRelease(ev);
                    }
                }
            }
            NativeInputAction::TypeText { text } => {
                let utf16: Vec<u16> = text.encode_utf16().collect();
                for chunk in utf16.chunks(20) {
                    // SAFETY: CoreGraphics keyboard events with bounded UTF-16 slices, released immediately.
                    unsafe {
                        let down = CGEventCreateKeyboardEvent(ptr::null(), 0, true);
                        if !down.is_null() {
                            CGEventKeyboardSetUnicodeString(down, chunk.len(), chunk.as_ptr());
                            CGEventPost(K_CG_HID_EVENT_TAP, down);
                            CFRelease(down);
                        }
                        let up = CGEventCreateKeyboardEvent(ptr::null(), 0, false);
                        if !up.is_null() {
                            CGEventKeyboardSetUnicodeString(up, chunk.len(), chunk.as_ptr());
                            CGEventPost(K_CG_HID_EVENT_TAP, up);
                            CFRelease(up);
                        }
                    }
                }
            }
        }
        Ok(())
    }
}

#[cfg(not(target_os = "macos"))]
mod platform {
    use super::NativeInputAction;
    use std::path::Path;

    pub fn capture_png(_temp_dir: &Path) -> Result<Vec<u8>, String> {
        Err("Native Rust screen capture is currently enabled on macOS; Windows and Linux capture will follow in the next #149 slice.".to_string())
    }

    pub fn dispatch_input(_action: &NativeInputAction) -> Result<(), String> {
        Err("Native Rust desktop input is currently enabled on macOS; Windows and Linux input will follow in the next #149 slice.".to_string())
    }
}

#[tauri::command]
pub fn native_desktop_capabilities(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<NativeDesktopCapabilities, String> {
    crate::local_agent::assert_authorized_caller(&app, &window)?;
    Ok(query_capabilities())
}

// Async so the screen capture does not block the main thread.
#[tauri::command]
pub async fn native_desktop_capture(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<NativeScreenCapture, String> {
    crate::local_agent::assert_authorized_caller(&app, &window)?;
    let dir = std::env::temp_dir().join("morehelm-native-capture");
    let png = platform::capture_png(&dir)?;
    let (width, height) = parse_and_validate_png(&png)?;
    let bytes = png.len();
    Ok(NativeScreenCapture {
        width,
        height,
        mime_type: "image/png",
        data_base64: encode_base64(&png),
        bytes,
    })
}

#[tauri::command]
pub fn native_desktop_input(
    app: AppHandle,
    window: WebviewWindow,
    action: NativeInputAction,
) -> Result<(), String> {
    crate::local_agent::assert_authorized_caller(&app, &window)?;
    dispatch_input_internal(&action)
}

pub(crate) fn capture_screen_internal() -> Result<NativeScreenCapture, String> {
    let dir = std::env::temp_dir().join("morehelm-native-capture");
    let png = platform::capture_png(&dir)?;
    let (width, height) = parse_and_validate_png(&png)?;
    let bytes = png.len();
    Ok(NativeScreenCapture {
        width,
        height,
        mime_type: "image/png",
        data_base64: encode_base64(&png),
        bytes,
    })
}

pub(crate) fn dispatch_input_internal(action: &NativeInputAction) -> Result<(), String> {
    validate_input_action(action)?;
    platform::dispatch_input(action)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_coordinates_scroll_bounds_and_text_sanitization() {
        assert!(validate_input_action(&NativeInputAction::Move { x: 100.0, y: 200.0 }).is_ok());
        assert!(validate_input_action(&NativeInputAction::Move { x: -1.0, y: 10.0 }).is_err());
        assert!(validate_input_action(&NativeInputAction::Move { x: f64::NAN, y: 10.0 }).is_err());
        assert!(validate_input_action(&NativeInputAction::Scroll {
            x: 10.0,
            y: 10.0,
            delta_x: 0,
            delta_y: 2500
        })
        .is_err());
        assert!(validate_input_action(&NativeInputAction::TypeText {
            text: "hello\nworld\t!".to_string()
        })
        .is_ok());
        assert!(validate_input_action(&NativeInputAction::TypeText {
            text: "bad\x00nul".to_string()
        })
        .is_err());
        assert!(validate_input_action(&NativeInputAction::TypeText {
            text: String::new()
        })
        .is_err());
    }

    #[test]
    fn parses_png_ihdr_dimensions_and_rejects_corrupt_data() {
        let mut fake_png = Vec::new();
        fake_png.extend_from_slice(&PNG_MAGIC);
        fake_png.extend_from_slice(&13u32.to_be_bytes());
        fake_png.extend_from_slice(b"IHDR");
        fake_png.extend_from_slice(&1920u32.to_be_bytes());
        fake_png.extend_from_slice(&1080u32.to_be_bytes());
        assert_eq!(parse_and_validate_png(&fake_png).unwrap(), (1920, 1080));

        assert!(parse_and_validate_png(b"not a png at all 1234567890").is_err());
        assert!(parse_and_validate_png(b"").is_err());
    }

    #[test]
    fn base64_encoder_matches_rfc4648_vectors() {
        assert_eq!(encode_base64(b""), "");
        assert_eq!(encode_base64(b"f"), "Zg==");
        assert_eq!(encode_base64(b"fo"), "Zm8=");
        assert_eq!(encode_base64(b"foo"), "Zm9v");
        assert_eq!(encode_base64(b"foobar"), "Zm9vYmFy");
    }

    #[test]
    fn temp_capture_file_cleans_up_on_drop() {
        let dir = std::env::temp_dir().join(format!(
            "morehelm-native-cap-test-{}",
            std::process::id()
        ));
        let path = {
            let tmp = TempCaptureFile::create_in(&dir).unwrap();
            std::fs::write(&tmp.path, b"png").unwrap();
            assert!(tmp.path.exists());
            tmp.path.clone()
        };
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }
}
