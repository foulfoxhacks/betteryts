//! Local API for scripts and tools on this computer (blueprint §5): loopback HTTP only (std, no
//! extra crates), off by default. Every call needs `Authorization: Bearer <token>` (token in the OS
//! keychain, rotatable). Host must be a loopback name (DNS-rebinding guard); requests that carry an
//! `Origin` header (web pages) are refused and there are no CORS headers. Bodies ≤ 8 KiB.
//!
//! - `GET /v1/info`
//! - `GET /v1/chains`: chains that listen for `external` events (the hooks).
//! - `POST /v1/chains/{id}/run` with an optional JSON context `{"text", "amount", "fields"}`. The run
//!   is an owner event (platform `local`, kind `external`) that goes through the chain's trigger,
//!   cooldowns and the safety governor, plus a limit of 30 API runs per minute.
//! - `GET /v1/events`: Server-Sent Events, read-only. The same redacted lines as the audit log
//!   (chain outcomes, emergency stop / re-arm), at most 4 listeners, a ping every 15 s.
//! - `POST /v1/stop`: emergency stop (for a Stream Deck button or hotkey tool). Re-arming is only
//!   possible in the console.

use bys_core::chain::Chain;
use bys_core::event::{Event, EventKind, Platform, RawEvent, Value};
use serde_json::json;
use std::collections::BTreeMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::mpsc::{Receiver, RecvTimeoutError, SyncSender, TrySendError, sync_channel};
use std::sync::{Arc, Mutex};
use std::time::Duration;

pub const PORT: u16 = 47824;
pub const MAX_BODY: usize = 8 * 1024;
const RUNS_PER_MINUTE: usize = 30;

#[derive(Debug, Default)]
pub struct Req {
    pub method: String,
    pub path: String,
    pub host: String,
    pub auth: String,
    pub origin: bool,
    pub body: Vec<u8>,
}

#[derive(serde::Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Context {
    text: String,
    amount: f64,
    fields: BTreeMap<String, Value>,
}

fn same(a: &str, b: &str) -> bool {
    a.len() == b.len() && a.bytes().zip(b.bytes()).fold(0u8, |d, (x, y)| d | (x ^ y)) == 0
}

fn err(code: u16, msg: &str) -> (u16, String) {
    (code, json!({ "error": msg }).to_string())
}

/// Host, Origin and bearer token checks shared by every route.
pub fn authorize(req: &Req, token: &str) -> Result<(), (u16, String)> {
    if ![format!("127.0.0.1:{PORT}"), format!("localhost:{PORT}")].contains(&req.host) {
        return Err(err(421, "wrong host"));
    }
    if req.origin {
        return Err(err(403, "browsers can't use the local API"));
    }
    if token.is_empty() || !req.auth.strip_prefix("Bearer ").is_some_and(|t| same(t.trim(), token)) {
        return Err(err(401, "bearer token required"));
    }
    Ok(())
}

const MAX_LISTENERS: usize = 4;
static LISTENERS: Mutex<Vec<SyncSender<String>>> = Mutex::new(Vec::new());

/// A new event listener, or `None` when 4 are already connected.
pub fn subscribe() -> Option<Receiver<String>> {
    let mut l = LISTENERS.lock().ok()?;
    if l.len() >= MAX_LISTENERS {
        return None;
    }
    let (tx, rx) = sync_channel(64);
    l.push(tx);
    Some(rx)
}

/// Send lines to every listener; slow listeners miss lines, closed ones are dropped.
pub fn publish(lines: &[String]) {
    if let Ok(mut l) = LISTENERS.lock() {
        l.retain(|tx| {
            lines
                .iter()
                .all(|line| !matches!(tx.try_send(line.clone()), Err(TrySendError::Disconnected(_))))
        });
    }
}

fn stream_events(mut out: TcpStream, rx: Receiver<String>, enabled: &(dyn Fn() -> bool + Sync)) -> std::io::Result<()> {
    out.write_all(
        b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n",
    )?;
    while enabled() {
        match rx.recv_timeout(Duration::from_secs(15)) {
            Ok(line) => write!(out, "data: {line}\n\n")?,
            Err(RecvTimeoutError::Timeout) => out.write_all(b": ping\n\n")?,
            Err(RecvTimeoutError::Disconnected) => break,
        }
    }
    Ok(())
}

/// Status and JSON body for one request (pure apart from `run`, so it is testable without sockets).
/// `runs` holds the times of recent API runs for the rate limit.
pub fn respond(
    req: &Req,
    token: &str,
    chains: &[Chain],
    runs: &mut Vec<u64>,
    now: u64,
    run: impl FnOnce(&str, &Event) -> &'static str,
    stop: impl FnOnce(),
) -> (u16, String) {
    if let Err(e) = authorize(req, token) {
        return e;
    }
    let hook = |c: &&Chain| c.trigger.kinds.contains(&EventKind::External);
    match (req.method.as_str(), req.path.as_str()) {
        ("GET", "/v1/info") => (
            200,
            json!({ "app": "BetterYTS Stream", "version": env!("CARGO_PKG_VERSION"), "api": 1 }).to_string(),
        ),
        ("GET", "/v1/chains") => {
            let list: Vec<_> = chains
                .iter()
                .filter(hook)
                .map(|c| json!({ "id": c.id, "name": c.name, "enabled": c.enabled }))
                .collect();
            (200, json!({ "chains": list }).to_string())
        }
        ("POST", "/v1/stop") => {
            stop();
            (200, json!({ "status": "stopped" }).to_string())
        }
        ("POST", p) if p.starts_with("/v1/chains/") => {
            let Some(id) = p
                .strip_prefix("/v1/chains/")
                .and_then(|r| r.strip_suffix("/run"))
                .filter(|i| !i.is_empty() && !i.contains('/'))
            else {
                return err(404, "not found");
            };
            let ctx: Context = if req.body.iter().all(u8::is_ascii_whitespace) {
                Context::default()
            } else {
                match serde_json::from_slice(&req.body) {
                    Ok(c) => c,
                    Err(e) => return err(400, &format!("context is invalid: {e}")),
                }
            };
            static SEQ: AtomicU64 = AtomicU64::new(0);
            let event_id = format!("api-{now}-{}", SEQ.fetch_add(1, Ordering::Relaxed));
            let raw = RawEvent {
                id: &event_id,
                text: &ctx.text,
                amount: ctx.amount,
                fields: ctx.fields.iter().map(|(k, v)| (k.as_str(), v.clone())).collect(),
                ..Default::default()
            };
            let ev = match Event::new(Platform::Local, EventKind::External, raw) {
                Ok(ev) => ev,
                Err(e) => return err(400, &e.to_string()),
            };
            runs.retain(|t| now.saturating_sub(*t) < 60_000);
            if runs.len() >= RUNS_PER_MINUTE {
                return err(429, "too many API runs; try again in a minute");
            }
            runs.push(now);
            let status = run(id, &ev);
            let code = match status {
                "accepted" => 202,
                "no_match" => 404,
                "cooldown" => 429,
                _ => 409,
            };
            (code, json!({ "status": status }).to_string())
        }
        ("GET" | "POST", _) => err(404, "not found"),
        _ => err(405, "method not allowed"),
    }
}

/// Read one request; `Err(status)` when it is malformed or too large.
fn read(stream: &TcpStream) -> Result<Req, u16> {
    let mut reader = BufReader::new(stream.try_clone().map_err(|_| 400u16)?);
    let mut line = String::new();
    reader.read_line(&mut line).map_err(|_| 400u16)?;
    let mut parts = line.split_whitespace();
    let mut req = Req {
        method: parts.next().unwrap_or("").to_owned(),
        path: parts.next().unwrap_or("").split('?').next().unwrap_or("").to_owned(),
        ..Default::default()
    };
    let mut len = 0usize;
    for _ in 0..50 {
        let mut h = String::new();
        if reader.read_line(&mut h).map_err(|_| 400u16)? == 0 || h.trim().is_empty() {
            break;
        }
        if h.len() > 4096 {
            return Err(431);
        }
        let (k, v) = h.split_once(':').unwrap_or(("", ""));
        let v = v.trim();
        match k.trim().to_ascii_lowercase().as_str() {
            "host" => req.host = v.to_owned(),
            "authorization" => req.auth = v.to_owned(),
            "origin" => req.origin = true,
            "transfer-encoding" => return Err(411),
            "content-length" => len = v.parse().map_err(|_| 400u16)?,
            _ => {}
        }
    }
    if len > MAX_BODY {
        return Err(413);
    }
    req.body = vec![0; len];
    reader.read_exact(&mut req.body).map_err(|_| 400u16)?;
    Ok(req)
}

type Enabled = Arc<dyn Fn() -> bool + Send + Sync>;

fn handle(stream: TcpStream, token: &Mutex<String>, enabled: &Enabled, runs: &mut Vec<u64>) -> std::io::Result<()> {
    stream.set_read_timeout(Some(Duration::from_secs(3)))?;
    let token = token.lock().map(|t| t.clone()).unwrap_or_default();
    let (status, body) = match read(&stream) {
        Err(code) => err(code, "bad request"),
        Ok(_) if !enabled() => err(503, "the local API is off (turn it on in the console)"),
        Ok(req) if req.method == "GET" && req.path == "/v1/events" => match authorize(&req, &token).map(|()| subscribe()) {
            Err(e) => e,
            Ok(None) => err(429, "at most 4 event listeners"),
            Ok(Some(rx)) => {
                let enabled = enabled.clone();
                std::thread::spawn(move || stream_events(stream, rx, &*enabled));
                return Ok(());
            }
        },
        Ok(req) => {
            let now = std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as u64)
                .unwrap_or(0);
            respond(
                &req,
                &token,
                &crate::automation::current(),
                runs,
                now,
                crate::automation::run_chain,
                crate::automation::emergency_stop,
            )
        }
    };
    let mut out = stream;
    write!(
        out,
        "HTTP/1.1 {status} {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\n\r\n{body}",
        if status < 400 { "OK" } else { "Error" },
        body.len()
    )
}

/// Serve on 127.0.0.1:PORT for the life of the app (answers 503 while the switch is off).
pub fn spawn(token: Arc<Mutex<String>>, enabled: impl Fn() -> bool + Send + Sync + 'static) {
    let enabled: Enabled = Arc::new(enabled);
    let started = std::thread::Builder::new().name("bys-local-api".into()).spawn(move || {
        let Ok(listener) = TcpListener::bind(("127.0.0.1", PORT)) else {
            eprintln!("BetterYTS Stream: local API port {PORT} is in use");
            return;
        };
        let mut runs = Vec::new();
        for stream in listener.incoming().flatten() {
            let _ = handle(stream, &token, &enabled, &mut runs);
        }
    });
    if let Err(e) = started {
        eprintln!("BetterYTS Stream: local API could not start: {e}");
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]
    use super::*;

    fn req(method: &str, path: &str, auth: &str, body: &str) -> Req {
        Req {
            method: method.into(),
            path: path.into(),
            host: format!("127.0.0.1:{PORT}"),
            auth: format!("Bearer {auth}"),
            body: body.into(),
            ..Default::default()
        }
    }

    fn chains() -> Vec<Chain> {
        let json = r#"{"schema":1,"chains":[
            {"id":"hook","name":"Hook","enabled":true,"trigger":{"kinds":["external"],"platforms":[],"when":"always"},"steps":[],"cooldown_ms":0,"per_user_cooldown_ms":0},
            {"id":"gift","name":"Gift","enabled":true,"trigger":{"kinds":["gift"],"platforms":[],"when":"always"},"steps":[],"cooldown_ms":0,"per_user_cooldown_ms":0}]}"#;
        crate::automation::parse_chains(json).unwrap()
    }

    #[test]
    fn auth_host_origin_and_routes() {
        let (t, c, mut runs) = ("a".repeat(64), chains(), Vec::new());
        let mut call = |r: &Req| respond(r, &t, &c, &mut runs, 0, |_, _| "accepted", || ());
        assert_eq!(call(&req("GET", "/v1/info", &"a".repeat(64), "")).0, 200);
        assert_eq!(call(&req("GET", "/v1/info", "", "")).0, 401);
        assert_eq!(call(&req("GET", "/v1/info", &"b".repeat(64), "")).0, 401);
        let mut r = req("GET", "/v1/info", &"a".repeat(64), "");
        r.host = format!("evil.example:{PORT}");
        assert_eq!(call(&r).0, 421, "DNS rebinding blocked");
        r.host = format!("localhost:{PORT}");
        r.origin = true;
        assert_eq!(call(&r).0, 403, "web pages refused");
        let (code, body) = call(&req("GET", "/v1/chains", &"a".repeat(64), ""));
        assert_eq!(code, 200);
        assert!(
            body.contains("\"hook\"") && !body.contains("\"gift\""),
            "only external hooks are listed: {body}"
        );
        assert_eq!(call(&req("POST", "/v1/stop", &"a".repeat(64), "")).0, 200);
        assert_eq!(call(&req("DELETE", "/v1/info", &"a".repeat(64), "")).0, 405);
        assert_eq!(call(&req("POST", "/v1/chains//run", &"a".repeat(64), "")).0, 404);
        assert_eq!(
            respond(&req("GET", "/v1/info", "", ""), "", &c, &mut Vec::new(), 0, |_, _| "accepted", || ()).0,
            401,
            "empty token never matches"
        );
    }

    #[test]
    fn runs_build_a_local_external_event_and_are_rate_limited() {
        let (t, c, mut runs) = ("k".repeat(64), chains(), Vec::new());
        let r = req("POST", "/v1/chains/hook/run", &t, r#"{"text":"hi","amount":5,"fields":{"level":3,"name":"x"}}"#);
        let (code, body) = respond(
            &r,
            &t,
            &c,
            &mut runs,
            1_000,
            |id, ev| {
                assert_eq!(
                    (id, ev.platform, ev.kind, ev.text.as_str(), ev.amount),
                    ("hook", Platform::Local, EventKind::External, "hi", 5.0)
                );
                assert_eq!(ev.fields.get("level"), Some(&Value::Int(3)));
                assert!(ev.is_owner_origin());
                "accepted"
            },
            || (),
        );
        assert_eq!((code, body.as_str()), (202, r#"{"status":"accepted"}"#));
        assert_eq!(
            respond(
                &req("POST", "/v1/chains/hook/run", &t, "{\"x\":1}"),
                &t,
                &c,
                &mut runs,
                1_000,
                |_, _| "accepted",
                || (),
            )
            .0,
            400,
            "unknown keys refused"
        );
        assert_eq!(
            respond(
                &req("POST", "/v1/chains/hook/run", &t, "{\"amount\":-1}"),
                &t,
                &c,
                &mut runs,
                1_000,
                |_, _| "accepted",
                || (),
            )
            .0,
            400
        );
        assert_eq!(
            respond(&req("POST", "/v1/chains/nope/run", &t, ""), &t, &c, &mut runs, 1_000, |_, _| "no_match", || ()).0,
            404
        );
        for _ in 0..RUNS_PER_MINUTE {
            respond(&req("POST", "/v1/chains/hook/run", &t, ""), &t, &c, &mut runs, 2_000, |_, _| "accepted", || ());
        }
        assert_eq!(
            respond(&req("POST", "/v1/chains/hook/run", &t, ""), &t, &c, &mut runs, 2_000, |_, _| "accepted", || ()).0,
            429
        );
        assert_eq!(
            respond(&req("POST", "/v1/chains/hook/run", &t, ""), &t, &c, &mut runs, 70_000, |_, _| "accepted", || ()).0,
            202,
            "window slides"
        );
    }

    #[test]
    fn socket_round_trip_rejects_big_and_chunked_bodies() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let send = |raw: String| {
            let mut c = TcpStream::connect(addr).unwrap();
            c.write_all(raw.as_bytes()).unwrap();
            let (s, _) = listener.accept().unwrap();
            read(&s)
        };
        let ok = send(format!(
            "POST /v1/chains/hook/run?x=1 HTTP/1.1\r\nHost: 127.0.0.1:{PORT}\r\nAuthorization: Bearer abc\r\nContent-Length: 2\r\n\r\n{{}}"
        ));
        let ok = ok.unwrap();
        assert_eq!(
            (ok.path.as_str(), ok.auth.as_str(), ok.body.as_slice()),
            ("/v1/chains/hook/run", "Bearer abc", b"{}".as_slice())
        );
        assert_eq!(send(format!("POST / HTTP/1.1\r\nContent-Length: {}\r\n\r\n", MAX_BODY + 1)).unwrap_err(), 413);
        assert_eq!(send("POST / HTTP/1.1\r\nTransfer-Encoding: chunked\r\n\r\n".into()).unwrap_err(), 411);
    }

    #[test]
    fn events_reach_listeners_and_are_capped() {
        let a = subscribe().unwrap();
        publish(&["{\"decision\":\"accepted\"}".to_owned()]);
        assert_eq!(a.recv_timeout(Duration::from_secs(1)).unwrap(), "{\"decision\":\"accepted\"}");
        let extra: Vec<_> = std::iter::from_fn(subscribe).take(10).collect();
        assert_eq!(extra.len(), MAX_LISTENERS - 1, "capped");
        drop(extra);
        drop(a);
        publish(&["x".to_owned()]);
        assert!(subscribe().is_some(), "closed listeners are dropped");
    }
}
