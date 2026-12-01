//! Automation plumbing: every source event goes through `bys_core::Engine` (trigger match →
//! cooldowns → planner → safety governor). Outputs wired so far: `console` (text shown as the last
//! trigger in the console, Discord presence and the overlay). Chains are loaded by the Phase 3
//! editor; until then the chain list is empty and nothing runs.

use bys_core::chain::{Chain, Command, XorShift};
use bys_core::event::Event;
use bys_core::governor::{Governor, OutputLimits};
use bys_core::{Engine, Outcome};
use bys_discord::PresenceInput;
use bys_store::OutputLimitSettings;
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

type Sink = Box<dyn Fn(&str) + Send + Sync>;

struct State {
    engine: Mutex<Engine>,
    presence: Arc<Mutex<PresenceInput>>,
    /// Posts to Twitch chat (honours the Replies switch and its rate limit).
    chat: Sink,
    /// Runs one OBS action (loopback obs-websocket, password from the keychain).
    obs: Box<dyn Fn(bys_obs::ObsAction) + Send + Sync>,
}

static STATE: OnceLock<State> = OnceLock::new();

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// Outputs automation text can go to.
/// `obs.scene` text = scene name; `obs.text` text = "Source name|text".
/// `vrchat.chatbox` text = chatbox message; `vrchat.param` text = "Name=value".
/// `intiface*` = haptics (vibrate / rotate / oscillate / linear): Level commands only, physical
/// limits, and they need the owner's consent.
/// `var.set` / `var.add` = variables (`Set { name, value }`; applied by the engine when accepted).
pub const OUTPUTS: [&str; 13] = [
    "console",
    "twitch.chat",
    "overlay.alert",
    "obs.scene",
    "obs.text",
    "vrchat.chatbox",
    "vrchat.param",
    "intiface",
    "intiface.rotate",
    "intiface.oscillate",
    "intiface.linear",
    "var.set",
    "var.add",
];

/// Haptic outputs (Intiface): they only take governor-checked levels.
fn haptic(output: &str) -> bool {
    crate::intiface::actuator(output).is_some()
}

/// Text actions (delay ms, output, text) from one event's accepted plans.
#[cfg(test)]
pub fn texts(engine: &mut Engine, ev: &Event, now: u64) -> Vec<(u64, String, String)> {
    let mut rng = XorShift::new(now ^ 0x5bd1_e995);
    accepted_texts(engine.handle(ev, now, &mut rng))
}

fn accepted_texts(outcomes: Vec<Outcome>) -> Vec<(u64, String, String)> {
    outcomes
        .into_iter()
        .filter_map(|o| if let Outcome::Accepted { plan, .. } = o { Some(plan) } else { None })
        .flat_map(|plan| plan.actions)
        .filter_map(|p| {
            let payload = match (p.action.output.as_str(), p.action.command) {
                // Haptics only take governor-checked levels (never text, which could carry a level).
                (o, Command::Level { level, duration_ms }) if haptic(o) => format!("{level}:{duration_ms}"),
                (o, Command::Stop) if haptic(o) => "stop".into(),
                (o, _) if haptic(o) => return None,
                (o, Command::Text(t)) if OUTPUTS.contains(&o) => t.chars().take(200).collect(),
                _ => return None,
            };
            Some((p.at_ms, p.action.output, payload))
        })
        .collect()
}

pub const CHAINS_SCHEMA: u32 = 1;
pub const MAX_CHAINS_FILE: usize = 512 * 1024;

#[derive(serde::Serialize, serde::Deserialize)]
struct ChainsFile {
    schema: u32,
    chains: Vec<Chain>,
}

/// Parse and validate chains JSON (size cap; serde_json's nesting limit; engine validation).
pub fn parse_chains(json: &str) -> Result<Vec<Chain>, String> {
    if json.len() > MAX_CHAINS_FILE {
        return Err("chains file is larger than 512 KB".into());
    }
    let f: ChainsFile = serde_json::from_str(json).map_err(|e| format!("chains file is invalid: {e}"))?;
    if f.schema != CHAINS_SCHEMA {
        return Err(format!("chains file schema {} isn't supported", f.schema));
    }
    Engine::default().set_chains(f.chains.clone())?;
    Ok(f.chains)
}

pub fn chains_json(chains: &[Chain]) -> Result<String, String> {
    serde_json::to_string_pretty(&ChainsFile {
        schema: CHAINS_SCHEMA,
        chains: chains.to_vec(),
    })
    .map_err(|e| e.to_string())
}

/// Missing file = no chains. A damaged file is an error and is left untouched.
pub fn load(path: &Path) -> Result<Vec<Chain>, String> {
    match std::fs::read_to_string(path) {
        Ok(s) => parse_chains(&s),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Vec::new()),
        Err(e) => Err(e.to_string()),
    }
}

/// Validate, save atomically, then swap the engine's chains.
pub fn save(path: &Path, json: &str) -> Result<usize, String> {
    let chains = parse_chains(json)?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, chains_json(&chains)?).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    if let Some(state) = STATE.get() {
        state.engine.lock().map_err(|_| "engine unavailable".to_owned())?.set_chains(chains.clone())?;
    }
    Ok(chains.len())
}

pub fn current() -> Vec<Chain> {
    STATE.get().and_then(|s| s.engine.lock().ok().map(|e| e.chains().to_vec())).unwrap_or_default()
}

/// Built-in limits per output (digital outputs: enabled, bounded rate).
pub fn default_limits(output: &str) -> OutputLimits {
    if haptic(output) {
        return OutputLimits::physical_default();
    }
    let max_per_minute = match output {
        "obs.scene" => 10,
        "twitch.chat" | "vrchat.chatbox" => 20,
        "obs.text" | "console" => 30,
        "var.set" | "var.add" => 120,
        _ => 60,
    };
    OutputLimits {
        max_per_minute,
        ..OutputLimits::digital_default()
    }
}

/// The owner's settings on top of an output's built-in limits, bounded to sane ranges. The device
/// class (physical / electrical) always comes from the built-in limits.
pub fn apply(base: OutputLimits, o: &OutputLimitSettings) -> OutputLimits {
    OutputLimits {
        enabled: o.enabled,
        audience_may_trigger: o.audience_may_trigger,
        max_per_minute: o.max_per_minute.min(600),
        min_spacing_ms: o.min_spacing_ms.min(600_000),
        max_level: if o.max_level.is_finite() { o.max_level.clamp(0.0, 1.0) } else { 0.0 },
        max_duration_ms: o.max_duration_ms.min(600_000),
        clamp: o.clamp,
        ..base
    }
}

/// Current limits for every output, as the console shows them.
pub fn limits_view(overrides: &BTreeMap<String, OutputLimitSettings>) -> Vec<(String, OutputLimitSettings)> {
    OUTPUTS
        .iter()
        .map(|o| {
            let l = overrides.get(*o).map_or_else(|| default_limits(o), |s| apply(default_limits(o), s));
            let view = OutputLimitSettings {
                enabled: l.enabled,
                audience_may_trigger: l.audience_may_trigger,
                max_per_minute: l.max_per_minute,
                min_spacing_ms: l.min_spacing_ms,
                max_level: l.max_level,
                max_duration_ms: l.max_duration_ms,
                clamp: l.clamp,
            };
            ((*o).to_owned(), view)
        })
        .collect()
}

/// Physical outputs stay disabled without the owner's haptics consent, whatever the limits say.
fn configure_all(g: &mut Governor, overrides: &BTreeMap<String, OutputLimitSettings>, consent: bool) {
    for o in OUTPUTS {
        let base = default_limits(o);
        let mut l = overrides.get(o).map_or(base.clone(), |s| apply(base, s));
        l.enabled &= consent || !l.physical;
        g.configure(o, l);
    }
}

fn governor(overrides: &BTreeMap<String, OutputLimitSettings>, consent: bool) -> Governor {
    let mut g = Governor::new();
    configure_all(&mut g, overrides, consent);
    g
}

/// Owner changed limits in the console: reconfigure the live governor (rate history is kept).
pub fn set_limits(overrides: &BTreeMap<String, OutputLimitSettings>, consent: bool) {
    if let Some(Ok(mut e)) = STATE.get().map(|s| s.engine.lock()) {
        configure_all(&mut e.governor, overrides, consent);
    }
}

pub fn init(
    presence: Arc<Mutex<PresenceInput>>,
    chains: Vec<Chain>,
    limits: &BTreeMap<String, OutputLimitSettings>,
    consent: bool,
    chat: Sink,
    obs: Box<dyn Fn(bys_obs::ObsAction) + Send + Sync>,
) -> Result<(), String> {
    let governor = governor(limits, consent);
    let mut engine = Engine::new(governor);
    engine.set_chains(chains)?;
    let _ = STATE.set(State {
        engine: Mutex::new(engine),
        presence,
        chat,
        obs,
    });
    Ok(())
}

pub const VARS_SCHEMA: u32 = 1;
static VARS_PATH: OnceLock<std::path::PathBuf> = OnceLock::new();
static VARS_SAVED: Mutex<BTreeMap<String, f64>> = Mutex::new(BTreeMap::new());

#[derive(serde::Serialize, serde::Deserialize)]
struct VarsFile {
    schema: u32,
    vars: BTreeMap<String, f64>,
}

/// Parse `variables.json` (owner edits or the saved file); invalid entries are dropped by the engine.
pub fn parse_vars(json: &str) -> Result<BTreeMap<String, f64>, String> {
    if json.len() > 64 * 1024 {
        return Err("variables file is larger than 64 KB".into());
    }
    let f: VarsFile = serde_json::from_str(json).map_err(|e| format!("variables are invalid: {e}"))?;
    if f.schema != VARS_SCHEMA {
        return Err(format!("variables schema {} isn't supported", f.schema));
    }
    let mut e = Engine::default();
    e.set_vars(f.vars);
    Ok(e.vars().clone())
}

pub fn vars_json() -> Result<String, String> {
    let vars = STATE.get().and_then(|s| s.engine.lock().ok().map(|e| e.vars().clone())).unwrap_or_default();
    serde_json::to_string_pretty(&VarsFile { schema: VARS_SCHEMA, vars }).map_err(|e| e.to_string())
}

/// Write `variables.json` atomically when the values changed since the last write.
fn persist_vars(vars: &BTreeMap<String, f64>) {
    let (Some(path), Ok(mut saved)) = (VARS_PATH.get(), VARS_SAVED.lock()) else {
        return;
    };
    if *saved == *vars {
        return;
    }
    let body = serde_json::to_string_pretty(&VarsFile {
        schema: VARS_SCHEMA,
        vars: vars.clone(),
    })
    .unwrap_or_default();
    let tmp = path.with_extension("json.tmp");
    match std::fs::write(&tmp, body).and_then(|()| std::fs::rename(&tmp, path)) {
        Ok(()) => *saved = vars.clone(),
        Err(e) => eprintln!("BetterYTS Stream: variables: {e}"),
    }
}

/// Load saved variables at start (missing file = none; a damaged file is reported and kept).
pub fn load_vars(path: &std::path::Path) {
    let _ = VARS_PATH.set(path.to_owned());
    let vars = match std::fs::read_to_string(path) {
        Ok(s) => parse_vars(&s).unwrap_or_else(|e| {
            eprintln!("BetterYTS Stream: {e}");
            BTreeMap::new()
        }),
        Err(_) => BTreeMap::new(),
    };
    if let Ok(mut saved) = VARS_SAVED.lock() {
        *saved = vars.clone();
    }
    if let Some(Ok(mut e)) = STATE.get().map(|s| s.engine.lock()) {
        e.set_vars(vars);
    }
}

/// Owner edit (e.g. reset a goal): validate, apply, save.
pub fn save_vars(json: &str) -> Result<usize, String> {
    let vars = parse_vars(json)?;
    let n = vars.len();
    let state = STATE.get().ok_or("automation isn't running")?;
    let mut e = state.engine.lock().map_err(|_| "engine unavailable".to_owned())?;
    e.set_vars(vars);
    persist_vars(e.vars());
    Ok(n)
}

/// Feed one source event; each text goes to its output at its planned time.
pub fn feed(ev: &Event) {
    let Some(state) = STATE.get() else { return };
    let now = now_ms();
    let mut rng = XorShift::new(now ^ 0x5bd1_e995);
    if let Ok(outcomes) = state.engine.lock().map(|mut e| {
        let o = e.handle(ev, now, &mut rng);
        persist_vars(e.vars());
        o
    }) {
        crate::audit::outcomes(now, ev, &outcomes);
        dispatch(accepted_texts(outcomes));
    }
}

/// Run one chain by ID (local API): same trigger match, cooldowns and governor as any event.
/// Returns "accepted", "cooldown", "refused", "plan_failed" or "no_match".
pub fn run_chain(id: &str, ev: &Event) -> &'static str {
    let Some(state) = STATE.get() else { return "no_match" };
    let now = now_ms();
    let Ok(outcome) = state.engine.lock().map(|mut e| {
        let o = e.handle_chain(id, ev, now, &mut XorShift::new(now ^ 0x9e37_79b9));
        persist_vars(e.vars());
        o
    }) else {
        return "no_match";
    };
    let status = match &outcome {
        Some(Outcome::Accepted { .. }) => "accepted",
        Some(Outcome::Cooldown { .. }) => "cooldown",
        Some(Outcome::Refused { .. }) => "refused",
        Some(Outcome::PlanFailed { .. }) => "plan_failed",
        None => "no_match",
    };
    let outcomes: Vec<Outcome> = outcome.into_iter().collect();
    crate::audit::outcomes(now, ev, &outcomes);
    dispatch(accepted_texts(outcomes));
    status
}

/// Live-input follow level (`vrchat.param:Name` or another output) as a one-action plan through
/// the governor (audience origin), then run at once. Refused levels are dropped.
pub fn follow(target: &str, value: f32) {
    let Some(state) = STATE.get() else { return };
    let (output, text) = match target.split_once(':') {
        Some((o, name)) => (o, format!("{name}={value:.3}")),
        None => (target, format!("{value:.3}")),
    };
    if !OUTPUTS.contains(&output) {
        return;
    }
    // Haptics follow as 1 s levels (re-sent as the input moves); the governor checks level and rate.
    let (command, text) = if haptic(output) {
        (
            Command::Level {
                level: value,
                duration_ms: 1000,
            },
            format!("{value}:1000"),
        )
    } else {
        (Command::Text(text.clone()), text)
    };
    let plan = bys_core::chain::Plan {
        actions: vec![bys_core::chain::Planned {
            at_ms: 0,
            action: bys_core::chain::Action {
                output: output.to_owned(),
                command,
            },
        }],
        length_ms: 0,
    };
    let now = now_ms();
    let Ok(checked) = state
        .engine
        .lock()
        .map(|mut e| e.governor.check(&plan, bys_core::governor::Origin::Audience, now))
    else {
        return;
    };
    if checked.is_ok() {
        schedule(vec![(0, output.to_owned(), text)], Arc::new(execute));
    }
}

/// Bumped by the emergency stop: actions scheduled under an older value never run.
static STOP_GEN: AtomicU64 = AtomicU64::new(0);

/// Emergency stop: the governor refuses every new plan until [`rearm`], and every action still
/// waiting on a delay is dropped.
pub fn emergency_stop() {
    STOP_GEN.fetch_add(1, Ordering::SeqCst);
    crate::audit::owner(now_ms(), "emergency_stop");
    stop_devices();
    if let Some(Ok(mut e)) = STATE.get().map(|s| s.engine.lock()) {
        e.governor.emergency_stop();
    }
}

/// Explicit stop to every haptic device (emergency stop, consent withdrawn).
pub fn stop_devices() {
    let url = crate::intiface::url();
    if url.is_empty() {
        return;
    }
    std::thread::spawn(move || {
        if let Err(e) = crate::intiface::stop_all(&url) {
            eprintln!("BetterYTS Stream: Intiface stop: {e}");
        }
    });
}

/// Manual re-arm after an emergency stop (owner only, from the console).
pub fn rearm() {
    crate::audit::owner(now_ms(), "rearm");
    if let Some(Ok(mut e)) = STATE.get().map(|s| s.engine.lock()) {
        e.governor.rearm();
    }
}

pub fn is_stopped() -> bool {
    STATE.get().and_then(|s| s.engine.lock().ok().map(|e| e.governor.is_stopped())).unwrap_or(false)
}

fn dispatch(list: Vec<(u64, String, String)>) {
    schedule(list, Arc::new(execute));
}

type Exec = Arc<dyn Fn(String, String) + Send + Sync>;

/// Run each action after its delay unless an emergency stop happened in between.
fn schedule(list: Vec<(u64, String, String)>, exec: Exec) {
    let generation = STOP_GEN.load(Ordering::SeqCst);
    for (delay, output, text) in list {
        let exec = exec.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(delay));
            if STOP_GEN.load(Ordering::SeqCst) == generation {
                exec(output, text);
            }
        });
    }
}

fn execute(output: String, text: String) {
    let Some(state) = STATE.get() else { return };
    match output.as_str() {
        o if haptic(o) => {
            let url = crate::intiface::url();
            let kind = crate::intiface::actuator(o).unwrap_or("Vibrate");
            let generation = STOP_GEN.load(Ordering::SeqCst);
            let result = match text.split_once(':').map(|(l, d)| (l.parse::<f32>(), d.parse::<u32>())) {
                _ if url.is_empty() => Err("haptics are off".to_owned()),
                Some((Ok(level), Ok(ms))) => crate::intiface::actuate(&url, kind, level, ms, &|| STOP_GEN.load(Ordering::SeqCst) != generation),
                _ => crate::intiface::stop_all(&url),
            };
            if let Err(e) = result {
                eprintln!("BetterYTS Stream: Intiface: {e}");
            }
        }
        "twitch.chat" => (state.chat)(&text),
        "overlay.alert" => crate::overlay::set_alert(text),
        "obs.scene" => (state.obs)(bys_obs::ObsAction::Scene(text)),
        "vrchat.chatbox" | "vrchat.param" => {
            let msg = if output == "vrchat.chatbox" {
                crate::vrchat::chatbox(&text)
            } else {
                crate::vrchat::param(&text)
            };
            if let Err(e) = msg.and_then(|m| crate::vrchat::send(&m, crate::vrchat::VRCHAT_OSC)) {
                eprintln!("BetterYTS Stream: VRChat OSC: {e}");
            }
        }
        "obs.text" => {
            if let Some((source, value)) = text.split_once('|') {
                (state.obs)(bys_obs::ObsAction::Text(source.trim().to_owned(), value.to_owned()));
            }
        }
        _ => {
            if let Ok(mut p) = state.presence.lock() {
                p.last_trigger = Some(text);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]
    use super::*;
    use bys_core::chain::{Action, Step, Trigger};
    use bys_core::condition::Cond;
    use bys_core::event::{EventKind, Platform, RawEvent, Role};

    #[test]
    fn chains_round_trip_and_bad_files_are_refused() {
        let json = r#"{"schema":1,"chains":[{"id":"thanks","name":"Thank gifters","enabled":true,
            "trigger":{"kinds":["gift"],"platforms":["tiktok"],"when":{"ge":[{"field":"amount"},{"const":10}]}},
            "steps":[{"do":{"output":"console","command":{"text":"Thank you!"}}},{"delay":{"ms":500}},
                     {"random":[[1,[{"do":{"output":"console","command":{"text":"Big gift!"}}}]]]}],
            "cooldown_ms":0,"per_user_cooldown_ms":5000}]}"#;
        let chains = parse_chains(json).unwrap();
        assert_eq!(chains[0].trigger.platforms, vec![bys_core::event::Platform::TikTok]);
        assert_eq!(parse_chains(&chains_json(&chains).unwrap()).unwrap(), chains, "round trip");
        assert!(parse_chains(r#"{"schema":2,"chains":[]}"#).is_err());
        assert!(parse_chains(&json.replace("\"id\":\"thanks\"", "\"id\":\"\"")).is_err(), "empty id");
        assert!(parse_chains(&"x".repeat(MAX_CHAINS_FILE + 1)).is_err());
        let deep = format!(
            "{{\"schema\":1,\"chains\":[{{\"id\":\"d\",\"name\":\"d\",\"enabled\":true,\"trigger\":{{\"kinds\":[\"gift\"],\"platforms\":[],\"when\":{}\"always\"{}}},\"steps\":[],\"cooldown_ms\":0,\"per_user_cooldown_ms\":0}}]}}",
            "{\"not\":".repeat(300),
            "}".repeat(300)
        );
        assert!(parse_chains(&deep).is_err(), "deep nesting refused");
    }

    /// Exactly what the Automations editor saves (captured from ui/automations.js), so the UI and
    /// the Rust schema can't drift apart.
    #[test]
    fn editor_payload_parses() {
        let ui = r#"{"schema":1,"chains":[{"id":"adv","name":"Imported raid party","enabled":true,"trigger":{"kinds":["raid"],"platforms":[],"when":"always"},"steps":[{"random":[[1,[]]]}],"cooldown_ms":0,"per_user_cooldown_ms":0},{"id":"cmwwik5fy","name":"Thank gifters <b>x</b>","enabled":true,"trigger":{"kinds":["gift"],"platforms":["tiktok"],"when":{"ge":[{"field":"amount"},{"const":10}]}},"steps":[{"do":{"output":"console","command":{"text":"Thank you!"}}},{"delay":{"ms":1500}},{"do":{"output":"console","command":{"text":"Gift goal +1"}}}],"cooldown_ms":0,"per_user_cooldown_ms":0}]}"#;
        let chains = parse_chains(ui).unwrap();
        assert_eq!(chains.len(), 2);
        assert_eq!(chains[1].steps.len(), 3);
    }

    #[test]
    fn gift_chain_reaches_the_console_through_the_governor() {
        let mut g = Governor::new();
        g.configure("console", OutputLimits::digital_default());
        let mut e = Engine::new(g);
        let say = |t: &str| {
            Step::Do(Action {
                output: "console".into(),
                command: Command::Text(t.into()),
            })
        };
        let toy = Step::Do(Action {
            output: "toy".into(),
            command: Command::Text("buzz".into()),
        });
        e.set_chains(vec![
            Chain {
                id: "thanks".into(),
                name: "Thank gifters".into(),
                enabled: true,
                trigger: Trigger {
                    kinds: vec![EventKind::Gift],
                    platforms: vec![],
                    when: Cond::Always,
                },
                steps: vec![say("Thank you!"), Step::Delay { ms: 500 }, say("Gift goal +1")],
                cooldown_ms: 0,
                per_user_cooldown_ms: 0,
            },
            Chain {
                id: "unsafe".into(),
                name: "x".into(),
                enabled: true,
                trigger: Trigger {
                    kinds: vec![EventKind::Gift],
                    platforms: vec![],
                    when: Cond::Always,
                },
                steps: vec![toy],
                cooldown_ms: 0,
                per_user_cooldown_ms: 0,
            },
        ])
        .unwrap();
        let gift = Event::new(
            Platform::TikTok,
            EventKind::Gift,
            RawEvent {
                id: "g1",
                actor: Some(("1", "fan", Role::Viewer)),
                amount: 5.0,
                ..Default::default()
            },
        )
        .unwrap();
        let out = texts(&mut e, &gift, 1_000);
        assert_eq!(
            out,
            vec![(0, "console".into(), "Thank you!".into()), (500, "console".into(), "Gift goal +1".into())],
            "unknown outputs are refused by the governor"
        );
    }

    #[test]
    fn new_outputs_pass_the_governor() {
        let mut g = Governor::new();
        for o in OUTPUTS {
            g.configure(o, OutputLimits::digital_default());
        }
        let mut e = Engine::new(g);
        let step = |o: &str| {
            Step::Do(Action {
                output: o.into(),
                command: Command::Text(o.into()),
            })
        };
        e.set_chains(vec![Chain {
            id: "x".into(),
            name: "x".into(),
            enabled: true,
            trigger: Trigger {
                kinds: vec![EventKind::Follow],
                platforms: vec![],
                when: Cond::Always,
            },
            steps: vec![step("twitch.chat"), step("overlay.alert")],
            cooldown_ms: 0,
            per_user_cooldown_ms: 0,
        }])
        .unwrap();
        let ev = Event::new(
            Platform::Twitch,
            EventKind::Follow,
            RawEvent {
                id: "f1",
                actor: Some(("1", "fan", Role::Viewer)),
                ..Default::default()
            },
        )
        .unwrap();
        let outs: Vec<String> = texts(&mut e, &ev, 0).into_iter().map(|(_, o, _)| o).collect();
        assert_eq!(outs, vec!["twitch.chat".to_owned(), "overlay.alert".to_owned()]);
    }

    #[test]
    fn emergency_stop_cancels_waiting_actions() {
        let ran = Arc::new(Mutex::new(Vec::new()));
        let log = ran.clone();
        let list = vec![(0, "console".into(), "now".into()), (300, "console".into(), "later".into())];
        schedule(list, Arc::new(move |_, t| log.lock().unwrap().push(t)));
        std::thread::sleep(Duration::from_millis(100));
        emergency_stop();
        std::thread::sleep(Duration::from_millis(400));
        assert_eq!(*ran.lock().unwrap(), vec!["now".to_owned()], "the delayed action was dropped");
    }

    #[test]
    fn owner_limits_apply_within_bounds() {
        let mut o = BTreeMap::new();
        o.insert(
            "obs.scene".to_owned(),
            OutputLimitSettings {
                enabled: false,
                max_per_minute: 100_000,
                max_level: f32::NAN,
                ..Default::default()
            },
        );
        let g = governor(&o, false);
        let scene = g.limits("obs.scene").unwrap();
        assert_eq!((scene.enabled, scene.max_per_minute, scene.max_level), (false, 600, 0.0), "bounded");
        assert_eq!(g.limits("console").unwrap().max_per_minute, 30, "others keep their defaults");
        let view = limits_view(&o);
        assert_eq!(view.len(), OUTPUTS.len());
        assert!(!view.iter().find(|(n, _)| n == "obs.scene").unwrap().1.enabled);
    }

    #[test]
    fn haptics_need_consent_and_only_take_levels() {
        let mut o = BTreeMap::new();
        o.insert("intiface".to_owned(), OutputLimitSettings::default());
        assert!(!governor(&o, false).limits("intiface").unwrap().enabled, "no consent, no haptics");
        assert!(governor(&o, true).limits("intiface").unwrap().enabled);
        assert!(!governor(&BTreeMap::new(), true).limits("intiface").unwrap().enabled, "off by default");
        let plan = |command| Outcome::Accepted {
            chain: "c".into(),
            plan: bys_core::chain::Plan {
                actions: vec![bys_core::chain::Planned {
                    at_ms: 0,
                    action: Action {
                        output: "intiface".into(),
                        command,
                    },
                }],
                length_ms: 0,
            },
        };
        assert_eq!(
            accepted_texts(vec![plan(Command::Text("1:600000".into()))]),
            vec![],
            "text can't smuggle a level"
        );
        assert_eq!(
            accepted_texts(vec![plan(Command::Level { level: 0.25, duration_ms: 500 })]),
            vec![(0, "intiface".into(), "0.25:500".into())]
        );
    }

    #[test]
    fn variables_file() {
        let v = parse_vars(r#"{"schema":1,"vars":{"gifts":3,"bad name":1}}"#).unwrap();
        assert_eq!(v.into_iter().collect::<Vec<_>>(), vec![("gifts".to_owned(), 3.0)]);
        assert!(parse_vars(r#"{"schema":2,"vars":{}}"#).is_err());
    }

    #[test]
    fn editor_variable_step_parses() {
        let ui = r#"{"schema":1,"chains":[{"id":"c1","name":"Count gifts","enabled":true,"trigger":{"kinds":["gift"],"platforms":[],"when":"always"},"steps":[{"do":{"output":"var.add","command":{"set":{"name":"gifts","value":1}}}},{"do":{"output":"console","command":{"text":"{var.gifts} gifts"}}}],"cooldown_ms":0,"per_user_cooldown_ms":0}]}"#;
        let chains = parse_chains(ui).unwrap();
        assert!(matches!(&chains[0].steps[0], Step::Do(Action { command: Command::Set { name, .. }, .. }) if name == "gifts"));
    }

    /// The editor's wrap buttons (captured from ui/automations.js): repeat, random and "only if".
    #[test]
    fn editor_nested_blocks_parse_and_plan() {
        let ui = r#"{"schema":1,"chains":[{"id":"c2","name":"Party","enabled":true,"trigger":{"kinds":["gift"],"platforms":[],"when":"always"},"steps":[{"if":{"cond":{"ge":[{"field":"amount"},{"const":10}]},"then":[{"random":[[1,[{"repeat":{"times":3,"body":[{"do":{"output":"console","command":{"text":"Yay"}}},{"delay":{"ms":500}}]}}]],[1,[{"do":{"output":"console","command":{"text":"Wow"}}}]]]}],"otherwise":[]}}],"cooldown_ms":0,"per_user_cooldown_ms":0}]}"#;
        let chains = parse_chains(ui).unwrap();
        let mut g = Governor::new();
        g.configure("console", OutputLimits::digital_default());
        let mut e = Engine::new(g);
        e.set_chains(chains).unwrap();
        let gift = |id: &str, amount: f64| {
            Event::new(
                Platform::TikTok,
                EventKind::Gift,
                RawEvent {
                    id,
                    actor: Some(("1", "fan", Role::Viewer)),
                    amount,
                    ..Default::default()
                },
            )
            .unwrap()
        };
        assert!(texts(&mut e, &gift("small", 5.0), 0).is_empty(), "the branch needs amount >= 10");
        let out = texts(&mut e, &gift("big", 20.0), 10_000);
        assert!(out.len() == 3 || out == vec![(0, "console".to_owned(), "Wow".to_owned())], "{out:?}");
    }
}
