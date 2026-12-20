//! Built-in updater hooks (`tauri-plugin-updater`).
//!
//! The feed is served by the hub the shell is already signed into —
//! `{hub}/updates/latest.json` (see `apps/server/src/routes/updates.ts` and
//! `docs/desktop-shell.md`). The endpoint is built at runtime from the
//! configured hub URL, so the same build updates from a local hub, a Docker
//! hub, or a Tailscale hub without a rebuild. The static endpoint in
//! `tauri.conf.json` is only the fallback for the pre-setup state (no hub
//! configured yet), pointing at the default local hub.
//!
//! Trust: every artifact is minisign-signed at build time and verified by
//! the plugin against the public key in `tauri.conf.json` before install —
//! that signature, not the transport, is the trust anchor, which is why the
//! feed may be served over plain HTTP from a local hub
//! (`dangerousInsecureTransportProtocol` in the config) and why
//! `requireSignedVersion` is on: the signature's trusted comment must carry
//! the version the feed announces, so a tampered feed cannot pair an
//! inflated version with an older signed artifact and force a downgrade.

use serde::Serialize;
use tauri::AppHandle;
use tauri_plugin_dialog::{DialogExt, MessageDialogButtons};
use tauri_plugin_updater::{Updater, UpdaterExt};
use url::Url;

use crate::config::{self, DEV_HUB_URL};

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
pub enum UpdateStatus {
    UpToDate { version: String },
    Available { version: String, notes: Option<String> },
    NotConfigured,
}

/// The update-feed URL for a hub origin: `<hub>/updates/latest.json`.
pub fn feed_url_for_hub(hub: &Url) -> Url {
    let mut url = hub.clone();
    url.set_path("/updates/latest.json");
    url.set_query(None);
    url.set_fragment(None);
    url
}

/// The feed endpoint to check, if the updater is usable at all.
///
/// The configured hub wins; before setup (no hub yet) the static endpoint
/// from `tauri.conf.json` is the fallback. In a debug build pointed at the
/// Vite dev server there is no feed — the dev server is not a hub — so the
/// updater reports `NotConfigured` instead of failing on Vite's SPA fallback.
fn feed_endpoint(app: &AppHandle) -> Option<Url> {
    if let Some(hub) = config::resolve_hub_url(app) {
        if cfg!(debug_assertions)
            && Url::parse(DEV_HUB_URL).is_ok_and(|dev| hub == dev)
        {
            return None;
        }
        return Some(feed_url_for_hub(&hub));
    }
    app.config()
        .plugins
        .0
        .get("updater")
        .and_then(|value| value.get("endpoints"))
        .and_then(|value| value.as_array())
        .and_then(|endpoints| endpoints.iter().find_map(|v| v.as_str()))
        .and_then(|url| Url::parse(url).ok())
}

/// True when the updater has a real signing key and a feed endpoint to check.
pub fn updater_configured(app: &AppHandle) -> bool {
    let pubkey_ok = app
        .config()
        .plugins
        .0
        .get("updater")
        .and_then(|value| value.get("pubkey"))
        .and_then(|value| value.as_str())
        .map(|pubkey| !pubkey.is_empty())
        .unwrap_or(false);
    pubkey_ok && feed_endpoint(app).is_some()
}

/// Build the updater for this app: same defaults as `app.updater()`, but
/// pointed at the hub's feed instead of the static config endpoint.
fn build_updater(app: &AppHandle) -> Result<Updater, String> {
    let Some(endpoint) = feed_endpoint(app) else {
        return Err("no update feed endpoint".to_string());
    };
    app.updater_builder()
        .endpoints(vec![endpoint])
        .map_err(|e| format!("invalid update feed endpoint: {e}"))?
        .build()
        .map_err(|e| format!("updater unavailable: {e}"))
}

/// Check for an update. Returns `NotConfigured` until a hub is configured;
/// never downloads anything on its own.
#[tauri::command]
pub async fn check_for_updates(app: AppHandle) -> Result<UpdateStatus, String> {
    if !updater_configured(&app) {
        return Ok(UpdateStatus::NotConfigured);
    }
    let updater = build_updater(&app)?;
    match updater.check().await {
        Ok(Some(update)) => Ok(UpdateStatus::Available {
            version: update.version.clone(),
            notes: update.body.clone(),
        }),
        Ok(None) => Ok(UpdateStatus::UpToDate {
            version: app.package_info().version.to_string(),
        }),
        Err(e) => Err(format!("update check failed: {e}")),
    }
}

/// Menu entry point (the menu bar's *Check for Updates…* and the tray
/// menu's): check, then tell the user what happened with a native
/// dialog. An available update is installed only after an explicit
/// OK in the confirmation dialog.
pub async fn check_for_updates_interactive(app: AppHandle) {
    match check_for_updates(app.clone()).await {
        Ok(UpdateStatus::NotConfigured) => {
            app.dialog()
                .message(
                    "Automatic updates are not set up yet: this hub has no update feed. \
                     Ask the person who manages the hub to publish a release — \
                     see docs/desktop-shell.md.",
                )
                .title("Overseeker — Updates")
                .show(|_| {});
        }
        Ok(UpdateStatus::UpToDate { version }) => {
            app.dialog()
                .message(format!("Overseeker {version} is up to date."))
                .title("Overseeker — Updates")
                .show(|_| {});
        }
        Ok(UpdateStatus::Available { version, notes }) => {
            let mut message = format!("Overseeker {version} is available.");
            if let Some(notes) = notes {
                message.push_str(&format!("\n\n{notes}"));
            }
            message.push_str("\n\nDownload and install it now? The app will restart.");
            let handle = app.clone();
            app.dialog()
                .message(message)
                .title("Overseeker — Update available")
                .buttons(MessageDialogButtons::OkCancel)
                .show(move |confirmed| {
                    if confirmed {
                        tauri::async_runtime::spawn(async move {
                            install_update(handle).await;
                        });
                    }
                });
        }
        Err(e) => {
            // The raw error goes to the log; the dialog gets plain words.
            eprintln!("[overseeker-desktop] update check failed: {e}");
            app.dialog()
                .message(plain_check_failure_message(&e))
                .title("Overseeker — Updates")
                .show(|_| {});
        }
    }
}

/// Plain-language explanation of a failed check, for the native dialog —
/// never the raw error (that goes to the log instead). The updater's
/// `ReleaseNotFound` ("Could not fetch a valid release JSON…") is what a
/// hub with nothing published produces: its feed route answers 404 until
/// the operator publishes a release, so that case gets its own wording.
fn plain_check_failure_message(error: &str) -> String {
    if error.contains("Could not fetch a valid release JSON") {
        "Overseeker couldn't check for updates: this hub has not published \
         an update feed yet. Once the person who manages the hub publishes \
         a release, checking here will find it."
            .to_string()
    } else {
        "Overseeker couldn't check for updates. The hub may be unreachable, \
         or the connection failed — try again later."
            .to_string()
    }
}

/// Download, verify (signature against the configured pubkey) and install an
/// available update, then restart into it. Only called after the user
/// confirms in the dialog above.
async fn install_update(app: AppHandle) {
    if !updater_configured(&app) {
        return;
    }
    let Ok(updater) = build_updater(&app) else {
        return;
    };
    let Ok(Some(update)) = updater.check().await else {
        return;
    };
    match update.download_and_install(|_, _| {}, || {}).await {
        Ok(()) => app.restart(),
        Err(e) => {
            eprintln!("[overseeker-desktop] update install failed: {e}");
            app.dialog()
                .message(format!("Update download failed: {e}"))
                .title("Overseeker — Updates")
                .show(|_| {});
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn feed_url_keeps_origin_and_replaces_path() {
        let hub = Url::parse("https://host.example.ts.net:8787/some/path?x=1#frag").unwrap();
        assert_eq!(
            feed_url_for_hub(&hub).as_str(),
            "https://host.example.ts.net:8787/updates/latest.json"
        );
    }

    #[test]
    fn check_failure_message_explains_unpublished_feed() {
        let message = plain_check_failure_message(
            "update check failed: Could not fetch a valid release JSON from the remote",
        );
        assert!(
            message.contains("has not published an update feed yet"),
            "{message}"
        );
    }

    #[test]
    fn check_failure_message_never_dumps_the_raw_error() {
        let raw = "update check failed: error sending request for url                    (http://127.0.0.1:8787/updates/latest.json)";
        let message = plain_check_failure_message(raw);
        assert!(!message.contains(raw), "{message}");
        assert!(message.contains("couldn't check for updates"), "{message}");
    }

    #[test]
    fn feed_url_works_for_plain_http_loopback_hubs() {
        let hub = Url::parse("http://127.0.0.1:8787/").unwrap();
        assert_eq!(
            feed_url_for_hub(&hub).as_str(),
            "http://127.0.0.1:8787/updates/latest.json"
        );
    }
}
