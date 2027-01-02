//! Desktop-shell configuration: hub URL, customizable global shortcuts, and
//! launch-at-login controls.
//!
//! Non-secret shell preferences live in a plain JSON file under the app config
//! directory (`~/Library/Application Support/dev.morehelm.desktop/hub.json`
//! on macOS). Session tokens and local-agent bearer tokens are never stored
//! here — see `session.rs` and `local_agent.rs`.

use std::path::PathBuf;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_autostart::AutoLaunchManager;
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut};
use url::Url;

pub use crate::hub_url::normalize_hub_url;

use crate::local_agent::assert_authorized_caller;
use crate::quick_entry::{quick_entry_shortcut, QUICK_ENTRY_SHORTCUT_LABEL};
use crate::screenshot::{screenshot_shortcut, SCREENSHOT_SHORTCUT_LABEL};

/// Environment override for the hub URL (dev convenience; wins over the file).
pub const HUB_URL_ENV: &str = "MOREHELM_HUB_URL";
/// Force the first-run setup page even in a debug build.
pub const FORCE_SETUP_ENV: &str = "MOREHELM_DESKTOP_FORCE_SETUP";
/// Debug default: the web Vite dev server (proxies `/api` to the hub on :8787).
pub const DEV_HUB_URL: &str = "http://127.0.0.1:5173";

const MAX_SHORTCUT_LEN: usize = 64;

/// Default logical size for the main hub workspace window.
pub const DEFAULT_MAIN_WINDOW_WIDTH: u32 = 1280;
pub const DEFAULT_MAIN_WINDOW_HEIGHT: u32 = 800;

/// Sane logical pixel bounds for persisted main-window geometry.
pub const MIN_WINDOW_WIDTH: u32 = 480;
pub const MAX_WINDOW_WIDTH: u32 = 7680;
pub const MIN_WINDOW_HEIGHT: u32 = 400;
pub const MAX_WINDOW_HEIGHT: u32 = 4320;

/// Sane logical coordinate bounds for persisted main-window positions
/// (covers multi-monitor virtual desktops while rejecting Windows minimized
/// sentinels like `-32000` and corrupted offscreen coordinates).
pub const MIN_WINDOW_COORD: i32 = -16384;
pub const MAX_WINDOW_COORD: i32 = 16384;

/// Minimum pixel overlap required with at least one active monitor before
/// restoring a persisted window position.
const MIN_VISIBLE_OVERLAP_PX: i64 = 64;

/// Minimum interval between disk flushes when dragging/resizing the window.
const WINDOW_GEOMETRY_SAVE_THROTTLE: Duration = Duration::from_secs(2);

/// Persisted logical geometry of the main hub workspace window.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
pub struct WindowGeometry {
    pub width: u32,
    pub height: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub x: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub y: Option<i32>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
pub struct DesktopConfig {
    pub hub_url: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quick_entry_shortcut: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub screenshot_shortcut: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub main_window: Option<WindowGeometry>,
}

/// Active & default global shortcuts exposed to the configured hub UI.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DesktopShortcuts {
    pub quick_entry: String,
    pub screenshot: String,
    pub default_quick_entry: String,
    pub default_screenshot: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShortcutAction {
    QuickEntry,
    Screenshot,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct ActiveShortcuts {
    quick_entry_label: String,
    quick_entry: Shortcut,
    screenshot_label: String,
    screenshot: Shortcut,
}

impl Default for ActiveShortcuts {
    fn default() -> Self {
        Self {
            quick_entry_label: QUICK_ENTRY_SHORTCUT_LABEL.to_string(),
            quick_entry: quick_entry_shortcut(),
            screenshot_label: SCREENSHOT_SHORTCUT_LABEL.to_string(),
            screenshot: screenshot_shortcut(),
        }
    }
}

static ACTIVE_SHORTCUTS: OnceLock<Mutex<ActiveShortcuts>> = OnceLock::new();

#[derive(Debug, Default)]
struct WindowGeometryState {
    latest: Option<WindowGeometry>,
    last_saved: Option<WindowGeometry>,
    last_saved_at: Option<Instant>,
}

static WINDOW_GEOMETRY_STATE: OnceLock<Mutex<WindowGeometryState>> = OnceLock::new();

fn window_geometry_lock() -> &'static Mutex<WindowGeometryState> {
    WINDOW_GEOMETRY_STATE.get_or_init(|| Mutex::new(WindowGeometryState::default()))
}

/// Clamp a persisted `WindowGeometry` into safe logical pixel bounds,
/// dropping `x`/`y` whenever either coordinate is missing or outside
/// `MIN_WINDOW_COORD..=MAX_WINDOW_COORD`.
pub fn clamp_window_geometry(raw: WindowGeometry) -> WindowGeometry {
    let width = raw.width.clamp(MIN_WINDOW_WIDTH, MAX_WINDOW_WIDTH);
    let height = raw.height.clamp(MIN_WINDOW_HEIGHT, MAX_WINDOW_HEIGHT);
    let (x, y) = match (raw.x, raw.y) {
        (Some(x), Some(y))
            if (MIN_WINDOW_COORD..=MAX_WINDOW_COORD).contains(&x)
                && (MIN_WINDOW_COORD..=MAX_WINDOW_COORD).contains(&y) =>
        {
            (Some(x), Some(y))
        }
        _ => (None, None),
    };
    WindowGeometry {
        width,
        height,
        x,
        y,
    }
}

/// Validate a live window's reported logical size and position before storing
/// it. Minimized windows and collapsed/bogus dimensions smaller than
/// `MIN_WINDOW_WIDTH x MIN_WINDOW_HEIGHT` are ignored (`None`) so they never
/// clobber the user's real workspace geometry.
pub fn capture_window_geometry(
    width: u32,
    height: u32,
    x: i32,
    y: i32,
    is_minimized: bool,
) -> Option<WindowGeometry> {
    if is_minimized || width < MIN_WINDOW_WIDTH || height < MIN_WINDOW_HEIGHT {
        return None;
    }
    Some(clamp_window_geometry(WindowGeometry {
        width,
        height,
        x: Some(x),
        y: Some(y),
    }))
}

/// Return true when a window at `(x, y)` with size `(width, height)` has at
/// least `MIN_VISIBLE_OVERLAP_PX` of horizontal and vertical overlap with at
/// least one monitor rectangle `(mx, my, mw, mh)` (all in logical pixels).
///
/// When `monitors` is empty (e.g. monitor enumeration unavailable), falls back
/// to checking that `(x, y)` is inside `MIN_WINDOW_COORD..=MAX_WINDOW_COORD`.
pub fn is_position_on_any_monitor(
    x: i32,
    y: i32,
    width: u32,
    height: u32,
    monitors: &[(i32, i32, u32, u32)],
) -> bool {
    if !(MIN_WINDOW_COORD..=MAX_WINDOW_COORD).contains(&x)
        || !(MIN_WINDOW_COORD..=MAX_WINDOW_COORD).contains(&y)
    {
        return false;
    }
    if monitors.is_empty() {
        return true;
    }
    let wx1 = i64::from(x);
    let wy1 = i64::from(y);
    let wx2 = wx1 + i64::from(width);
    let wy2 = wy1 + i64::from(height);
    monitors.iter().any(|&(mx, my, mw, mh)| {
        let mx1 = i64::from(mx);
        let my1 = i64::from(my);
        let mx2 = mx1 + i64::from(mw);
        let my2 = my1 + i64::from(mh);
        let overlap_w = wx2.min(mx2) - wx1.max(mx1);
        let overlap_h = wy2.min(my2) - wy1.max(my1);
        overlap_w >= MIN_VISIBLE_OVERLAP_PX && overlap_h >= MIN_VISIBLE_OVERLAP_PX
    })
}

/// Load and clamp the persisted main-window geometry, if any.
pub fn load_main_window_geometry(app: &AppHandle) -> Option<WindowGeometry> {
    load_config(app).main_window.map(clamp_window_geometry)
}

/// Record the main window's current logical geometry from live Tauri state.
/// When `flush` is false, disk writes are throttled so drag/resize storms do
/// not hammer `hub.json`; pass `flush = true` on close/exit.
pub fn record_main_window_geometry(app: &AppHandle, window: &WebviewWindow, flush: bool) {
    // Only persist geometry for the main hub workspace (never setup.html).
    if let Ok(url) = window.url() {
        if !matches!(url.scheme(), "http" | "https") {
            return;
        }
    }
    let is_minimized = window.is_minimized().unwrap_or(false);
    let scale = window.scale_factor().unwrap_or(1.0);
    let scale = if scale.is_finite() && scale > 0.0 {
        scale
    } else {
        1.0
    };
    let Ok(phys_size) = window.inner_size() else {
        return;
    };
    let Ok(phys_pos) = window.outer_position() else {
        return;
    };
    let logical_size = phys_size.to_logical::<f64>(scale);
    let logical_pos = phys_pos.to_logical::<f64>(scale);
    let width = logical_size.width.round().clamp(0.0, u32::MAX as f64) as u32;
    let height = logical_size.height.round().clamp(0.0, u32::MAX as f64) as u32;
    let x = logical_pos.x.round().clamp(i32::MIN as f64, i32::MAX as f64) as i32;
    let y = logical_pos.y.round().clamp(i32::MIN as f64, i32::MAX as f64) as i32;

    let Some(geom) = capture_window_geometry(width, height, x, y, is_minimized) else {
        return;
    };

    let should_write = {
        let mut state = window_geometry_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        state.latest = Some(geom);
        let changed = state.last_saved != Some(geom);
        let throttle_ok = flush
            || state
                .last_saved_at
                .map(|t| t.elapsed() >= WINDOW_GEOMETRY_SAVE_THROTTLE)
                .unwrap_or(true);
        changed && throttle_ok
    };

    if should_write {
        persist_main_window_geometry(app, geom);
    }
}

/// Flush any buffered main-window geometry to `hub.json` (called on app exit).
pub fn flush_main_window_geometry(app: &AppHandle) {
    let pending = {
        let state = window_geometry_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        match state.latest {
            Some(geom) if state.last_saved != Some(geom) => Some(geom),
            _ => None,
        }
    };
    if let Some(geom) = pending {
        persist_main_window_geometry(app, geom);
    }
}

fn persist_main_window_geometry(app: &AppHandle, geom: WindowGeometry) {
    let mut cfg = load_config(app);
    cfg.main_window = Some(geom);
    if let Err(e) = save_config(app, &cfg) {
        eprintln!("[morehelm-desktop] cannot save window geometry: {e}");
        return;
    }
    let mut state = window_geometry_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    state.last_saved = Some(geom);
    state.last_saved_at = Some(Instant::now());
}

/// Apply a persisted `(x, y)` position to `window` only if it intersects at
/// least one currently connected monitor.
pub fn apply_saved_window_position(window: &WebviewWindow, geom: WindowGeometry) {
    let (Some(x), Some(y)) = (geom.x, geom.y) else {
        return;
    };
    let monitors: Vec<(i32, i32, u32, u32)> = window
        .available_monitors()
        .unwrap_or_default()
        .into_iter()
        .map(|m| {
            let sf = m.scale_factor();
            let sf = if sf.is_finite() && sf > 0.0 { sf } else { 1.0 };
            let pos = m.position().to_logical::<f64>(sf);
            let size = m.size().to_logical::<f64>(sf);
            (
                pos.x.round() as i32,
                pos.y.round() as i32,
                size.width.round().max(0.0) as u32,
                size.height.round().max(0.0) as u32,
            )
        })
        .collect();
    if is_position_on_any_monitor(x, y, geom.width, geom.height, &monitors) {
        let _ = window.set_position(tauri::LogicalPosition::new(f64::from(x), f64::from(y)));
    }
}

fn active_shortcuts_lock() -> &'static Mutex<ActiveShortcuts> {
    ACTIVE_SHORTCUTS.get_or_init(|| Mutex::new(ActiveShortcuts::default()))
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    app.path()
        .app_config_dir()
        .map(|dir| dir.join("hub.json"))
        .map_err(|e| format!("cannot resolve app config directory: {e}"))
}

pub fn load_config(app: &AppHandle) -> DesktopConfig {
    match config_path(app) {
        Ok(path) => match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text).unwrap_or_default(),
            Err(_) => DesktopConfig::default(),
        },
        Err(_) => DesktopConfig::default(),
    }
}

pub fn save_config(app: &AppHandle, config: &DesktopConfig) -> Result<(), String> {
    let path = config_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create config directory: {e}"))?;
    }
    let text =
        serde_json::to_string_pretty(config).map_err(|e| format!("cannot serialize config: {e}"))?;
    std::fs::write(&path, text).map_err(|e| format!("cannot write config file: {e}"))
}

/// The hub URL the shell should use, if one is configured.
///
/// Precedence: `MOREHELM_HUB_URL` env > stored config > debug default (the
/// Vite dev server, unless `MOREHELM_DESKTOP_FORCE_SETUP` is set).
pub fn resolve_hub_url(app: &AppHandle) -> Option<Url> {
    if let Ok(env_url) = std::env::var(HUB_URL_ENV) {
        if let Ok(url) = normalize_hub_url(&env_url) {
            return Some(url);
        }
    }
    if let Some(stored) = load_config(app).hub_url {
        if let Ok(url) = normalize_hub_url(&stored) {
            return Some(url);
        }
    }
    if cfg!(debug_assertions) && std::env::var(FORCE_SETUP_ENV).is_err() {
        return Url::parse(DEV_HUB_URL).ok();
    }
    None
}

fn parse_key_token(token: &str) -> Option<(Code, &'static str)> {
    let upper = token.to_ascii_uppercase();
    match upper.as_str() {
        "A" | "KEYA" => Some((Code::KeyA, "A")),
        "B" | "KEYB" => Some((Code::KeyB, "B")),
        "C" | "KEYC" => Some((Code::KeyC, "C")),
        "D" | "KEYD" => Some((Code::KeyD, "D")),
        "E" | "KEYE" => Some((Code::KeyE, "E")),
        "F" | "KEYF" => Some((Code::KeyF, "F")),
        "G" | "KEYG" => Some((Code::KeyG, "G")),
        "H" | "KEYH" => Some((Code::KeyH, "H")),
        "I" | "KEYI" => Some((Code::KeyI, "I")),
        "J" | "KEYJ" => Some((Code::KeyJ, "J")),
        "K" | "KEYK" => Some((Code::KeyK, "K")),
        "L" | "KEYL" => Some((Code::KeyL, "L")),
        "M" | "KEYM" => Some((Code::KeyM, "M")),
        "N" | "KEYN" => Some((Code::KeyN, "N")),
        "O" | "KEYO" => Some((Code::KeyO, "O")),
        "P" | "KEYP" => Some((Code::KeyP, "P")),
        "Q" | "KEYQ" => Some((Code::KeyQ, "Q")),
        "R" | "KEYR" => Some((Code::KeyR, "R")),
        "S" | "KEYS" => Some((Code::KeyS, "S")),
        "T" | "KEYT" => Some((Code::KeyT, "T")),
        "U" | "KEYU" => Some((Code::KeyU, "U")),
        "V" | "KEYV" => Some((Code::KeyV, "V")),
        "W" | "KEYW" => Some((Code::KeyW, "W")),
        "X" | "KEYX" => Some((Code::KeyX, "X")),
        "Y" | "KEYY" => Some((Code::KeyY, "Y")),
        "Z" | "KEYZ" => Some((Code::KeyZ, "Z")),
        "0" | "DIGIT0" => Some((Code::Digit0, "0")),
        "1" | "DIGIT1" => Some((Code::Digit1, "1")),
        "2" | "DIGIT2" => Some((Code::Digit2, "2")),
        "3" | "DIGIT3" => Some((Code::Digit3, "3")),
        "4" | "DIGIT4" => Some((Code::Digit4, "4")),
        "5" | "DIGIT5" => Some((Code::Digit5, "5")),
        "6" | "DIGIT6" => Some((Code::Digit6, "6")),
        "7" | "DIGIT7" => Some((Code::Digit7, "7")),
        "8" | "DIGIT8" => Some((Code::Digit8, "8")),
        "9" | "DIGIT9" => Some((Code::Digit9, "9")),
        "F1" => Some((Code::F1, "F1")),
        "F2" => Some((Code::F2, "F2")),
        "F3" => Some((Code::F3, "F3")),
        "F4" => Some((Code::F4, "F4")),
        "F5" => Some((Code::F5, "F5")),
        "F6" => Some((Code::F6, "F6")),
        "F7" => Some((Code::F7, "F7")),
        "F8" => Some((Code::F8, "F8")),
        "F9" => Some((Code::F9, "F9")),
        "F10" => Some((Code::F10, "F10")),
        "F11" => Some((Code::F11, "F11")),
        "F12" => Some((Code::F12, "F12")),
        "SPACE" => Some((Code::Space, "Space")),
        "TAB" => Some((Code::Tab, "Tab")),
        "ENTER" | "RETURN" => Some((Code::Enter, "Enter")),
        "ESC" | "ESCAPE" => Some((Code::Escape, "Escape")),
        "BACKSPACE" => Some((Code::Backspace, "Backspace")),
        "DELETE" => Some((Code::Delete, "Delete")),
        "HOME" => Some((Code::Home, "Home")),
        "END" => Some((Code::End, "End")),
        "PAGEUP" => Some((Code::PageUp, "PageUp")),
        "PAGEDOWN" => Some((Code::PageDown, "PageDown")),
        "UP" | "ARROWUP" => Some((Code::ArrowUp, "Up")),
        "DOWN" | "ARROWDOWN" => Some((Code::ArrowDown, "Down")),
        "LEFT" | "ARROWLEFT" => Some((Code::ArrowLeft, "Left")),
        "RIGHT" | "ARROWRIGHT" => Some((Code::ArrowRight, "Right")),
        "MINUS" | "-" => Some((Code::Minus, "-")),
        "EQUAL" | "=" => Some((Code::Equal, "=")),
        "BRACKETLEFT" | "[" => Some((Code::BracketLeft, "[")),
        "BRACKETRIGHT" | "]" => Some((Code::BracketRight, "]")),
        "SEMICOLON" | ";" => Some((Code::Semicolon, ";")),
        "QUOTE" | "'" => Some((Code::Quote, "'")),
        "COMMA" | "," => Some((Code::Comma, ",")),
        "PERIOD" | "." => Some((Code::Period, ".")),
        "SLASH" | "/" => Some((Code::Slash, "/")),
        "BACKSLASH" | "\\" => Some((Code::Backslash, "\\")),
        "BACKQUOTE" | "`" => Some((Code::Backquote, "`")),
        _ => None,
    }
}

/// Strictly parse and canonicalize a user-configured global shortcut string
/// (e.g. `"CmdOrCtrl+Shift+O"`, `"Ctrl+Shift+O"`, `"Cmd+Shift+O"`,
/// `"Ctrl+Alt+K"`, `"Alt+Shift+Space"`).
///
/// Requires at least one primary modifier (`CmdOrCtrl`, `Ctrl`, `Alt`, or
/// `Super`/`Cmd`/`Win`) plus exactly one key so a global binding can never
/// hijack bare typing or Shift+letter capitals across the OS.
pub fn parse_shortcut(raw: &str) -> Result<(Shortcut, String), String> {
    parse_shortcut_for_platform(raw, cfg!(target_os = "macos"))
}

/// Platform-parameterized shortcut parser so both Windows (`Ctrl+Shift+O`,
/// `Win+...`) and macOS (`Cmd+Shift+O`, `CmdOrCtrl+...`) behavior can be
/// verified identically on every OS.
pub fn parse_shortcut_for_platform(raw: &str, is_macos: bool) -> Result<(Shortcut, String), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > MAX_SHORTCUT_LEN {
        return Err("shortcut must be between 1 and 64 characters".to_string());
    }
    if trimmed.chars().any(|c| c.is_control()) {
        return Err("shortcut contains invalid control characters".to_string());
    }

    let mut has_cmd_or_ctrl = false;
    let mut has_ctrl = false;
    let mut has_super = false;
    let mut has_alt = false;
    let mut has_shift = false;
    let mut key: Option<(Code, &'static str)> = None;

    for part in trimmed.split('+') {
        let token = part.trim();
        if token.is_empty() {
            return Err(format!("invalid shortcut syntax: {trimmed}"));
        }
        match token.to_ascii_lowercase().as_str() {
            "cmdorctrl" | "commandorcontrol" | "cmdorcontrol" | "commandorctrl" => {
                if has_cmd_or_ctrl || has_ctrl || has_super {
                    return Err(format!("duplicate primary modifier in shortcut: {trimmed}"));
                }
                has_cmd_or_ctrl = true;
            }
            "ctrl" | "control" => {
                if has_ctrl || has_cmd_or_ctrl {
                    return Err(format!("duplicate Ctrl modifier in shortcut: {trimmed}"));
                }
                has_ctrl = true;
            }
            "cmd" | "command" | "super" | "meta" | "win" | "windows" => {
                if has_super || has_cmd_or_ctrl {
                    return Err(format!("duplicate Super/Cmd modifier in shortcut: {trimmed}"));
                }
                has_super = true;
            }
            "alt" | "option" | "opt" => {
                if has_alt {
                    return Err(format!("duplicate Alt modifier in shortcut: {trimmed}"));
                }
                has_alt = true;
            }
            "shift" => {
                if has_shift {
                    return Err(format!("duplicate Shift modifier in shortcut: {trimmed}"));
                }
                has_shift = true;
            }
            _ => {
                if key.is_some() {
                    return Err(format!("shortcut must specify only one key: {trimmed}"));
                }
                let parsed = parse_key_token(token)
                    .ok_or_else(|| format!("unsupported key in shortcut: {token}"))?;
                key = Some(parsed);
            }
        }
    }

    let (code, key_label) =
        key.ok_or_else(|| format!("shortcut is missing a key: {trimmed}"))?;

    if !has_cmd_or_ctrl && !has_ctrl && !has_super && !has_alt {
        return Err(
            "shortcut must include at least one primary modifier (CmdOrCtrl, Ctrl, Alt, or Super)"
                .to_string(),
        );
    }

    let mut mods = Modifiers::empty();
    let mut parts: Vec<&str> = Vec::with_capacity(5);
    if has_cmd_or_ctrl {
        if is_macos {
            mods |= Modifiers::SUPER;
        } else {
            mods |= Modifiers::CONTROL;
        }
        parts.push("CmdOrCtrl");
    } else {
        if has_ctrl {
            mods |= Modifiers::CONTROL;
            parts.push("Ctrl");
        }
        if has_super {
            mods |= Modifiers::SUPER;
            parts.push(if is_macos { "Cmd" } else { "Super" });
        }
    }
    if has_alt {
        mods |= Modifiers::ALT;
        parts.push("Alt");
    }
    if has_shift {
        mods |= Modifiers::SHIFT;
        parts.push("Shift");
    }
    parts.push(key_label);

    Ok((Shortcut::new(Some(mods), code), parts.join("+")))
}

/// Format a canonical shortcut label for human-friendly platform display:
/// - macOS: `CmdOrCtrl+Shift+O` -> `Cmd+Shift+O`, `Super+...` -> `Cmd+...`
/// - Windows: `CmdOrCtrl+Shift+O` -> `Ctrl+Shift+O`, `Super+...` -> `Win+...`
/// - Linux: `CmdOrCtrl+Shift+O` -> `Ctrl+Shift+O`, `Super+...` -> `Super+...`
pub fn format_shortcut_display(label: &str, is_macos: bool, is_windows: bool) -> String {
    label
        .split('+')
        .map(|part| {
            let trimmed = part.trim();
            match trimmed.to_ascii_lowercase().as_str() {
                "cmdorctrl" | "commandorcontrol" | "cmdorcontrol" | "commandorctrl" => {
                    if is_macos { "Cmd" } else { "Ctrl" }.to_string()
                }
                "cmd" | "command" | "super" | "meta" | "win" | "windows" => {
                    if is_macos {
                        "Cmd"
                    } else if is_windows {
                        "Win"
                    } else {
                        "Super"
                    }
                    .to_string()
                }
                "ctrl" | "control" => "Ctrl".to_string(),
                "alt" | "option" | "opt" => "Alt".to_string(),
                "shift" => "Shift".to_string(),
                _ => trimmed.to_string(),
            }
        })
        .collect::<Vec<_>>()
        .join("+")
}

/// Convert a shortcut label into a `muda`-compatible native menu accelerator
/// string for the target OS.
///
/// On Windows, Win32 `ACCEL` tables only support `Ctrl`, `Alt`, and `Shift`
/// (`muda` rejects `Super`/`Meta`/`Win`), so shortcuts using `Modifiers::SUPER`
/// return `None` on Windows so tray/app menu construction never fails.
pub fn menu_accelerator_for_platform(
    label: &str,
    is_macos: bool,
    is_windows: bool,
) -> Option<String> {
    let (sc, canonical) = parse_shortcut_for_platform(label, is_macos).ok()?;
    if is_windows && sc.mods.contains(Modifiers::SUPER) {
        return None;
    }
    let accel = canonical
        .split('+')
        .map(|part| match part {
            "CmdOrCtrl" => {
                if is_macos {
                    "Cmd"
                } else {
                    "Ctrl"
                }
            }
            "Super" => {
                if is_macos {
                    "Cmd"
                } else {
                    "Super"
                }
            }
            other => other,
        })
        .collect::<Vec<_>>()
        .join("+");
    Some(accel)
}

/// Convert a shortcut label into a native menu accelerator for the current OS.
pub fn menu_accelerator_for_current_os(label: &str) -> Option<String> {
    menu_accelerator_for_platform(label, cfg!(target_os = "macos"), cfg!(windows))
}

fn desktop_shortcuts_for_platform(
    active: &ActiveShortcuts,
    is_macos: bool,
    is_windows: bool,
) -> DesktopShortcuts {
    DesktopShortcuts {
        quick_entry: format_shortcut_display(&active.quick_entry_label, is_macos, is_windows),
        screenshot: format_shortcut_display(&active.screenshot_label, is_macos, is_windows),
        default_quick_entry: format_shortcut_display(
            QUICK_ENTRY_SHORTCUT_LABEL,
            is_macos,
            is_windows,
        ),
        default_screenshot: format_shortcut_display(
            SCREENSHOT_SHORTCUT_LABEL,
            is_macos,
            is_windows,
        ),
    }
}

fn resolve_configured_shortcuts(cfg: &DesktopConfig) -> ActiveShortcuts {
    let mut active = ActiveShortcuts::default();
    if let Some(raw) = cfg.quick_entry_shortcut.as_deref() {
        if let Ok((sc, label)) = parse_shortcut(raw) {
            active.quick_entry = sc;
            active.quick_entry_label = label;
        }
    }
    if let Some(raw) = cfg.screenshot_shortcut.as_deref() {
        if let Ok((sc, label)) = parse_shortcut(raw) {
            if sc != active.quick_entry {
                active.screenshot = sc;
                active.screenshot_label = label;
            }
        }
    }
    active
}

/// Return the currently active & default desktop shortcuts formatted for the
/// current OS (`Ctrl+Shift+O` / `Ctrl+Shift+S` on Windows & Linux,
/// `Cmd+Shift+O` / `Cmd+Shift+S` on macOS).
pub fn current_desktop_shortcuts() -> DesktopShortcuts {
    let guard = active_shortcuts_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    desktop_shortcuts_for_platform(&guard, cfg!(target_os = "macos"), cfg!(windows))
}

/// Match a triggered OS global shortcut against the active configured bindings.
pub fn match_active_shortcut(shortcut: &Shortcut) -> Option<ShortcutAction> {
    let guard = active_shortcuts_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if *shortcut == guard.quick_entry {
        Some(ShortcutAction::QuickEntry)
    } else if *shortcut == guard.screenshot {
        Some(ShortcutAction::Screenshot)
    } else {
        None
    }
}

/// Load persisted shortcut preferences and register both Quick Entry and
/// Screenshot-to-Chat global shortcuts best-effort on all desktop OSes
/// (macOS, Windows, and Linux).
pub fn init_global_shortcuts(app: &AppHandle) {
    let cfg = load_config(app);
    let active = resolve_configured_shortcuts(&cfg);
    {
        let mut guard = active_shortcuts_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = active.clone();
    }

    if let Err(e) = app.global_shortcut().register(active.quick_entry) {
        eprintln!(
            "[morehelm-desktop] cannot register the quick-entry shortcut ({}): {e}",
            active.quick_entry_label
        );
    }
    if let Err(e) = app.global_shortcut().register(active.screenshot) {
        eprintln!(
            "[morehelm-desktop] cannot register the screenshot shortcut ({}): {e}",
            active.screenshot_label
        );
    }
}

/// Atomically unregister old shortcuts and register new shortcuts, rolling back
/// to the previous registrations if any registration step fails.
fn apply_shortcut_transition<R, U>(
    old: &ActiveShortcuts,
    next: &ActiveShortcuts,
    mut register_fn: R,
    mut unregister_fn: U,
) -> Result<(), String>
where
    R: FnMut(Shortcut) -> Result<(), String>,
    U: FnMut(Shortcut),
{
    if next.quick_entry == next.screenshot {
        return Err("Quick Entry and Screenshot shortcuts cannot be identical".to_string());
    }

    let qe_changed = next.quick_entry != old.quick_entry;
    let ss_changed = next.screenshot != old.screenshot;

    // If the two shortcuts are being swapped with each other, unregister both first.
    let swapping = qe_changed
        && ss_changed
        && (next.quick_entry == old.screenshot || next.screenshot == old.quick_entry);

    if swapping {
        unregister_fn(old.quick_entry);
        unregister_fn(old.screenshot);
        if let Err(e) = register_fn(next.quick_entry) {
            let _ = register_fn(old.quick_entry);
            let _ = register_fn(old.screenshot);
            return Err(format!(
                "cannot register Quick Entry shortcut ({}): {e}",
                next.quick_entry_label
            ));
        }
        if let Err(e) = register_fn(next.screenshot) {
            unregister_fn(next.quick_entry);
            let _ = register_fn(old.quick_entry);
            let _ = register_fn(old.screenshot);
            return Err(format!(
                "cannot register Screenshot shortcut ({}): {e}",
                next.screenshot_label
            ));
        }
        return Ok(());
    }

    if qe_changed {
        unregister_fn(old.quick_entry);
        if let Err(e) = register_fn(next.quick_entry) {
            let _ = register_fn(old.quick_entry);
            return Err(format!(
                "cannot register Quick Entry shortcut ({}): {e}",
                next.quick_entry_label
            ));
        }
    }

    if ss_changed {
        unregister_fn(old.screenshot);
        if let Err(e) = register_fn(next.screenshot) {
            let _ = register_fn(old.screenshot);
            if qe_changed {
                unregister_fn(next.quick_entry);
                let _ = register_fn(old.quick_entry);
            }
            return Err(format!(
                "cannot register Screenshot shortcut ({}): {e}",
                next.screenshot_label
            ));
        }
    }

    Ok(())
}

fn update_shortcuts_inner(
    app: &AppHandle,
    next: ActiveShortcuts,
) -> Result<DesktopShortcuts, String> {
    let mut guard = active_shortcuts_lock()
        .lock()
        .map_err(|_| "shortcut state unavailable".to_string())?;
    let old = guard.clone();

    let gs = app.global_shortcut();
    apply_shortcut_transition(
        &old,
        &next,
        |sc| gs.register(sc).map_err(|e| e.to_string()),
        |sc| {
            let _ = gs.unregister(sc);
        },
    )?;

    let mut cfg = load_config(app);
    cfg.quick_entry_shortcut = if next.quick_entry == quick_entry_shortcut() {
        None
    } else {
        Some(next.quick_entry_label.clone())
    };
    cfg.screenshot_shortcut = if next.screenshot == screenshot_shortcut() {
        None
    } else {
        Some(next.screenshot_label.clone())
    };

    if let Err(save_err) = save_config(app, &cfg) {
        // Roll back OS registrations if persisting the config file fails.
        let _ = apply_shortcut_transition(
            &next,
            &old,
            |sc| gs.register(sc).map_err(|e| e.to_string()),
            |sc| {
                let _ = gs.unregister(sc);
            },
        );
        return Err(save_err);
    }

    let response = desktop_shortcuts_for_platform(&next, cfg!(target_os = "macos"), cfg!(windows));
    *guard = next;
    drop(guard);

    crate::tray::refresh_tray_menu(app);
    crate::menu::refresh_menu_bar(app);

    Ok(response)
}

fn apply_autostart_set<E, D, C>(
    enabled: bool,
    enable_fn: E,
    disable_fn: D,
    is_enabled_fn: C,
) -> Result<bool, String>
where
    E: FnOnce() -> Result<(), String>,
    D: FnOnce() -> Result<(), String>,
    C: FnOnce() -> Result<bool, String>,
{
    if enabled {
        enable_fn().map_err(|e| format!("cannot enable launch at login: {e}"))?;
    } else {
        disable_fn().map_err(|e| format!("cannot disable launch at login: {e}"))?;
    }
    Ok(is_enabled_fn().unwrap_or(enabled))
}

fn apply_autostart_toggle<E, D, C>(
    enable_fn: E,
    disable_fn: D,
    mut is_enabled_fn: C,
) -> Result<bool, String>
where
    E: FnOnce() -> Result<(), String>,
    D: FnOnce() -> Result<(), String>,
    C: FnMut() -> Result<bool, String>,
{
    let currently_enabled = is_enabled_fn().unwrap_or(false);
    apply_autostart_set(!currently_enabled, enable_fn, disable_fn, is_enabled_fn)
}

/// Panic-free Launch-at-Login status check (used by tray menu construction).
pub fn autostart_is_enabled_safe(app: &AppHandle) -> bool {
    let Some(manager) = app.try_state::<AutoLaunchManager>() else {
        return false;
    };
    manager.is_enabled().unwrap_or(false)
}

/// Panic-free Launch-at-Login toggle (used by the tray menu checkbox).
pub fn toggle_autostart_safe(app: &AppHandle) -> Result<bool, String> {
    let Some(manager) = app.try_state::<AutoLaunchManager>() else {
        return Err("launch at login is unavailable in this environment".to_string());
    };
    apply_autostart_toggle(
        || manager.enable().map_err(|e| e.to_string()),
        || manager.disable().map_err(|e| e.to_string()),
        || manager.is_enabled().map_err(|e| e.to_string()),
    )
}

/// Return whether Launch at Login (OS autostart) is currently enabled.
#[tauri::command]
pub async fn get_autostart_enabled(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<bool, String> {
    assert_authorized_caller(&app, &window)?;
    let Some(manager) = app.try_state::<AutoLaunchManager>() else {
        return Err("launch at login is unavailable in this environment".to_string());
    };
    manager
        .is_enabled()
        .map_err(|e| format!("cannot check launch-at-login status: {e}"))
}

/// Enable or disable Launch at Login (OS autostart) and keep the tray checkbox in sync.
#[tauri::command]
pub async fn set_autostart_enabled(
    app: AppHandle,
    window: WebviewWindow,
    enabled: bool,
) -> Result<bool, String> {
    assert_authorized_caller(&app, &window)?;
    let Some(manager) = app.try_state::<AutoLaunchManager>() else {
        return Err("launch at login is unavailable in this environment".to_string());
    };
    let result = apply_autostart_set(
        enabled,
        || manager.enable().map_err(|e| e.to_string()),
        || manager.disable().map_err(|e| e.to_string()),
        || manager.is_enabled().map_err(|e| e.to_string()),
    );
    crate::tray::refresh_tray_menu(&app);
    result
}

/// Return the active and default desktop global shortcuts.
#[tauri::command]
pub async fn get_desktop_shortcuts(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<DesktopShortcuts, String> {
    assert_authorized_caller(&app, &window)?;
    Ok(current_desktop_shortcuts())
}

/// Update one or both customizable global shortcuts with safe parsing and
/// automatic rollback if OS shortcut registration fails.
#[tauri::command]
pub async fn set_desktop_shortcuts(
    app: AppHandle,
    window: WebviewWindow,
    quick_entry: Option<String>,
    screenshot: Option<String>,
) -> Result<DesktopShortcuts, String> {
    assert_authorized_caller(&app, &window)?;
    let current = active_shortcuts_lock()
        .lock()
        .map_err(|_| "shortcut state unavailable".to_string())?
        .clone();

    let (qe_sc, qe_label) = match quick_entry {
        Some(raw) if raw.trim().is_empty() => (
            quick_entry_shortcut(),
            QUICK_ENTRY_SHORTCUT_LABEL.to_string(),
        ),
        Some(raw) => parse_shortcut(&raw)?,
        None => (current.quick_entry, current.quick_entry_label),
    };
    let (ss_sc, ss_label) = match screenshot {
        Some(raw) if raw.trim().is_empty() => {
            (screenshot_shortcut(), SCREENSHOT_SHORTCUT_LABEL.to_string())
        }
        Some(raw) => parse_shortcut(&raw)?,
        None => (current.screenshot, current.screenshot_label),
    };

    let next = ActiveShortcuts {
        quick_entry_label: qe_label,
        quick_entry: qe_sc,
        screenshot_label: ss_label,
        screenshot: ss_sc,
    };

    update_shortcuts_inner(&app, next)
}

/// Reset both global shortcuts back to their defaults with rollback safety.
#[tauri::command]
pub async fn reset_desktop_shortcuts(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<DesktopShortcuts, String> {
    assert_authorized_caller(&app, &window)?;
    update_shortcuts_inner(&app, ActiveShortcuts::default())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    #[test]
    fn desktop_config_deserializes_legacy_hub_json_and_persists_shortcuts() {
        let legacy: DesktopConfig =
            serde_json::from_str(r#"{"hub_url":"https://hub.example.com/"}"#).unwrap();
        assert_eq!(legacy.hub_url.as_deref(), Some("https://hub.example.com/"));
        assert!(legacy.quick_entry_shortcut.is_none());
        assert!(legacy.screenshot_shortcut.is_none());

        let with_shortcuts = DesktopConfig {
            hub_url: Some("https://hub.example.com/".to_string()),
            quick_entry_shortcut: Some("Ctrl+Alt+O".to_string()),
            screenshot_shortcut: Some("CmdOrCtrl+Shift+X".to_string()),
            main_window: Some(WindowGeometry {
                width: 1440,
                height: 900,
                x: Some(120),
                y: Some(80),
            }),
        };
        let encoded = serde_json::to_string(&with_shortcuts).unwrap();
        let round_trip: DesktopConfig = serde_json::from_str(&encoded).unwrap();
        assert_eq!(round_trip, with_shortcuts);
        assert!(legacy.main_window.is_none());
    }

    #[test]
    fn window_geometry_clamps_bounds_and_rejects_minimized_or_offscreen_coords() {
        // Clamps below-minimum and above-maximum dimensions into sane bounds.
        assert_eq!(
            clamp_window_geometry(WindowGeometry {
                width: 100,
                height: 50,
                x: Some(100),
                y: Some(200),
            }),
            WindowGeometry {
                width: MIN_WINDOW_WIDTH,
                height: MIN_WINDOW_HEIGHT,
                x: Some(100),
                y: Some(200),
            }
        );
        assert_eq!(
            clamp_window_geometry(WindowGeometry {
                width: 99_999,
                height: 50_000,
                x: Some(-1200),
                y: Some(0),
            }),
            WindowGeometry {
                width: MAX_WINDOW_WIDTH,
                height: MAX_WINDOW_HEIGHT,
                x: Some(-1200),
                y: Some(0),
            }
        );

        // Windows minimized sentinel (-32000, -32000) and extreme offscreen coords are dropped.
        assert_eq!(
            clamp_window_geometry(WindowGeometry {
                width: 1280,
                height: 800,
                x: Some(-32000),
                y: Some(-32000),
            }),
            WindowGeometry {
                width: 1280,
                height: 800,
                x: None,
                y: None,
            }
        );
        assert_eq!(
            clamp_window_geometry(WindowGeometry {
                width: 1280,
                height: 800,
                x: Some(100),
                y: Some(50_000),
            }),
            WindowGeometry {
                width: 1280,
                height: 800,
                x: None,
                y: None,
            }
        );
        // Partial coords (only x or only y) are dropped cleanly.
        assert_eq!(
            clamp_window_geometry(WindowGeometry {
                width: 1280,
                height: 800,
                x: Some(100),
                y: None,
            }),
            WindowGeometry {
                width: 1280,
                height: 800,
                x: None,
                y: None,
            }
        );

        // Capturing live geometry ignores minimized or collapsed windows.
        assert!(capture_window_geometry(1280, 800, 100, 100, true).is_none());
        assert!(capture_window_geometry(160, 28, -32000, -32000, false).is_none());
        assert!(capture_window_geometry(0, 0, 0, 0, false).is_none());
        assert_eq!(
            capture_window_geometry(1400, 900, 50, 60, false),
            Some(WindowGeometry {
                width: 1400,
                height: 900,
                x: Some(50),
                y: Some(60),
            })
        );
        // Valid size with bogus position keeps size and drops position.
        assert_eq!(
            capture_window_geometry(1400, 900, -32000, -32000, false),
            Some(WindowGeometry {
                width: 1400,
                height: 900,
                x: None,
                y: None,
            })
        );
    }

    #[test]
    fn window_position_monitor_check_accepts_visible_and_rejects_unplugged_monitors() {
        let monitors = [(0, 0, 1920, 1080), (-1440, 0, 1440, 900)];
        // Primary monitor
        assert!(is_position_on_any_monitor(100, 100, 1280, 800, &monitors));
        // Secondary monitor to the left
        assert!(is_position_on_any_monitor(-1200, 50, 1280, 800, &monitors));
        // Completely offscreen (e.g. unplugged monitor to the right)
        assert!(!is_position_on_any_monitor(2560, 100, 1280, 800, &monitors));
        // Barely touching edge (< 64px overlap) is rejected
        assert!(!is_position_on_any_monitor(1900, 100, 1280, 800, &monitors));
        // Empty monitor list falls back to coordinate range check
        assert!(is_position_on_any_monitor(100, 100, 1280, 800, &[]));
        assert!(!is_position_on_any_monitor(-32000, -32000, 1280, 800, &[]));
    }

    #[test]
    fn parse_shortcut_normalizes_valid_combos_and_rejects_unsafe_ones() {
        let (sc, label) = parse_shortcut("commandorcontrol + shift + o").unwrap();
        assert_eq!(label, "CmdOrCtrl+Shift+O");
        assert_eq!(sc, quick_entry_shortcut());

        let (ss, ss_label) = parse_shortcut("CmdOrCtrl+Shift+S").unwrap();
        assert_eq!(ss_label, "CmdOrCtrl+Shift+S");
        assert_eq!(ss, screenshot_shortcut());

        let (alt_sc, alt_label) = parse_shortcut("shift+option+k").unwrap();
        assert_eq!(alt_label, "Alt+Shift+K");
        assert_eq!(alt_sc, Shortcut::new(Some(Modifiers::ALT | Modifiers::SHIFT), Code::KeyK));

        let (fn_sc, fn_label) = parse_shortcut("ctrl+f8").unwrap();
        assert_eq!(fn_label, "Ctrl+F8");
        assert_eq!(fn_sc, Shortcut::new(Some(Modifiers::CONTROL), Code::F8));

        for invalid in [
            "",
            "   ",
            "O",
            "Shift+O",
            "Ctrl+",
            "Ctrl+Shift",
            "Ctrl+Ctrl+K",
            "CmdOrCtrl+Ctrl+K",
            "Ctrl+A+B",
            "Ctrl+UnknownKey",
            "Ctrl+Shift+\nO",
        ] {
            assert!(
                parse_shortcut(invalid).is_err(),
                "expected shortcut error for {invalid:?}"
            );
        }
    }

    #[test]
    fn shortcut_transition_rolls_back_on_first_or_second_failure_and_supports_swap() {
        let old = ActiveShortcuts::default();
        let (qe2, qe2_lbl) = parse_shortcut("Ctrl+Alt+J").unwrap();
        let (ss2, ss2_lbl) = parse_shortcut("Ctrl+Alt+K").unwrap();
        let next = ActiveShortcuts {
            quick_entry: qe2,
            quick_entry_label: qe2_lbl,
            screenshot: ss2,
            screenshot_label: ss2_lbl,
        };

        // Reject identical bindings before touching OS shortcuts.
        let identical = ActiveShortcuts {
            quick_entry: qe2,
            quick_entry_label: "Ctrl+Alt+J".to_string(),
            screenshot: qe2,
            screenshot_label: "Ctrl+Alt+J".to_string(),
        };
        assert!(apply_shortcut_transition(&old, &identical, |_| Ok(()), |_| {}).is_err());

        // Second registration fails -> both old shortcuts must be restored.
        let registered = std::cell::RefCell::new(HashSet::from([old.quick_entry, old.screenshot]));
        let err = apply_shortcut_transition(
            &old,
            &next,
            |sc| {
                if sc == ss2 {
                    Err("already taken by another app".to_string())
                } else {
                    registered.borrow_mut().insert(sc);
                    Ok(())
                }
            },
            |sc| {
                registered.borrow_mut().remove(&sc);
            },
        )
        .expect_err("second shortcut failure should error");
        assert!(err.contains("Screenshot"), "{err}");
        let registered = registered.into_inner();
        assert!(registered.contains(&old.quick_entry));
        assert!(registered.contains(&old.screenshot));
        assert!(!registered.contains(&qe2));
        assert!(!registered.contains(&ss2));

        // Swapping quick_entry and screenshot succeeds cleanly.
        let swapped = ActiveShortcuts {
            quick_entry: old.screenshot,
            quick_entry_label: old.screenshot_label.clone(),
            screenshot: old.quick_entry,
            screenshot_label: old.quick_entry_label.clone(),
        };
        let active_set = std::cell::RefCell::new(HashSet::from([old.quick_entry, old.screenshot]));
        apply_shortcut_transition(
            &old,
            &swapped,
            |sc| {
                if active_set.borrow().contains(&sc) {
                    Err("conflict".to_string())
                } else {
                    active_set.borrow_mut().insert(sc);
                    Ok(())
                }
            },
            |sc| {
                active_set.borrow_mut().remove(&sc);
            },
        )
        .expect("swap should succeed");
        let active_set = active_set.into_inner();
        assert!(active_set.contains(&swapped.quick_entry));
        assert!(active_set.contains(&swapped.screenshot));
    }

    #[test]
    fn desktop_shortcuts_serializes_camel_case() {
        let sc = DesktopShortcuts {
            quick_entry: "Ctrl+Alt+O".to_string(),
            screenshot: "Ctrl+Alt+S".to_string(),
            default_quick_entry: QUICK_ENTRY_SHORTCUT_LABEL.to_string(),
            default_screenshot: SCREENSHOT_SHORTCUT_LABEL.to_string(),
        };
        let val = serde_json::to_value(&sc).unwrap();
        assert_eq!(val["quickEntry"], "Ctrl+Alt+O");
        assert_eq!(val["screenshot"], "Ctrl+Alt+S");
        assert_eq!(val["defaultQuickEntry"], QUICK_ENTRY_SHORTCUT_LABEL);
        assert_eq!(val["defaultScreenshot"], SCREENSHOT_SHORTCUT_LABEL);
    }

    #[test]
    fn shortcut_parsing_and_display_are_consistent_across_windows_and_macos() {
        // Windows: CmdOrCtrl -> Ctrl, Win/Super -> Win for display & omitted from Win32 ACCEL.
        let (win_qe, win_qe_canon) = parse_shortcut_for_platform("CmdOrCtrl+Shift+O", false).unwrap();
        assert_eq!(win_qe, Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::KeyO));
        assert_eq!(win_qe_canon, "CmdOrCtrl+Shift+O");
        assert_eq!(format_shortcut_display(&win_qe_canon, false, true), "Ctrl+Shift+O");
        assert_eq!(
            menu_accelerator_for_platform(&win_qe_canon, false, true).as_deref(),
            Some("Ctrl+Shift+O")
        );

        let (win_qe_explicit, _) = parse_shortcut_for_platform("Ctrl+Shift+O", false).unwrap();
        assert_eq!(win_qe_explicit, win_qe);

        let (win_ss, win_ss_canon) = parse_shortcut_for_platform("CmdOrCtrl+Shift+S", false).unwrap();
        assert_eq!(win_ss, Shortcut::new(Some(Modifiers::CONTROL | Modifiers::SHIFT), Code::KeyS));
        assert_eq!(format_shortcut_display(&win_ss_canon, false, true), "Ctrl+Shift+S");
        assert_eq!(
            menu_accelerator_for_platform(&win_ss_canon, false, true).as_deref(),
            Some("Ctrl+Shift+S")
        );

        let (win_super, win_super_canon) = parse_shortcut_for_platform("Win+Shift+K", false).unwrap();
        assert_eq!(win_super, Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyK));
        assert_eq!(win_super_canon, "Super+Shift+K");
        assert_eq!(format_shortcut_display(&win_super_canon, false, true), "Win+Shift+K");
        assert_eq!(format_shortcut_display(&win_super_canon, false, false), "Super+Shift+K");
        // Win32 ACCEL rejects Super/Win, so menu accelerator must return None on Windows.
        assert_eq!(menu_accelerator_for_platform(&win_super_canon, false, true), None);
        assert_eq!(
            menu_accelerator_for_platform(&win_super_canon, false, false).as_deref(),
            Some("Super+Shift+K")
        );

        // macOS: CmdOrCtrl -> Cmd, Cmd/Super -> Cmd for display & muda menu accelerator.
        let (mac_qe, mac_qe_canon) = parse_shortcut_for_platform("CmdOrCtrl+Shift+O", true).unwrap();
        assert_eq!(mac_qe, Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyO));
        assert_eq!(format_shortcut_display(&mac_qe_canon, true, false), "Cmd+Shift+O");
        assert_eq!(
            menu_accelerator_for_platform(&mac_qe_canon, true, false).as_deref(),
            Some("Cmd+Shift+O")
        );

        let (mac_qe_explicit, mac_qe_explicit_label) =
            parse_shortcut_for_platform("Cmd+Shift+O", true).unwrap();
        assert_eq!(mac_qe_explicit, mac_qe);
        assert_eq!(mac_qe_explicit_label, "Cmd+Shift+O");

        let (mac_ss, mac_ss_canon) = parse_shortcut_for_platform("CmdOrCtrl+Shift+S", true).unwrap();
        assert_eq!(mac_ss, Shortcut::new(Some(Modifiers::SUPER | Modifiers::SHIFT), Code::KeyS));
        assert_eq!(format_shortcut_display(&mac_ss_canon, true, false), "Cmd+Shift+S");
        assert_eq!(
            menu_accelerator_for_platform(&mac_ss_canon, true, false).as_deref(),
            Some("Cmd+Shift+S")
        );

        // Platform-formatted DesktopShortcuts payload defaults.
        let defaults = ActiveShortcuts::default();
        let win_payload = desktop_shortcuts_for_platform(&defaults, false, true);
        assert_eq!(win_payload.quick_entry, "Ctrl+Shift+O");
        assert_eq!(win_payload.screenshot, "Ctrl+Shift+S");
        assert_eq!(win_payload.default_quick_entry, "Ctrl+Shift+O");
        assert_eq!(win_payload.default_screenshot, "Ctrl+Shift+S");

        let mac_payload = desktop_shortcuts_for_platform(&defaults, true, false);
        assert_eq!(mac_payload.quick_entry, "Cmd+Shift+O");
        assert_eq!(mac_payload.screenshot, "Cmd+Shift+S");
        assert_eq!(mac_payload.default_quick_entry, "Cmd+Shift+O");
        assert_eq!(mac_payload.default_screenshot, "Cmd+Shift+S");
    }

    #[test]
    fn autostart_helpers_handle_toggle_and_registry_errors_gracefully() {
        // Toggle off -> on succeeds and reads back true.
        let state = std::cell::Cell::new(false);
        let toggled = apply_autostart_toggle(
            || {
                state.set(true);
                Ok(())
            },
            || {
                state.set(false);
                Ok(())
            },
            || Ok(state.get()),
        )
        .expect("enable toggle");
        assert!(toggled);
        assert!(state.get());

        // Toggle on -> off succeeds and reads back false.
        let toggled_off = apply_autostart_toggle(
            || {
                state.set(true);
                Ok(())
            },
            || {
                state.set(false);
                Ok(())
            },
            || Ok(state.get()),
        )
        .expect("disable toggle");
        assert!(!toggled_off);
        assert!(!state.get());

        // Enable failure (e.g., Windows HKCU Run key blocked by GPO) returns clean Err.
        let err = apply_autostart_set(
            true,
            || Err("Access is denied (os error 5)".to_string()),
            || Ok(()),
            || Ok(false),
        )
        .expect_err("enable failure should error");
        assert!(err.contains("cannot enable launch at login"), "{err}");

        // Disable failure returns clean Err.
        let err = apply_autostart_set(
            false,
            || Ok(()),
            || Err("registry write failed".to_string()),
            || Ok(true),
        )
        .expect_err("disable failure should error");
        assert!(err.contains("cannot disable launch at login"), "{err}");

        // If post-write status probe fails, gracefully falls back to requested state.
        let fallback = apply_autostart_set(
            true,
            || Ok(()),
            || Ok(()),
            || Err("transient probe error".to_string()),
        )
        .expect("fallback to requested enabled state");
        assert!(fallback);
    }
}
