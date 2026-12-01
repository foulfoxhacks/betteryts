//! YouTube Live through the official Data API v3: OAuth device flow (read-only scope), the active
//! broadcast's chat via `liveChatMessages.list`, and a quota pacer. The streamer brings their own
//! Google OAuth client ("TVs and Limited Input devices"), so every install has its own daily quota.
//! This module builds requests and interprets answers; HTTP happens in [`live`] (feature `net`).

#[cfg(feature = "net")]
pub mod live;

use bys_core::event::{Event, EventKind, Platform, RawEvent, Role, Value as Field};
use serde::Deserialize;
use serde_json::Value;

pub const DEVICE_URL: &str = "https://oauth2.googleapis.com/device/code";
pub const TOKEN_URL: &str = "https://oauth2.googleapis.com/token";
pub const API: &str = "https://www.googleapis.com/youtube/v3";
pub const SCOPE: &str = "https://www.googleapis.com/auth/youtube.readonly";
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";

/// Percent-encoding for form bodies and query values.
pub fn enc(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn form(pairs: &[(&str, &str)]) -> String {
    pairs.iter().map(|(k, v)| format!("{k}={}", enc(v))).collect::<Vec<_>>().join("&")
}

/// A Google OAuth client: `<id>.apps.googleusercontent.com` and its (installed-app) secret.
pub fn check_client(id: &str, secret: &str) -> Result<(), String> {
    let ok = |s: &str| (8..=128).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b));
    if !ok(id) || !id.ends_with(".apps.googleusercontent.com") {
        return Err("the Google client ID should end with .apps.googleusercontent.com".into());
    }
    if !ok(secret) {
        return Err("the Google client secret looks wrong".into());
    }
    Ok(())
}

pub fn device_request(client_id: &str) -> String {
    form(&[("client_id", client_id), ("scope", SCOPE)])
}

pub fn token_request(client_id: &str, secret: &str, device_code: &str) -> String {
    form(&[
        ("client_id", client_id),
        ("client_secret", secret),
        ("device_code", device_code),
        ("grant_type", DEVICE_GRANT),
    ])
}

pub fn refresh_request(client_id: &str, secret: &str, refresh_token: &str) -> String {
    form(&[
        ("client_id", client_id),
        ("client_secret", secret),
        ("refresh_token", refresh_token),
        ("grant_type", "refresh_token"),
    ])
}

#[derive(Debug, Clone, Deserialize, PartialEq, Eq)]
pub struct DeviceCode {
    pub device_code: String,
    pub user_code: String,
    pub verification_url: String,
    pub expires_in: u64,
    pub interval: u64,
}

pub fn parse_device(json: &str) -> Result<DeviceCode, String> {
    let d: DeviceCode = serde_json::from_str(json).map_err(|_| "Google returned an unexpected device code response".to_owned())?;
    // Only send the user to Google's own page.
    if !d.verification_url.starts_with("https://www.google.com/device") {
        return Err("unexpected verification address".into());
    }
    Ok(d)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Poll {
    /// `refresh_token` is `None` when refreshing (Google keeps the old one).
    Granted {
        access_token: String,
        refresh_token: Option<String>,
        expires_in: u64,
    },
    Pending,
    SlowDown,
    Denied,
    Expired,
    Failed(String),
}

/// Interpret a token answer (device poll or refresh).
pub fn parse_poll(status: u16, body: &str) -> Poll {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let s = |k: &str| v.get(k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned);
    if status == 200 {
        return match s("access_token") {
            Some(access_token) => Poll::Granted {
                access_token,
                refresh_token: s("refresh_token"),
                expires_in: v.get("expires_in").and_then(Value::as_u64).unwrap_or(3600),
            },
            None => Poll::Failed("Google returned an unexpected token response".into()),
        };
    }
    match s("error").unwrap_or_default().as_str() {
        "authorization_pending" => Poll::Pending,
        "slow_down" => Poll::SlowDown,
        "access_denied" => Poll::Denied,
        "expired_token" => Poll::Expired,
        other => Poll::Failed(format!("Google sign-in failed: {}", other.chars().take(100).collect::<String>())),
    }
}

/// The signed-in channel's active broadcasts (cost 1 unit).
pub fn broadcasts_url() -> String {
    format!("{API}/liveBroadcasts?part=snippet&broadcastStatus=active&broadcastType=all&maxResults=5")
}

/// (live chat ID, broadcast title) of the first active broadcast that has a chat.
pub fn parse_broadcast(body: &str) -> Result<Option<(String, String)>, String> {
    let v: Value = serde_json::from_str(body).map_err(|_| "YouTube returned an unexpected broadcast list".to_owned())?;
    Ok(v.get("items").and_then(Value::as_array).into_iter().flatten().find_map(|i| {
        let sn = i.get("snippet")?;
        let chat = sn.get("liveChatId")?.as_str()?;
        Some((
            chat.to_owned(),
            sn.get("title").and_then(Value::as_str).unwrap_or("").chars().take(100).collect(),
        ))
    }))
}

/// One page of chat (cost 5 units).
pub fn messages_url(chat_id: &str, page: Option<&str>) -> String {
    let mut u = format!("{API}/liveChat/messages?part=snippet,authorDetails&maxResults=2000&liveChatId={}", enc(chat_id));
    if let Some(p) = page {
        u.push_str(&format!("&pageToken={}", enc(p)));
    }
    u
}

#[derive(Debug, Clone, PartialEq)]
pub struct Page {
    pub events: Vec<Event>,
    pub next: Option<String>,
    /// How long YouTube asks us to wait before the next page.
    pub poll_ms: u64,
    /// The broadcast went offline.
    pub ended: bool,
}

pub fn parse_page(body: &str) -> Result<Page, String> {
    let v: Value = serde_json::from_str(body).map_err(|_| "YouTube returned an unexpected chat page".to_owned())?;
    Ok(Page {
        events: v.get("items").and_then(Value::as_array).into_iter().flatten().filter_map(to_event).collect(),
        next: v.get("nextPageToken").and_then(Value::as_str).filter(|t| t.len() <= 512).map(str::to_owned),
        poll_ms: v.get("pollingIntervalMillis").and_then(Value::as_u64).unwrap_or(5_000),
        ended: v.get("offlineAt").is_some(),
    })
}

/// The `reason` of a Google API error (`quotaExceeded`, `liveChatEnded`, ...), if any.
pub fn error_reason(body: &str) -> String {
    let v: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    v.pointer("/error/errors/0/reason")
        .and_then(Value::as_str)
        .unwrap_or("")
        .chars()
        .take(64)
        .collect()
}

fn micros(v: Option<&Value>) -> f64 {
    let n = v
        .and_then(|m| m.as_str().and_then(|s| s.parse::<u64>().ok()).or_else(|| m.as_u64()))
        .unwrap_or(0);
    n as f64 / 1_000_000.0
}

/// One chat item → a normalized event. Unknown types and invalid items are skipped.
pub fn to_event(item: &Value) -> Option<Event> {
    let sn = item.get("snippet")?;
    let au = item.get("authorDetails")?;
    let flag = |k: &str| au.get(k).and_then(Value::as_bool).unwrap_or(false);
    let role = if flag("isChatOwner") {
        Role::Owner
    } else if flag("isChatModerator") {
        Role::Moderator
    } else if flag("isChatSponsor") {
        Role::Subscriber
    } else {
        Role::Viewer
    };
    let s = |p: &str| sn.pointer(p).and_then(Value::as_str).unwrap_or("");
    let mut fields = Vec::new();
    let (kind, text, amount) = match s("/type") {
        "textMessageEvent" => (EventKind::Chat, s("/textMessageDetails/messageText"), 0.0),
        "superChatEvent" | "superStickerEvent" => {
            let d = sn.get("superChatDetails").or_else(|| sn.get("superStickerDetails"))?;
            fields.push((
                "currency",
                Field::Text(d.get("currency").and_then(Value::as_str).unwrap_or("").chars().take(8).collect()),
            ));
            (EventKind::Cheer, s("/superChatDetails/userComment"), micros(d.get("amountMicros")))
        }
        "newSponsorEvent" => (EventKind::Subscribe, "", 0.0),
        "memberMilestoneChatEvent" => {
            let months = sn.pointer("/memberMilestoneChatDetails/memberMonth").and_then(Value::as_u64).unwrap_or(0);
            fields.push(("months", Field::Int(months.min(1200) as i64)));
            (EventKind::Subscribe, s("/memberMilestoneChatDetails/userComment"), 0.0)
        }
        "membershipGiftingEvent" => {
            fields.push(("gift", Field::Text("memberships".into())));
            let n = sn
                .pointer("/membershipGiftingDetails/giftMembershipsCount")
                .and_then(Value::as_u64)
                .unwrap_or(0);
            (EventKind::Gift, "", n.min(1000) as f64)
        }
        _ => return None,
    };
    let raw = RawEvent {
        id: item.get("id")?.as_str()?,
        actor: Some((
            au.get("channelId")?.as_str()?,
            au.get("displayName").and_then(Value::as_str).unwrap_or(""),
            role,
        )),
        text,
        amount,
        fields,
    };
    Event::new(Platform::YouTube, kind, raw).ok()
}

pub const CHAT_COST: u32 = 5;
pub const LIST_COST: u32 = 1;
/// Units this app allows itself per day, out of the 10 000 Google gives a new project.
pub const DAILY_BUDGET: u32 = 9_000;
/// What's left is spread over this much streaming time, so a long stream doesn't run dry.
const SPREAD_MS: u64 = 6 * 3_600_000;

/// Counts quota units per Pacific day (Google's reset; PST is used all year, which errs late).
#[derive(Debug, Clone, Default)]
pub struct Pacer {
    used: u32,
    day: u64,
}

fn pacific_day(now_ms: u64) -> u64 {
    (now_ms / 1000).saturating_sub(8 * 3600) / 86_400
}

impl Pacer {
    fn roll(&mut self, now_ms: u64) {
        let day = pacific_day(now_ms);
        if day != self.day {
            (self.day, self.used) = (day, 0);
        }
    }

    /// Spend `cost` units if today's budget allows it.
    pub fn try_spend(&mut self, cost: u32, now_ms: u64) -> bool {
        self.roll(now_ms);
        let ok = self.used + cost <= DAILY_BUDGET;
        if ok {
            self.used += cost;
        }
        ok
    }

    /// YouTube said the quota is used up: stop until the reset.
    pub fn exhaust(&mut self, now_ms: u64) {
        self.roll(now_ms);
        self.used = DAILY_BUDGET;
    }

    pub fn used(&self) -> u32 {
        self.used
    }

    /// Wait before the next chat page: YouTube's interval, at least 2 s, and slow enough that the
    /// rest of today's budget lasts [`SPREAD_MS`].
    pub fn delay_ms(&self, server_ms: u64) -> u64 {
        let calls_left = u64::from((DAILY_BUDGET - self.used.min(DAILY_BUDGET)) / CHAT_COST).max(1);
        server_ms.max(2_000).max(SPREAD_MS / calls_left)
    }

    pub fn ms_until_reset(now_ms: u64) -> u64 {
        (pacific_day(now_ms) + 1) * 86_400_000 + 8 * 3_600_000 - now_ms
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]
    use super::*;

    const ID: &str = "123-abc.apps.googleusercontent.com";

    #[test]
    fn client_and_requests() {
        assert!(check_client(ID, "GOCSPX-abc_def").is_ok());
        assert!(check_client("123-abc.evil.example", "GOCSPX-abc").is_err());
        assert!(check_client(ID, "bad secret&x").is_err());
        assert_eq!(
            device_request(ID),
            format!("client_id={ID}&scope=https%3A%2F%2Fwww.googleapis.com%2Fauth%2Fyoutube.readonly")
        );
        assert!(token_request(ID, "s", "d&c").contains("device_code=d%26c&grant_type=urn%3Aietf"));
        assert!(messages_url("abc", Some("p q")).ends_with("liveChatId=abc&pageToken=p%20q"));
    }

    #[test]
    fn device_and_poll() {
        let d =
            parse_device(r#"{"device_code":"d","user_code":"ABC-DEF-GHI","verification_url":"https://www.google.com/device","expires_in":1800,"interval":5}"#)
                .unwrap();
        assert_eq!(d.user_code, "ABC-DEF-GHI");
        assert!(parse_device(r#"{"device_code":"d","user_code":"X","verification_url":"https://evil.example/device","expires_in":1,"interval":5}"#).is_err());
        assert_eq!(parse_poll(428, r#"{"error":"authorization_pending"}"#), Poll::Pending);
        assert_eq!(parse_poll(403, r#"{"error":"slow_down"}"#), Poll::SlowDown);
        assert_eq!(parse_poll(403, r#"{"error":"access_denied"}"#), Poll::Denied);
        assert_eq!(parse_poll(400, r#"{"error":"expired_token"}"#), Poll::Expired);
        assert_eq!(
            parse_poll(200, r#"{"access_token":"a","expires_in":3599,"scope":"x","token_type":"Bearer"}"#),
            Poll::Granted {
                access_token: "a".into(),
                refresh_token: None,
                expires_in: 3599
            }
        );
        assert!(matches!(parse_poll(200, "{}"), Poll::Failed(_)));
    }

    #[test]
    fn broadcast_and_chat_page() {
        let b = r#"{"items":[{"id":"v1","snippet":{"title":"Friday stream","liveChatId":"Cg0KC"}}]}"#;
        assert_eq!(parse_broadcast(b).unwrap(), Some(("Cg0KC".into(), "Friday stream".into())));
        assert_eq!(parse_broadcast(r#"{"items":[]}"#).unwrap(), None);
        let page = r#"{"nextPageToken":"n2","pollingIntervalMillis":3000,"items":[
            {"id":"m1","snippet":{"type":"textMessageEvent","textMessageDetails":{"messageText":"!sr Daft Punk"}},"authorDetails":{"channelId":"UC1","displayName":"Fan","isChatSponsor":true}},
            {"id":"m2","snippet":{"type":"superChatEvent","superChatDetails":{"amountMicros":"5000000","currency":"USD","userComment":"hi"}},"authorDetails":{"channelId":"UC2","displayName":"Big Fan"}},
            {"id":"m3","snippet":{"type":"membershipGiftingEvent","membershipGiftingDetails":{"giftMembershipsCount":5}},"authorDetails":{"channelId":"UC3","displayName":"Gifter","isChatModerator":true}},
            {"id":"m4","snippet":{"type":"memberMilestoneChatEvent","memberMilestoneChatDetails":{"memberMonth":12}},"authorDetails":{"channelId":"UC4","displayName":"Old"}},
            {"id":"m5","snippet":{"type":"messageDeletedEvent"},"authorDetails":{"channelId":"UC5","displayName":"x"}},
            {"id":"m6","snippet":{"type":"textMessageEvent","textMessageDetails":{"messageText":"no author"}}}]}"#;
        let p = parse_page(page).unwrap();
        assert_eq!((p.next.as_deref(), p.poll_ms, p.ended, p.events.len()), (Some("n2"), 3000, false, 4));
        let e = &p.events;
        assert_eq!(
            (e[0].kind, e[0].text.as_str(), e[0].actor.as_ref().unwrap().role),
            (EventKind::Chat, "!sr Daft Punk", Role::Subscriber)
        );
        assert_eq!(
            (e[1].kind, e[1].amount, e[1].fields.get("currency")),
            (EventKind::Cheer, 5.0, Some(&Field::Text("USD".into())))
        );
        assert_eq!(
            (e[2].kind, e[2].amount, e[2].actor.as_ref().unwrap().role),
            (EventKind::Gift, 5.0, Role::Moderator)
        );
        assert_eq!((e[3].kind, e[3].fields.get("months")), (EventKind::Subscribe, Some(&Field::Int(12))));
        assert!(parse_page(r#"{"offlineAt":"2026-01-01T00:00:00Z","items":[]}"#).unwrap().ended);
        assert_eq!(error_reason(r#"{"error":{"code":403,"errors":[{"reason":"quotaExceeded"}]}}"#), "quotaExceeded");
    }

    #[test]
    fn pacer_keeps_to_the_budget() {
        let t = 1_800_000_000_000u64;
        let mut p = Pacer::default();
        assert_eq!(p.delay_ms(1000), 12_000, "9000 units / 5 = 1800 calls over 6 h");
        assert!(p.try_spend(CHAT_COST, t));
        p.exhaust(t);
        assert!(!p.try_spend(LIST_COST, t));
        assert_eq!(p.delay_ms(1000), SPREAD_MS);
        let reset = Pacer::ms_until_reset(t);
        assert!(reset > 0 && reset <= 86_400_000);
        assert!(p.try_spend(CHAT_COST, t + reset), "new Pacific day");
        assert_eq!(p.used(), CHAT_COST);
    }
}
