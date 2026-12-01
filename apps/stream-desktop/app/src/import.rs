//! PearConnect settings import (Phase 5). PearConnect Desktop encrypts its credentials with the
//! operating system, so the import reads a PearConnect `.env` (the CLI configuration) that the user
//! pastes in. Values are validated, the Pear Desktop token goes straight to the keychain, and every
//! key that isn't imported is reported with the reason. Nothing is written to files but settings.

use bys_store::{Secret, Settings};
use std::collections::BTreeMap;

/// `KEY=value` lines (comments, blank lines, `export ` and matching quotes allowed).
pub fn parse_env(text: &str) -> BTreeMap<String, String> {
    text.lines()
        .take(500)
        .filter_map(|l| {
            let l = l.trim();
            let (k, v) = l.strip_prefix("export ").unwrap_or(l).split_once('=')?;
            let k = k.trim();
            if k.starts_with('#') || k.is_empty() || !k.bytes().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || b == b'_') {
                return None;
            }
            let v = v.trim();
            let v = [('"', '"'), ('\'', '\'')]
                .iter()
                .find_map(|(a, b)| v.strip_prefix(*a).and_then(|x| x.strip_suffix(*b)))
                .unwrap_or(v);
            Some((k.to_owned(), v.chars().take(4096).collect()))
        })
        .collect()
}

fn loopback(url: &str, schemes: &[&str]) -> bool {
    schemes
        .iter()
        .any(|s| ["127.0.0.1:", "localhost:", "[::1]:"].iter().any(|h| url.starts_with(&format!("{s}://{h}"))))
        && url.len() <= 200
}

#[derive(Debug, Default, PartialEq, serde::Serialize)]
pub struct Report {
    pub imported: Vec<String>,
    /// (key, why it wasn't imported)
    pub skipped: Vec<(String, String)>,
}

/// Apply what can be imported to `settings`; returns the secrets to store and the report.
pub fn plan(env: &BTreeMap<String, String>, settings: &mut Settings) -> (Vec<(Secret, String)>, Report) {
    let (mut secrets, mut r) = (Vec::new(), Report::default());
    for (k, v) in env {
        let why = match k.as_str() {
            "YTMD_HOST" if loopback(v, &["http"]) => {
                settings.pear.host = v.trim_end_matches('/').to_owned();
                None
            }
            "YTMD_HOST" => Some("Pear Desktop must be on this computer (http://127.0.0.1:port)"),
            "YTMD_TOKEN" if !v.is_empty() && v.len() <= 512 && !v.chars().any(char::is_control) => {
                secrets.push((Secret::PearToken, v.clone()));
                None
            }
            "TIKFINITY_WS_URL" if loopback(v, &["ws"]) => {
                settings.tikfinity.url = v.clone();
                None
            }
            "TIKFINITY_WS_URL" => Some("TikFinity must be on this computer (ws://127.0.0.1:port)"),
            "BETTERYTS_STREAM_ORIGIN" if v.starts_with("https://") && v.len() <= 200 && !v.contains(char::is_whitespace) => {
                settings.api_origin = v.trim_end_matches('/').to_owned();
                None
            }
            "TWITCH_OAUTH" | "TWITCH_USERNAME" | "TWITCH_CHANNEL" => Some("connect Twitch again in the console (BetterYTS uses its own sign-in)"),
            "BETTERYTS_STREAM_CODE" | "BETTERYTS_STREAM_TOKEN" | "BETTERYTS_STREAM_DESTINATION_TOKEN" => {
                Some("sessions expire: create or connect a session in the console")
            }
            "YOUTUBE_CHANNEL_ID" | "YOUTUBE_CHAT_API" => Some("YouTube now uses the official API: see docs/stream/youtube.md"),
            "TIKFINITY_SECRET" | "CONNECTION_MODE" | "STREAM_BACKEND" | "DRY_RUN" => Some("not needed in BetterYTS Stream"),
            "REQUESTS_ENABLED" | "BLOCKLIST" | "REQUEST_ALLOWLIST" | "SKIP_ALLOWLIST" => Some("request rules live in the BetterYTS Stream session"),
            _ => Some("not a setting BetterYTS Stream uses"),
        };
        match why {
            None => r.imported.push(k.clone()),
            Some(w) => r.skipped.push((k.clone(), w.into())),
        }
    }
    (secrets, r)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn env_import_maps_validates_and_reports() {
        let env = parse_env(
            "# PearConnect\nexport YTMD_HOST=\"http://127.0.0.1:26538/\"\nYTMD_TOKEN='abc123'\nTIKFINITY_WS_URL=ws://evil.example:21213\nTWITCH_OAUTH=oauth:xyz\nlower=1\nBETTERYTS_STREAM_ORIGIN=https://yts.foulfoxhacks.dev\n",
        );
        assert_eq!(env.get("YTMD_TOKEN").map(String::as_str), Some("abc123"), "quotes stripped");
        assert!(!env.contains_key("lower"));
        let mut s = Settings::default();
        let (secrets, r) = plan(&env, &mut s);
        assert_eq!(s.pear.host, "http://127.0.0.1:26538");
        assert_eq!(s.tikfinity.url, Settings::default().tikfinity.url, "remote TikFinity refused");
        assert_eq!(secrets, vec![(Secret::PearToken, "abc123".to_owned())]);
        assert_eq!(r.imported, vec!["BETTERYTS_STREAM_ORIGIN", "YTMD_HOST", "YTMD_TOKEN"]);
        assert!(r.skipped.iter().any(|(k, w)| k == "TWITCH_OAUTH" && w.contains("Twitch")));
        assert!(r.skipped.iter().any(|(k, _)| k == "TIKFINITY_WS_URL"));
    }
}
