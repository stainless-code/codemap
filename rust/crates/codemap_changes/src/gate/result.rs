//! What a run of the gates says, as `codemap gate --json` writes it and
//! `codemap pr-comment` reads it.

use codemap_answers::RowSchema;
use codemap_project::config::{Gate, GateLevel};
use codemap_recipes::{Action, ActionSchema};
use indexmap::IndexMap;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::changes::GateChanges;
use crate::cycles::GrownCycle;

/// A gate of the config.
#[derive(Clone, Copy, Debug, JsonSchema, Serialize)]
pub struct ListedGate<'a> {
    name: &'a str,
    /// Its id, unless the gate has its own SQL.
    #[serde(skip_serializing_if = "Option::is_none")]
    recipe: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    sql: Option<&'a str>,
}

impl<'a> From<&'a Gate> for ListedGate<'a> {
    fn from(Gate { name, recipe, sql, .. }: &'a Gate) -> Self {
        Self { name, recipe: recipe.as_deref(), sql: sql.as_deref() }
    }
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
#[schemars(rename = "GateAnswer")]
pub struct GateResult {
    pub status: Status,
    #[serde(rename = "generalWarning", skip_serializing_if = "Option::is_none")]
    pub general_warning: Option<String>,
    /// With `--base`: what this change does to the gates.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub changes: Option<GateChanges>,
    pub gates: Vec<GateOutcome>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Deserialize, JsonSchema, Serialize)]
#[schemars(rename = "GateStatus")]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Pass,
    /// Only gates failed that are warnings or notes.
    Warn,
    Fail,
}

impl Status {
    pub fn name(self) -> &'static str {
        match self {
            Self::Pass => "pass",
            Self::Warn => "warn",
            Self::Fail => "fail",
        }
    }
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
#[serde(untagged)]
pub enum GateOutcome {
    Broken(BrokenGate),
    Counted(CountedGate),
}

/// A gate that can't run, such as one with a broken query. The result is
/// `fail`, whatever its level.
#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct BrokenGate {
    pub name: String,
    pub level: GateLevel,
    pub status: Status,
    pub error: String,
}

#[derive(Clone, Debug, Deserialize, JsonSchema, Serialize)]
pub struct CountedGate {
    pub name: String,
    pub level: GateLevel,
    /// From the config: what to do when it fails.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    pub status: Status,
    pub count: u64,
    /// `count` in words when several rows are one finding, such as
    /// `2 cycles, 7 rows`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub counted: Option<String>,
    pub max: u64,
    /// Import cycles of the base that got more files. They don't count.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub grown_cycles: Vec<GrownCycle>,
    /// What the rows can't say, as `query` does.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    /// What to do with a row, from the recipe.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[schemars(with = "Vec<ActionSchema>")]
    pub actions: Vec<Action>,
    #[schemars(with = "Vec<RowSchema>")]
    pub rows: Vec<Map<String, Value>>,
}

impl GateOutcome {
    pub fn name(&self) -> &str {
        match self {
            Self::Broken(gate) => &gate.name,
            Self::Counted(gate) => &gate.name,
        }
    }

    pub fn level(&self) -> GateLevel {
        match self {
            Self::Broken(gate) => gate.level,
            Self::Counted(gate) => gate.level,
        }
    }

    pub fn is_failed(&self) -> bool {
        match self {
            Self::Broken(_) => true,
            Self::Counted(gate) => gate.status == Status::Fail,
        }
    }
}

impl CountedGate {
    pub fn describe_count(&self) -> String {
        let Self { count, counted, max, .. } = self;
        let found = counted.clone().unwrap_or_else(|| format!("{count} found"));
        format!("{found}, your limit is {max}")
    }

    /// What isn't in the count.
    pub fn notes(&self) -> Vec<String> {
        let grown = self.grown_cycles.iter().map(|cycle| cycle.describe(str::to_owned));
        grown.chain(self.warnings.iter().cloned()).collect()
    }
}

impl GateResult {
    /// Why gates can't run.
    pub fn errors(&self) -> Vec<String> {
        let broken = self.gates.iter().filter_map(|gate| match gate {
            GateOutcome::Broken(gate) => Some(gate),
            GateOutcome::Counted(_) => None,
        });
        broken.map(|gate| format!("Gate \"{}\" can't run: {}", gate.name, gate.error)).collect()
    }

    /// Everything else that isn't a row.
    pub fn notices(&self) -> Vec<String> {
        let mut by_warning: IndexMap<String, Vec<String>> = IndexMap::new();
        for gate in &self.gates {
            if let GateOutcome::Counted(gate) = gate {
                for note in gate.notes() {
                    by_warning.entry(note).or_default().push(format!("\"{}\"", gate.name));
                }
            }
        }
        let warnings = by_warning.into_iter().map(|(warning, names)| {
            let end = if names.len() == 1 { "" } else { "s" };
            format!("Gate{end} {}: {warning}", names.join(", "))
        });
        let changes = self.changes.as_ref().map_or_else(Vec::new, GateChanges::describe);
        self.general_warning.iter().cloned().chain(warnings).chain(changes).collect()
    }
}
