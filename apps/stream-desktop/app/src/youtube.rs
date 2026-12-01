//! YouTube Live in the app through the official Data API v3 (read-only scope): device-flow sign-in
//! with the streamer's own Google OAuth client, then a supervised poller that finds the active
//! broadcast and reads its chat within a daily quota budget ([`bys_youtube::Pacer`]).
//!
//! The client secret and refresh token live only in the keychain; the access token only in memory.
//! Chat commands become requests (the message ID is the event ID, so nothing is queued twice); Super
//! Chats, memberships and gifted memberships go to automation like other sources. Messages already in
//! the chat when polling starts are skipped, so a restart doesn't re-fire triggers.

use bys_store::{Secret, Secrets, Settings};
use bys_youtube::{self as yt, Pacer, Poll, live};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct YouTubeStatus {
    /// "off", "waiting_for_approval", "waiting_for_stream", "connected", "quota", "error".
    pub state: String,
    pub title: String,
    pub user_code: Option<String>,
    pub verification_url: Option<String>,
    pub last_event: Option<String>,
    pub error: Option<String>,
    pub quota_used: u32,
}

pub struct Shared {
    pub settings: Arc<Mutex<Settings>>,
    pub path: PathBuf,
    pub secrets: Arc<dyn Secrets>,
    pub status: Arc<Mutex<YouTubeStatus>>,
    pub presence: Arc<Mutex<bys_discord::PresenceInput>>,
}

fn set(status: &Mutex<YouTubeStatus>, f: impl FnOnce(&mut YouTubeStatus)) {
    if let Ok(mut s) = status.lock() {
        f(&mut s);
    }
}

fn fail(shared: &Shared, e: String) {
    set(&shared.status, |s| {
        s.state = "error".into();
        s.error = Some(e);
    });
}

fn update(shared: &Shared, f: impl FnOnce(&mut Settings)) -> Result<(), String> {
    let mut s = shared.settings.lock().map_err(|_| "settings unavailable".to_owned())?;
    f(&mut s);
    s.save(&shared.path).map_err(|e| e.to_string())
}

/// Start sign-in with the streamer's Google client; polls Google in the background until approved.
pub fn sign_in(shared: Arc<Shared>, client_id: String, secret: String) -> Result<yt::DeviceCode, String> {
    let (client_id, secret) = (client_id.trim().to_owned(), secret.trim().to_owned());
    yt::check_client(&client_id, &secret)?;
    let code = live::device_start(&client_id)?;
    shared.secrets.set(Secret::YouTubeClientSecret, &secret).map_err(|e| e.to_string())?;
    update(&shared, |s| s.youtube.client_id = client_id.clone())?;
    set(&shared.status, |s| {
        *s = YouTubeStatus {
            state: "waiting_for_approval".into(),
            user_code: Some(code.user_code.clone()),
            verification_url: Some(code.verification_url.clone()),
            ..Default::default()
        }
    });
    let device = code.clone();
    std::thread::Builder::new()
        .name("bys-youtube-signin".into())
        .spawn(move || {
            let deadline = Instant::now() + Duration::from_secs(device.expires_in.min(1800));
            let mut interval = device.interval.clamp(2, 30);
            while Instant::now() < deadline {
                std::thread::sleep(Duration::from_secs(interval));
                match live::device_poll(&client_id, &secret, &device.device_code) {
                    Poll::Pending => {}
                    Poll::SlowDown => interval += 5,
                    Poll::Granted { refresh_token: Some(rt), .. } => {
                        let saved = shared
                            .secrets
                            .set(Secret::YouTubeRefresh, &rt)
                            .map_err(|e| e.to_string())
                            .and_then(|()| update(&shared, |s| s.youtube.enabled = true));
                        return match saved {
                            Ok(()) => set(&shared.status, |s| {
                                *s = YouTubeStatus {
                                    state: "connecting".into(),
                                    ..Default::default()
                                }
                            }),
                            Err(e) => fail(&shared, e),
                        };
                    }
                    Poll::Granted { .. } => return fail(&shared, "Google gave no refresh token; try again.".into()),
                    Poll::Denied => return fail(&shared, "Sign-in was declined on Google.".into()),
                    Poll::Expired => break,
                    Poll::Failed(e) => return fail(&shared, e),
                }
            }
            fail(&shared, "The Google code expired. Try again.".into());
        })
        .map_err(|e| e.to_string())?;
    Ok(code)
}

pub fn sign_out(shared: &Shared) -> Result<(), String> {
    shared.secrets.delete(Secret::YouTubeRefresh).map_err(|e| e.to_string())?;
    shared.secrets.delete(Secret::YouTubeClientSecret).map_err(|e| e.to_string())?;
    update(shared, |s| s.youtube = bys_store::YouTubeSettings::default())?;
    set(&shared.status, |s| {
        *s = YouTubeStatus {
            state: "off".into(),
            ..Default::default()
        }
    });
    Ok(())
}

/// A fresh access token and its lifetime in seconds.
fn access_token(shared: &Shared) -> Result<(String, u64), String> {
    let client_id = shared
        .settings
        .lock()
        .map(|s| s.youtube.client_id.clone())
        .map_err(|_| "settings unavailable".to_owned())?;
    let secret = shared.secrets.get(Secret::YouTubeClientSecret).map_err(|e| e.to_string())?;
    let rt = shared.secrets.get(Secret::YouTubeRefresh).map_err(|e| e.to_string())?;
    let (Some(secret), Some(rt)) = (secret, rt) else {
        return Err("not signed in to YouTube".into());
    };
    match live::refresh(&client_id, &secret, &rt) {
        Poll::Granted { access_token, expires_in, .. } => Ok((access_token, expires_in)),
        Poll::Failed(e) => Err(e),
        _ => Err("YouTube sign-in expired; connect again".into()),
    }
}

fn on_event(shared: &Shared, ev: bys_core::event::Event) {
    let Some(line) = crate::chat::route(&shared.settings, shared.secrets.as_ref(), &ev) else {
        return;
    };
    if ev.kind != bys_core::event::EventKind::Chat
        && let Ok(mut p) = shared.presence.lock()
    {
        p.last_trigger = Some(line.clone());
    }
    set(&shared.status, |s| s.last_event = Some(line));
}

fn enabled(shared: &Shared) -> bool {
    shared.settings.lock().map(|s| s.youtube.enabled).unwrap_or(false)
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The chat being read: (live chat ID, next page token, first page not yet read).
type Chat = (String, Option<String>, bool);

/// One step of the poller: how long to wait, and the chat to keep reading (if any).
fn step(shared: &Shared, pacer: &mut Pacer, token: &mut Option<(String, Instant)>, chat: Option<Chat>) -> (u64, Option<Chat>) {
    let now = now_ms();
    if token.as_ref().is_none_or(|(_, exp)| Instant::now() >= *exp) {
        match access_token(shared) {
            Ok((t, secs)) => *token = Some((t, Instant::now() + Duration::from_secs(secs.saturating_sub(60)))),
            Err(e) => {
                fail(shared, e);
                return (60_000, chat);
            }
        }
    }
    let Some((access, _)) = token.clone() else { return (60_000, chat) };
    let cost = if chat.is_some() { yt::CHAT_COST } else { yt::LIST_COST };
    if !pacer.try_spend(cost, now) {
        set(&shared.status, |s| {
            s.state = "quota".into();
            s.error = Some("Today's YouTube quota is used up; chat resumes after midnight Pacific time.".into());
        });
        return (Pacer::ms_until_reset(now), chat);
    }
    set(&shared.status, |s| s.quota_used = pacer.used());
    let url = chat
        .as_ref()
        .map_or_else(yt::broadcasts_url, |(id, page, _)| yt::messages_url(id, page.as_deref()));
    let (status, body) = match live::get(&url, &access) {
        Ok(r) => r,
        Err(e) => {
            fail(shared, e);
            return (30_000, chat);
        }
    };
    if status == 401 {
        *token = None;
        return (1_000, chat);
    }
    if status != 200 {
        return match yt::error_reason(&body).as_str() {
            "quotaExceeded" => {
                pacer.exhaust(now);
                (1_000, chat)
            }
            "liveChatEnded" | "liveChatNotFound" | "liveChatDisabled" => (5_000, None),
            "rateLimitExceeded" => (30_000, chat),
            other => {
                fail(shared, format!("YouTube answered {status} {other}"));
                (60_000, chat)
            }
        };
    }
    match chat {
        None => match yt::parse_broadcast(&body) {
            Ok(Some((id, title))) => {
                set(&shared.status, |s| {
                    (s.state, s.title, s.error) = ("connected".into(), title, None);
                });
                (0, Some((id, None, true)))
            }
            Ok(None) => {
                set(&shared.status, |s| {
                    (s.state, s.title, s.error) = ("waiting_for_stream".into(), String::new(), None);
                });
                (120_000, None)
            }
            Err(e) => {
                fail(shared, e);
                (60_000, None)
            }
        },
        Some((id, _, first)) => match yt::parse_page(&body) {
            Ok(page) => {
                if !first {
                    for ev in page.events {
                        on_event(shared, ev);
                    }
                }
                if page.ended {
                    return (5_000, None);
                }
                (pacer.delay_ms(page.poll_ms), Some((id, page.next, false)))
            }
            Err(e) => {
                fail(shared, e);
                (30_000, None)
            }
        },
    }
}

/// Supervisor: reads chat while YouTube is enabled; idles (2 s checks) otherwise.
pub fn spawn(shared: Arc<Shared>) {
    let started = std::thread::Builder::new().name("bys-youtube".into()).spawn(move || {
        let (mut pacer, mut token, mut chat) = (Pacer::default(), None, None);
        loop {
            if !enabled(&shared) {
                (token, chat) = (None, None);
                set(&shared.status, |s| {
                    if s.state != "waiting_for_approval" && s.state != "error" {
                        s.state = "off".into();
                    }
                });
                std::thread::sleep(Duration::from_secs(2));
                continue;
            }
            let (wait, next) = step(&shared, &mut pacer, &mut token, chat.take());
            chat = next;
            let until = Instant::now() + Duration::from_millis(wait);
            while Instant::now() < until && enabled(&shared) {
                std::thread::sleep(Duration::from_millis(wait.min(1_000)));
            }
        }
    });
    if let Err(e) = started {
        eprintln!("BetterYTS Stream: YouTube could not start: {e}");
    }
}
