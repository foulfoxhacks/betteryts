//! Append-only automation audit log (blueprint §7): `audit.jsonl` next to `chains.json`, one JSON
//! line per chain outcome and per emergency stop / re-arm. It records what triggered a run (platform,
//! event kind and ID), the chain, the governor's decision and the planned outputs. Chat text, names
//! and user IDs are never written. At 1 MB the file rotates to `audit.1.jsonl` (one old copy kept).

use bys_core::Outcome;
use bys_core::event::Event;
use serde_json::json;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};

const MAX_BYTES: u64 = 1024 * 1024;
static FILE: OnceLock<PathBuf> = OnceLock::new();
static LOCK: Mutex<()> = Mutex::new(());

pub fn init(dir: &Path) {
    let _ = FILE.set(dir.join("audit.jsonl"));
}

/// One line for one outcome (no free text from viewers).
pub fn line(now_ms: u64, ev: &Event, outcome: &Outcome) -> String {
    let (chain, decision, detail, outputs) = match outcome {
        Outcome::Accepted { chain, plan } => (chain, "accepted", String::new(), plan.actions.iter().map(|a| a.action.output.clone()).collect()),
        Outcome::Cooldown { chain, remaining_ms } => (chain, "cooldown", format!("{remaining_ms} ms left"), Vec::new()),
        Outcome::PlanFailed { chain, error } => (chain, "plan_failed", error.to_string(), Vec::new()),
        Outcome::Refused { chain, reason } => (chain, "refused", reason.to_string(), Vec::new()),
    };
    json!({ "t": now_ms, "platform": ev.platform.as_str(), "kind": ev.kind.as_str(), "event": ev.id, "chain": chain, "decision": decision, "detail": detail, "outputs": outputs }).to_string()
}

fn append_to(path: &Path, lines: &[String]) -> std::io::Result<()> {
    let _guard = LOCK.lock();
    if std::fs::metadata(path).is_ok_and(|m| m.len() > MAX_BYTES) {
        std::fs::rename(path, path.with_extension("1.jsonl"))?;
    }
    let mut f = std::fs::OpenOptions::new().create(true).append(true).open(path)?;
    f.write_all(lines.iter().map(|l| format!("{l}\n")).collect::<String>().as_bytes())
}

fn append(lines: &[String]) {
    if lines.is_empty() {
        return;
    }
    crate::local_api::publish(lines);
    if let Some(path) = FILE.get()
        && let Err(e) = append_to(path, lines)
    {
        eprintln!("BetterYTS Stream: audit log: {e}");
    }
}

pub fn outcomes(now_ms: u64, ev: &Event, list: &[Outcome]) {
    append(&list.iter().map(|o| line(now_ms, ev, o)).collect::<Vec<_>>());
}

/// Owner actions: "emergency_stop" or "rearm".
pub fn owner(now_ms: u64, action: &str) {
    append(&[json!({ "t": now_ms, "platform": "local", "decision": action }).to_string()]);
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;
    use bys_core::event::{EventKind, Platform, RawEvent, Role};
    use bys_core::governor::Rejection;

    #[test]
    fn lines_carry_no_viewer_text_and_the_file_rotates() {
        let raw = RawEvent {
            id: "m1",
            actor: Some(("UC123", "SecretName", Role::Viewer)),
            text: "private chat words",
            ..Default::default()
        };
        let ev = Event::new(Platform::YouTube, EventKind::Chat, raw).unwrap();
        let l = line(
            5,
            &ev,
            &Outcome::Refused {
                chain: "c".into(),
                reason: Rejection::EmergencyStop,
            },
        );
        assert!(l.contains("\"decision\":\"refused\"") && l.contains("emergency stop") && l.contains("\"event\":\"m1\""));
        assert!(!l.contains("private") && !l.contains("SecretName") && !l.contains("UC123"), "{l}");

        let dir = std::env::temp_dir().join(format!("bys-audit-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("audit.jsonl");
        std::fs::write(&path, vec![b'x'; MAX_BYTES as usize + 1]).unwrap();
        append_to(&path, std::slice::from_ref(&l)).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), format!("{l}\n"));
        assert!(dir.join("audit.1.jsonl").exists());
        std::fs::remove_dir_all(&dir).unwrap();
    }
}
