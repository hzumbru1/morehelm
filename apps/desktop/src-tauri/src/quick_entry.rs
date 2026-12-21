//! Desktop quick entry: a global shortcut summons a small prompt window.
//!
//! Design (see `docs/desktop-shell.md`, "Quick entry"):
//!
//! - The window is a second webview on the hub itself, loaded with
//!   `?quick=1`. The SPA bundle renders a minimal prompt UI for that URL
//!   (apps/web's `QuickEntry`), so a submission runs through the hub's
//!   normal API with the webview's existing session cookie — the same
//!   session the main window uses, for every sign-in type (native, OIDC,
//!   continue-without-sign-in). The shell never sees the prompt text and
//!   needs no credential of its own.
//! - The page talks back by navigating; `on_navigation` intercepts the
//!   three targets documented in apps/web/src/quick-entry.ts (the `?c=`
//!   conversation deep link and the two sentinel paths) and turns them
//!   into window actions here. No Tauri IPC is exposed to the remote
//!   page, matching the shell's capability design.
//! - The shortcut is registered best-effort: if another app owns it, the
//!   app still starts, and the tray menu's *Quick Entry* item summons
//!   the window instead.

use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_global_shortcut::{Code, Modifiers, Shortcut};
use url::Url;

use crate::config::resolve_hub_url;
use crate::notify;

/// Window label for the quick-entry window.
pub const QUICK_ENTRY_WINDOW_LABEL: &str = "quick-entry";

/// Menu-accelerator spelling of the quick-entry shortcut, shown on the
/// tray menu item. The registered shortcut itself is built by
/// [`quick_entry_shortcut`] (Cmd on macOS, Ctrl elsewhere — the
/// CommandOrControl convention).
pub const QUICK_ENTRY_SHORTCUT_LABEL: &str = "CmdOrCtrl+Shift+O";

/// Path the quick-entry page navigates to when the user dismisses it
/// (Esc). Mirrors `QUICK_ENTRY_CLOSE_PATH` in apps/web/src/quick-entry.ts.
pub const QUICK_ENTRY_CLOSE_PATH: &str = "/__quick_entry_close__";

/// Path the quick-entry page navigates to for "open the main window"
/// (sign-in needed, hub unreachable). Mirrors `QUICK_ENTRY_SIGNIN_PATH`
/// in apps/web/src/quick-entry.ts.
pub const QUICK_ENTRY_SIGNIN_PATH: &str = "/__quick_entry_signin__";

/// Path the quick-entry page navigates to when the user clicks "Capture
/// screen". Mirrors `QUICK_ENTRY_SCREENSHOT_PATH` in apps/web/src/quick-entry.ts.
pub const QUICK_ENTRY_SCREENSHOT_PATH: &str = "/__quick_entry_screenshot__";

/// The global quick-entry shortcut: Cmd+Shift+O on macOS, Ctrl+Shift+O
/// elsewhere. No macOS system binding uses it; it is a named constant so
/// changing the default is a one-line edit.
pub fn quick_entry_shortcut() -> Shortcut {
    #[cfg(target_os = "macos")]
    let modifiers = Modifiers::SUPER;
    #[cfg(not(target_os = "macos"))]
    let modifiers = Modifiers::CONTROL;
    Shortcut::new(Some(modifiers | Modifiers::SHIFT), Code::KeyO)
}

/// The URL the quick-entry window loads: the hub root with `?quick=1`.
pub fn quick_entry_url(hub: &Url) -> Url {
    let mut url = hub.clone();
    url.set_query(Some("quick=1"));
    url
}

/// What the shell should do with a navigation starting in the
/// quick-entry window.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum QuickEntryNavigation {
    /// Let the navigation proceed (the initial `?quick=1` load, and
    /// anything else the page legitimately does).
    Allow,
    /// The dismiss sentinel: hide the quick-entry window.
    Dismiss,
    /// The sign-in sentinel: hide quick entry, focus the main window.
    OpenMainWindow,
    /// The screenshot sentinel: hide quick entry, run native capture, and
    /// return the staged PNG back to quick entry.
    CaptureScreenshot,
    /// A conversation deep link: hide quick entry, open the conversation
    /// in the main window.
    OpenConversation(String),
}

/// Classify a navigation target from the quick-entry window. Pure, so
/// the contract with the page is unit-testable without a webview. Only
/// the hub's own origin can trigger a shell action — a deep-link shape
/// on any other origin is just a navigation.
pub fn classify_navigation(hub: &Url, target: &Url) -> QuickEntryNavigation {
    if target.origin() != hub.origin() {
        return QuickEntryNavigation::Allow;
    }
    match target.path() {
        QUICK_ENTRY_CLOSE_PATH => return QuickEntryNavigation::Dismiss,
        QUICK_ENTRY_SIGNIN_PATH => return QuickEntryNavigation::OpenMainWindow,
        QUICK_ENTRY_SCREENSHOT_PATH => return QuickEntryNavigation::CaptureScreenshot,
        _ => {}
    }
    if let Some(id) = target
        .query_pairs()
        .find(|(key, _)| key == "c")
        .map(|(_, value)| value.into_owned())
    {
        if !id.is_empty() {
            return QuickEntryNavigation::OpenConversation(id);
        }
    }
    QuickEntryNavigation::Allow
}

/// Summon or dismiss the quick-entry window (the shortcut toggles, like
/// the launcher UIs it mirrors). Called from the global-shortcut handler
/// and the tray menu.
pub fn toggle(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(QUICK_ENTRY_WINDOW_LABEL) {
        if window.is_visible().unwrap_or(false) {
            let _ = window.hide();
        } else {
            show(app, &window);
        }
        return;
    }
    match summon(app) {
        Ok(Some(window)) => {
            let _ = window.show();
            let _ = window.set_focus();
        }
        Ok(None) => {
            // No hub configured: quick entry has nothing to talk to. Show
            // the main window (first-run setup) instead of failing
            // silently.
            focus_main(app);
        }
        Err(e) => {
            eprintln!("[overseeker-desktop] cannot open quick entry: {e}");
            focus_main(app);
        }
    }
}

fn focus_main(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.show();
        let _ = main.set_focus();
    }
}

fn hide_quick_entry(app: &AppHandle) {
    if let Some(window) = app.get_webview_window(QUICK_ENTRY_WINDOW_LABEL) {
        let _ = window.hide();
    }
}

/// Show an existing quick-entry window with a fresh page, so a summon
/// never presents the previous prompt, a stale device list, or a stale
/// session state.
fn show(app: &AppHandle, window: &WebviewWindow) {
    if let Some(hub) = resolve_hub_url(app) {
        let _ = window.navigate(quick_entry_url(&hub));
    }
    let _ = window.center();
    let _ = window.show();
    let _ = window.set_focus();
}

/// Build the quick-entry window on first summon. `Ok(None)` when no hub
/// is configured yet.
fn summon(app: &AppHandle) -> Result<Option<WebviewWindow>, String> {
    let Some(hub) = resolve_hub_url(app) else {
        return Ok(None);
    };
    let nav_app = app.clone();
    let nav_hub = hub.clone();
    let window = WebviewWindowBuilder::new(
        app,
        QUICK_ENTRY_WINDOW_LABEL,
        WebviewUrl::External(quick_entry_url(&hub)),
    )
    .title("Overseeker — Quick Entry")
    .inner_size(640.0, 360.0)
    .resizable(false)
    .maximizable(false)
    .minimizable(false)
    .always_on_top(true)
    .center()
    .on_navigation(move |target| {
        match classify_navigation(&nav_hub, target) {
            QuickEntryNavigation::Allow => true,
            QuickEntryNavigation::Dismiss => {
                hide_quick_entry(&nav_app);
                false
            }
            QuickEntryNavigation::OpenMainWindow => {
                hide_quick_entry(&nav_app);
                focus_main(&nav_app);
                false
            }
            QuickEntryNavigation::CaptureScreenshot => {
                hide_quick_entry(&nav_app);
                crate::screenshot::capture_and_open_screenshot(&nav_app);
                false
            }
            QuickEntryNavigation::OpenConversation(id) => {
                hide_quick_entry(&nav_app);
                notify::open_conversation(&nav_app, &id);
                false
            }
        }
    })
    .build()
    .map_err(|e| format!("cannot build quick-entry window: {e}"))?;

    // Losing focus or asking to close dismisses the window instead of
    // destroying it — it stays resident in the tray-mode app, ready for
    // the next summon. The page's device picker is an in-page listbox,
    // so no native popup can steal focus and trigger a spurious dismiss.
    let dismiss_window = window.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let _ = dismiss_window.hide();
        }
        WindowEvent::Focused(false) => {
            let _ = dismiss_window.hide();
        }
        _ => {}
    });

    Ok(Some(window))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hub() -> Url {
        Url::parse("https://hub.example.ts.net/").expect("hub url")
    }

    #[test]
    fn quick_entry_url_marks_the_quick_param() {
        let url = quick_entry_url(&hub());
        assert_eq!(url.as_str(), "https://hub.example.ts.net/?quick=1");
    }

    #[test]
    fn classify_intercepts_the_page_contract() {
        let hub = hub();
        assert_eq!(
            classify_navigation(
                &hub,
                &Url::parse("https://hub.example.ts.net/__quick_entry_close__").unwrap()
            ),
            QuickEntryNavigation::Dismiss
        );
        assert_eq!(
            classify_navigation(
                &hub,
                &Url::parse("https://hub.example.ts.net/__quick_entry_signin__").unwrap()
            ),
            QuickEntryNavigation::OpenMainWindow
        );
        assert_eq!(
            classify_navigation(
                &hub,
                &Url::parse("https://hub.example.ts.net/__quick_entry_screenshot__").unwrap()
            ),
            QuickEntryNavigation::CaptureScreenshot
        );
        assert_eq!(
            classify_navigation(
                &hub,
                &Url::parse("https://hub.example.ts.net/?c=conv-42").unwrap()
            ),
            QuickEntryNavigation::OpenConversation("conv-42".to_string())
        );
    }

    #[test]
    fn classify_allows_the_initial_load_and_foreign_origins() {
        let hub = hub();
        assert_eq!(
            classify_navigation(
                &hub,
                &Url::parse("https://hub.example.ts.net/?quick=1").unwrap()
            ),
            QuickEntryNavigation::Allow
        );
        // An empty deep-link id is not a conversation open.
        assert_eq!(
            classify_navigation(&hub, &Url::parse("https://hub.example.ts.net/?c=").unwrap()),
            QuickEntryNavigation::Allow
        );
        // A crafted deep link on another origin must not reach the shell.
        assert_eq!(
            classify_navigation(&hub, &Url::parse("https://evil.example/?c=conv-42").unwrap()),
            QuickEntryNavigation::Allow
        );
    }

    #[test]
    fn shortcut_is_cmd_or_ctrl_shift_o() {
        let shortcut = quick_entry_shortcut();
        assert_eq!(shortcut.key, Code::KeyO);
        #[cfg(target_os = "macos")]
        assert_eq!(shortcut.mods, Modifiers::SUPER | Modifiers::SHIFT);
        #[cfg(not(target_os = "macos"))]
        assert_eq!(shortcut.mods, Modifiers::CONTROL | Modifiers::SHIFT);
    }
}
