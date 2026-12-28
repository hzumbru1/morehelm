//! Hub address rules, shared by the desktop binary and the Android library.

use reqwest::Client;
use url::Url;

pub(crate) fn hub_client() -> Result<Client, String> {
    Client::builder()
        .timeout(std::time::Duration::from_secs(15))
        .user_agent(concat!("MoreHelm-Desktop/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("cannot build HTTP client: {e}"))
}

/// Validate and normalize a user-supplied hub URL.
///
/// Accepts only `http://` / `https://` origins, rejects embedded credentials,
/// and drops any path/query/fragment — the shell always opens the hub root.
pub fn normalize_hub_url(raw: &str) -> Result<Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("enter a hub URL".to_string());
    }
    let mut url = Url::parse(trimmed).map_err(|_| format!("not a valid URL: {trimmed}"))?;
    match url.scheme() {
        "http" | "https" => {}
        other => {
            return Err(format!(
                "hub URL must use http:// or https://, not {other}://"
            ))
        }
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("hub URL must not contain credentials".to_string());
    }
    url.set_path("/");
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

pub(crate) async fn hub_answers(hub: &Url) -> Result<(), String> {
    let url = hub.join("health").map_err(|e| format!("bad hub URL: {e}"))?;
    let response = hub_client()?
        .get(url)
        .send()
        .await
        .map_err(|_| format!("No answer from {hub}. Check the address, and that the hub is running."))?;
    let body: serde_json::Value = response.json().await.unwrap_or_default();
    if body["name"] != "morehelm" {
        return Err(format!("Something answered at {hub}, but it is not a MoreHelm hub."));
    }
    Ok(())
}
