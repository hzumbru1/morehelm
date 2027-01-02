//! Browser sign-in (#162). The app keeps a random verifier in memory, opens the
//! system browser with its SHA-256, and receives a one-time code back through
//! `morehelm://auth?code=...`. The code is useless without the verifier.

use std::sync::Mutex;

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Manager, WebviewWindow};
use tauri_plugin_opener::OpenerExt;
use url::Url;

use crate::config::resolve_hub_url;
use crate::local_agent::assert_authorized_caller;

static VERIFIER: Mutex<Option<String>> = Mutex::new(None);

const TOKEN_LEN: usize = 43;

fn base64url(bytes: &[u8]) -> String {
    crate::screenshot::encode_base64(bytes)
        .trim_end_matches('=')
        .replace('+', "-")
        .replace('/', "_")
}

fn challenge_for(verifier: &str) -> String {
    base64url(&Sha256::digest(verifier.as_bytes()))
}

/// The code in a `morehelm://auth?code=...` link, and nothing else.
pub fn parse_signin_link(raw: &str) -> Option<String> {
    if raw.len() > 128 {
        return None;
    }
    let url = Url::parse(raw.trim()).ok()?;
    let plain = url.scheme() == "morehelm"
        && url.host_str() == Some("auth")
        && matches!(url.path(), "" | "/")
        && url.username().is_empty()
        && url.password().is_none()
        && url.port().is_none()
        && url.fragment().is_none();
    let mut pairs = url.query_pairs();
    let (key, code) = pairs.next()?;
    let valid = plain
        && pairs.next().is_none()
        && key == "code"
        && code.len() == TOKEN_LEN
        && code
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
    valid.then(|| code.into_owned())
}

#[tauri::command]
pub async fn start_browser_signin(
    app: AppHandle,
    window: WebviewWindow,
) -> Result<String, String> {
    assert_authorized_caller(&app, &window)?;
    let mut url = resolve_hub_url(&app).ok_or("no hub is configured")?;
    let mut random = [0u8; 32];
    getrandom::fill(&mut random).map_err(|e| format!("cannot create a sign-in secret: {e}"))?;
    let verifier = base64url(&random);
    let challenge = challenge_for(&verifier);
    url.set_path("/");
    url.set_query(Some(&format!("desktop_signin={challenge}")));
    *VERIFIER.lock().map_err(|_| "sign-in state unavailable")? = Some(verifier);
    app.opener()
        .open_url(url.as_str(), None::<&str>)
        .map_err(|e| format!("cannot open the browser: {e}"))?;
    Ok(challenge)
}

/// Give the code and verifier to the hub page that started the sign-in. A link
/// nobody asked for finds no verifier and is ignored.
pub fn handle_signin_code(app: &AppHandle, code: &str) {
    let (Some(hub), Some(window)) = (resolve_hub_url(app), app.get_webview_window("main")) else {
        return;
    };
    if !window.url().is_ok_and(|current| current.origin() == hub.origin()) {
        return;
    }
    let Some(verifier) = VERIFIER.lock().ok().and_then(|mut slot| slot.take()) else {
        return;
    };
    let detail = serde_json::json!({ "code": code, "verifier": verifier });
    if let Ok(script) =
        crate::deep_link::build_custom_event_script("morehelm:desktop-signin", &detail)
    {
        if let Err(e) = window.eval(&script) {
            eprintln!("[morehelm-desktop] could not finish sign-in: {e}");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn challenge_is_the_url_safe_sha256_of_the_verifier() {
        // The RFC 7636 appendix B example.
        assert_eq!(
            challenge_for("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
            "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM"
        );
    }

    #[test]
    fn only_a_plain_auth_link_carries_a_code() {
        let code = "a".repeat(43);
        assert_eq!(
            parse_signin_link(&format!("morehelm://auth?code={code}")),
            Some(code.clone())
        );
        for bad in [
            format!("morehelm://auth?code={code}&next=x"),
            format!("morehelm://auth?code={code}#x"),
            format!("morehelm://auth/extra?code={code}"),
            format!("morehelm://chat?code={code}"),
            format!("morehelm://user@auth?code={code}"),
            format!("https://auth?code={code}"),
            "morehelm://auth?code=short".to_string(),
            "morehelm://auth".to_string(),
        ] {
            assert_eq!(parse_signin_link(&bad), None, "{bad}");
        }
    }
}
