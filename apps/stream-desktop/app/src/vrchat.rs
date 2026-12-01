//! VRChat OSC outputs (blueprint §3.4): chatbox text and avatar parameters, sent with `bys-osc` by
//! UDP to VRChat's OSC input on this computer only. Values are range-checked as VRChat expects.

use bys_osc::{Arg, Message};
use std::net::{SocketAddr, UdpSocket};

pub const VRCHAT_OSC: &str = "127.0.0.1:9000";
const CHATBOX_MAX: usize = 144;

/// `/chatbox/input` with the text, send now (true), no notification sound (false).
pub fn chatbox(text: &str) -> Result<Message, String> {
    let t: String = text.chars().filter(|c| !c.is_control()).take(CHATBOX_MAX).collect();
    Message::new("/chatbox/input", vec![Arg::Str(t), Arg::Bool(true), Arg::Bool(false)]).map_err(|e| e.to_string())
}

/// `Name=value` → `/avatar/parameters/Name` with a bool (true/false), int (0–255) or float (−1…1).
pub fn param(spec: &str) -> Result<Message, String> {
    let (name, value) = spec.split_once('=').ok_or("write the parameter as Name=value")?;
    let name = name.trim();
    if name.is_empty() || name.len() > 64 || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b"_-./".contains(&b)) || name.contains("..") {
        return Err("parameter names use letters, digits and _ - . /".into());
    }
    let v = value.trim();
    let arg = match v {
        "true" => Arg::Bool(true),
        "false" => Arg::Bool(false),
        _ if !v.contains('.') => Arg::Int(
            v.parse::<i32>()
                .ok()
                .filter(|n| (0..=255).contains(n))
                .ok_or("whole-number parameters are 0–255")?,
        ),
        _ => Arg::Float(
            v.parse::<f32>()
                .ok()
                .filter(|f| (-1.0..=1.0).contains(f))
                .ok_or("decimal parameters are −1 to 1")?,
        ),
    };
    Message::new(&format!("/avatar/parameters/{name}"), vec![arg]).map_err(|e| e.to_string())
}

/// Send to a loopback address only.
pub fn send(msg: &Message, to: &str) -> Result<(), String> {
    let addr: SocketAddr = to.parse().map_err(|_| "bad OSC address".to_owned())?;
    if !addr.ip().is_loopback() {
        return Err("VRChat OSC must be on this computer".into());
    }
    let sock = UdpSocket::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    sock.send_to(&msg.encode(), addr).map(|_| ()).map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]
    use super::*;

    #[test]
    fn params_are_typed_and_range_checked() {
        assert_eq!(param("Ears=true").unwrap().args, vec![Arg::Bool(true)]);
        assert_eq!(param("Outfit = 3").unwrap().args, vec![Arg::Int(3)]);
        assert_eq!(param("Glow=0.5").unwrap().address, "/avatar/parameters/Glow");
        for bad in [
            "Ears",
            "=1",
            "Out fit=1",
            "X=256",
            "X=-1",
            "X=1.5",
            "X=maybe",
            "../x=1",
            &format!("{}=1", "a".repeat(65)),
        ] {
            assert!(param(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn chatbox_is_capped_and_cleaned() {
        let m = chatbox(&format!("hi\u{7}{}", "x".repeat(300))).unwrap();
        let s = match &m.args[0] {
            Arg::Str(s) => s.clone(),
            other => format!("{other:?}"),
        };
        assert_eq!(s.chars().count(), CHATBOX_MAX);
        assert!(!s.contains('\u{7}') && s.starts_with("hix"));
    }

    #[test]
    fn real_udp_round_trip_and_loopback_only() {
        let listener = UdpSocket::bind("127.0.0.1:0").unwrap();
        let to = listener.local_addr().unwrap().to_string();
        send(&param("Ears=true").unwrap(), &to).unwrap();
        let mut buf = [0u8; 512];
        let n = listener.recv(&mut buf).unwrap();
        assert_eq!(bys_osc::decode(&buf[..n]).unwrap(), param("Ears=true").unwrap());
        assert!(send(&chatbox("x").unwrap(), "192.168.1.10:9000").is_err());
    }
}
