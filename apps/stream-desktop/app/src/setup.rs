//! Guided setup check (PearConnect retirement gap): one list of what's ready and what to do next,
//! built from the states the console already tracks. No network calls of its own.

use serde::Serialize;

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Check {
    pub item: &'static str,
    pub ok: bool,
    pub hint: String,
}

/// Current states ("off" = not turned on) of everything the check looks at.
#[derive(Debug, Default)]
pub struct Inputs<'a> {
    pub session: bool,
    pub pear_enabled: bool,
    pub player: &'a str,
    pub twitch: &'a str,
    pub youtube: &'a str,
    pub tikfinity: &'a str,
    pub streamerbot: &'a str,
    pub automations: usize,
}

fn source(state: &str, name: &str) -> Option<String> {
    match state {
        "off" | "" => None,
        "connected" | "waiting_for_stream" => Some(String::new()),
        "error" => Some(format!("{name} has a problem: see its row in the console")),
        other => Some(format!("{name} is {}", other.replace('_', " "))),
    }
}

pub fn run(i: &Inputs) -> Vec<Check> {
    let sources: Vec<Option<String>> = [
        (i.twitch, "Twitch"),
        (i.youtube, "YouTube"),
        (i.tikfinity, "TikTok (TikFinity)"),
        (i.streamerbot, "Streamer.bot"),
    ]
    .iter()
    .map(|(s, n)| source(s, n))
    .collect();
    let on: Vec<&String> = sources.iter().flatten().collect();
    let chat_ok = !on.is_empty() && on.iter().all(|h| h.is_empty());
    let chat_hint = if on.is_empty() {
        "Connect at least one chat source (Twitch, YouTube, TikTok via TikFinity or Streamer.bot).".to_owned()
    } else {
        on.iter().filter(|h| !h.is_empty()).map(|h| h.as_str()).collect::<Vec<_>>().join("; ")
    };
    let player_hint = match (i.pear_enabled, i.player) {
        (false, _) => "Connect Pear Desktop (turn on its API Server plugin first).",
        (true, "ready") => "",
        (true, "not_authorized") => "Approve BetterYTS Stream in Pear Desktop, then connect again.",
        (true, _) => "Start Pear Desktop with the API Server plugin on.",
    };
    vec![
        Check {
            item: "BetterYTS Stream session",
            ok: i.session,
            hint: if i.session {
                String::new()
            } else {
                "Create or connect a session in Get Live.".into()
            },
        },
        Check {
            item: "Player (Pear Desktop)",
            ok: player_hint.is_empty(),
            hint: player_hint.into(),
        },
        Check {
            item: "Chat sources",
            ok: chat_ok,
            hint: chat_hint,
        },
        Check {
            item: "Automations (optional)",
            ok: true,
            hint: if i.automations == 0 {
                "None yet: the Automations view can thank gifters, switch OBS scenes and more.".into()
            } else {
                String::new()
            },
        },
    ]
}

#[cfg(test)]
mod tests {
    #![allow(clippy::indexing_slicing)]
    use super::*;

    #[test]
    fn fresh_install_and_ready_setup() {
        let fresh = run(&Inputs {
            player: "off",
            twitch: "off",
            youtube: "off",
            tikfinity: "off",
            streamerbot: "off",
            ..Default::default()
        });
        assert_eq!(fresh.iter().filter(|c| !c.ok).count(), 3, "session, player, chat");
        assert!(fresh[2].hint.starts_with("Connect at least one"));
        let ready = run(&Inputs {
            session: true,
            pear_enabled: true,
            player: "ready",
            twitch: "connected",
            youtube: "waiting_for_stream",
            tikfinity: "off",
            streamerbot: "off",
            automations: 2,
        });
        assert!(ready.iter().all(|c| c.ok && c.hint.is_empty()), "{ready:?}");
        let broken = run(&Inputs {
            session: true,
            pear_enabled: true,
            player: "not_authorized",
            twitch: "error",
            ..Default::default()
        });
        assert!(broken[1].hint.contains("Approve"));
        assert!(!broken[2].ok && broken[2].hint.contains("Twitch has a problem"));
    }
}
