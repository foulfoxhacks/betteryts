//! Haptics through Intiface Central (Buttplug protocol v3 over a loopback WebSocket), behind the
//! safety governor (blueprint §8). One short connection per action: handshake → device list →
//! vibrate every vibrator at the governor-checked level → wait the duration (cancelled by an
//! emergency stop) → explicit `StopAllDevices` → close. Intiface also stops devices when a client
//! disconnects, so a crash fails safe. Devices are paired in Intiface Central, not here.

use serde_json::{Value, json};
use std::time::{Duration, Instant};

/// Intiface address while haptics are consented to; empty = haptics off.
static URL: std::sync::Mutex<String> = std::sync::Mutex::new(String::new());

pub fn set_url(url: &str) {
    if let Ok(mut u) = URL.lock() {
        *u = url.to_owned();
    }
}

pub fn url() -> String {
    URL.lock().map(|u| u.clone()).unwrap_or_default()
}
const MAX_MESSAGE: usize = 256 * 1024;

fn loopback(url: &str) -> bool {
    ["ws://127.0.0.1:", "ws://localhost:", "ws://[::1]:"].iter().any(|p| url.starts_with(p))
}

/// `[{"Name": {"Id": n, ...}}]`, the Buttplug message framing.
fn msg(name: &str, id: u32, mut body: Value) -> String {
    if let Some(o) = body.as_object_mut() {
        o.insert("Id".into(), json!(id));
    }
    json!([{ name: body }]).to_string()
}

/// What an output drives: `Vibrate`, `Rotate`, `Oscillate` (ScalarCmd) or `Linear` (LinearCmd).
pub fn actuator(output: &str) -> Option<&'static str> {
    match output {
        "intiface" => Some("Vibrate"),
        "intiface.rotate" => Some("Rotate"),
        "intiface.oscillate" => Some("Oscillate"),
        "intiface.linear" => Some("Linear"),
        _ => None,
    }
}

/// (device index, feature indexes of that actuator kind) from a `DeviceList` answer.
pub fn devices(answer: &Value, kind: &str) -> Vec<(u64, Vec<usize>)> {
    let list = if kind == "Linear" { "LinearCmd" } else { "ScalarCmd" };
    answer
        .pointer("/0/DeviceList/Devices")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .take(32)
        .filter_map(|d| {
            let idx = d.get("DeviceIndex")?.as_u64()?;
            let features = d.get("DeviceMessages")?.get(list)?.as_array()?;
            let vib: Vec<usize> = features
                .iter()
                .enumerate()
                .filter(|(_, s)| kind == "Linear" || s.get("ActuatorType").and_then(Value::as_str) == Some(kind))
                .map(|(i, _)| i)
                .take(16)
                .collect();
            (!vib.is_empty()).then_some((idx, vib))
        })
        .collect()
}

/// Linear: move to `level` (position 0..1) over `duration_ms`. Others: run at `level`.
pub fn command(id: u32, device: u64, indexes: &[usize], kind: &str, level: f32, duration_ms: u32) -> String {
    let level = level.clamp(0.0, 1.0);
    if kind == "Linear" {
        let vectors: Vec<Value> = indexes
            .iter()
            .map(|i| json!({ "Index": i, "Duration": duration_ms, "Position": level }))
            .collect();
        return msg("LinearCmd", id, json!({ "DeviceIndex": device, "Vectors": vectors }));
    }
    let scalars: Vec<Value> = indexes.iter().map(|i| json!({ "Index": i, "Scalar": level, "ActuatorType": kind })).collect();
    msg("ScalarCmd", id, json!({ "DeviceIndex": device, "Scalars": scalars }))
}

type Ws = tungstenite::WebSocket<tungstenite::stream::MaybeTlsStream<std::net::TcpStream>>;

fn open(url: &str) -> Result<Ws, String> {
    if !loopback(url) {
        return Err("Intiface's address must be ws:// on this computer".into());
    }
    let config = tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(Some(MAX_MESSAGE))
        .max_frame_size(Some(MAX_MESSAGE));
    let (ws, _) = tungstenite::client::connect_with_config(url, Some(config), 0).map_err(|e| format!("Intiface isn't reachable ({e})"))?;
    if let tungstenite::stream::MaybeTlsStream::Plain(s) = ws.get_ref() {
        s.set_read_timeout(Some(Duration::from_secs(5))).map_err(|e| e.to_string())?;
    }
    Ok(ws)
}

/// Send one message and read the answer (an `Error` answer becomes `Err`).
fn call(ws: &mut Ws, text: String) -> Result<Value, String> {
    ws.send(tungstenite::Message::text(text)).map_err(|e| e.to_string())?;
    loop {
        match ws.read().map_err(|e| format!("Intiface connection: {e}"))? {
            tungstenite::Message::Text(t) => {
                let v: Value = serde_json::from_str(t.as_str()).map_err(|_| "Intiface sent invalid JSON".to_owned())?;
                if let Some(e) = v.pointer("/0/Error/ErrorMessage").and_then(Value::as_str) {
                    return Err(format!("Intiface: {}", e.chars().take(200).collect::<String>()));
                }
                return Ok(v);
            }
            tungstenite::Message::Close(_) => return Err("Intiface closed the connection".into()),
            _ => {}
        }
    }
}

fn handshake(ws: &mut Ws) -> Result<(), String> {
    call(
        ws,
        msg("RequestServerInfo", 1, json!({ "ClientName": "BetterYTS Stream", "MessageVersion": 3 })),
    )
    .map(|_| ())
}

/// Stop every device now (emergency stop, end of every action).
pub fn stop_all(url: &str) -> Result<(), String> {
    let mut ws = open(url)?;
    handshake(&mut ws)?;
    call(&mut ws, msg("StopAllDevices", 2, json!({}))).map(|_| ())
}

/// Drive every connected actuator of `kind` at `level` for `duration_ms`, unless `cancelled()`
/// turns true. Always ends with an explicit stop.
pub fn actuate(url: &str, kind: &str, level: f32, duration_ms: u32, cancelled: &dyn Fn() -> bool) -> Result<(), String> {
    let mut ws = open(url)?;
    handshake(&mut ws)?;
    let devices = devices(&call(&mut ws, msg("RequestDeviceList", 2, json!({})))?, kind);
    if devices.is_empty() {
        return Err(format!("no device with a {kind} actuator is connected in Intiface"));
    }
    let mut id = 3;
    let mut result = Ok(());
    for (device, indexes) in &devices {
        if let Err(e) = call(&mut ws, command(id, *device, indexes, kind, level, duration_ms)) {
            result = Err(e);
        }
        id += 1;
    }
    let end = Instant::now() + Duration::from_millis(u64::from(duration_ms));
    while result.is_ok() && Instant::now() < end && !cancelled() {
        std::thread::sleep(Duration::from_millis(50));
    }
    let stopped = call(&mut ws, msg("StopAllDevices", id, json!({})));
    let _ = ws.close(None);
    result.and(stopped.map(|_| ()))
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn messages_and_device_list() {
        assert_eq!(msg("StopAllDevices", 7, json!({})), r#"[{"StopAllDevices":{"Id":7}}]"#);
        let list = json!([{ "DeviceList": { "Id": 2, "Devices": [
            { "DeviceIndex": 0, "DeviceName": "A", "DeviceMessages": { "ScalarCmd": [
                { "StepCount": 20, "ActuatorType": "Vibrate" }, { "StepCount": 10, "ActuatorType": "Rotate" }, { "StepCount": 20, "ActuatorType": "Vibrate" }] } },
            { "DeviceIndex": 1, "DeviceName": "Stroker", "DeviceMessages": { "LinearCmd": [{}] } }
        ] } }]);
        assert_eq!(devices(&list, "Vibrate"), vec![(0, vec![0, 2])], "only vibrators");
        assert_eq!(devices(&list, "Rotate"), vec![(0, vec![1])]);
        assert_eq!(devices(&list, "Linear"), vec![(1, vec![0])]);
        let lin: Value = serde_json::from_str(&command(4, 1, &[0], "Linear", 0.5, 800)).unwrap();
        assert_eq!(lin.pointer("/0/LinearCmd/Vectors/0/Duration"), Some(&json!(800)));
        assert_eq!(actuator("intiface.oscillate"), Some("Oscillate"));
        assert_eq!(actuator("intiface.shock"), None);
        let cmd: Value = serde_json::from_str(&command(3, 0, &[0, 2], "Vibrate", 7.0, 0)).unwrap();
        assert_eq!(cmd.pointer("/0/ScalarCmd/Scalars/1/Scalar"), Some(&json!(1.0)), "level clamped");
        assert!(!loopback("ws://evil.example:12345") && loopback("ws://127.0.0.1:12345"));
    }
}
