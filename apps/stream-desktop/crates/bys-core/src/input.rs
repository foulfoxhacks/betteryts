//! Live input (blueprint §3.5): turn incoming OSC parameters (avatar values, contact receivers)
//! into signals. Each rule watches one or more parameters (a contact "zone": names, `prefix*`
//! wildcards, minus excluded names) and takes the strongest one. Then: deadzone → normalize to 0..1
//! → scale → smoothing. **Trigger** mode fires once when the value crosses `threshold` and re-arms
//! when it falls below `rearm`. **Follow** mode reports the level whenever it moved enough. No I/O
//! here: the app turns signals into events / output plans, which still go through the governor.

use std::collections::BTreeMap;

pub const MAX_RULES: usize = 64;
pub const MAX_PATTERNS: usize = 32;

#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[cfg_attr(feature = "serde", serde(rename_all = "snake_case"))]
#[derive(Debug, Clone, PartialEq)]
pub enum Mode {
    Trigger {
        threshold: f32,
        rearm: f32,
    },
    /// Mirror the level to an output; reports only changes of at least `step`.
    Follow {
        output: String,
        step: f32,
    },
}

#[cfg_attr(feature = "serde", derive(serde::Serialize, serde::Deserialize))]
#[derive(Debug, Clone, PartialEq)]
pub struct InputRule {
    pub id: String,
    pub enabled: bool,
    /// Parameter names; `Prefix*` matches every name starting with `Prefix`.
    pub include: Vec<String>,
    pub exclude: Vec<String>,
    /// Values with a magnitude below this count as 0 (0..1).
    pub deadzone: f32,
    /// Multiplier after normalizing (result is clamped to 0..1).
    pub scale: f32,
    /// 0 = raw, 0.9 = heavy smoothing (exponential moving average).
    pub smoothing: f32,
    pub mode: Mode,
    /// Per-avatar layouts: the avatar IDs this rule is for (empty = every avatar).
    #[cfg_attr(feature = "serde", serde(default))]
    pub avatars: Vec<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Signal {
    /// Trigger mode crossed the threshold (value at that moment).
    Fire { rule: String, value: f32 },
    /// Follow mode: new level for the output.
    Level { rule: String, output: String, value: f32 },
}

fn matches(pattern: &str, name: &str) -> bool {
    pattern.strip_suffix('*').map_or(pattern == name, |p| name.starts_with(p))
}

impl InputRule {
    pub fn validate(&self) -> Result<(), String> {
        let unit = |x: f32| x.is_finite() && (0.0..=1.0).contains(&x);
        let ok = !self.id.is_empty()
            && self.id.len() <= 64
            && !self.include.is_empty()
            && self.include.len() + self.exclude.len() <= MAX_PATTERNS
            && self.include.iter().chain(&self.exclude).all(|p| !p.is_empty() && p.len() <= 128)
            && self.avatars.len() <= MAX_PATTERNS
            && self.avatars.iter().all(|a| !a.is_empty() && a.len() <= 64)
            && unit(self.deadzone)
            && self.deadzone < 1.0
            && self.scale.is_finite()
            && (0.0..=10.0).contains(&self.scale)
            && (0.0..=0.99).contains(&self.smoothing)
            && match &self.mode {
                Mode::Trigger { threshold, rearm } => unit(*threshold) && unit(*rearm) && rearm < threshold,
                Mode::Follow { output, step } => !output.is_empty() && unit(*step) && *step >= 0.01,
            };
        if ok {
            Ok(())
        } else {
            Err(format!("input rule {:?} has a value out of range", self.id))
        }
    }

    pub fn watches(&self, name: &str) -> bool {
        self.include.iter().any(|p| matches(p, name)) && !self.exclude.iter().any(|p| matches(p, name))
    }

    /// Strongest watched value after deadzone, normalize and scale (0..1).
    fn shaped(&self, values: &BTreeMap<String, f32>) -> f32 {
        let raw = values.iter().filter(|(k, _)| self.watches(k)).map(|(_, v)| v.abs()).fold(0.0f32, f32::max);
        if !raw.is_finite() || raw <= self.deadzone {
            return 0.0;
        }
        ((raw.min(1.0) - self.deadzone) / (1.0 - self.deadzone) * self.scale).clamp(0.0, 1.0)
    }
}

/// Per-rule state: smoothed value, armed flag, last reported level.
#[derive(Debug, Clone, Default)]
pub struct InputState {
    smooth: BTreeMap<String, f32>,
    fired: BTreeMap<String, bool>,
    reported: BTreeMap<String, f32>,
}

impl InputState {
    pub const fn new() -> Self {
        InputState {
            smooth: BTreeMap::new(),
            fired: BTreeMap::new(),
            reported: BTreeMap::new(),
        }
    }

    /// Process the current parameter values (call after each update) and return the signals.
    /// `avatar` is the current avatar ID ("" when unknown): rules for other avatars are skipped.
    pub fn step(&mut self, rules: &[InputRule], values: &BTreeMap<String, f32>, changed: &str, avatar: &str) -> Vec<Signal> {
        let mut out = Vec::new();
        let for_avatar = |r: &InputRule| r.avatars.is_empty() || r.avatars.iter().any(|a| a == avatar);
        for r in rules.iter().filter(|r| r.enabled && for_avatar(r) && r.watches(changed)) {
            let target = r.shaped(values);
            let s = self.smooth.entry(r.id.clone()).or_insert(0.0);
            *s = *s * r.smoothing + target * (1.0 - r.smoothing);
            let v = *s;
            match &r.mode {
                Mode::Trigger { threshold, rearm } => {
                    let fired = self.fired.entry(r.id.clone()).or_insert(false);
                    if !*fired && v >= *threshold {
                        *fired = true;
                        out.push(Signal::Fire { rule: r.id.clone(), value: v });
                    } else if *fired && v < *rearm {
                        *fired = false;
                    }
                }
                Mode::Follow { output, step } => {
                    let last = self.reported.entry(r.id.clone()).or_insert(0.0);
                    if (v - *last).abs() >= *step || (v == 0.0 && *last != 0.0) {
                        *last = v;
                        out.push(Signal::Level {
                            rule: r.id.clone(),
                            output: output.clone(),
                            value: v,
                        });
                    }
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::indexing_slicing)]
    use super::*;

    fn rule(mode: Mode) -> InputRule {
        InputRule {
            id: "r".into(),
            enabled: true,
            include: vec!["Touch_*".into()],
            exclude: vec!["Touch_Foot".into()],
            deadzone: 0.1,
            scale: 1.0,
            smoothing: 0.0,
            mode,
            avatars: vec![],
        }
    }

    #[test]
    fn zones_deadzone_and_trigger_rearm() {
        let r = rule(Mode::Trigger { threshold: 0.5, rearm: 0.2 });
        assert!(r.validate().is_ok());
        assert!(r.watches("Touch_Head") && !r.watches("Touch_Foot") && !r.watches("Other"));
        let mut st = InputState::default();
        let mut v = BTreeMap::new();
        let mut feed = |name: &str, x: f32| {
            v.insert(name.to_owned(), x);
            st.step(std::slice::from_ref(&r), &v, name, "")
        };
        assert!(feed("Touch_Foot", 1.0).is_empty(), "excluded");
        assert!(feed("Touch_Head", 0.05).is_empty(), "deadzone");
        assert_eq!(feed("Touch_Head", 1.0), vec![Signal::Fire { rule: "r".into(), value: 1.0 }]);
        assert!(feed("Touch_Head", 0.9).is_empty(), "fires once");
        assert!(feed("Touch_Head", 0.0).is_empty(), "re-arms below 0.2");
        assert_eq!(feed("Touch_Head", 0.8).len(), 1, "fires again");
    }

    #[test]
    fn follow_reports_changes_and_smooths() {
        let mut r = rule(Mode::Follow {
            output: "vrchat.param".into(),
            step: 0.1,
        });
        r.deadzone = 0.0;
        r.smoothing = 0.5;
        let mut st = InputState::default();
        let mut v = BTreeMap::from([("Touch_Hand".to_owned(), 1.0f32)]);
        let first = st.step(std::slice::from_ref(&r), &v, "Touch_Hand", "");
        assert!(
            matches!(first.as_slice(), [Signal::Level { value, .. }] if (*value - 0.5).abs() < 1e-6),
            "smoothed halfway"
        );
        v.insert("Touch_Hand".into(), 0.52);
        assert_eq!(st.step(std::slice::from_ref(&r), &v, "Touch_Hand", "").len(), 0, "change below step");
    }

    #[test]
    fn bad_rules_are_refused() {
        let mut r = rule(Mode::Trigger { threshold: 0.2, rearm: 0.5 });
        assert!(r.validate().is_err(), "rearm must be below threshold");
        r.mode = Mode::Trigger { threshold: 0.5, rearm: 0.2 };
        r.scale = f32::NAN;
        assert!(r.validate().is_err());
    }

    #[test]
    fn per_avatar_rules() {
        let mut r = rule(Mode::Trigger { threshold: 0.5, rearm: 0.2 });
        r.avatars = vec!["avtr_fox".into()];
        let v = BTreeMap::from([("Touch_Head".to_owned(), 1.0f32)]);
        let mut st = InputState::default();
        assert!(st.step(std::slice::from_ref(&r), &v, "Touch_Head", "avtr_cat").is_empty(), "other avatar");
        assert_eq!(st.step(std::slice::from_ref(&r), &v, "Touch_Head", "avtr_fox").len(), 1);
    }
}
