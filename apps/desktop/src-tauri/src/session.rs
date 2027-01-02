//! Hub session handling for the desktop shell.
//!
//! Design (see `docs/desktop-shell.md`):
//!
//! - The hub authenticates with the HttpOnly `wb_session` cookie
//!   (`apps/server/src/tenancy.ts`). JavaScript in the webview can never read
//!   it, so the shell obtains the token itself: it POSTs the user's
//!   credentials to the hub's existing `/api/auth/login` from Rust and reads
//!   the `Set-Cookie` response header.
//! - The token is stored in the OS keychain via the `keyring` crate
//!   (macOS Keychain Services, Windows Credential Manager, Linux Secret
//!   Service) under service `dev.morehelm.desktop`, account = hub origin.
//!   It is never written to a plaintext file or a log.
//! - The token is presented to the webview with Tauri's `set_cookie`, which
//!   on macOS writes into the WKWebView cookie store (blocking until WebKit
//!   confirms). The SPA then sees a normal authenticated session; no hub
//!   endpoint or SPA change was needed.
//! - The webview's own cookie store also persists the cookie across restarts,
//!   so the keychain token is the restore path when that store is cleared or
//!   the cookie expires (30-day hub TTL).
//! - OIDC/SSO users log in through the hub page inside the webview instead:
//!   the shell cannot perform that flow from Rust, and their session lives
//!   only in the webview cookie store (also persistent across restarts).

use cookie::{Cookie, SameSite};
use reqwest::StatusCode;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use url::{Host, Url};

use crate::config::{load_config, normalize_hub_url, resolve_hub_url, save_config};
pub(crate) use crate::hub_url::hub_client;
use crate::updater::updater_configured;

/// Name of the hub session cookie (`apps/server/src/auth.ts`).
pub const SESSION_COOKIE_NAME: &str = "wb_session";
/// Mirror of the hub's `SESSION_TTL_SECONDS` (30 days).
pub const SESSION_TTL_SECONDS: i64 = 30 * 24 * 60 * 60;
/// Keychain service for the stored session token.
pub const KEYCHAIN_SERVICE: &str = "dev.morehelm.desktop";

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionUserInfo {
    pub id: String,
    pub email: String,
    pub name: String,
    #[serde(default)]
    pub org_name: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DesktopStatus {
    pub hub_url: Option<String>,
    pub has_session: bool,
    pub session_user: Option<SessionUserInfo>,
    pub updater_configured: bool,
    /// First launch may offer to install a hub here.
    pub local_setup_supported: bool,
}

fn hub_origin(hub: &Url) -> String {
    let mut origin = format!("{}://{}", hub.scheme(), hub.host_str().unwrap_or(""));
    if let Some(port) = hub.port() {
        origin.push_str(&format!(":{port}"));
    }
    origin
}

fn keychain_entry(hub: &Url) -> Result<keyring::Entry, String> {
    keyring::Entry::new(KEYCHAIN_SERVICE, &hub_origin(hub))
        .map_err(|e| format!("keychain unavailable: {e}"))
}

/// The keychain-stored session token for the hub, unvalidated. `None` when
/// the user never signed in natively — the setup and OIDC flows keep their
/// session only in the webview cookie store, which the shell cannot read.
/// The notification poller treats a hub 401 as "signed out" itself, so no
/// validation round-trip happens here.
pub fn stored_session_token(hub: &Url) -> Option<String> {
    keychain_entry(hub).ok()?.get_password().ok()
}

fn main_window(app: &AppHandle) -> Result<WebviewWindow, String> {
    app.get_webview_window("main")
        .ok_or_else(|| "main window is not open".to_string())
}

fn parse_session_user(body: &serde_json::Value) -> Option<SessionUserInfo> {
    let user = body.get("user")?;
    Some(SessionUserInfo {
        id: user.get("id")?.as_str()?.to_string(),
        email: user.get("email")?.as_str()?.to_string(),
        name: user.get("name")?.as_str().unwrap_or("").to_string(),
        org_name: body
            .get("org")
            .and_then(|org| org.get("name"))
            .and_then(|name| name.as_str())
            .map(str::to_string),
    })
}

fn extract_session_token(response: &reqwest::Response) -> Option<String> {
    let prefix = format!("{SESSION_COOKIE_NAME}=");
    for value in response.headers().get_all("set-cookie").iter() {
        let text = value.to_str().ok()?;
        for part in text.split(';') {
            let part = part.trim();
            if let Some(token) = part.strip_prefix(&prefix) {
                if !token.is_empty() {
                    return Some(token.to_string());
                }
            }
        }
    }
    None
}

/// POST the hub's existing login endpoint and return the session token plus
/// the session user. The token comes from the `Set-Cookie` header only — the
/// login response body never contains it.
async fn hub_login(
    hub: &Url,
    email: &str,
    password: &str,
    totp_code: Option<&str>,
) -> Result<(String, SessionUserInfo), String> {
    let client = hub_client()?;
    let url = hub
        .join("api/auth/login")
        .map_err(|e| format!("bad hub URL: {e}"))?;
    let mut payload = serde_json::json!({ "email": email, "password": password });
    if let Some(code) = totp_code.map(str::trim).filter(|c| !c.is_empty()) {
        payload["totpCode"] = serde_json::Value::String(code.to_string());
    }
    let response = client
        .post(url)
        .json(&payload)
        .send()
        .await
        .map_err(|e| format!("cannot reach hub at {hub}: {e}"))?;
    let status = response.status();
    if status == StatusCode::UNAUTHORIZED {
        let body = response.json::<serde_json::Value>().await.ok();
        if body
            .as_ref()
            .and_then(|v| v.get("totpRequired"))
            .and_then(|v| v.as_bool())
            == Some(true)
        {
            return Err("TOTP_REQUIRED: two-factor authentication code required".to_string());
        }
        if let Some(msg) = body
            .as_ref()
            .and_then(|v| v.get("error"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            return Err(msg.to_string());
        }
        return Err("invalid email or password".to_string());
    }
    if status == StatusCode::FORBIDDEN {
        let body = response.json::<serde_json::Value>().await.ok();
        if let Some(msg) = body
            .as_ref()
            .and_then(|v| v.get("error"))
            .and_then(|v| v.as_str())
            .filter(|s| !s.is_empty())
        {
            return Err(msg.to_string());
        }
        return Err("sign-in forbidden by workspace policy".to_string());
    }
    if status == StatusCode::TOO_MANY_REQUESTS {
        return Err("too many login attempts — wait a few minutes and try again".to_string());
    }
    if !status.is_success() {
        return Err(format!("hub login failed (HTTP {})", status.as_u16()));
    }
    let token = extract_session_token(&response)
        .ok_or_else(|| "hub login succeeded but returned no session cookie".to_string())?;
    let body: serde_json::Value = response
        .json()
        .await
        .map_err(|e| format!("cannot read hub login response: {e}"))?;
    let user = parse_session_user(&body)
        .ok_or_else(|| "cannot read user from hub login response".to_string())?;
    Ok((token, user))
}

/// GET the hub's existing `/api/auth/me` with the token.
/// `Ok(None)` = the hub positively rejected the token (expired/revoked).
/// `Err` = the hub could not be reached at all.
async fn hub_me(hub: &Url, token: &str) -> Result<Option<SessionUserInfo>, String> {
    let client = hub_client()?;
    let url = hub
        .join("api/auth/me")
        .map_err(|e| format!("bad hub URL: {e}"))?;
    let response = client
        .get(url)
        .header("cookie", format!("{SESSION_COOKIE_NAME}={token}"))
        .send()
        .await
        .map_err(|e| format!("cannot reach hub at {hub}: {e}"))?;
    if response.status() == StatusCode::UNAUTHORIZED {
        return Ok(None);
    }
    if !response.status().is_success() {
        return Err(format!(
            "hub session check failed (HTTP {})",
            response.status().as_u16()
        ));
    }
    let body: serde_json::Value = response
        .json()
        .await
        .map_err(|e| format!("cannot read hub response: {e}"))?;
    Ok(parse_session_user(&body))
}

/// Best-effort server-side logout. Never fails the local sign-out.
async fn hub_logout(hub: &Url, token: &str) {
    if let Ok(client) = hub_client() {
        if let Ok(url) = hub.join("api/auth/logout") {
            let _ = client
                .post(url)
                .header("cookie", format!("{SESSION_COOKIE_NAME}={token}"))
                .send()
                .await;
        }
    }
}

/// Build the `wb_session` cookie for the webview, mirroring the hub's own
/// `Set-Cookie` attributes (HttpOnly, SameSite=Lax, 30-day Max-Age, Secure
/// only over https). Domain is set for both DNS names and IPv4/IPv6 literals
/// so Tauri/WKWebView cookie writes and deletions match IP-hosted hubs (NEW-16).
fn session_cookie(hub: &Url, token: String) -> Cookie<'static> {
    let mut builder = Cookie::build(Cookie::new(SESSION_COOKIE_NAME, token))
        .path("/")
        .http_only(true)
        .same_site(SameSite::Lax)
        .max_age(cookie::time::Duration::seconds(SESSION_TTL_SECONDS));
    if hub.scheme() == "https" {
        builder = builder.secure(true);
    }
    match hub.host() {
        Some(Host::Domain(domain)) => {
            builder = builder.domain(domain.to_owned());
        }
        Some(Host::Ipv4(ip)) => {
            builder = builder.domain(ip.to_string());
        }
        Some(Host::Ipv6(ip)) => {
            builder = builder.domain(ip.to_string());
        }
        None => {}
    }
    builder.build()
}

/// Resize and retitle the main window from setup dimensions to full workspace
/// dimensions once the user navigates into the hub (NEW-36), restoring any
/// persisted window geometry when present.
fn configure_hub_window(window: &WebviewWindow) {
    let _ = window.set_title("MoreHelm");
    let _ = window.set_min_size(Some(tauri::LogicalSize::new(900.0, 600.0)));
    if let Some(geom) = crate::config::load_main_window_geometry(window.app_handle()) {
        let _ = window.set_size(tauri::LogicalSize::new(
            f64::from(geom.width),
            f64::from(geom.height),
        ));
        crate::config::apply_saved_window_position(window, geom);
    } else {
        let _ = window.set_size(tauri::LogicalSize::new(
            f64::from(crate::config::DEFAULT_MAIN_WINDOW_WIDTH),
            f64::from(crate::config::DEFAULT_MAIN_WINDOW_HEIGHT),
        ));
    }
}

/// Write the session token into the webview's cookie store. On macOS this
/// blocks until WKWebView confirms, so a navigation right after it sees the
/// cookie.
pub fn inject_session_cookie(
    window: &WebviewWindow,
    hub: &Url,
    token: &str,
) -> Result<(), String> {
    window
        .set_cookie(session_cookie(hub, token.to_string()))
        .map_err(|e| format!("cannot set session cookie in webview: {e}"))
}

pub fn clear_session_cookie(window: &WebviewWindow, hub: &Url) -> Result<(), String> {
    window
        .delete_cookie(session_cookie(hub, String::new()))
        .map_err(|e| format!("cannot clear session cookie in webview: {e}"))
}

/// The stored token if it is still valid on the hub. A token the hub rejects
/// is deleted from the keychain; a token that cannot be checked because the
/// hub is unreachable is returned anyway — the webview will sort it out when
/// the hub comes back.
async fn read_valid_token(hub: &Url) -> Option<String> {
    let entry = keychain_entry(hub).ok()?;
    let token = entry.get_password().ok()?;
    match hub_me(hub, &token).await {
        Ok(Some(_)) => Some(token),
        Ok(None) => {
            let _ = entry.delete_credential();
            None
        }
        Err(e) => {
            eprintln!("[morehelm-desktop] hub unreachable, keeping saved session: {e}");
            Some(token)
        }
    }
}

/// Restore a saved keychain session into the main window after startup, then
/// reload the hub page so the SPA sees the session on first paint.
pub async fn restore_session(app: AppHandle) {
    let Some(hub) = resolve_hub_url(&app) else {
        return;
    };
    let Ok(window) = main_window(&app) else {
        return;
    };
    let Some(token) = read_valid_token(&hub).await else {
        return;
    };
    if let Err(e) = inject_session_cookie(&window, &hub, &token) {
        eprintln!("[morehelm-desktop] cannot restore session cookie: {e}");
        return;
    }
    if let Err(e) = window.navigate(hub.clone()) {
        eprintln!("[morehelm-desktop] cannot open hub: {e}");
    }
}

/// Sign out everywhere the shell owns a session: hub-side (best effort, for
/// both keychain and webview-only/OIDC sessions), keychain, and the webview
/// cookie store (including `oc_ui_session*` workspace cookies). Then show the
/// hub login page (NEW-16).
pub async fn sign_out(app: &AppHandle) -> Result<(), String> {
    let hub = resolve_hub_url(app).ok_or_else(|| "no hub URL is configured".to_string())?;
    let window = main_window(app)?;
    let mut logged_out_token: Option<String> = None;
    if let Ok(entry) = keychain_entry(&hub) {
        if let Ok(token) = entry.get_password() {
            hub_logout(&hub, &token).await;
            logged_out_token = Some(token);
            let _ = entry.delete_credential();
        }
    }
    if let Ok(cookies) = window.cookies_for_url(hub.clone()) {
        for cookie in cookies {
            let name = cookie.name().to_string();
            let value = cookie.value().to_string();
            if name == SESSION_COOKIE_NAME {
                if !value.is_empty() && logged_out_token.as_deref() != Some(value.as_str()) {
                    hub_logout(&hub, &value).await;
                    logged_out_token = Some(value);
                }
                let _ = window.delete_cookie(cookie);
            } else if name.starts_with("oc_ui_session") {
                let _ = window.delete_cookie(cookie);
            }
        }
    }
    let _ = clear_session_cookie(&window, &hub);
    crate::store_active_runs_count(0);
    crate::deep_link::reset_bridge_state(false);
    window
        .navigate(hub.clone())
        .map_err(|e| format!("cannot open hub: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn get_desktop_status(app: AppHandle) -> Result<DesktopStatus, String> {
    let hub_url = resolve_hub_url(&app);
    let mut has_session = false;
    let mut session_user = None;
    if let Some(hub) = &hub_url {
        if let Ok(entry) = keychain_entry(hub) {
            if let Ok(token) = entry.get_password() {
                has_session = true;
                if let Ok(user) = hub_me(hub, &token).await {
                    session_user = user;
                }
            }
        }
    }
    Ok(DesktopStatus {
        hub_url: hub_url.map(|url| url.to_string()),
        has_session,
        session_user,
        updater_configured: updater_configured(&app),
        local_setup_supported: cfg!(target_os = "macos"),
    })
}

#[tauri::command]
pub async fn set_hub_url(app: AppHandle, url: String) -> Result<String, String> {
    let normalized = normalize_hub_url(&url)?;
    // A different hub means a different session: drop any stored token for
    // the old hub so it can never be presented to the new one.
    if let Some(old) = resolve_hub_url(&app) {
        if old != normalized {
            if let Ok(entry) = keychain_entry(&old) {
                let _ = entry.delete_credential();
            }
            crate::store_active_runs_count(0);
            crate::deep_link::reset_bridge_state(true);
            crate::updater::reset_pending_update_state(&app);
        }
    }
    let mut cfg = load_config(&app);
    cfg.hub_url = Some(normalized.to_string());
    save_config(&app, &cfg)?;
    if let Err(e) = crate::local_agent::grant_hub_local_agent_capability(&app, &normalized) {
        eprintln!("[morehelm-desktop] {e}");
    }
    Ok(normalized.to_string())
}

#[tauri::command]
pub async fn desktop_login(
    app: AppHandle,
    email: String,
    password: String,
    totp_code: Option<String>,
) -> Result<SessionUserInfo, String> {
    let hub = resolve_hub_url(&app).ok_or_else(|| "no hub URL is configured".to_string())?;
    let (token, user) = hub_login(&hub, email.trim(), &password, totp_code.as_deref()).await?;
    let entry = keychain_entry(&hub)?;
    entry
        .set_password(&token)
        .map_err(|e| format!("cannot store session in keychain: {e}"))?;
    if let Err(e) = crate::local_agent::grant_hub_local_agent_capability(&app, &hub) {
        eprintln!("[morehelm-desktop] {e}");
    }
    let window = main_window(&app)?;
    inject_session_cookie(&window, &hub, &token)?;
    configure_hub_window(&window);
    window
        .navigate(hub.clone())
        .map_err(|e| format!("cannot open hub: {e}"))?;
    Ok(user)
}

#[tauri::command]
pub async fn desktop_logout(app: AppHandle) -> Result<(), String> {
    sign_out(&app).await
}

#[tauri::command]
pub async fn continue_without_sign_in(app: AppHandle) -> Result<(), String> {
    let hub = resolve_hub_url(&app).ok_or_else(|| "no hub URL is configured".to_string())?;
    if let Err(e) = crate::local_agent::grant_hub_local_agent_capability(&app, &hub) {
        eprintln!("[morehelm-desktop] {e}");
    }
    let window = main_window(&app)?;
    configure_hub_window(&window);
    window
        .navigate(hub.clone())
        .map_err(|e| format!("cannot open hub: {e}"))?;
    Ok(())
}

/// Strictly validate a conversation ID for pop-out window routing:
/// 1..=128 ASCII alphanumeric or hyphen characters, starting with alphanumeric.
/// Rejects path traversal, slashes, query/fragment injection, percent-encoding,
/// whitespace, and control characters.
pub fn is_valid_popout_conversation_id(conversation_id: &str) -> bool {
    let bytes = conversation_id.as_bytes();
    if bytes.is_empty() || bytes.len() > 128 {
        return false;
    }
    if !bytes[0].is_ascii_alphanumeric() {
        return false;
    }
    bytes
        .iter()
        .all(|b| b.is_ascii_alphanumeric() || *b == b'-')
}

/// Build the deterministic window label (`popout-<id>`) for a validated conversation ID.
pub fn popout_window_label(conversation_id: &str) -> Result<String, String> {
    if !is_valid_popout_conversation_id(conversation_id) {
        return Err("invalid conversation id".to_string());
    }
    Ok(format!("popout-{conversation_id}"))
}

/// Build `<resolved_hub_origin>/?c=<id>&popout=1` for a validated conversation ID,
/// stripping any path, query, or fragment from `hub`.
pub fn build_popout_url(hub: &Url, conversation_id: &str) -> Result<Url, String> {
    if !is_valid_popout_conversation_id(conversation_id) {
        return Err("invalid conversation id".to_string());
    }
    let mut url = hub.clone();
    url.set_path("/");
    url.set_fragment(None);
    url.query_pairs_mut()
        .clear()
        .append_pair("c", conversation_id)
        .append_pair("popout", "1");
    Ok(url)
}

/// Pop-out and workspace windows disable OS WebView background throttling so
/// streaming runs, timers, and SSE updates do not stall when backgrounded.
pub fn popout_background_throttling_policy() -> tauri::utils::config::BackgroundThrottlingPolicy {
    tauri::utils::config::BackgroundThrottlingPolicy::Disabled
}

#[tauri::command]
pub async fn open_popout_window(
    app: AppHandle,
    window: WebviewWindow,
    conversation_id: String,
) -> Result<(), String> {
    crate::local_agent::assert_authorized_caller(&app, &window)?;
    let label = popout_window_label(&conversation_id)?;
    let hub = resolve_hub_url(&app).ok_or_else(|| "no hub URL is configured".to_string())?;
    let url = build_popout_url(&hub, &conversation_id)?;

    if let Some(existing) = app.get_webview_window(&label) {
        let _ = existing.unminimize();
        let _ = existing.show();
        let _ = existing.set_focus();
        return Ok(());
    }

    let popout = WebviewWindowBuilder::new(&app, &label, WebviewUrl::External(url))
        .title("MoreHelm")
        .inner_size(1280.0, 800.0)
        .min_inner_size(900.0, 600.0)
        .background_throttling(popout_background_throttling_policy())
        .focused(true)
        .visible(true)
        .build()
        .map_err(|e| format!("cannot open pop-out window: {e}"))?;
    configure_hub_window(&popout);
    if let Some(token) = stored_session_token(&hub) {
        let _ = inject_session_cookie(&popout, &hub, &token);
    }
    let _ = popout.show();
    let _ = popout.set_focus();
    Ok(())
}

/// Local bundled asset URL for `setup.html` so the desktop shell can return
/// from a remote hub origin to the hub-picker screen on any OS.
pub fn setup_page_url() -> Url {
    #[cfg(target_os = "windows")]
    let raw = "http://tauri.localhost/setup.html";
    #[cfg(not(target_os = "windows"))]
    let raw = "tauri://localhost/setup.html";
    Url::parse(raw).expect("static setup.html URL must parse")
}

/// Navigate the main desktop window back to the local setup screen so the
/// user can switch to a different hub URL (e.g. from Tailscale to Cloudflare Tunnel).
pub fn open_hub_setup_window(app: &AppHandle) -> Result<(), String> {
    let window = main_window(app)?;
    crate::deep_link::reset_bridge_state(false);
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    window
        .navigate(setup_page_url())
        .map_err(|e| format!("cannot open hub setup page: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn open_hub_setup(app: AppHandle, window: WebviewWindow) -> Result<(), String> {
    crate::local_agent::assert_authorized_caller(&app, &window)?;
    open_hub_setup_window(&app)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Throwaway-hub login test. Needs a running hub with a user; the
    /// credentials come from the environment so no secret lands in the repo.
    /// Skipped unless MOREHELM_TEST_HUB_URL + MOREHELM_TEST_EMAIL +
    /// MOREHELM_TEST_PASSWORD are all set.
    fn test_hub() -> Option<(Url, String, String)> {
        let hub = std::env::var("MOREHELM_TEST_HUB_URL").ok()?;
        let email = std::env::var("MOREHELM_TEST_EMAIL").ok()?;
        let password = std::env::var("MOREHELM_TEST_PASSWORD").ok()?;
        Some((Url::parse(&hub).ok()?, email, password))
    }

    #[test]
    fn setup_page_url_is_authorized_local_setup_asset() {
        let url = setup_page_url();
        assert_eq!(url.path(), "/setup.html");
        assert!(crate::local_agent::is_authorized_origin(&url, None));
    }

    #[test]
    fn normalize_hub_url_accepts_origins_and_rejects_junk() {
        assert_eq!(
            normalize_hub_url("https://hub.tailnet.ts.net:8787/some/path?x=1")
                .unwrap()
                .as_str(),
            "https://hub.tailnet.ts.net:8787/"
        );
        assert_eq!(
            normalize_hub_url("  http://127.0.0.1:18901/  ").unwrap().as_str(),
            "http://127.0.0.1:18901/"
        );
        assert!(normalize_hub_url("").is_err());
        assert!(normalize_hub_url("not a url").is_err());
        assert!(normalize_hub_url("ftp://example.com").is_err());
        assert!(normalize_hub_url("https://user:pass@example.com").is_err());
    }

    #[test]
    fn extract_session_token_reads_set_cookie() {
        let response = http::Response::builder()
            .header(
                "set-cookie",
                "wb_session=abc123def; Path=/; HttpOnly; SameSite=Lax; Max-Age=2592000",
            )
            .body("")
            .unwrap();
        let response = reqwest::Response::from(response);
        assert_eq!(extract_session_token(&response).as_deref(), Some("abc123def"));
    }

    #[test]
    fn session_cookie_sets_domain_for_dns_and_ip_hosts() {
        let dns = Url::parse("https://hub.example.com/").unwrap();
        assert_eq!(session_cookie(&dns, "t".into()).domain(), Some("hub.example.com"));
        let ipv4 = Url::parse("http://127.0.0.1:8787/").unwrap();
        assert_eq!(session_cookie(&ipv4, "t".into()).domain(), Some("127.0.0.1"));
        let ipv6 = Url::parse("http://[::1]:8787/").unwrap();
        assert_eq!(session_cookie(&ipv6, "t".into()).domain(), Some("::1"));
    }

    #[test]
    fn desktop_status_serializes_camel_case() {
        let status = DesktopStatus {
            hub_url: Some("https://hub.example.com/".to_string()),
            has_session: true,
            session_user: None,
            updater_configured: false,
            local_setup_supported: false,
        };
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(json["hubUrl"], "https://hub.example.com/");
        assert_eq!(json["hasSession"], true);
        assert!(json["sessionUser"].is_null());
        assert_eq!(json["updaterConfigured"], false);
    }

    #[test]
    fn popout_conversation_id_and_url_validation_is_strict() {
        let hub = Url::parse("https://hub.example.com/ignored/path?foo=bar#frag").unwrap();
        assert!(is_valid_popout_conversation_id("550e8400-e29b-41d4-a716-446655440000"));
        assert!(is_valid_popout_conversation_id("conv-42"));
        assert_eq!(
            popout_window_label("conv-42").unwrap(),
            "popout-conv-42"
        );
        assert_eq!(
            build_popout_url(&hub, "550e8400-e29b-41d4-a716-446655440000")
                .unwrap()
                .as_str(),
            "https://hub.example.com/?c=550e8400-e29b-41d4-a716-446655440000&popout=1"
        );

        let local_hub = Url::parse("http://127.0.0.1:8787/").unwrap();
        assert_eq!(
            build_popout_url(&local_hub, "conv-1").unwrap().as_str(),
            "http://127.0.0.1:8787/?c=conv-1&popout=1"
        );

        for invalid in [
            "",
            " ",
            "-leading",
            "../secret",
            "a/b",
            "a\\b",
            "a?b=1",
            "a&popout=0",
            "a#frag",
            "a%2fb",
            "a b",
            "a_b",
            &"a".repeat(129),
        ] {
            assert!(
                !is_valid_popout_conversation_id(invalid),
                "expected invalid conversation id {invalid:?}"
            );
            assert!(popout_window_label(invalid).is_err());
            assert!(build_popout_url(&hub, invalid).is_err());
        }
    }

    #[test]
    fn popout_windows_disable_background_throttling() {
        assert_eq!(
            popout_background_throttling_policy(),
            tauri::utils::config::BackgroundThrottlingPolicy::Disabled
        );
    }

    #[tokio::test]
    async fn hub_login_and_me_round_trip() {
        let Some((hub, email, password)) = test_hub() else {
            return;
        };
        let (token, user) = hub_login(&hub, &email, &password, None)
            .await
            .expect("login against the throwaway hub");
        assert!(!token.is_empty());
        assert_eq!(user.email, email);
        assert_eq!(hub_me(&hub, &token).await.expect("me").unwrap().email, email);
        // A bogus token is rejected, not an error.
        assert!(hub_me(&hub, "definitely-not-a-session").await.unwrap().is_none());
        hub_logout(&hub, &token).await;
        assert!(hub_me(&hub, &token).await.unwrap().is_none());
    }

    #[test]
    fn keychain_round_trip() {
        let Some((hub, _, _)) = test_hub() else {
            return;
        };
        // A throwaway account so the test can never clobber a real session.
        let account = format!(
            "{}/test-{}",
            hub_origin(&hub),
            std::process::id()
        );
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, &account)
            .expect("keychain entry");
        entry.set_password("test-token-123").expect("keychain write");
        assert_eq!(entry.get_password().expect("keychain read"), "test-token-123");
        entry.delete_credential().expect("keychain delete");
        assert!(entry.get_password().is_err());
    }

    /// One-off helper for the end-to-end restore test (see
    /// `docs/desktop-shell.md`): stores `MOREHELM_TEST_SEED_TOKEN` as the
    /// real session for the hub, exactly as `desktop_login` would, so the
    /// GUI app can restore it on launch. Not an assertion test.
    #[test]
    fn seed_keychain_for_restore_test() {
        let Ok(token) = std::env::var("MOREHELM_TEST_SEED_TOKEN") else {
            return;
        };
        let Some((hub, _, _)) = test_hub() else {
            return;
        };
        let entry = keyring::Entry::new(KEYCHAIN_SERVICE, &hub_origin(&hub))
            .expect("keychain entry");
        entry.set_password(&token).expect("keychain write");
    }

    /// Cleanup for the helper above: removes the seeded real session.
    #[test]
    fn delete_keychain_for_restore_test() {
        let Some((hub, _, _)) = test_hub() else {
            return;
        };
        if let Ok(entry) = keyring::Entry::new(KEYCHAIN_SERVICE, &hub_origin(&hub)) {
            let _ = entry.delete_credential();
        }
    }

    /// Read-only check for the restore test: reports only the length of the
    /// stored real session token (never the value) so a failure can be
    /// attributed to a missing entry vs a rejected one.
    #[test]
    fn read_keychain_for_restore_test() {
        let Some((hub, _, _)) = test_hub() else {
            return;
        };
        match keyring::Entry::new(KEYCHAIN_SERVICE, &hub_origin(&hub)) {
            Ok(entry) => match entry.get_password() {
                Ok(token) => eprintln!("restore-test: stored token length = {}", token.len()),
                Err(e) => eprintln!("restore-test: no stored token ({e})"),
            },
            Err(e) => eprintln!("restore-test: keychain unavailable ({e})"),
        }
    }
}
