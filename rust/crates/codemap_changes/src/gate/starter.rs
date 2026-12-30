//! Gates to start with, and how they get into the config.

use std::fs;
use std::path::{Path, PathBuf};

use codemap_commits::Location;
use codemap_project::config::{Gate, GateLevel, GateScope, UserConfig, find};
use codemap_project::{Refusal, jsonc, paths, state};
use schemars::JsonSchema;
use serde::Serialize;
use serde_json::{Map, Value, json};

#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct StarterGate {
    /// The question behind it.
    pub asks: &'static str,
    pub gate: Gate,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
pub struct SkippedGate {
    pub name: String,
    pub reason: String,
}

#[derive(Clone, Debug, JsonSchema, Serialize)]
#[schemars(rename = "GateInitAnswer")]
pub struct StarterGates {
    pub config_file: PathBuf,
    /// A `config.ts` is code, which nobody but a person changes.
    pub can_write: bool,
    pub written: bool,
    pub add: Vec<StarterGate>,
    pub skipped: Vec<SkippedGate>,
}

fn starters() -> [StarterGate; 2] {
    let gate = |name: &str, recipe: &str, level, params: Option<Map<String, Value>>| Gate {
        name: name.to_owned(),
        recipe: Some(recipe.to_owned()),
        params,
        sql: None,
        scope: Some(GateScope::Introduced),
        max: Some(0),
        level,
        message: None,
    };
    let from_25 = Map::from_iter([("min_score".to_owned(), json!(25))]);
    [
        StarterGate {
            asks: "Which import cycles are new?",
            gate: gate("New import cycles", "circular-imports", GateLevel::Error, None),
        },
        StarterGate {
            asks: "Which functions have a cognitive complexity of 25 or more now and hadn't before?",
            gate: gate(
                "New complex functions",
                "functions-by-cognitive-complexity",
                GateLevel::Warning,
                Some(from_25),
            ),
        },
    ]
}

/// Adds the gates that are missing, if `write` and if it can.
pub fn init_starters(
    location: Location,
    write: bool,
    warn: &mut dyn FnMut(&str),
) -> Result<StarterGates, Refusal> {
    let found = find(location.state_dir, location.config_file)?;
    let gates = match &found {
        Some(file) => read_gates(file, location.root, warn).map_err(|e| unusable(file, "", &e))?,
        None => Vec::new(),
    };
    let file = found.unwrap_or_else(|| {
        location.config_file.map_or_else(|| location.state_dir.join("config.json"), Path::to_owned)
    });
    let mut answer = StarterGates {
        can_write: file.extension().is_some_and(|extension| extension == "json"),
        config_file: file,
        written: false,
        add: Vec::new(),
        skipped: Vec::new(),
    };
    for starter in starters() {
        match why_skipped(&starter.gate, &gates) {
            Some(reason) => {
                answer.skipped.push(SkippedGate { name: starter.gate.name, reason });
            }
            None => answer.add.push(starter),
        }
    }
    if write && answer.can_write && !answer.add.is_empty() {
        answer.write(location.root)?;
        answer.written = true;
    }
    Ok(answer)
}

fn read_gates(file: &Path, root: &Path, warn: &mut dyn FnMut(&str)) -> Result<Vec<Gate>, Refusal> {
    UserConfig::read(file, root, warn).map(|user| user.gates)
}

fn unusable(file: &Path, hint: &str, reason: &Refusal) -> Refusal {
    let file = file.display();
    Refusal(format!(
        "codemap gate --init: {file} can't be used, so nothing is added. {hint}{reason}"
    ))
}

fn why_skipped(starter: &Gate, own: &[Gate]) -> Option<String> {
    if own.iter().any(|gate| gate.name == starter.name) {
        return Some("the config has a gate with this name".to_owned());
    }
    let same = own.iter().find(|gate| gate.recipe == starter.recipe)?;
    let recipe = starter.recipe.as_deref().unwrap_or_default();
    Some(format!("your gate \"{}\" already asks {recipe}", same.name))
}

impl StarterGates {
    fn write(&self, root: &Path) -> Result<(), Refusal> {
        let file = &self.config_file;
        let folder = file.parent().unwrap_or(root);
        let boundary = if file.starts_with(root) { root } else { folder };
        if paths::leads_out(boundary, file) {
            let boundary = boundary.display();
            let reason = Refusal(format!("a link on the way leads outside {boundary}"));
            return Err(unusable(file, "", &reason));
        }
        let text = self.new_text()?;
        fs::create_dir_all(folder)
            .and_then(|()| fs::write(file, text))
            .map_err(|error| state::cannot_write(folder, &error))
    }

    fn new_text(&self) -> Result<String, Refusal> {
        let file = &self.config_file;
        let gates: Vec<Value> = self.add.iter().map(|starter| json!(starter.gate)).collect();
        let text = if file.exists() {
            let bytes = fs::read(file).map_err(|error| state::cannot_write(file, &error))?;
            String::from_utf8(bytes).map_err(|_| {
                let reason = Refusal("it has other bytes".to_owned());
                unusable(file, "Save it as UTF-8: ", &reason)
            })?
        } else {
            "{}".to_owned()
        };
        let settings = jsonc::parse(&text)?;
        if settings.as_object().is_none_or(Map::is_empty) {
            return Ok(format!("{}\n", jsonc::pretty(&json!({ "gates": gates }), "  ")));
        }
        let has_gates = settings["gates"].as_array().is_some_and(|gates| !gates.is_empty());
        if !has_gates {
            return jsonc::set_member(&text, &["gates"], &gates.into());
        }
        gates.iter().try_fold(text, |text, gate| jsonc::add_item(&text, &["gates"], gate))
    }
}
