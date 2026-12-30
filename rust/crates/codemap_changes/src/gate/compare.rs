//! Compares the gates of two sides.

use std::path::Path;

use codemap_project::Refusal;
use codemap_project::config::{Gate, UserConfig};
use codemap_recipes::{Catalog, Recipe};
use serde_json::{Value, json};

use super::changes::{Change, GateChange, GateChanges, SettingChange};

/// The gates of one side, with the recipes that they ask.
#[derive(Clone, Copy, Debug)]
pub(crate) struct GateSource<'a> {
    pub(crate) user: &'a UserConfig,
    pub(crate) recipes: &'a Catalog,
}

pub(crate) fn compare_gates(
    before: GateSource,
    now: GateSource,
    root: &Path,
    state_dir: &Path,
) -> Result<GateChanges, Refusal> {
    let mut changes = Vec::new();
    let change = |name: &str, change, settings| GateChange {
        name: name.to_owned(),
        change,
        settings,
        after_merge: None,
    };
    for gate in &before.user.gates {
        match now.user.gates.iter().find(|other| other.name == gate.name) {
            None => changes.push(change(&gate.name, Change::Removed, None)),
            Some(next) => {
                let settings = compare_settings(
                    &Settings::of(gate, before.recipes),
                    &Settings::of(next, now.recipes),
                );
                if !settings.is_empty() {
                    changes.push(change(&gate.name, Change::Changed, Some(settings)));
                }
            }
        }
    }
    for gate in &now.user.gates {
        if !before.user.gates.iter().any(|other| other.name == gate.name) {
            changes.push(change(&gate.name, Change::Added, None));
        }
    }
    let settings = now.user.changed_since(before.user, root, state_dir)?;
    let settings = settings.into_iter().map(str::to_owned).collect();
    Ok(GateChanges::Read { gates: changes, settings })
}

struct Settings<'a> {
    gate: &'a Gate,
    recipe: Option<Recipe>,
}

impl<'a> Settings<'a> {
    fn of(gate: &'a Gate, recipes: &Catalog) -> Self {
        Self { gate, recipe: gate.recipe.as_ref().and_then(|id| recipes.find(id)) }
    }

    /// What a recipe asks. Its texts don't count.
    fn recipe_file(&self) -> Option<Value> {
        let Recipe { sql, params, identity, group, .. } = self.recipe.as_ref()?;
        let identity = identity.as_ref().map(|identity| format!("{identity:?}"));
        Some(json!([sql.replace("\r\n", "\n"), params, identity, group]))
    }
}

fn compare_settings(before: &Settings, now: &Settings) -> Vec<SettingChange> {
    let (old, new) = (before.gate, now.gate);
    let values = [
        ("level", json!(old.level), json!(new.level)),
        ("scope", json!(old.scope.unwrap_or_default()), json!(new.scope.unwrap_or_default())),
        ("max", json!(old.max.unwrap_or(0)), json!(new.max.unwrap_or(0))),
        ("recipe", json!(old.recipe), json!(new.recipe)),
        ("params", json!(old.params), json!(new.params)),
    ];
    let texts = [
        ("sql", old.sql != new.sql),
        ("message", old.message != new.message),
        ("recipe_file", old.recipe == new.recipe && before.recipe_file() != now.recipe_file()),
    ];
    let values =
        values.into_iter().filter(|(_, from, to)| !is_same(from, to)).map(|(setting, from, to)| {
            SettingChange { setting: setting.to_owned(), from: Some(from), to: Some(to) }
        });
    let texts = texts
        .into_iter()
        .filter(|(_, is_other)| *is_other)
        .map(|(setting, _)| SettingChange { setting: setting.to_owned(), from: None, to: None });
    values.chain(texts).collect()
}

/// `1` and `1.0` are the same number, and the order of names says nothing.
fn is_same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(a), Value::Number(b)) => a.as_f64() == b.as_f64(),
        (Value::Object(a), Value::Object(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(name, value)| b.get(name).is_some_and(|other| is_same(value, other)))
        }
        _ => a == b,
    }
}
