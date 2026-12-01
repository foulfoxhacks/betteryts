//! VRChat OSC input (off by default): listens on `127.0.0.1:9001`, where VRChat sends avatar
//! changes and parameter values. On `/avatar/change` it reads that avatar's OSC config file, which
//! VRChat writes under `%USERPROFILE%\AppData\LocalLow\VRChat\VRChat\OSC\usr_*\Avatars\`, so the
//! console knows the current avatar and its parameters with their types. Only one app can own
//! port 9001; if another OSC tool has it, the status says so.

use bys_core::event::{Event, EventKind, Platform, RawEvent, Value as EvValue};
use bys_core::input::{InputRule, InputState, MAX_RULES, Signal};
use bys_osc::{Arg, decode};
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;
use std::net::UdpSocket;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const LISTEN: &str = "127.0.0.1:9001";
const MAX_CONFIG: u64 = 1024 * 1024;
const MAX_VALUES: usize = 512;

#[derive(Debug, Clone, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Param {
    pub name: String,
    /// "Bool", "Int" or "Float".
    pub kind: String,
    /// VRChat accepts input for it (we can set it).
    pub writable: bool,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AvatarState {
    pub listening: bool,
    pub error: Option<String>,
    /// "OSCQuery as <name> on port <n>" while sharing with other OSC apps.
    pub oscquery: Option<String>,
    pub avatar_id: String,
    pub avatar_name: String,
    pub parameters: Vec<Param>,
    /// Latest value of each parameter VRChat reported (numbers; bools as 0/1).
    pub values: BTreeMap<String, f32>,
}

/// VRChat avatar IDs: `avtr_` + a UUID. Anything else is ignored (also guards the file path).
pub fn valid_avatar_id(id: &str) -> bool {
    id.len() == 41 && id.starts_with("avtr_") && id.bytes().skip(5).all(|b| b.is_ascii_hexdigit() || b == b'-')
}

/// (avatar name, parameters) from an avatar OSC config file.
pub fn parse_config(json: &str) -> Result<(String, Vec<Param>), String> {
    let v: Value = serde_json::from_str(json.trim_start_matches('\u{feff}')).map_err(|_| "the avatar OSC file is invalid".to_owned())?;
    let name = v.get("name").and_then(Value::as_str).unwrap_or("").chars().take(100).collect();
    let params = v
        .get("parameters")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(MAX_VALUES)
        .filter_map(|p| {
            let name = p.get("name")?.as_str()?;
            let io = p.get("input").or_else(|| p.get("output"))?;
            let kind = io.get("type")?.as_str()?;
            (name.len() <= 128 && ["Bool", "Int", "Float"].contains(&kind)).then(|| Param {
                name: name.to_owned(),
                kind: kind.to_owned(),
                writable: p.get("input").is_some(),
            })
        })
        .collect();
    Ok((name, params))
}

fn config_path(avatar: &str) -> Option<PathBuf> {
    let osc = PathBuf::from(std::env::var_os("USERPROFILE")?).join(r"AppData\LocalLow\VRChat\VRChat\OSC");
    std::fs::read_dir(osc)
        .ok()?
        .flatten()
        .filter(|d| d.file_name().to_string_lossy().starts_with("usr_"))
        .map(|d| d.path().join("Avatars").join(format!("{avatar}.json")))
        .find(|p| p.is_file())
}

fn load_avatar(id: &str) -> Result<(String, Vec<Param>), String> {
    let path = config_path(id).ok_or("no OSC file for this avatar yet (VRChat writes it when OSC is on)")?;
    if std::fs::metadata(&path).map_err(|e| e.to_string())?.len() > MAX_CONFIG {
        return Err("the avatar OSC file is too large".into());
    }
    parse_config(&std::fs::read_to_string(path).map_err(|e| e.to_string())?)
}

/// Apply one incoming OSC message to the state.
/// Returns the parameter name when a parameter value changed.
pub fn apply(state: &mut AvatarState, packet: &[u8], load: impl Fn(&str) -> Result<(String, Vec<Param>), String>) -> Option<String> {
    let Ok(msg) = decode(packet) else { return None };
    if msg.address == "/avatar/change" {
        let Some(Arg::Str(id)) = msg.args.first() else { return None };
        if !valid_avatar_id(id) || *id == state.avatar_id {
            return None;
        }
        state.avatar_id = id.clone();
        state.values.clear();
        (state.avatar_name, state.parameters, state.error) = match load(id) {
            Ok((name, params)) => (name, params, None),
            Err(e) => (String::new(), Vec::new(), Some(e)),
        };
    } else if let Some(name) = msg.address.strip_prefix("/avatar/parameters/") {
        let value = match msg.args.first() {
            Some(Arg::Bool(b)) => f32::from(u8::from(*b)),
            Some(Arg::Int(i)) => *i as f32,
            Some(Arg::Float(f)) => *f,
            _ => return None,
        };
        if state.values.len() < MAX_VALUES || state.values.contains_key(name) {
            state.values.insert(name.to_owned(), value);
            return Some(name.to_owned());
        }
    }
    None
}

pub const RULES_SCHEMA: u32 = 1;
const MAX_RULES_FILE: usize = 64 * 1024;

#[derive(serde::Serialize, serde::Deserialize)]
struct RulesFile {
    schema: u32,
    rules: Vec<InputRule>,
}

static RULES: Mutex<(Vec<InputRule>, InputState)> = Mutex::new((Vec::new(), InputState::new()));

/// Parse and validate `inputs.json` (live input rules).
pub fn parse_rules(json: &str) -> Result<Vec<InputRule>, String> {
    if json.len() > MAX_RULES_FILE {
        return Err("input rules file is larger than 64 KB".into());
    }
    let f: RulesFile = serde_json::from_str(json).map_err(|e| format!("input rules are invalid: {e}"))?;
    if f.schema != RULES_SCHEMA || f.rules.len() > MAX_RULES {
        return Err(format!("input rules: schema {RULES_SCHEMA}, at most {MAX_RULES} rules"));
    }
    f.rules.iter().try_for_each(InputRule::validate)?;
    Ok(f.rules)
}

pub fn rules_json() -> Result<String, String> {
    let rules = RULES.lock().map(|r| r.0.clone()).unwrap_or_default();
    serde_json::to_string_pretty(&RulesFile { schema: RULES_SCHEMA, rules }).map_err(|e| e.to_string())
}

fn set_rules(rules: Vec<InputRule>) {
    if let Ok(mut r) = RULES.lock() {
        *r = (rules, InputState::new());
    }
}

/// Missing file = no rules; a damaged file is reported and left as is.
pub fn load_rules(path: &Path) {
    match std::fs::read_to_string(path) {
        Ok(s) => match parse_rules(&s) {
            Ok(r) => set_rules(r),
            Err(e) => eprintln!("BetterYTS Stream: {e}"),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => eprintln!("BetterYTS Stream: input rules: {e}"),
    }
}

/// Validate, save atomically, apply.
pub fn save_rules(path: &Path, json: &str) -> Result<usize, String> {
    let rules = parse_rules(json)?;
    let n = rules.len();
    let tmp = path.with_extension("json.tmp");
    let body = serde_json::to_string_pretty(&RulesFile {
        schema: RULES_SCHEMA,
        rules: rules.clone(),
    })
    .map_err(|e| e.to_string())?;
    std::fs::write(&tmp, body).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    set_rules(rules);
    Ok(n)
}

/// Run the rules for one changed parameter: triggers become `osc_input` events (audience origin,
/// since other players can touch contacts), follow levels go to the governor-checked output.
fn run_rules(values: &BTreeMap<String, f32>, changed: &str, avatar: &str) {
    let signals = match RULES.lock() {
        Ok(mut r) => {
            let (rules, state) = &mut *r;
            state.step(rules, values, changed, avatar)
        }
        Err(_) => return,
    };
    for s in signals {
        match s {
            Signal::Fire { rule, value } => {
                static SEQ: AtomicU64 = AtomicU64::new(0);
                let id = format!("osc-{}", SEQ.fetch_add(1, Ordering::Relaxed));
                let raw = RawEvent {
                    id: &id,
                    amount: f64::from(value),
                    fields: vec![("rule", EvValue::Text(rule)), ("param", EvValue::Text(changed.to_owned()))],
                    ..Default::default()
                };
                if let Ok(ev) = Event::new(Platform::VrChat, EventKind::OscInput, raw) {
                    crate::automation::feed(&ev);
                }
            }
            Signal::Level { output, value, .. } => crate::automation::follow(&output, value),
        }
    }
}

/// Listen while `enabled()`; the socket is closed when it's turned off.
/// OSC port of our OSCQuery service (kept for the app's lifetime once advertised).
static OSCQUERY_PORT: Mutex<Option<u16>> = Mutex::new(None);

/// Bind the OSC socket: port 9001, or (OSCQuery) our own advertised port.
fn bind(oscquery: bool) -> Result<(UdpSocket, Option<String>), String> {
    if !oscquery {
        let sock = UdpSocket::bind(LISTEN).map_err(|e| format!("port 9001 is busy (another OSC app? try sharing via OSCQuery): {e}"))?;
        return Ok((sock, None));
    }
    let mut port = OSCQUERY_PORT.lock().map_err(|_| "OSCQuery unavailable".to_owned())?;
    let sock = UdpSocket::bind(("127.0.0.1", port.unwrap_or(0))).map_err(|e| e.to_string())?;
    let osc_port = sock.local_addr().map_err(|e| e.to_string())?.port();
    if port.is_none() {
        let svc = crate::oscquery::start(osc_port)?;
        *port = Some(osc_port);
        eprintln!("BetterYTS Stream: OSCQuery service {} (HTTP {})", svc.name, svc.http_port);
    }
    Ok((sock, Some(format!("shared via OSCQuery on port {osc_port}"))))
}

/// `mode()`: `None` = off, `Some(false)` = port 9001, `Some(true)` = OSCQuery.
pub fn spawn(state: Arc<Mutex<AvatarState>>, mode: impl Fn() -> Option<bool> + Send + 'static) {
    let shared = state.clone();
    let set = move |f: &dyn Fn(&mut AvatarState)| {
        if let Ok(mut s) = shared.lock() {
            f(&mut s);
        }
    };
    let started = std::thread::Builder::new().name("bys-vrchat-in".into()).spawn(move || {
        loop {
            let Some(oscquery) = mode() else {
                set(&|s| (s.listening, s.oscquery) = (false, None));
                std::thread::sleep(Duration::from_secs(2));
                continue;
            };
            let (sock, how) =
                match bind(oscquery).and_then(|(s, how)| s.set_read_timeout(Some(Duration::from_secs(1))).map(|()| (s, how)).map_err(|e| e.to_string())) {
                    Ok(s) => s,
                    Err(msg) => {
                        set(&|s| (s.listening, s.error) = (false, Some(msg.clone())));
                        std::thread::sleep(Duration::from_secs(10));
                        continue;
                    }
                };
            set(&|s| (s.listening, s.error, s.oscquery) = (true, None, how.clone()));
            let mut buf = [0u8; 4096];
            while mode() == Some(oscquery) {
                if let Ok((n, from)) = sock.recv_from(&mut buf)
                    && from.ip().is_loopback()
                {
                    let packet = buf.get(..n).unwrap_or_default();
                    let changed = state
                        .lock()
                        .ok()
                        .and_then(|mut s| apply(&mut s, packet, load_avatar).map(|c| (c, s.values.clone(), s.avatar_id.clone())));
                    if let Some((name, values, avatar)) = changed {
                        run_rules(&values, &name, &avatar);
                    }
                }
            }
        }
    });
    if let Err(e) = started {
        eprintln!("BetterYTS Stream: VRChat input could not start: {e}");
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use bys_osc::Message;

    const AV: &str = "avtr_0123abcd-0123-4567-89ab-0123456789ab";

    #[test]
    fn avatar_ids_and_config() {
        assert!(valid_avatar_id(AV));
        assert!(!valid_avatar_id("avtr_../../../../etc/passwd/xxxxxxxxxxxxxx"));
        let json = "\u{feff}{\"id\":\"x\",\"name\":\"Fox\",\"parameters\":[{\"name\":\"Ears\",\"input\":{\"address\":\"/avatar/parameters/Ears\",\"type\":\"Bool\"},\"output\":{\"type\":\"Bool\"}},{\"name\":\"AngularY\",\"output\":{\"type\":\"Float\"}},{\"name\":\"Odd\",\"input\":{\"type\":\"String\"}}]}";
        let (name, params) = parse_config(json).unwrap();
        assert_eq!(name, "Fox");
        assert_eq!(
            params,
            vec![
                Param {
                    name: "Ears".into(),
                    kind: "Bool".into(),
                    writable: true
                },
                Param {
                    name: "AngularY".into(),
                    kind: "Float".into(),
                    writable: false
                }
            ]
        );
    }

    #[test]
    fn messages_update_the_state() {
        let mut s = AvatarState::default();
        let load = |_: &str| Ok(("Fox".to_owned(), vec![Param::default()]));
        let pkt = |addr: &str, arg: Arg| Message::new(addr, vec![arg]).unwrap().encode();
        apply(&mut s, &pkt("/avatar/parameters/Ears", Arg::Bool(true)), load);
        apply(&mut s, &pkt("/avatar/change", Arg::Str(AV.into())), load);
        assert_eq!(
            (s.avatar_name.as_str(), s.parameters.len(), s.values.len()),
            ("Fox", 1, 0),
            "values reset on avatar change"
        );
        apply(&mut s, &pkt("/avatar/parameters/Ears", Arg::Bool(true)), load);
        apply(&mut s, &pkt("/avatar/parameters/Tail", Arg::Float(0.5)), load);
        assert_eq!(s.values.get("Ears"), Some(&1.0));
        assert_eq!(s.values.get("Tail"), Some(&0.5));
        apply(&mut s, &pkt("/avatar/change", Arg::Str("not-an-avatar".into())), |_| Err("x".into()));
        assert_eq!(s.avatar_id, AV);
        assert_eq!(apply(&mut s, b"garbage!", load), None);
        assert_eq!(apply(&mut s, &pkt("/avatar/parameters/Ears", Arg::Bool(false)), load), Some("Ears".into()));
    }

    #[test]
    fn input_rules_file() {
        let json = r#"{"schema":1,"rules":[{"id":"head","enabled":true,"include":["Touch_*"],"exclude":[],"deadzone":0.1,"scale":1.0,"smoothing":0.0,"mode":{"trigger":{"threshold":0.5,"rearm":0.2}}},
            {"id":"mirror","enabled":true,"include":["Hand"],"exclude":[],"deadzone":0.0,"scale":1.0,"smoothing":0.5,"mode":{"follow":{"output":"vrchat.param:Glow","step":0.05}}}]}"#;
        assert_eq!(parse_rules(json).unwrap().len(), 2);
        assert!(parse_rules(&json.replace("\"rearm\":0.2", "\"rearm\":0.9")).is_err(), "validated");
        assert!(parse_rules(r#"{"schema":2,"rules":[]}"#).is_err());
    }
}
