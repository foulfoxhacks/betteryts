//! Update check (Phase 5): asks GitHub's releases API for the newest **published**
//! `stream-desktop-v*` release (drafts aren't visible) and reports it when it's newer than this
//! build. Nothing is downloaded or installed; the console shows the version and the release page,
//! where each installer has a `.sha256` file. One HTTPS request to api.github.com, no identifiers.

use serde::Serialize;
use serde_json::Value;
use std::time::Duration;

const RELEASES: &str = "https://api.github.com/repos/foulfoxhacks/betteryts/releases?per_page=30";
const TAG: &str = "stream-desktop-v";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    pub version: String,
    pub url: String,
    pub prerelease: bool,
}

/// `1.2.3` (a `-suffix` is ignored) as a comparable triple.
fn triple(v: &str) -> Option<(u64, u64, u64)> {
    let mut it = v.split(['-', '+']).next()?.split('.').map(|p| p.parse::<u64>().ok());
    Some((it.next()??, it.next()??, it.next()??))
}

/// The newest published release newer than `current`, from the releases API answer.
pub fn newer(current: &str, body: &str) -> Option<Update> {
    let now = triple(current)?;
    let list: Value = serde_json::from_str(body).ok()?;
    list.as_array()?
        .iter()
        .filter(|r| !r.get("draft").and_then(Value::as_bool).unwrap_or(true))
        .filter_map(|r| {
            let version = r.get("tag_name")?.as_str()?.strip_prefix(TAG)?;
            let url = r.get("html_url")?.as_str()?;
            // Only link to this repository's own release pages.
            url.starts_with("https://github.com/foulfoxhacks/betteryts/releases/").then_some(())?;
            Some((
                triple(version)?,
                Update {
                    version: version.chars().take(32).collect(),
                    url: url.to_owned(),
                    prerelease: r.get("prerelease").and_then(Value::as_bool).unwrap_or(false),
                },
            ))
        })
        .filter(|(v, _)| *v > now)
        .max_by_key(|(v, _)| *v)
        .map(|(_, u)| u)
}

pub fn check() -> Result<Option<Update>, String> {
    let agent = ureq::Agent::new_with_config(
        ureq::Agent::config_builder()
            .http_status_as_error(false)
            .max_redirects(0)
            .timeout_global(Some(Duration::from_secs(15)))
            .build(),
    );
    let mut r = agent
        .get(RELEASES)
        .header("User-Agent", "BetterYTS-Stream")
        .header("Accept", "application/vnd.github+json")
        .call()
        .map_err(|e| format!("update check failed: {e}"))?;
    if r.status() != 200 {
        return Err(format!("update check failed: GitHub answered {}", r.status()));
    }
    let body = r.body_mut().with_config().limit(1024 * 1024).read_to_string().map_err(|e| e.to_string())?;
    Ok(newer(env!("CARGO_PKG_VERSION"), &body))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    const LIST: &str = r#"[
        {"tag_name":"stream-desktop-v0.9.0","draft":true,"prerelease":true,"html_url":"https://github.com/foulfoxhacks/betteryts/releases/tag/stream-desktop-v0.9.0"},
        {"tag_name":"stream-desktop-v0.5.1","draft":false,"prerelease":true,"html_url":"https://github.com/foulfoxhacks/betteryts/releases/tag/stream-desktop-v0.5.1"},
        {"tag_name":"stream-desktop-v0.5.0","draft":false,"prerelease":false,"html_url":"https://github.com/foulfoxhacks/betteryts/releases/tag/stream-desktop-v0.5.0"},
        {"tag_name":"pearconnect-v9.0.0","draft":false,"prerelease":false,"html_url":"https://github.com/foulfoxhacks/betteryts/releases/tag/pearconnect-v9.0.0"},
        {"tag_name":"stream-desktop-v0.6.0","draft":false,"prerelease":false,"html_url":"https://evil.example/x"}]"#;

    #[test]
    fn picks_the_newest_published_release() {
        let u = newer("0.4.0", LIST).unwrap();
        assert_eq!(
            (u.version.as_str(), u.prerelease),
            ("0.5.1", true),
            "drafts, other products and foreign links are skipped"
        );
        assert_eq!(newer("0.5.1", LIST), None, "up to date");
        assert_eq!(newer("0.4.0", "not json"), None);
        assert_eq!(triple("1.2.3-beta.4"), Some((1, 2, 3)));
    }
}
