//! BetterYTS Stream engine core. Design: `docs/stream/desktop-blueprint.md`.
//!
//! Flow: a source adapter builds an [`event::Event`] → [`Engine::handle`] finds matching enabled
//! chains → cooldowns → [`chain::plan`] expands each into a bounded timeline →
//! [`governor::Governor::check`] accepts or rejects the whole timeline → the runtime executes
//! accepted plans (cancellable by emergency stop). This crate has no I/O and no dependencies.

pub mod chain;
pub mod condition;
pub mod event;
pub mod governor;
pub mod input;

use chain::{Chain, Plan, PlanError, Rng};
use event::Event;
use governor::{Governor, Origin, Rejection};
use std::collections::HashMap;

/// What happened to one matching chain for one event. Every outcome is meant for the audit log.
#[derive(Debug, Clone, PartialEq)]
pub enum Outcome {
    Accepted { chain: String, plan: Plan },
    Cooldown { chain: String, remaining_ms: u64 },
    PlanFailed { chain: String, error: PlanError },
    Refused { chain: String, reason: Rejection },
}

#[derive(Debug, Default)]
pub struct Engine {
    chains: Vec<Chain>,
    pub governor: Governor,
    last_run: HashMap<String, u64>,
    last_run_by_user: HashMap<(String, String), u64>,
    vars: std::collections::BTreeMap<String, f64>,
}

pub const MAX_CHAINS: usize = 500;
pub const MAX_VARS: usize = 100;
const VAR_LIMIT: f64 = 1e12;

/// Variable names: 1-32 ASCII letters, digits or `_`.
pub fn valid_var(name: &str) -> bool {
    (1..=32).contains(&name.len()) && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

impl Engine {
    pub fn new(governor: Governor) -> Self {
        Engine {
            governor,
            ..Default::default()
        }
    }

    /// Replace the chain set (validated: unique IDs, bounded count, valid trigger conditions).
    pub fn set_chains(&mut self, chains: Vec<Chain>) -> Result<(), String> {
        if chains.len() > MAX_CHAINS {
            return Err(format!("at most {MAX_CHAINS} chains"));
        }
        let mut seen = std::collections::HashSet::new();
        for c in &chains {
            if c.id.is_empty() || c.id.len() > 64 || !seen.insert(c.id.clone()) {
                return Err(format!("chain id {:?} is empty, too long or duplicated", c.id));
            }
            c.trigger.when.validate().map_err(|e| format!("{}: {e}", c.id))?;
        }
        self.chains = chains;
        Ok(())
    }

    pub fn chains(&self) -> &[Chain] {
        &self.chains
    }

    pub fn vars(&self) -> &std::collections::BTreeMap<String, f64> {
        &self.vars
    }

    /// Replace all variables (loaded from disk or edited by the owner); invalid entries are dropped.
    pub fn set_vars(&mut self, vars: std::collections::BTreeMap<String, f64>) {
        self.vars = vars
            .into_iter()
            .filter(|(k, v)| valid_var(k) && v.is_finite())
            .map(|(k, v)| (k, v.clamp(-VAR_LIMIT, VAR_LIMIT)))
            .take(MAX_VARS)
            .collect();
    }
}

/// Apply an accepted plan's `var.set` / `var.add` actions (`Set { name, value }` with a number).
fn apply_vars(vars: &mut std::collections::BTreeMap<String, f64>, plan: &Plan) {
    for p in &plan.actions {
        let chain::Command::Set { name, value } = &p.action.command else { continue };
        let add = match p.action.output.as_str() {
            "var.set" => false,
            "var.add" => true,
            _ => continue,
        };
        let Some(x) = value.as_f64().filter(|x| x.is_finite()) else { continue };
        if !valid_var(name) || (!vars.contains_key(name) && vars.len() >= MAX_VARS) {
            continue;
        }
        let v = vars.entry(name.clone()).or_insert(0.0);
        *v = if add { *v + x } else { x }.clamp(-VAR_LIMIT, VAR_LIMIT);
    }
}

impl Engine {
    /// Process one event at `now_ms`. Accepted plans are recorded by the governor and cooldowns
    /// start; the caller schedules their actions relative to `now_ms`.
    pub fn handle(&mut self, ev: &Event, now_ms: u64, rng: &mut impl Rng) -> Vec<Outcome> {
        self.evaluate(ev, now_ms, rng, None)
    }

    /// Like [`Engine::handle`], but only for the chain with this ID (used by the local API). The
    /// chain must still be enabled and its trigger must match `ev`; cooldowns and the governor apply.
    pub fn handle_chain(&mut self, id: &str, ev: &Event, now_ms: u64, rng: &mut impl Rng) -> Option<Outcome> {
        self.evaluate(ev, now_ms, rng, Some(id)).pop()
    }

    fn evaluate(&mut self, ev: &Event, now_ms: u64, rng: &mut impl Rng, only: Option<&str>) -> Vec<Outcome> {
        let origin = if ev.is_owner_origin() { Origin::Owner } else { Origin::Audience };
        let mut ev = ev.clone();
        ev.vars = self.vars.clone();
        let user = ev.actor.as_ref().map(|a| format!("{}:{}", ev.platform.as_str(), a.id));
        let mut out = Vec::new();
        // Chains run in order; one that changes a variable is seen by the chains after it.
        for chain in self.chains.iter().filter(|c| only.is_none_or(|id| c.id == id) && c.enabled) {
            if !chain.trigger.matches(&ev) {
                continue;
            }
            let since = |last: Option<&u64>, cd: u64| last.map(|t| (t.saturating_add(cd)).saturating_sub(now_ms)).filter(|r| *r > 0);
            if let Some(remaining_ms) = since(self.last_run.get(&chain.id), chain.cooldown_ms) {
                out.push(Outcome::Cooldown {
                    chain: chain.id.clone(),
                    remaining_ms,
                });
                continue;
            }
            if let Some(u) = &user
                && let Some(remaining_ms) = since(self.last_run_by_user.get(&(chain.id.clone(), u.clone())), chain.per_user_cooldown_ms)
            {
                out.push(Outcome::Cooldown {
                    chain: chain.id.clone(),
                    remaining_ms,
                });
                continue;
            }
            let planned = match chain::plan(chain, &ev, rng) {
                Ok(p) => p,
                Err(error) => {
                    out.push(Outcome::PlanFailed {
                        chain: chain.id.clone(),
                        error,
                    });
                    continue;
                }
            };
            match self.governor.check(&planned, origin, now_ms) {
                Ok(plan) => {
                    apply_vars(&mut self.vars, &plan);
                    ev.vars = self.vars.clone();
                    self.last_run.insert(chain.id.clone(), now_ms);
                    if let Some(u) = &user {
                        self.last_run_by_user.insert((chain.id.clone(), u.clone()), now_ms);
                    }
                    out.push(Outcome::Accepted { chain: chain.id.clone(), plan });
                }
                Err(reason) => out.push(Outcome::Refused {
                    chain: chain.id.clone(),
                    reason,
                }),
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::indexing_slicing)]
    use super::*;
    use chain::{Action, Command, Step, Trigger, XorShift};
    use condition::Cond;
    use event::{EventKind, Platform, RawEvent, Role};
    use governor::OutputLimits;

    fn gift(user: &str) -> Event {
        Event::new(
            Platform::TikTok,
            EventKind::Gift,
            RawEvent {
                id: "g",
                actor: Some((user, user, Role::Viewer)),
                amount: 10.0,
                ..Default::default()
            },
        )
        .unwrap()
    }
    fn chain(id: &str, output: &str, cd: u64, user_cd: u64) -> Chain {
        Chain {
            id: id.into(),
            name: id.into(),
            enabled: true,
            trigger: Trigger {
                kinds: vec![EventKind::Gift],
                platforms: vec![],
                when: Cond::Always,
            },
            steps: vec![Step::Do(Action {
                output: output.into(),
                command: Command::Text("thanks!".into()),
            })],
            cooldown_ms: cd,
            per_user_cooldown_ms: user_cd,
        }
    }

    #[test]
    fn gifts_run_chains_with_cooldowns_and_safety() {
        let mut g = Governor::new();
        g.configure("chat", OutputLimits::digital_default());
        g.configure(
            "toy",
            OutputLimits {
                enabled: true,
                ..OutputLimits::physical_default()
            },
        );
        let mut e = Engine::new(g);
        e.set_chains(vec![chain("thank", "chat", 0, 5_000), chain("buzz", "toy", 0, 0)]).unwrap();
        let mut rng = XorShift::new(3);

        let first = e.handle(&gift("a"), 0, &mut rng);
        assert!(matches!(&first[0], Outcome::Accepted { chain, .. } if chain == "thank"));
        assert!(
            matches!(
                &first[1],
                Outcome::Refused {
                    reason: Rejection::AudienceNotAllowed(_),
                    ..
                }
            ),
            "viewers can't reach the toy"
        );

        assert!(
            matches!(&e.handle(&gift("a"), 1_000, &mut rng)[0], Outcome::Cooldown { remaining_ms: 4_000, .. }),
            "same user"
        );
        assert!(matches!(&e.handle(&gift("b"), 1_000, &mut rng)[0], Outcome::Accepted { .. }), "another user");
    }

    #[test]
    fn chain_sets_are_validated() {
        let mut e = Engine::default();
        assert!(e.set_chains(vec![chain("x", "chat", 0, 0), chain("x", "chat", 0, 0)]).is_err());
        assert!(e.set_chains(vec![chain("", "chat", 0, 0)]).is_err());
    }

    #[test]
    fn one_chain_by_id() {
        let mut g = Governor::new();
        g.configure("chat", OutputLimits::digital_default());
        let mut e = Engine::new(g);
        e.set_chains(vec![chain("a", "chat", 10_000, 0), chain("b", "chat", 0, 0)]).unwrap();
        let mut rng = XorShift::new(1);
        assert!(matches!(e.handle_chain("a", &gift("u"), 0, &mut rng), Some(Outcome::Accepted { chain, .. }) if chain == "a"));
        assert!(
            matches!(e.handle_chain("a", &gift("u"), 1, &mut rng), Some(Outcome::Cooldown { .. })),
            "cooldowns still apply"
        );
        assert_eq!(e.handle_chain("zzz", &gift("u"), 2, &mut rng), None);
        let chat = Event::new(Platform::Twitch, EventKind::Chat, RawEvent { id: "c", ..Default::default() }).unwrap();
        assert_eq!(e.handle_chain("b", &chat, 3, &mut rng), None, "the trigger must still match");
    }

    #[test]
    fn variables_count_and_feed_conditions() {
        let mut g = Governor::new();
        g.configure("var.add", OutputLimits::digital_default());
        g.configure("chat", OutputLimits::digital_default());
        let mut e = Engine::new(g);
        let add = Step::Do(Action {
            output: "var.add".into(),
            command: Command::Set {
                name: "gifts".into(),
                value: event::Value::Int(1),
            },
        });
        let mut count = chain("count", "chat", 0, 0);
        count.steps = vec![add];
        let mut goal = chain("goal", "chat", 0, 0);
        goal.trigger.when = Cond::Ge(condition::Operand::Field("var.gifts".into()), condition::Operand::Const(event::Value::Int(2)));
        e.set_chains(vec![count, goal]).unwrap();
        let mut rng = XorShift::new(1);
        let first = e.handle(&gift("a"), 0, &mut rng);
        assert_eq!(first.len(), 1, "goal not reached yet");
        let second = e.handle(&gift("b"), 1, &mut rng);
        assert_eq!(second.len(), 2, "count runs first, then the goal sees 2");
        assert_eq!(e.vars().get("gifts"), Some(&2.0));
        e.set_vars([("ok".to_owned(), 1.0), ("bad name".to_owned(), 1.0), ("inf".to_owned(), f64::INFINITY)].into());
        assert_eq!(e.vars().len(), 1);
    }
}
