//! OS notifications for hub run events (desktop shell).
//!
//! A background poller asks the hub for the signed-in user's unread
//! notifications (`GET /api/notifications?unread=1`) every
//! [`POLL_INTERVAL_SECONDS`] seconds and surfaces new ones as OS
//! notifications via `tauri-plugin-notification`. The first successful poll
//! only seeds the seen set, so notifications that were already waiting when
//! the app started do not flood the desktop.
//!
//! Identity: the poller uses the keychain session token — the same one
//! native sign-in stores and session restore uses. Sessions that live only
//! in the webview cookie store (the "continue without signing in" path and
//! OIDC hand-offs) cannot be read by the shell, so those users get in-app
//! and Web Push notifications but not OS ones; that is a documented limit,
//! not a silent gap (see docs/notifications.md).
//!
//! Click behaviour: an OS notification click reopens/activates the app
//! (macOS `RunEvent::Reopen`); when a notification with a conversation
//! arrived most recently, the handler navigates the main window to the
//! hub's `?c=<conversationId>` deep link, which the SPA turns into a
//! conversation selection. The plugin's own click callback is not used:
//! keeping the pending conversation in shell state makes the behaviour the
//! same whether the click lands on the notification or the dock icon.

use std::collections::HashSet;
use std::sync::Mutex;
use std::time::Duration;

use tauri::{AppHandle, Manager};
use tauri_plugin_notification::NotificationExt;
use url::Url;

use crate::config;
use crate::session;

const POLL_INTERVAL_SECONDS: u64 = 30;
const NOTIFICATION_LIMIT: u32 = 30;

/// The conversation the next app activation should open, if any.
static PENDING_CONVERSATION: Mutex<Option<String>> = Mutex::new(None);

fn set_pending_conversation(conversation_id: Option<String>) {
    if let Ok(mut pending) = PENDING_CONVERSATION.lock() {
        *pending = conversation_id;
    }
}

fn take_pending_conversation() -> Option<String> {
    PENDING_CONVERSATION
        .lock()
        .ok()
        .and_then(|mut pending| pending.take())
}

/// Spawn the polling loop for the app's lifetime (hub configured only).
pub fn spawn_notification_poller(app: AppHandle) {
    tauri::async_runtime::spawn(async move {
        let mut seen: Option<HashSet<String>> = None;
        loop {
            poll_once(&app, &mut seen).await;
            tokio::time::sleep(Duration::from_secs(POLL_INTERVAL_SECONDS)).await;
        }
    });
}

async fn poll_once(app: &AppHandle, seen: &mut Option<HashSet<String>>) {
    let Some(hub) = config::resolve_hub_url(app) else {
        return;
    };
    // Native sign-in only: no keychain token means the shell has no session
    // of its own to poll with (see the module docs).
    let Some(token) = session::stored_session_token(&hub) else {
        return;
    };
    let Ok(client) = session::hub_client() else {
        return;
    };
    let Ok(url) = hub.join(&format!("/api/notifications?unread=1&limit={NOTIFICATION_LIMIT}"))
    else {
        return;
    };
    let response = client
        .get(url)
        .header("cookie", format!("{}={token}", session::SESSION_COOKIE_NAME))
        .send()
        .await;
    let Ok(response) = response else {
        return; // hub unreachable — try again next tick
    };
    if !response.status().is_success() {
        return; // 401 (session revoked) or a hub error — stay quiet
    }
    let Ok(body) = response.json::<serde_json::Value>().await else {
        return;
    };
    let Some(entries) = body.get("notifications").and_then(|value| value.as_array()) else {
        return;
    };

    let seen_set = match seen {
        Some(set) => set,
        None => {
            // First successful poll: everything already unread is history,
            // not news. Seed and report nothing.
            *seen = Some(
                entries
                    .iter()
                    .filter_map(|entry| entry.get("id").and_then(|id| id.as_str()))
                    .map(str::to_string)
                    .collect(),
            );
            return;
        }
    };

    // Entries arrive newest-first; walk oldest-first so the pending
    // conversation ends up being the newest one's.
    for entry in entries.iter().rev() {
        let Some(id) = entry.get("id").and_then(|value| value.as_str()) else {
            continue;
        };
        if !seen_set.insert(id.to_string()) {
            continue; // already surfaced
        }
        let title = entry
            .get("title")
            .and_then(|value| value.as_str())
            .unwrap_or("Overseeker");
        let body_text = entry
            .get("body")
            .and_then(|value| value.as_str())
            .unwrap_or("");
        let conversation_id = entry
            .get("conversationId")
            .and_then(|value| value.as_str())
            .map(str::to_string);
        if conversation_id.is_some() {
            set_pending_conversation(conversation_id);
        }
        if let Err(err) = app
            .notification()
            .builder()
            .title(title)
            .body(body_text)
            .show()
        {
            eprintln!("[overseeker-desktop] cannot show OS notification: {err}");
        }
    }
}

/// Handle app-level run events for notification click-through.
pub fn handle_run_event(app: &AppHandle, event: &tauri::RunEvent) {
    let _ = (app, event);
    #[cfg(target_os = "macos")]
    if matches!(event, tauri::RunEvent::Reopen { .. }) {
        focus_main_window(app, true);
    }
}

/// Open a conversation in the main window right now (the desktop
/// quick-entry window's submit hand-off): the same pending-conversation
/// path a notification click takes on the next activation, applied
/// immediately.
pub(crate) fn open_conversation(app: &AppHandle, conversation_id: &str) {
    set_pending_conversation(Some(conversation_id.to_string()));
    focus_main_window(app, true);
}

/// Show and focus the main window, navigating to the pending notification's
/// conversation first when one is waiting.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn focus_main_window(app: &AppHandle, open_pending: bool) {
    let Some(window) = app.get_webview_window("main") else {
        return;
    };
    if open_pending {
        if let Some(conversation_id) = take_pending_conversation() {
            if let Some(hub) = config::resolve_hub_url(app) {
                if let Ok(url) = deep_link(&hub, &conversation_id) {
                    let _ = window.navigate(url);
                }
            }
        }
    }
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
}

/// `hub` + `?c=<conversationId>` — the SPA's deep-link parameter. The id is
/// appended through the query builder so it is percent-encoded by
/// construction, whatever shape future ids (or a crafted notification) take.
fn deep_link(hub: &Url, conversation_id: &str) -> Result<Url, url::ParseError> {
    let mut url = hub.clone();
    url.query_pairs_mut().append_pair("c", conversation_id);
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::deep_link;
    use url::Url;

    #[test]
    fn deep_link_adds_conversation_query() {
        let hub = Url::parse("http://localhost:8787/").expect("hub url");
        let url = deep_link(&hub, "conv-123").expect("deep link");
        assert_eq!(url.as_str(), "http://localhost:8787/?c=conv-123");
    }

    #[test]
    fn deep_link_encodes_conversation_id() {
        let hub = Url::parse("http://localhost:8787/").expect("hub url");
        let url = deep_link(&hub, "a&admin=1 b").expect("deep link");
        assert_eq!(url.as_str(), "http://localhost:8787/?c=a%26admin%3D1+b");
        let pairs: Vec<(String, String)> = url.query_pairs().into_owned().collect();
        assert_eq!(pairs, vec![("c".to_string(), "a&admin=1 b".to_string())]);
    }

    #[test]
    fn deep_link_keeps_hub_path() {
        let hub = Url::parse("https://example.com/overseeker").expect("hub url");
        let url = deep_link(&hub, "conv-9").expect("deep link");
        assert_eq!(url.as_str(), "https://example.com/overseeker?c=conv-9");
    }
}
