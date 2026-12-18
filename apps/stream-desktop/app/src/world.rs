//! VRChat world link: sends the chat this app already reads (TikTok, Twitch, YouTube) to the
//! world's chat wall, and links the world to every new BetterYTS Stream session.
//!
//! Commands are still handled here (`crate::chat`), so lines are sent with `commands: false` and a
//! request is never counted twice. The world's key stays in the OS keychain.

use bys_core::event::{Event, EventKind, Role};
use bys_store::{Secret, Secrets, Settings};
use bys_stream_api::{Client, Credential, HttpTransport, WorldChat, valid_world};
use serde::Serialize;
use std::path::Path;
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, TrySendError, sync_channel};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

/// Lines waiting to be sent. A fast TikTok chat drops lines rather than piling up.
const WAITING: usize = 40;

static LINES: OnceLock<SyncSender<WorldChat>> = OnceLock::new();

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorldStatus {
    /// "off", "linking", "linked", "error".
    pub state: String,
    pub error: Option<String>,
    pub sent: u64,
}

fn set(status: &Mutex<WorldStatus>, f: impl FnOnce(&mut WorldStatus)) {
    if let Ok(mut s) = status.lock() {
        f(&mut s);
    }
}

/// A chat event as a line for the world, or `None` when it isn't chat with a user.
pub fn line(ev: &Event) -> Option<WorldChat> {
    if ev.kind != EventKind::Chat || ev.text.trim().is_empty() {
        return None;
    }
    let actor = ev.actor.as_ref()?;
    Some(WorldChat {
        id: ev.id.clone(),
        platform: ev.platform.as_str().into(),
        user: actor.name.clone(),
        user_id: actor.id.clone(),
        text: ev.text.chars().take(300).collect(),
        moderator: actor.role >= Role::Moderator,
        commands: false,
    })
}

/// Called for every event. Never waits: the line is dropped when nothing is linked or the queue is full.
pub fn feed(settings: &Mutex<Settings>, ev: &Event) {
    if !settings.lock().is_ok_and(|s| s.world.enabled) {
        return;
    }
    if let (Some(tx), Some(line)) = (LINES.get(), line(ev)) {
        match tx.try_send(line) {
            Ok(()) | Err(TrySendError::Full(_) | TrySendError::Disconnected(_)) => {}
        }
    }
}

struct Worker {
    settings: Arc<Mutex<Settings>>,
    secrets: Arc<dyn Secrets>,
    status: Arc<Mutex<WorldStatus>>,
    /// The (world, session) pair the server last accepted.
    linked: Option<(String, String)>,
}

impl Worker {
    fn key(&self) -> Option<Credential> {
        self.secrets.get(Secret::WorldKey).ok().flatten().and_then(|k| Credential::new(&k).ok())
    }

    /// Links the world when its name or the session changed. Returns the key to send chat with.
    fn link(&mut self, s: &Settings) -> Result<Option<Credential>, String> {
        let Some(code) = s.session_code.clone() else {
            return Err("Create or connect a session first.".into());
        };
        let want = (s.world.name.clone(), code);
        if self.linked.as_ref() == Some(&want) {
            return Ok(self.key());
        }
        let owner = self
            .secrets
            .get(Secret::SessionCredential)
            .ok()
            .flatten()
            .and_then(|c| Credential::new(&c).ok())
            .ok_or("Session credential missing.")?;
        set(&self.status, |st| st.state = "linking".into());
        let client = Client::new(&s.api_origin, HttpTransport::default()).map_err(|e| e.to_string())?;
        let made = client.link_world(&want.0, &want.1, &owner, self.key().as_ref()).map_err(|e| e.to_string())?;
        if let Some(key) = made.key {
            // Shown once by the server: without it the name can't be used again.
            self.secrets.set(Secret::WorldKey, key.expose()).map_err(|e| e.to_string())?;
        }
        self.linked = Some(want);
        Ok(self.key())
    }

    fn step(&mut self, next: Option<WorldChat>) -> Result<(), String> {
        let s = self.settings.lock().map(|s| s.clone()).map_err(|_| "settings unavailable".to_owned())?;
        if !s.world.enabled || !valid_world(&s.world.name) {
            self.linked = None;
            set(&self.status, |st| {
                *st = WorldStatus {
                    state: "off".into(),
                    ..Default::default()
                }
            });
            return Ok(());
        }
        let key = self.link(&s)?.ok_or("The world's key is missing from this computer.")?;
        set(&self.status, |st| {
            st.state = "linked".into();
            st.error = None;
        });
        if let Some(line) = next {
            let client = Client::new(&s.api_origin, HttpTransport::default()).map_err(|e| e.to_string())?;
            client.world_chat(&s.world.name, &key, &line).map_err(|e| e.to_string())?;
            set(&self.status, |st| st.sent += 1);
        }
        Ok(())
    }

    fn run(mut self, lines: &Receiver<WorldChat>) {
        loop {
            let next = match lines.recv_timeout(Duration::from_secs(5)) {
                Ok(l) => Some(l),
                Err(RecvTimeoutError::Timeout) => None,
                Err(RecvTimeoutError::Disconnected) => return,
            };
            if let Err(e) = self.step(next) {
                set(&self.status, |st| {
                    st.state = "error".into();
                    st.error = Some(e.chars().take(200).collect());
                });
                std::thread::sleep(Duration::from_secs(5));
            }
        }
    }
}

pub fn spawn(settings: Arc<Mutex<Settings>>, secrets: Arc<dyn Secrets>, status: Arc<Mutex<WorldStatus>>) {
    let (tx, rx) = sync_channel(WAITING);
    if LINES.set(tx).is_err() {
        return;
    }
    let worker = Worker {
        settings,
        secrets,
        status,
        linked: None,
    };
    if let Err(e) = std::thread::Builder::new().name("bys-world".into()).spawn(move || worker.run(&rx)) {
        eprintln!("BetterYTS Stream: the world link could not start: {e}");
    }
}

/// Save the world's name and switch. A different name needs its own key, so the old one is removed.
pub fn configure(settings: &Mutex<Settings>, path: &Path, secrets: &dyn Secrets, enabled: bool, name: &str) -> Result<Settings, String> {
    let name = name.trim().to_ascii_lowercase();
    if enabled && !valid_world(&name) {
        return Err("World names are 3-32 lowercase letters, digits or dashes.".into());
    }
    let mut s = settings.lock().map_err(|_| "settings unavailable".to_owned())?;
    if !s.world.name.is_empty() && !name.is_empty() && s.world.name != name {
        secrets.delete(Secret::WorldKey).map_err(|e| e.to_string())?;
    }
    s.world.enabled = enabled;
    if !name.is_empty() {
        s.world.name = name;
    }
    s.save(path).map_err(|e| e.to_string())?;
    Ok(s.clone())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use bys_core::event::{Platform, RawEvent};

    #[test]
    fn tiktok_chat_becomes_a_line_that_is_only_shown() {
        let raw = |text| RawEvent {
            id: "9876543210",
            actor: Some(("42", "Fan", Role::Viewer)),
            text,
            ..Default::default()
        };
        let l = line(&Event::new(Platform::TikTok, EventKind::Chat, raw("!sr song")).unwrap()).unwrap();
        assert_eq!((l.platform.as_str(), l.user.as_str(), l.text.as_str()), ("tiktok", "Fan", "!sr song"));
        assert!(!l.commands && !l.moderator);
        assert!(line(&Event::new(Platform::TikTok, EventKind::Chat, raw("  ")).unwrap()).is_none());
        assert!(line(&Event::new(Platform::TikTok, EventKind::Follow, raw("")).unwrap()).is_none());
    }
}
