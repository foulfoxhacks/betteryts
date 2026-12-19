//! BetterYTS Stream Desktop: the native app shell. The UI (ui/) only calls the commands below;
//! everything that touches the network or secrets lives here, in Rust.
//!
//! Security notes (blueprint §6–§7):
//! - The session credential lives only in the OS keychain; commands never return it to the UI.
//! - Errors shown in the UI are plain messages and never contain credentials.
//! - Network calls run on a blocking worker thread, never on the UI thread.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod audit;
mod automation;
mod chat;
mod import;
mod intiface;
mod local_api;
mod oscquery;
mod overlay;
mod playback;
mod presence;
mod setup;
mod streamerbot;
mod tikfinity;
mod twitch;
mod update;
mod vrchat;
mod vrchat_in;
mod world;
mod youtube;

use bys_store::{Profile, Secret, Secrets, Settings};
use bys_stream_api::{Action, Client, Credential, HttpTransport, Kinds, Manage, QueueState};
use serde::Serialize;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::Manager;

struct AppState {
    settings: Arc<Mutex<Settings>>,
    path: PathBuf,
    secrets: Arc<dyn Secrets>,
    player: Arc<Mutex<playback::PlayerStatus>>,
    presence: Arc<Mutex<bys_discord::PresenceInput>>,
    twitch: Arc<twitch::Shared>,
    tikfinity: Arc<Mutex<tikfinity::TikFinityStatus>>,
    world: Arc<Mutex<world::WorldStatus>>,
    streamerbot: Arc<Mutex<streamerbot::SbStatus>>,
    api_token: Arc<Mutex<String>>,
    youtube: Arc<youtube::Shared>,
    avatar: Arc<Mutex<vrchat_in::AvatarState>>,
}

type Res<T> = Result<T, String>;

fn lock(state: &AppState) -> Res<std::sync::MutexGuard<'_, Settings>> {
    state.settings.lock().map_err(|_| "settings are unavailable; restart the app".to_owned())
}

fn client(origin: &str) -> Res<Client<HttpTransport>> {
    Client::new(origin, HttpTransport::default()).map_err(|e| e.to_string())
}

/// The current session code and its credential from the keychain.
fn session(state: &AppState) -> Res<(String, String, Credential)> {
    let settings = lock(state)?;
    let code = settings.session_code.clone().ok_or("Connect or create a session first.")?;
    let raw = state
        .secrets
        .get(Secret::SessionCredential)
        .map_err(|e| e.to_string())?
        .ok_or("This session's credential isn't saved. Connect again.")?;
    let cred = Credential::new(&raw).map_err(|e| e.to_string())?;
    Ok((settings.api_origin.clone(), code, cred))
}

/// Run blocking network work off the UI thread.
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Res<T> + Send + 'static) -> Res<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|_| "the request was interrupted".to_owned())?
}

fn save(state: &AppState, settings: &Settings) -> Res<()> {
    settings.save(&state.path).map_err(|e| e.to_string())
}

fn limit(value: &str, max: usize) -> String {
    value.chars().filter(|c| !c.is_control()).take(max).collect::<String>().trim().to_owned()
}

#[tauri::command]
fn get_settings(state: tauri::State<'_, AppState>) -> Res<Settings> {
    Ok(lock(&state)?.clone())
}

#[tauri::command]
fn save_profile(state: tauri::State<'_, AppState>, profile: Profile) -> Res<Settings> {
    let mut s = lock(&state)?;
    s.profile = Profile {
        display_name: limit(&profile.display_name, 60),
        handle: limit(&profile.handle, 60),
        venue: limit(&profile.venue, 80),
    };
    save(&state, &s)?;
    Ok(s.clone())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Connected {
    code: String,
}

#[tauri::command]
async fn create_session(state: tauri::State<'_, AppState>, minutes: u32) -> Res<Connected> {
    let origin = lock(&state)?.api_origin.clone();
    let created = blocking(move || client(&origin)?.create_session(minutes, None).map_err(|e| e.to_string())).await?;
    state
        .secrets
        .set(Secret::SessionCredential, created.owner_token.expose())
        .map_err(|e| e.to_string())?;
    let mut s = lock(&state)?;
    s.session_code = Some(created.view.code.clone());
    save(&state, &s)?;
    Ok(Connected { code: created.view.code })
}

#[tauri::command]
async fn connect_session(state: tauri::State<'_, AppState>, code: String, credential: String) -> Res<Connected> {
    let code = code.trim().to_uppercase();
    let cred = Credential::new(&credential).map_err(|e| e.to_string())?;
    let origin = lock(&state)?.api_origin.clone();
    // Prove the credential works before saving it.
    let (c, k) = (code.clone(), cred.clone());
    blocking(move || client(&origin)?.queue(&c, &k).map_err(|e| e.to_string())).await?;
    state.secrets.set(Secret::SessionCredential, cred.expose()).map_err(|e| e.to_string())?;
    let mut s = lock(&state)?;
    s.session_code = Some(code.clone());
    save(&state, &s)?;
    Ok(Connected { code })
}

#[tauri::command]
fn forget_session(state: tauri::State<'_, AppState>) -> Res<()> {
    state.secrets.delete(Secret::SessionCredential).map_err(|e| e.to_string())?;
    let mut s = lock(&state)?;
    s.session_code = None;
    save(&state, &s)
}

#[tauri::command]
async fn queue_state(state: tauri::State<'_, AppState>) -> Res<QueueState> {
    let (origin, code, cred) = session(&state)?;
    let q = blocking(move || client(&origin)?.queue(&code, &cred).map_err(|e| e.to_string())).await?;
    if let Ok(mut p) = state.presence.lock() {
        let live = !q.view.ended;
        if live && !p.live {
            p.live_since = Some(presence::now_s());
        }
        p.live = live;
        p.requests_open = q.intake;
        p.queue_length = q.active.iter().filter(|e| e.state == "queued" || e.state == "pending_approval").count() as u64;
        p.played = q.stats.completed;
    }
    Ok(q)
}

#[tauri::command]
async fn moderate(state: tauri::State<'_, AppState>, action: String, id: Option<String>, position: Option<u32>) -> Res<()> {
    let action = match action.as_str() {
        "approve" => Action::Approve,
        "reject" => Action::Reject,
        "remove" => Action::Remove,
        "complete" => Action::Complete,
        "skip" => Action::Skip,
        "reorder" => Action::Reorder,
        "clear" => Action::Clear,
        _ => return Err("unknown action".into()),
    };
    let (origin, code, cred) = session(&state)?;
    blocking(move || {
        client(&origin)?
            .moderate(&code, &cred, action, id.as_deref(), position, None)
            .map(|_| ())
            .map_err(|e| e.to_string())
    })
    .await
}

/// Master switch: Go live / Pause (all request kinds).
#[tauri::command]
async fn set_live(state: tauri::State<'_, AppState>, on: bool) -> Res<()> {
    let (origin, code, cred) = session(&state)?;
    let update = Manage {
        intake: Some(on),
        ..Default::default()
    };
    blocking(move || client(&origin)?.manage(&code, &cred, &update).map(|_| ()).map_err(|e| e.to_string())).await
}

/// Per-kind switches: songs, videos, shoutouts.
#[tauri::command]
async fn set_kinds(state: tauri::State<'_, AppState>, songs: bool, videos: bool, shoutouts: bool) -> Res<()> {
    {
        let mut s = lock(&state)?;
        s.accept_songs = songs;
        s.accept_videos = videos;
        s.accept_shoutouts = shoutouts;
        save(&state, &s)?;
    }
    let (origin, code, cred) = session(&state)?;
    let update = Manage {
        kinds: Some(Kinds {
            song: songs,
            video: videos,
            shoutout: shoutouts,
        }),
        ..Default::default()
    };
    blocking(move || client(&origin)?.manage(&code, &cred, &update).map(|_| ()).map_err(|e| e.to_string())).await
}

#[tauri::command]
async fn end_session(state: tauri::State<'_, AppState>) -> Res<()> {
    let (origin, code, cred) = session(&state)?;
    let update = Manage {
        end: Some(true),
        ..Default::default()
    };
    blocking(move || client(&origin)?.manage(&code, &cred, &update).map(|_| ()).map_err(|e| e.to_string())).await?;
    forget_session(state)
}

#[tauri::command]
fn player_status(state: tauri::State<'_, AppState>) -> Res<playback::PlayerStatus> {
    state.player.lock().map(|p| p.clone()).map_err(|_| "player status unavailable".to_owned())
}

/// Ask Pear Desktop for an access token; the user approves it inside Pear within two minutes.
#[tauri::command]
async fn pear_connect(state: tauri::State<'_, AppState>) -> Res<()> {
    let host = lock(&state)?.pear.host.clone();
    let token = blocking(move || playback::authorize(&host)).await?;
    state.secrets.set(Secret::PearToken, &token).map_err(|e| e.to_string())?;
    let mut s = lock(&state)?;
    s.pear.enabled = true;
    save(&state, &s)
}

#[tauri::command]
fn pear_disconnect(state: tauri::State<'_, AppState>) -> Res<()> {
    state.secrets.delete(Secret::PearToken).map_err(|e| e.to_string())?;
    let mut s = lock(&state)?;
    s.pear.enabled = false;
    save(&state, &s)
}

#[tauri::command]
fn set_discord(state: tauri::State<'_, AppState>, enabled: bool) -> Res<Settings> {
    let mut s = lock(&state)?;
    s.discord.enabled = enabled;
    save(&state, &s)?;
    Ok(s.clone())
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct TwitchCode {
    user_code: String,
    verification_uri: String,
}

/// Start Twitch sign-in: the console shows the code; the user enters it at twitch.tv/activate.
#[tauri::command]
async fn twitch_connect(state: tauri::State<'_, AppState>) -> Res<TwitchCode> {
    let shared = state.twitch.clone();
    let code = blocking(move || twitch::sign_in(shared)).await?;
    Ok(TwitchCode {
        user_code: code.user_code,
        verification_uri: code.verification_uri,
    })
}

#[tauri::command]
fn twitch_status(state: tauri::State<'_, AppState>) -> Res<twitch::TwitchStatus> {
    state
        .twitch
        .status
        .lock()
        .map(|s| s.clone())
        .map_err(|_| "Twitch status unavailable".to_owned())
}

#[tauri::command]
fn twitch_disconnect(state: tauri::State<'_, AppState>) -> Res<()> {
    twitch::sign_out(&state.twitch)
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct YouTubeCode {
    user_code: String,
    verification_url: String,
}

/// Start YouTube sign-in with the streamer's own Google OAuth client (secret goes to the keychain).
#[tauri::command]
async fn youtube_connect(state: tauri::State<'_, AppState>, client_id: String, client_secret: String) -> Res<YouTubeCode> {
    let shared = state.youtube.clone();
    let code = blocking(move || youtube::sign_in(shared, client_id, client_secret)).await?;
    Ok(YouTubeCode {
        user_code: code.user_code,
        verification_url: code.verification_url,
    })
}

#[tauri::command]
fn youtube_status(state: tauri::State<'_, AppState>) -> Res<youtube::YouTubeStatus> {
    state
        .youtube
        .status
        .lock()
        .map(|s| s.clone())
        .map_err(|_| "YouTube status unavailable".to_owned())
}

#[tauri::command]
fn youtube_disconnect(state: tauri::State<'_, AppState>) -> Res<()> {
    youtube::sign_out(&state.youtube)
}

#[tauri::command]
fn tikfinity_status(state: tauri::State<'_, AppState>) -> Res<tikfinity::TikFinityStatus> {
    state.tikfinity.lock().map(|s| s.clone()).map_err(|_| "TikFinity status unavailable".to_owned())
}

#[tauri::command]
fn world_status(state: tauri::State<'_, AppState>) -> Res<world::WorldStatus> {
    state.world.lock().map(|s| s.clone()).map_err(|_| "World link status unavailable".to_owned())
}

/// Show this stream's chat in a VRChat world (the world is linked to each new session by itself).
#[tauri::command]
fn set_world(state: tauri::State<'_, AppState>, enabled: bool, name: String) -> Res<Settings> {
    world::configure(&state.settings, &state.path, state.secrets.as_ref(), enabled, &name)
}

/// Turn the TikFinity source on or off (TikFinity must be running on this computer).
#[tauri::command]
fn set_tikfinity(state: tauri::State<'_, AppState>, enabled: bool) -> Res<Settings> {
    let mut s = lock(&state)?;
    s.tikfinity.enabled = enabled;
    save(&state, &s)?;
    Ok(s.clone())
}

/// Chat replies need the write scope, so turning them on means connecting Twitch again.
#[tauri::command]
fn set_twitch_replies(state: tauri::State<'_, AppState>, on: bool) -> Res<Settings> {
    let mut s = lock(&state)?;
    s.twitch.replies = on;
    save(&state, &s)?;
    Ok(s.clone())
}

/// The OBS browser-source address for the local overlay (token in the #fragment). `variant`:
/// none (now playing card), "portrait" (vertical card) or "ticker" (social ticker line).
#[tauri::command]
fn overlay_url(state: tauri::State<'_, AppState>, variant: Option<String>) -> Res<String> {
    let token = state.secrets.get(Secret::OverlayToken).map_err(|e| e.to_string())?.ok_or("overlay not ready")?;
    let query = match variant.as_deref() {
        None | Some("") => "",
        Some("portrait") => "?layout=portrait",
        Some("ticker") => "?view=ticker",
        Some(_) => return Err("unknown overlay variant".into()),
    };
    Ok(format!("http://127.0.0.1:{}/overlay{query}#{token}", overlay::PORT))
}

#[tauri::command]
fn streamerbot_status(state: tauri::State<'_, AppState>) -> Res<streamerbot::SbStatus> {
    state
        .streamerbot
        .lock()
        .map(|s| s.clone())
        .map_err(|_| "Streamer.bot status unavailable".to_owned())
}

#[tauri::command]
fn set_streamerbot(state: tauri::State<'_, AppState>, enabled: bool) -> Res<Settings> {
    let mut s = lock(&state)?;
    s.streamerbot.enabled = enabled;
    save(&state, &s)?;
    Ok(s.clone())
}

#[tauri::command]
fn chains_get() -> Res<String> {
    automation::chains_json(&automation::current())
}

/// Validate and save chains JSON (also used for import); the engine reloads immediately.
#[tauri::command]
fn chains_save(state: tauri::State<'_, AppState>, json: String) -> Res<usize> {
    let path = state.path.with_file_name("chains.json");
    automation::save(&path, &json)
}

/// Turn OBS control on or off.
#[tauri::command]
fn set_obs(state: tauri::State<'_, AppState>, enabled: bool) -> Res<Settings> {
    let mut s = lock(&state)?;
    s.obs.enabled = enabled;
    save(&state, &s)?;
    Ok(s.clone())
}

/// Store the obs-websocket password in the keychain (empty = forget it). It is never returned.
#[tauri::command]
fn set_obs_password(state: tauri::State<'_, AppState>, password: String) -> Res<()> {
    if password.is_empty() {
        state.secrets.delete(Secret::ObsPassword).map_err(|e| e.to_string())
    } else if password.len() > 256 {
        Err("password is too long".into())
    } else {
        state.secrets.set(Secret::ObsPassword, &password).map_err(|e| e.to_string())
    }
}

/// Try OBS now: switch to the given scene.
#[tauri::command]
async fn obs_test(state: tauri::State<'_, AppState>, scene: String) -> Res<()> {
    let url = lock(&state)?.obs.url.clone();
    let password = state.secrets.get(Secret::ObsPassword).ok().flatten();
    blocking(move || bys_obs::run(&url, password.as_deref(), &bys_obs::ObsAction::Scene(scene))).await
}

/// Turn the local API on or off.
#[tauri::command]
fn set_local_api(state: tauri::State<'_, AppState>, enabled: bool) -> Res<Settings> {
    let mut s = lock(&state)?;
    s.local_api = enabled;
    save(&state, &s)?;
    Ok(s.clone())
}

/// The local API token, for the owner to copy into their tool. `rotate` replaces it first.
#[tauri::command]
fn local_api_token(state: tauri::State<'_, AppState>, rotate: bool) -> Res<String> {
    let mut token = state.api_token.lock().map_err(|_| "local API unavailable".to_owned())?;
    if rotate {
        let t = overlay::new_token()?;
        state.secrets.set(Secret::LocalApiToken, &t).map_err(|e| e.to_string())?;
        *token = t;
    }
    Ok(token.clone())
}

/// Emergency stop (`on`) or manual re-arm; returns whether automations are stopped.
#[tauri::command]
fn emergency_stop(on: Option<bool>) -> bool {
    match on {
        Some(true) => automation::emergency_stop(),
        Some(false) => automation::rearm(),
        None => {}
    }
    automation::is_stopped()
}

#[derive(Serialize)]
struct OutputLimitsRow {
    output: String,
    limits: bys_store::OutputLimitSettings,
}

/// Safety limits for every automation output (built-in defaults plus the owner's changes).
#[tauri::command]
fn output_limits(state: tauri::State<'_, AppState>) -> Res<Vec<OutputLimitsRow>> {
    let s = lock(&state)?;
    Ok(automation::limits_view(&s.output_limits)
        .into_iter()
        .map(|(output, limits)| OutputLimitsRow { output, limits })
        .collect())
}

/// Owner-only: change one output's limits; applies immediately and is saved.
#[tauri::command]
fn set_output_limits(state: tauri::State<'_, AppState>, output: String, limits: bys_store::OutputLimitSettings) -> Res<()> {
    if !automation::OUTPUTS.contains(&output.as_str()) {
        return Err("unknown output".into());
    }
    let mut s = lock(&state)?;
    s.output_limits.insert(output, limits);
    save(&state, &s)?;
    automation::set_limits(&s.output_limits, s.haptics.consent);
    Ok(())
}

/// The current VRChat avatar and its parameters (needs VRChat input on).
#[tauri::command]
fn vrchat_avatar(state: tauri::State<'_, AppState>) -> Res<vrchat_in::AvatarState> {
    state.avatar.lock().map(|a| a.clone()).map_err(|_| "VRChat input unavailable".to_owned())
}

#[tauri::command]
fn set_vrchat_input(state: tauri::State<'_, AppState>, enabled: bool, oscquery: Option<bool>) -> Res<Settings> {
    let mut s = lock(&state)?;
    s.vrchat_input = enabled;
    if let Some(q) = oscquery {
        s.vrchat_oscquery = q;
    }
    save(&state, &s)?;
    Ok(s.clone())
}

#[tauri::command]
fn inputs_get() -> Res<String> {
    vrchat_in::rules_json()
}

/// Validate and save live input rules (`inputs.json`); they apply immediately.
#[tauri::command]
fn inputs_save(state: tauri::State<'_, AppState>, json: String) -> Res<usize> {
    vrchat_in::save_rules(&state.path.with_file_name("inputs.json"), &json)
}

/// Haptics consent (blueprint §8): both confirmations turn haptics on; anything else turns them
/// off (and stops every device). The `intiface` output still starts disabled in the safety limits.
#[tauri::command]
fn set_haptics(state: tauri::State<'_, AppState>, adult: bool, controls_device: bool, url: Option<String>) -> Res<Settings> {
    let mut s = lock(&state)?;
    if let Some(u) = url.map(|u| u.trim().to_owned()).filter(|u| !u.is_empty()) {
        if u.len() > 64 || !(u.starts_with("ws://127.0.0.1:") || u.starts_with("ws://localhost:")) {
            return Err("Intiface's address must be ws://127.0.0.1:port".into());
        }
        s.haptics.intiface_url = u;
    }
    if !(adult && controls_device) {
        automation::stop_devices();
    }
    s.haptics.consent = adult && controls_device;
    save(&state, &s)?;
    intiface::set_url(if s.haptics.consent { &s.haptics.intiface_url } else { "" });
    automation::set_limits(&s.output_limits, s.haptics.consent);
    Ok(s.clone())
}

#[tauri::command]
fn variables_get() -> Res<String> {
    automation::vars_json()
}

/// Owner edit of variables (`variables.json`), e.g. to reset a goal; applies immediately.
#[tauri::command]
fn variables_save(json: String) -> Res<usize> {
    automation::save_vars(&json)
}

/// Newer published release, if any (`force` checks even when automatic checks are off).
#[tauri::command]
async fn update_check(state: tauri::State<'_, AppState>, force: bool) -> Res<Option<update::Update>> {
    if !force && !lock(&state)?.check_updates {
        return Ok(None);
    }
    blocking(update::check).await
}

#[tauri::command]
fn set_check_updates(state: tauri::State<'_, AppState>, on: bool) -> Res<Settings> {
    let mut s = lock(&state)?;
    s.check_updates = on;
    save(&state, &s)?;
    Ok(s.clone())
}

/// Import a pasted PearConnect `.env`: settings are saved, the Pear Desktop token goes to the
/// keychain, and the report says what was skipped and why. Secrets are never returned.
#[tauri::command]
fn import_pearconnect(state: tauri::State<'_, AppState>, env: String) -> Res<import::Report> {
    if env.len() > 64 * 1024 {
        return Err("that file is too large for a PearConnect .env".into());
    }
    let mut s = lock(&state)?;
    let mut next = s.clone();
    let (secrets, report) = import::plan(&import::parse_env(&env), &mut next);
    for (which, value) in secrets {
        state.secrets.set(which, &value).map_err(|e| e.to_string())?;
    }
    *s = next;
    save(&state, &s)?;
    Ok(report)
}

/// Guided setup check: what's ready and what to do next.
#[tauri::command]
fn setup_check(state: tauri::State<'_, AppState>) -> Res<Vec<setup::Check>> {
    let (session, pear_enabled) = {
        let s = lock(&state)?;
        let cred = state.secrets.get(Secret::SessionCredential).ok().flatten().is_some();
        (s.session_code.is_some() && cred, s.pear.enabled)
    };
    let player = state.player.lock().map(|p| p.state.clone()).unwrap_or_default();
    let twitch = state.twitch.status.lock().map(|s| s.state.clone()).unwrap_or_default();
    let youtube = state.youtube.status.lock().map(|s| s.state.clone()).unwrap_or_default();
    let tikfinity = state.tikfinity.lock().map(|s| s.state.clone()).unwrap_or_default();
    let streamerbot = state.streamerbot.lock().map(|s| s.state.clone()).unwrap_or_default();
    Ok(setup::run(&setup::Inputs {
        session,
        pear_enabled,
        player: &player,
        twitch: &twitch,
        youtube: &youtube,
        tikfinity: &tikfinity,
        streamerbot: &streamerbot,
        automations: automation::current().len(),
    }))
}

fn main() {
    let result = tauri::Builder::default()
        .setup(|app| {
            let dir = app.path().app_config_dir().map_err(|e| e.to_string())?;
            let path = dir.join("settings.json");
            // A damaged settings file is reported, not overwritten: start with defaults in memory only.
            let settings = Settings::load(&path).unwrap_or_default();
            #[cfg(any(windows, target_os = "linux"))]
            let secrets: Arc<dyn Secrets> = Arc::new(bys_store::Keychain::new());
            #[cfg(not(any(windows, target_os = "linux")))]
            let secrets: Arc<dyn Secrets> = Arc::new(bys_store::MemorySecrets::default());
            let settings = Arc::new(Mutex::new(settings));
            let player = Arc::new(Mutex::new(playback::PlayerStatus::default()));
            let presence = Arc::new(Mutex::new(bys_discord::PresenceInput::default()));
            playback::spawn(settings.clone(), secrets.clone(), player.clone(), presence.clone());
            presence::spawn(settings.clone(), presence.clone());
            // Automation engine (chains come from the Phase 3 editor; none yet).
            audit::init(&dir);
            // Saved chains; a damaged file is reported and nothing runs (the file is left as is).
            let chains = automation::load(&dir.join("chains.json")).unwrap_or_else(|e| {
                eprintln!("BetterYTS Stream: {e}");
                Vec::new()
            });

            // Local overlay: reuse the saved token, or make one and keep it in the keychain.
            let overlay_token = match secrets.get(Secret::OverlayToken).ok().flatten() {
                Some(t) => t,
                None => {
                    let t = overlay::new_token()?;
                    secrets.set(Secret::OverlayToken, &t).map_err(|e| e.to_string())?;
                    t
                }
            };
            overlay::spawn(overlay_token, presence.clone());
            // Local API: same token handling, off until the owner turns it on.
            let api_token = match secrets.get(Secret::LocalApiToken).ok().flatten() {
                Some(t) => t,
                None => {
                    let t = overlay::new_token()?;
                    secrets.set(Secret::LocalApiToken, &t).map_err(|e| e.to_string())?;
                    t
                }
            };
            let api_token = Arc::new(Mutex::new(api_token));
            let api_settings = settings.clone();
            local_api::spawn(api_token.clone(), move || api_settings.lock().is_ok_and(|s| s.local_api));
            let twitch = Arc::new(twitch::Shared {
                settings: settings.clone(),
                path: path.clone(),
                secrets: secrets.clone(),
                status: Arc::new(Mutex::new(twitch::TwitchStatus::default())),
                presence: presence.clone(),
                live: Mutex::new(None),
                last_reply: Mutex::new(None),
            });
            twitch::spawn(twitch.clone());
            let chat_twitch = twitch.clone();
            let (obs_settings, obs_secrets) = (settings.clone(), secrets.clone());
            let obs = Box::new(move |action: bys_obs::ObsAction| {
                let Some(cfg) = obs_settings.lock().ok().map(|s| s.obs.clone()).filter(|o| o.enabled) else {
                    return;
                };
                let password = obs_secrets.get(Secret::ObsPassword).ok().flatten();
                if let Err(e) = bys_obs::run(&cfg.url, password.as_deref(), &action) {
                    eprintln!("BetterYTS Stream: OBS: {e}");
                }
            });
            let (limits, haptics) = settings.lock().map(|s| (s.output_limits.clone(), s.haptics.clone())).unwrap_or_default();
            intiface::set_url(if haptics.consent { &haptics.intiface_url } else { "" });
            automation::init(
                presence.clone(),
                chains,
                &limits,
                haptics.consent,
                Box::new(move |t: &str| twitch::reply(&chat_twitch, t)),
                obs,
            )?;
            automation::load_vars(&dir.join("variables.json"));
            let youtube = Arc::new(youtube::Shared {
                settings: settings.clone(),
                path: path.clone(),
                secrets: secrets.clone(),
                status: Arc::new(Mutex::new(youtube::YouTubeStatus::default())),
                presence: presence.clone(),
            });
            youtube::spawn(youtube.clone());
            vrchat_in::load_rules(&dir.join("inputs.json"));
            let avatar = Arc::new(Mutex::new(vrchat_in::AvatarState::default()));
            let vr_settings = settings.clone();
            vrchat_in::spawn(avatar.clone(), move || {
                vr_settings.lock().ok().filter(|s| s.vrchat_input).map(|s| s.vrchat_oscquery)
            });
            let sb_status = Arc::new(Mutex::new(streamerbot::SbStatus::default()));
            streamerbot::spawn(settings.clone(), secrets.clone(), sb_status.clone());
            let tikfinity_status = Arc::new(Mutex::new(tikfinity::TikFinityStatus::default()));
            tikfinity::spawn(Arc::new(tikfinity::Shared {
                settings: settings.clone(),
                secrets: secrets.clone(),
                status: tikfinity_status.clone(),
                presence: presence.clone(),
            }));
            let world_status = Arc::new(Mutex::new(world::WorldStatus::default()));
            world::spawn(settings.clone(), secrets.clone(), world_status.clone());
            // Tray: emergency stop is always one click away, even with the window hidden.
            let stop = tauri::menu::MenuItem::with_id(app, "estop", "Emergency stop", true, None::<&str>)?;
            let show = tauri::menu::MenuItem::with_id(app, "show", "Show BetterYTS Stream", true, None::<&str>)?;
            let mut tray = tauri::tray::TrayIconBuilder::new()
                .tooltip("BetterYTS Stream")
                .menu(&tauri::menu::Menu::with_items(app, &[&stop, &show])?)
                .on_menu_event(|app, ev| match ev.id().as_ref() {
                    "estop" => automation::emergency_stop(),
                    "show" => {
                        if let Some(w) = app.get_webview_window("main") {
                            let _ = w.show().and_then(|()| w.set_focus());
                        }
                    }
                    _ => {}
                });
            if let Some(icon) = app.default_window_icon() {
                tray = tray.icon(icon.clone());
            }
            tray.build(app)?;
            app.manage(AppState {
                settings,
                path,
                secrets,
                player,
                presence,
                twitch,
                tikfinity: tikfinity_status,
                world: world_status,
                streamerbot: sb_status,
                api_token,
                youtube,
                avatar,
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_settings,
            save_profile,
            create_session,
            connect_session,
            forget_session,
            queue_state,
            moderate,
            set_live,
            set_kinds,
            end_session,
            player_status,
            pear_connect,
            pear_disconnect,
            set_discord,
            twitch_connect,
            twitch_status,
            twitch_disconnect,
            tikfinity_status,
            set_tikfinity,
            world_status,
            set_world,
            set_twitch_replies,
            overlay_url,
            streamerbot_status,
            set_streamerbot,
            chains_get,
            chains_save,
            set_obs,
            set_obs_password,
            obs_test,
            set_local_api,
            local_api_token,
            youtube_connect,
            youtube_status,
            youtube_disconnect,
            emergency_stop,
            output_limits,
            set_output_limits,
            vrchat_avatar,
            set_vrchat_input,
            inputs_get,
            inputs_save,
            set_haptics,
            variables_get,
            variables_save,
            update_check,
            set_check_updates,
            import_pearconnect,
            setup_check
        ])
        .run(tauri::generate_context!());
    if let Err(e) = result {
        eprintln!("BetterYTS Stream could not start: {e}");
        std::process::exit(1);
    }
}
