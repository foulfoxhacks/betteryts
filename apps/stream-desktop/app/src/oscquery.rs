//! OSCQuery service (VRChat's discovery protocol), so VRChat sends avatar data to our own UDP port
//! and other OSC apps can keep port 9001. Two parts, both std + `socket2` (already in the tree):
//! - an mDNS responder on UDP 5353 that answers questions for `_oscjson._tcp` / `_osc._udp` (and
//!   announces at start) with PTR, SRV, TXT and an A record of 127.0.0.1;
//! - a loopback HTTP server that answers `?HOST_INFO` and the `/avatar` node tree.
//!
//! Incoming DNS packets are untrusted: the parser is bounded (size, labels, pointer jumps).

use serde_json::json;
use std::io::{BufRead, BufReader, Write};
use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4, TcpListener, UdpSocket};
use std::time::Duration;

const MDNS: Ipv4Addr = Ipv4Addr::new(224, 0, 0, 251);

#[derive(Debug, Clone)]
pub struct Service {
    /// Instance label, e.g. `BetterYTS-1a2b3c`.
    pub name: String,
    pub http_port: u16,
    pub osc_port: u16,
}

impl Service {
    fn host(&self) -> String {
        format!("{}.local", self.name.to_ascii_lowercase())
    }
    /// Lower-case names we answer for.
    fn names(&self) -> [String; 5] {
        let n = self.name.to_ascii_lowercase();
        [
            "_oscjson._tcp.local".into(),
            "_osc._udp.local".into(),
            format!("{n}._oscjson._tcp.local"),
            format!("{n}._osc._udp.local"),
            self.host(),
        ]
    }
}

fn put_name(out: &mut Vec<u8>, name: &str) {
    for label in name.split('.').filter(|l| !l.is_empty()) {
        out.push(label.len().min(63) as u8);
        out.extend(label.bytes().take(63));
    }
    out.push(0);
}

fn record(out: &mut Vec<u8>, name: &str, rtype: u16, flush: bool, rdata: &[u8]) {
    put_name(out, name);
    out.extend(rtype.to_be_bytes());
    out.extend((if flush { 0x8001u16 } else { 1 }).to_be_bytes());
    out.extend(120u32.to_be_bytes());
    out.extend((rdata.len() as u16).to_be_bytes());
    out.extend(rdata);
}

/// The full answer: PTR + SRV + TXT for both services, and the host's A record.
pub fn response(s: &Service) -> Vec<u8> {
    let mut out = vec![0, 0, 0x84, 0, 0, 0, 0, 7, 0, 0, 0, 0];
    let host = s.host();
    for (ty, port) in [("_oscjson._tcp.local", s.http_port), ("_osc._udp.local", s.osc_port)] {
        let inst = format!("{}.{ty}", s.name);
        let mut ptr = Vec::new();
        put_name(&mut ptr, &inst);
        record(&mut out, ty, 12, false, &ptr);
        let mut srv = vec![0, 0, 0, 0];
        srv.extend(port.to_be_bytes());
        put_name(&mut srv, &host);
        record(&mut out, &inst, 33, true, &srv);
        record(&mut out, &inst, 16, true, b"\x09txtvers=1");
    }
    record(&mut out, &host, 1, true, &[127, 0, 0, 1]);
    out
}

/// Question names (lower case) of an mDNS query; responses and malformed packets give none.
pub fn questions(p: &[u8]) -> Vec<String> {
    let word = |i: usize| Some(u16::from_be_bytes([*p.get(i)?, *p.get(i + 1)?]));
    if p.len() > 9000 || word(2).is_none_or(|f| f & 0x8000 != 0) {
        return Vec::new();
    }
    let count = word(4).unwrap_or(0).min(32);
    let mut pos = 12;
    let mut out = Vec::new();
    for _ in 0..count {
        let Some((name, next)) = read_name(p, pos) else { break };
        out.push(name);
        pos = next + 4; // type + class
    }
    out
}

/// A (possibly compressed) DNS name at `pos`: (name, position after it).
fn read_name(p: &[u8], mut pos: usize) -> Option<(String, usize)> {
    let mut labels: Vec<String> = Vec::new();
    let (mut end, mut jumps) = (None, 0);
    loop {
        let len = *p.get(pos)? as usize;
        if len == 0 {
            return Some((labels.join(".").to_ascii_lowercase(), end.unwrap_or(pos + 1)));
        }
        if len & 0xC0 == 0xC0 {
            jumps += 1;
            if jumps > 8 {
                return None;
            }
            end.get_or_insert(pos + 2);
            pos = ((len & 0x3F) << 8) | *p.get(pos + 1)? as usize;
            continue;
        }
        let label = p.get(pos + 1..pos + 1 + len)?;
        labels.push(String::from_utf8_lossy(label).into_owned());
        if labels.len() > 16 {
            return None;
        }
        pos += 1 + len;
    }
}

pub fn host_info(s: &Service) -> String {
    json!({ "NAME": s.name, "OSC_IP": "127.0.0.1", "OSC_PORT": s.osc_port, "OSC_TRANSPORT": "UDP",
        "EXTENSIONS": { "ACCESS": true, "CLIPMODE": false, "RANGE": true, "TYPE": true, "VALUE": true } })
    .to_string()
}

/// The node tree: we want everything under `/avatar` (VRChat sends to apps that list it).
pub fn tree(path: &str) -> String {
    let change = json!({ "FULL_PATH": "/avatar/change", "ACCESS": 2, "TYPE": "s" });
    let avatar = json!({ "FULL_PATH": "/avatar", "ACCESS": 0, "CONTENTS": { "change": change } });
    if path == "/avatar" {
        return avatar.to_string();
    }
    json!({ "FULL_PATH": "/", "ACCESS": 0, "DESCRIPTION": "BetterYTS Stream", "CONTENTS": { "avatar": avatar } }).to_string()
}

fn serve_http(listener: TcpListener, s: Service) {
    for stream in listener.incoming().flatten() {
        let _ = stream.set_read_timeout(Some(Duration::from_secs(3)));
        let mut line = String::new();
        if BufReader::new(&stream).read_line(&mut line).is_err() {
            continue;
        }
        let target = line.split_whitespace().nth(1).unwrap_or("/");
        let body = if target.contains("HOST_INFO") {
            host_info(&s)
        } else {
            tree(target.split('?').next().unwrap_or("/"))
        };
        let mut out = &stream;
        let _ = write!(
            out,
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        );
    }
}

fn mdns_socket() -> std::io::Result<UdpSocket> {
    use socket2::{Domain, Protocol, Socket, Type};
    let sock = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    sock.set_reuse_address(true)?;
    sock.bind(&SocketAddr::from(SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, 5353)).into())?;
    sock.join_multicast_v4(&MDNS, &Ipv4Addr::UNSPECIFIED)?;
    sock.set_multicast_loop_v4(true)?;
    Ok(sock.into())
}

/// Start the HTTP server and the mDNS responder for an OSC listener on `osc_port`.
pub fn start(osc_port: u16) -> Result<Service, String> {
    let http = TcpListener::bind("127.0.0.1:0").map_err(|e| e.to_string())?;
    let mut tag = [0u8; 3];
    getrandom::fill(&mut tag).map_err(|e| e.to_string())?;
    let s = Service {
        name: format!("BetterYTS-{}", tag.iter().map(|b| format!("{b:02x}")).collect::<String>()),
        http_port: http.local_addr().map_err(|e| e.to_string())?.port(),
        osc_port,
    };
    let sock = mdns_socket().map_err(|e| format!("mDNS (port 5353): {e}"))?;
    let svc = s.clone();
    std::thread::Builder::new()
        .name("bys-oscquery-http".into())
        .spawn(move || serve_http(http, svc))
        .map_err(|e| e.to_string())?;
    let svc = s.clone();
    std::thread::Builder::new()
        .name("bys-oscquery-mdns".into())
        .spawn(move || {
            let answer = response(&svc);
            let group = SocketAddr::from(SocketAddrV4::new(MDNS, 5353));
            for _ in 0..2 {
                let _ = sock.send_to(&answer, group);
            }
            let names = svc.names();
            let mut buf = [0u8; 9000];
            while let Ok((n, from)) = sock.recv_from(&mut buf) {
                if questions(buf.get(..n).unwrap_or_default()).iter().any(|q| names.contains(q)) {
                    let _ = sock.send_to(&answer, group);
                    if from.port() != 5353 {
                        let _ = sock.send_to(&answer, from); // legacy unicast query
                    }
                }
            }
        })
        .map_err(|e| e.to_string())?;
    Ok(s)
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]
    use super::*;

    fn svc() -> Service {
        Service {
            name: "BetterYTS-abc123".into(),
            http_port: 40000,
            osc_port: 40001,
        }
    }

    #[test]
    fn answers_carry_our_ports_and_parse_back() {
        let r = response(&svc());
        assert_eq!(&r[6..8], &[0, 7], "seven answers");
        let srv_port = 40000u16.to_be_bytes();
        assert!(r.windows(2).any(|w| w == srv_port), "HTTP port in the SRV record");
        assert!(r.ends_with(&[127, 0, 0, 1]), "A record");
        assert!(questions(&r).is_empty(), "responses are not questions");
    }

    #[test]
    fn query_names_with_compression_and_bad_packets() {
        // One question "_oscjson._tcp.local" PTR, then a second one compressed to point at it.
        let mut q = vec![0, 0, 0, 0, 0, 2, 0, 0, 0, 0, 0, 0];
        put_name(&mut q, "_oscjson._tcp.local");
        q.extend([0, 12, 0, 1]);
        q.extend([0xC0, 12, 0, 12, 0, 1]);
        assert_eq!(questions(&q), vec!["_oscjson._tcp.local".to_owned(), "_oscjson._tcp.local".to_owned()]);
        assert!(svc().names().contains(&questions(&q)[0]));
        let mut loop_ = vec![0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0];
        loop_.extend([0xC0, 12]);
        assert!(questions(&loop_).is_empty(), "pointer loops stop");
        assert!(questions(&[1, 2, 3]).is_empty());
    }

    #[test]
    fn host_info_and_tree() {
        let h: serde_json::Value = serde_json::from_str(&host_info(&svc())).unwrap();
        assert_eq!((h["OSC_PORT"].as_u64(), h["OSC_IP"].as_str()), (Some(40001), Some("127.0.0.1")));
        assert!(tree("/").contains("/avatar/change"));
        assert!(tree("/avatar").starts_with("{\"ACCESS\":0") || tree("/avatar").contains("\"FULL_PATH\":\"/avatar\""));
    }
}
